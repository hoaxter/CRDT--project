// crdt/gset.js
// Grow-Only Set — elements can only be added, never removed.
// Merge = union of both sets. This is conflict-free by definition.

class GSet {
    constructor() {
        this.data = new Set();
    }

    add(value) {
        this.data.add(value);
        // Sets only GROW — you can never remove. This guarantees no conflict.
    }

    merge(other) {
        // Union of both sets — take everything from both
        let otherData;
        if (other.data instanceof Set) {
            otherData = other.data;
        } else if (Array.isArray(other.data)) {
            otherData = new Set(other.data);
        } else if (Array.isArray(other)) {
            otherData = new Set(other);
        } else {
            otherData = new Set();
        }
        for (const item of otherData) {
            this.data.add(item);
        }
        // This is conflict-free: union is commutative and idempotent
    }

    values() {
        return this.data;
    }

    toJSON() {
        return Array.from(this.data);
    }
}

module.exports = GSet;