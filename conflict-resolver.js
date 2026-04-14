/**
 * conflict-resolver.js
 * Drop this into Node C's server setup (require it in server.js).
 * Adds endpoints for:
 *   GET  /conflict          – view current diverged state from A & B
 *   GET  /conflict/admin    – comprehensive admin data with all-node commits
 *   POST /conflict/resolve  – accept A, accept B, or merge
 *   POST /conflict/revert   – revert to the previous commit in history/
 *   POST /conflict/revert-node – revert a specific remote node's last change
 *   POST /conflict/apply-state – apply a specific node's state to Node C
 */

const express = require('express');
const { execSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const router = express.Router();

// ─── Helpers ────────────────────────────────────────────────────────────────

const HISTORY_BASE = path.join(__dirname, 'history');
const HISTORY_DIR = path.join(__dirname, 'history', 'node-C'); // Node C's own git repo

// Node port mapping for HTTP communication
const NODE_PORTS = {
  'node-A': 3000,
  'node-B': 3001,
  'node-C': 3002,
};

/** Run a git command inside a directory and return stdout. */
function gitInDir(dir, cmd) {
  try {
    // Verify it's actually a git repo before running
    if (!fs.existsSync(path.join(dir, '.git'))) {
      return '';
    }
    return execSync(`git -C "${dir}" ${cmd}`, { encoding: 'utf8', timeout: 10000 }).trim();
  } catch (e) {
    console.warn(`gitInDir(${dir}) failed: ${e.message}`);
    return '';
  }
}

/** Run a git command inside Node C's history/ directory. */
function git(cmd) {
  if (!fs.existsSync(path.join(HISTORY_DIR, '.git'))) {
    throw new Error(`No git repo found at ${HISTORY_DIR}. Ensure Node C server has been started.`);
  }
  return execSync(`git -C "${HISTORY_DIR}" ${cmd}`, { encoding: 'utf8', timeout: 10000 }).trim();
}

/** Return the last N commits from a specific repo as [{hash, author, date, message}] */
function getCommitsFromDir(dir, n = 10) {
  try {
    const raw = gitInDir(dir, `log --pretty=format:"%H|||%an|||%ad|||%s" -n ${n} --date=short`);
    if (!raw) return [];
    return raw.split('\n').map(line => {
      const [hash, author, date, message] = line.split('|||');
      return { hash, author, date, message };
    });
  } catch (e) {
    return [];
  }
}

/** Return the last N commits from the main history/ as [{hash, author, date, message}] */
function getCommits(n = 10) {
  const raw = git(`log --pretty=format:"%H|||%an|||%ad|||%s" -n ${n} --date=short`);
  if (!raw) return [];
  return raw.split('\n').map(line => {
    const [hash, author, date, message] = line.split('|||');
    return { hash, author, date, message };
  });
}

/** Read the state snapshot from a specific commit in the main history/. */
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

/** Read state.json from a specific commit in a given repo directory. */
function getStateAtCommitInDir(dir, hash) {
  try {
    const content = gitInDir(dir, `show ${hash}:state.json`);
    return content ? JSON.parse(content) : null;
  } catch (e) {
    return null;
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

/** Fetch state from a remote node via HTTP GET /state */
function fetchNodeState(nodeId, port) {
  const http = require('http');
  return new Promise((resolve, reject) => {
    const req = http.get(`http://localhost:${port}/state`, { timeout: 3000 }, (response) => {
      let data = '';
      response.on('data', chunk => data += chunk);
      response.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          resolve(null);
        }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
  });
}

// ─── In-memory divergence store (populated by multicast sync) ───────────────
// We store the most recently received payloads here so the UI can compare them.
// Also store a history of recent states for each peer.
const divergedStates = {
  nodeA: null,
  nodeB: null,
  receivedAt: { nodeA: null, nodeB: null },
  history: { nodeA: [], nodeB: [] },
};

const MAX_HISTORY = 20;

/**
 * Call this from your multicast/sync handler whenever you receive a
 * state broadcast from another node.
 * e.g.  conflictResolver.recordPeerState('nodeA', incomingState);
 */
function recordPeerState(nodeId, state) {
  // Normalize nodeId: "node-A" → "nodeA", "node-A " → "nodeA" (trim whitespace!)
  const key = nodeId.trim().replace('-', '');
  const normalized = key === 'nodeA' || key === 'nodeB' ? key : null;

  if (normalized) {
    // Only record if state is actually different from the last stored state
    const prevState = divergedStates[normalized];
    const stateChanged = JSON.stringify(prevState) !== JSON.stringify(state);

    divergedStates[normalized] = state;
    divergedStates.receivedAt[normalized] = new Date().toISOString();

    if (stateChanged && state) {
      divergedStates.history[normalized].unshift({
        state: JSON.parse(JSON.stringify(state)),
        receivedAt: new Date().toISOString(),
      });
      // Trim history
      if (divergedStates.history[normalized].length > MAX_HISTORY) {
        divergedStates.history[normalized] = divergedStates.history[normalized].slice(0, MAX_HISTORY);
      }
    }
  }
}

// ─── Routes ─────────────────────────────────────────────────────────────────

/**
 * GET /conflict
 * Returns the current states from A, B, and C's own committed state,
 * plus the last few git commits for reference.
 */
router.get('/', (req, res) => {
  try {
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
  } catch (e) {
    console.error('Conflict endpoint error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

/**
 * GET /conflict/admin
 * Comprehensive admin data:
 * - Live states of all 3 nodes
 * - Git commit history from all node repos
 * - State change history
 */
router.get('/admin', async (req, res) => {
  try {
    // ── Node C's own committed state ──
    let nodeCCommits = [];
    let currentState = {};
    try {
      nodeCCommits = getCommits(15);
      currentState = nodeCCommits.length > 0 ? getStateAtCommit(nodeCCommits[0].hash) : {};
    } catch (e) {
      console.warn('Admin: Could not read Node C git history:', e.message);
    }

    // ── Git commits from Node A and Node B repos ──
    const nodeADir = path.join(HISTORY_BASE, 'node-A');
    const nodeBDir = path.join(HISTORY_BASE, 'node-B');

    const nodeACommits = getCommitsFromDir(nodeADir, 15);
    const nodeBCommits = getCommitsFromDir(nodeBDir, 15);

    // Tag each commit with its source node
    const taggedA = nodeACommits.map(c => ({ ...c, node: 'node-A' }));
    const taggedB = nodeBCommits.map(c => ({ ...c, node: 'node-B' }));
    const taggedC = nodeCCommits.map(c => ({ ...c, node: 'node-C' }));

    // Merge and sort by date (most recent first)
    const allCommits = [...taggedA, ...taggedB, ...taggedC].sort((a, b) => {
      return (b.date || '').localeCompare(a.date || '');
    });

    // ── Build live state ──
    // Priority: in-memory multicast data > HTTP fetch from nodes > file fallback
    let nodeAState = divergedStates.nodeA;
    let nodeBState = divergedStates.nodeB;
    let nodeAReceivedAt = divergedStates.receivedAt.nodeA;
    let nodeBReceivedAt = divergedStates.receivedAt.nodeB;

    // Active fetch: if no multicast data, try HTTP from the nodes directly
    const httpFetches = [];
    if (!nodeAState) {
      httpFetches.push(
        fetchNodeState('node-A', NODE_PORTS['node-A']).then(state => {
          if (state) {
            nodeAState = state;
            nodeAReceivedAt = new Date().toISOString();
            // Also record it so subsequent calls have it cached
            recordPeerState('node-A', state);
          }
        }).catch(() => {})
      );
    }
    if (!nodeBState) {
      httpFetches.push(
        fetchNodeState('node-B', NODE_PORTS['node-B']).then(state => {
          if (state) {
            nodeBState = state;
            nodeBReceivedAt = new Date().toISOString();
            recordPeerState('node-B', state);
          }
        }).catch(() => {})
      );
    }

    // Wait for HTTP fetches (with timeout)
    if (httpFetches.length > 0) {
      await Promise.allSettled(httpFetches);
    }

    // Last fallback: try to read state.json directly from node repos
    if (!nodeAState) {
      try {
        const stateFile = path.join(nodeADir, 'state.json');
        if (fs.existsSync(stateFile)) {
          nodeAState = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        }
      } catch (e) { /* ignore */ }
    }
    if (!nodeBState) {
      try {
        const stateFile = path.join(nodeBDir, 'state.json');
        if (fs.existsSync(stateFile)) {
          nodeBState = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        }
      } catch (e) { /* ignore */ }
    }

    res.json({
      nodeA: {
        state: nodeAState || null,
        receivedAt: nodeAReceivedAt,
        commits: nodeACommits,
        stateHistory: divergedStates.history.nodeA.slice(0, 5),
      },
      nodeB: {
        state: nodeBState || null,
        receivedAt: nodeBReceivedAt,
        commits: nodeBCommits,
        stateHistory: divergedStates.history.nodeB.slice(0, 5),
      },
      nodeC: {
        currentState,
        commits: nodeCCommits,
      },
      allCommits,
      canRevert: nodeCCommits.length > 1,
    });
  } catch (e) {
    console.error('Admin endpoint error:', e.message);
    res.status(500).json({ error: 'Admin data fetch failed: ' + e.message });
  }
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

/**
 * POST /conflict/revert-node
 * Body: { nodeId: "node-A" | "node-B" }
 *
 * Reverts the last change on a remote node by:
 * 1. Looking up the previous state from the node's state history
 * 2. Pushing that previous state back to the node via HTTP /sync
 */
router.post('/revert-node', async (req, res) => {
  const { nodeId } = req.body;

  if (!nodeId || !['node-A', 'node-B'].includes(nodeId)) {
    return res.status(400).json({ error: 'nodeId must be "node-A" or "node-B"' });
  }

  const key = nodeId.replace('-', '');
  const history = divergedStates.history[key];

  if (!history || history.length < 2) {
    return res.status(409).json({
      error: `Not enough state history for ${nodeId} to revert. Need at least 2 state snapshots. Current history length: ${history ? history.length : 0}`,
    });
  }

  // The previous state (index 1 is the one before the most recent)
  const previousState = history[1].state;
  const port = NODE_PORTS[nodeId];

  if (!port) {
    return res.status(500).json({ error: `Unknown node port for ${nodeId}` });
  }

  try {
    // Push the previous state to the remote node via HTTP sync
    const http = require('http');
    const postData = JSON.stringify(previousState);

    const result = await new Promise((resolve, reject) => {
      const options = {
        hostname: 'localhost',
        port: port,
        path: '/sync',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(postData),
        },
        timeout: 5000,
      };

      const req = http.request(options, (response) => {
        let data = '';
        response.on('data', chunk => data += chunk);
        response.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            resolve({ raw: data });
          }
        });
      });

      req.on('error', reject);
      req.on('timeout', () => {
        req.destroy();
        reject(new Error(`Request to ${nodeId} timed out`));
      });

      req.write(postData);
      req.end();
    });

    // Record in Node C's git history
    try {
      const stateFile = path.join(HISTORY_DIR, 'state.json');
      fs.writeFileSync(stateFile, JSON.stringify(previousState, null, 2));
      git('add state.json');
      git(`commit -m "revert: admin reverted ${nodeId} to previous state" --allow-empty`);
    } catch (gitErr) {
      console.warn('Git commit for revert-node failed:', gitErr.message);
    }

    res.json({
      success: true,
      nodeId,
      revertedTo: previousState,
      syncResult: result,
    });
  } catch (err) {
    res.status(500).json({ error: `Failed to revert ${nodeId}: ${err.message}` });
  }
});

/**
 * POST /conflict/apply-state
 * Body: { sourceNode: "node-A" | "node-B", targetNode: "node-C" }
 *
 * Applies a specific node's state to the target node.
 * For now, this always applies to Node C's git history.
 */
router.post('/apply-state', (req, res) => {
  const { sourceNode } = req.body;

  if (!sourceNode || !['node-A', 'node-B'].includes(sourceNode)) {
    return res.status(400).json({ error: 'sourceNode must be "node-A" or "node-B"' });
  }

  const key = sourceNode.replace('-', '');
  const state = divergedStates[key];

  if (!state) {
    return res.status(409).json({ error: `No state received from ${sourceNode} yet` });
  }

  try {
    const stateFile = path.join(HISTORY_DIR, 'state.json');
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
    git('add state.json');
    git(`commit -m "admin: applied ${sourceNode} state to Node C" --allow-empty`);

    res.json({
      success: true,
      sourceNode,
      appliedState: state,
      commit: git('rev-parse --short HEAD'),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Exports ─────────────────────────────────────────────────────────────────

module.exports = { router, recordPeerState };
