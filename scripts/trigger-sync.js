// scripts/trigger-sync.js
// Fetches state from each running node and pushes it to all other nodes via POST /sync
const axios = require('axios');

const nodes = [
    'http://localhost:3000',
    'http://localhost:3001',
    'http://localhost:3002'
];

async function triggerSync() {
    console.log('=== CRDT Sync Trigger ===\n');

    // Step 1: Collect state from all reachable nodes
    const states = [];
    for (const node of nodes) {
        try {
            const res = await axios.get(`${node}/state`, { timeout: 2000 });
            states.push({ url: node, state: res.data });
            console.log(`✓ Fetched state from ${node} (nodeId: ${res.data.nodeId})`);
        } catch (e) {
            console.log(`✗ Could not reach ${node}`);
        }
    }

    if (states.length < 2) {
        console.log('\nNeed at least 2 nodes running to sync. Exiting.');
        return;
    }

    // Step 2: Push each node's state to all OTHER nodes
    console.log(`\nSyncing ${states.length} nodes...\n`);

    for (const source of states) {
        for (const target of states) {
            if (source.url === target.url) continue; // Don't self-sync

            try {
                const res = await axios.post(`${target.url}/sync`, source.state, {
                    headers: { 'Content-Type': 'application/json' },
                    timeout: 3000
                });
                console.log(`  ${source.state.nodeId} → ${target.state.nodeId}: ✓ synced`);
            } catch (e) {
                console.log(`  ${source.state.nodeId} → ${target.state.nodeId}: ✗ failed (${e.message})`);
            }
        }
    }

    // Step 3: Show final state of all nodes
    console.log('\n=== Final State ===\n');
    for (const node of nodes) {
        try {
            const res = await axios.get(`${node}/state`, { timeout: 2000 });
            console.log(`${node} (${res.data.nodeId}):`);
            console.log(`  GSet:    [${res.data.gset.join(', ')}]`);
            console.log(`  Counter: ${Object.values(res.data.counter.P || {}).reduce((a, b) => a + b, 0) - Object.values(res.data.counter.N || {}).reduce((a, b) => a + b, 0)}`);
            console.log(`  Map:     ${JSON.stringify(Object.keys(res.data.map || {}))}`);
            console.log('');
        } catch (e) {
            console.log(`${node}: unreachable\n`);
        }
    }

    console.log('=== Sync Complete ===');
}

triggerSync();