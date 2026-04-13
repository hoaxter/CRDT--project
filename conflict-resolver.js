/**
 * conflict-resolver.js
 * Drop this into Node C's server setup (require it in server.js).
 * Adds endpoints for:
 *   GET  /conflict          – view current diverged state from A & B
 *   POST /conflict/resolve  – accept A, accept B, or merge
 *   POST /conflict/revert   – revert to the previous commit in history/
 */

const express = require('express');
const { execSync, exec } = require('child_process');
const path = require('path');
const fs = require('fs');

const router = express.Router();

// ─── Helpers ────────────────────────────────────────────────────────────────

const HISTORY_DIR = path.join(__dirname, 'history');

/** Run a git command inside history/ and return stdout. */
function git(cmd) {
  return execSync(`git -C "${HISTORY_DIR}" ${cmd}`, { encoding: 'utf8' }).trim();
}

/** Return the last N commits as [{hash, author, date, message}] */
function getCommits(n = 10) {
  const raw = git(`log --pretty=format:"%H|||%an|||%ad|||%s" -n ${n} --date=short`);
  if (!raw) return [];
  return raw.split('\n').map(line => {
    const [hash, author, date, message] = line.split('|||');
    return { hash, author, date, message };
  });
}

/** Read the state snapshot from a specific commit. */
function getStateAtCommit(hash) {
  try {
    const files = git(`show --name-only --format="" ${hash}`).split('\n').filter(Boolean);
    const snapshots = {};
    for (const f of files) {
      if (f.endsWith('.json')) {
        try {
          const content = git(`show ${hash}:${f}`);
          snapshots[f] = JSON.parse(content);
        } catch (_) {
          snapshots[f] = null;
        }
      }
    }
    return snapshots;
  } catch (e) {
    return {};
  }
}

/** Deep-merge two CRDT state objects (union of sets, max of counters, merge of maps). */
function mergeStates(stateA, stateB) {
  const merged = JSON.parse(JSON.stringify(stateA)); // deep clone A

  for (const key of Object.keys(stateB)) {
    if (!(key in merged)) {
      merged[key] = stateB[key];
      continue;
    }
    const a = merged[key];
    const b = stateB[key];

    // G-Set / OR-Set: union
    if (Array.isArray(a) && Array.isArray(b)) {
      const set = new Set([...a, ...b]);
      merged[key] = [...set];
      continue;
    }

    // PN-Counter: take the max of each node's counter
    if (typeof a === 'object' && typeof b === 'object' && a !== null && b !== null) {
      if ('increments' in a || 'decrements' in a) {
        merged[key] = {
          increments: mergeCounterVectors(a.increments || {}, b.increments || {}),
          decrements: mergeCounterVectors(a.decrements || {}, b.decrements || {}),
        };
        continue;
      }
      // OR-Map: recurse
      merged[key] = mergeStates(a, b);
      continue;
    }

    // Scalar: last-write wins by choosing the larger value
    if (typeof a === 'number' && typeof b === 'number') {
      merged[key] = Math.max(a, b);
      continue;
    }

    // String / unknown: prefer B (non-destructive default)
    merged[key] = b;
  }

  return merged;
}

function mergeCounterVectors(vecA, vecB) {
  const result = { ...vecA };
  for (const [node, val] of Object.entries(vecB)) {
    result[node] = Math.max(result[node] || 0, val);
  }
  return result;
}

// ─── In-memory divergence store (populated by multicast sync) ───────────────
// In your real server, Node C receives state from A and B via multicast sync.
// We store the most recently received payloads here so the UI can compare them.
const divergedStates = {
  nodeA: null,
  nodeB: null,
  receivedAt: { nodeA: null, nodeB: null },
};

/**
 * Call this from your multicast/sync handler whenever you receive a
 * state broadcast from another node.
 * e.g.  conflictResolver.recordPeerState('nodeA', incomingState);
 */
function recordPeerState(nodeId, state) {
  if (nodeId === 'nodeA' || nodeId === 'nodeB') {
    divergedStates[nodeId] = state;
    divergedStates.receivedAt[nodeId] = new Date().toISOString();
  }
}

// ─── Routes ─────────────────────────────────────────────────────────────────

/**
 * GET /conflict
 * Returns the current states from A, B, and C's own committed state,
 * plus the last few git commits for reference.
 */
router.get('/', (req, res) => {
  const commits = getCommits(5);
  const currentState = commits.length > 0 ? getStateAtCommit(commits[0].hash) : {};
  const previousState = commits.length > 1 ? getStateAtCommit(commits[1].hash) : null;

  res.json({
    nodeC: {
      currentState,
      previousState,
    },
    nodeA: {
      state: divergedStates.nodeA,
      receivedAt: divergedStates.receivedAt.nodeA,
    },
    nodeB: {
      state: divergedStates.nodeB,
      receivedAt: divergedStates.receivedAt.nodeB,
    },
    recentCommits: commits,
    canRevert: commits.length > 1,
  });
});

/**
 * POST /conflict/resolve
 * Body: { strategy: "acceptA" | "acceptB" | "merge" }
 *
 * Applies the chosen strategy to Node C's local state and commits it.
 */
router.post('/resolve', (req, res) => {
  const { strategy } = req.body;

  if (!['acceptA', 'acceptB', 'merge'].includes(strategy)) {
    return res.status(400).json({ error: 'strategy must be acceptA, acceptB, or merge' });
  }

  let chosenState = null;
  let commitMsg = '';

  if (strategy === 'acceptA') {
    if (!divergedStates.nodeA) return res.status(409).json({ error: 'No state received from nodeA yet' });
    chosenState = divergedStates.nodeA;
    commitMsg = 'conflict-resolve: accepted nodeA state';
  } else if (strategy === 'acceptB') {
    if (!divergedStates.nodeB) return res.status(409).json({ error: 'No state received from nodeB yet' });
    chosenState = divergedStates.nodeB;
    commitMsg = 'conflict-resolve: accepted nodeB state';
  } else {
    // merge
    const base = divergedStates.nodeA || {};
    const other = divergedStates.nodeB || {};
    chosenState = mergeStates(base, other);
    commitMsg = 'conflict-resolve: merged nodeA + nodeB state';
  }

  try {
    // Persist the resolved state into history/
    const stateFile = path.join(HISTORY_DIR, 'state.json');
    fs.writeFileSync(stateFile, JSON.stringify(chosenState, null, 2));
    git('add state.json');
    git(`commit -m "${commitMsg}" --allow-empty`);

    res.json({
      success: true,
      strategy,
      resolvedState: chosenState,
      commit: git('rev-parse --short HEAD'),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /conflict/revert
 * Reverts the most recent commit in history/ (git revert HEAD).
 * Creates a new revert commit — does NOT destroy history.
 */
router.post('/revert', (req, res) => {
  try {
    const commits = getCommits(2);
    if (commits.length < 2) {
      return res.status(409).json({ error: 'Nothing to revert — only one commit exists' });
    }

    const revertedHash = commits[0].hash;
    git(`revert --no-commit ${revertedHash}`);
    git(`commit -m "revert: undo '${commits[0].message}'"  --allow-empty`);

    const newCommits = getCommits(3);
    const restoredState = getStateAtCommit(newCommits[0].hash);

    res.json({
      success: true,
      revertedCommit: { hash: revertedHash, message: commits[0].message },
      newCommit: newCommits[0],
      restoredState,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Exports ─────────────────────────────────────────────────────────────────

module.exports = { router, recordPeerState };
