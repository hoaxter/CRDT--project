// crdt/ormap.js
// Observed-Remove Map with Lamport Timestamp ordering

class ORMap {
    constructor(nodeId) {
        this.nodeId = nodeId;
        // Lamport clock — incremented on every local operation
        this.clock = 0;
        // map: { key → { value, tag, timestamp (Lamport), nodeId } }
        this.map = {};
    }

    // Advance the Lamport clock
    tick() {
        this.clock += 1;
        return this.clock;
    }

    // Update clock when receiving a remote timestamp
    receive(remoteTimestamp) {
        this.clock = Math.max(this.clock, remoteTimestamp) + 1;
    }

    set(key, value) {
        const ts = this.tick();
        this.map[key] = {
            value: value,
            tag: `${this.nodeId}-${ts}`,       // Unique tag per write
            timestamp: ts,                      // Lamport timestamp
            nodeId: this.nodeId                 // For tiebreaking
        };
    }

    get(key) {
        return this.map[key] ? this.map[key].value : undefined;
    }

    delete(key) {
        // Tombstone with a new Lamport timestamp so the delete propagates
        const ts = this.tick();
        this.map[key] = {
            value: null,
            tag: `${this.nodeId}-${ts}`,
            timestamp: ts,
            nodeId: this.nodeId,
            deleted: true
        };
    }

    merge(other) {
        // For each key in the remote map, compare Lamport timestamps
        for (const [key, remoteEntry] of Object.entries(other)) {
            const localEntry = this.map[key];

            // Update our Lamport clock from the remote timestamp
            if (remoteEntry.timestamp) {
                this.receive(remoteEntry.timestamp);
            }

            if (!localEntry) {
                // We don't have this key — accept remote
                this.map[key] = remoteEntry;
            } else if (remoteEntry.timestamp > localEntry.timestamp) {
                // Remote is newer — accept remote
                this.map[key] = remoteEntry;
            } else if (remoteEntry.timestamp === localEntry.timestamp) {
                // Tiebreaker: compare nodeId lexicographically (higher nodeId wins)
                const remoteNode = remoteEntry.nodeId || '';
                const localNode = localEntry.nodeId || '';
                if (remoteNode > localNode) {
                    this.map[key] = remoteEntry;
                }
                // else: local wins (or equal, keep local)
            }
            // else: local is newer — keep local
        }
    }

    toJSON() {
        return this.map;
    }
}

module.exports = ORMap;