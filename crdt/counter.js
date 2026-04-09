// crdt/counter.js
// PN-Counter: each node tracks its own increments (P) and decrements (N).
// Merge = take MAX for each node's P and N entries.
// Value = sum(P) - sum(N).

class PNCounter {
    constructor(nodeId) {
        this.nodeId = nodeId;
        // Each node tracks its OWN increments and decrements separately
        this.state = {
            P: { [nodeId]: 0 }, // Positive (increments)
            N: { [nodeId]: 0 }  // Negative (decrements)
        };
    }

    inc(amount = 1) {
        this.state.P[this.nodeId] = (this.state.P[this.nodeId] || 0) + amount;
    }

    dec(amount = 1) {
        this.state.N[this.nodeId] = (this.state.N[this.nodeId] || 0) + amount;
    }

    value() {
        // Total = sum of all increments - sum of all decrements
        const P = Object.values(this.state.P).reduce((a, b) => a + b, 0);
        const N = Object.values(this.state.N).reduce((a, b) => a + b, 0);
        return P - N;
    }

    merge(other) {
        // Accept both { state: { P, N } } and { P, N } formats
        const otherState = other.state || other;
        // For each node, take the MAX value (not sum — max ensures idempotency)
        for (const [nodeId, val] of Object.entries(otherState.P || {})) {
            this.state.P[nodeId] = Math.max(this.state.P[nodeId] || 0, val);
        }
        for (const [nodeId, val] of Object.entries(otherState.N || {})) {
            this.state.N[nodeId] = Math.max(this.state.N[nodeId] || 0, val);
        }
    }

    toJSON() {
        return this.state;
    }
}

module.exports = PNCounter;