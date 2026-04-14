const GSet = require('./crdt/gset');
const PNCounter = require('./crdt/counter');
const ORMap = require('./crdt/ormap');
const { StateModel, isMongoConnected } = require('./db-mongo');
const GitHistory = require('./git-history');

class DB {
    constructor(nodeId) {
        this.nodeId = nodeId;
        this.gset = new GSet();
        this.counter = new PNCounter(nodeId);
        this.map = new ORMap(nodeId);
        this.gitHistory = null;
    }

    async init() {
        // Load state from MongoDB (only if connected)
        if (isMongoConnected()) {
            try {
                let record = await StateModel.findOne({ nodeId: this.nodeId });
                if (record && record.state) {
                    console.log(`Loading state for node ${this.nodeId} from DB...`);
                    // Hydrate CRDTs from stored state
                    if (record.state.gset) {
                        this.gset.merge(record.state.gset); // GSet.merge handles Array input
                    }
                    if (record.state.counter) {
                        this.counter.merge(record.state.counter); // Handles {P,N} format
                    }
                    if (record.state.map) {
                        this.map.merge(record.state.map); // ORMap.merge handles plain object
                    }
                } else {
                    console.log(`No existing state for node ${this.nodeId}, starting fresh.`);
                }
            } catch (e) {
                console.warn('DB Init - could not load from MongoDB:', e.message);
                console.log('Starting with empty state.');
            }
        } else {
            console.log(`MongoDB not available. Starting node ${this.nodeId} with empty state.`);
        }

        // Initialize Git history tracking
        try {
            this.gitHistory = new GitHistory(this.nodeId);
            await this.gitHistory.init();
        } catch (e) {
            console.warn('Git history init failed:', e.message);
        }
    }

    async save(remoteNodeId = null) {
        const state = this.getState();

        // Save to MongoDB (only if connected)
        if (isMongoConnected()) {
            try {
                await StateModel.findOneAndUpdate(
                    { nodeId: this.nodeId },
                    { state: state, lastUpdated: new Date() },
                    { upsert: true, new: true }
                );
            } catch (e) {
                console.warn('MongoDB save failed:', e.message);
            }
        }

        // Save to Git
        try {
            if (this.gitHistory) {
                if (remoteNodeId) {
                    await this.gitHistory.recordMerge(remoteNodeId, state);
                } else {
                    await this.gitHistory.commitState(state, `Update from ${this.nodeId} at ${new Date().toISOString()}`);
                }
            }
        } catch (e) {
            console.warn('Git save failed:', e.message);
        }
    }

    // Merge incoming state from another replica
    async merge(remoteState) {
        if (remoteState.gset) {
            this.gset.merge(remoteState.gset);
        }
        if (remoteState.counter) {
            this.counter.merge(remoteState.counter);
        }
        if (remoteState.map) {
            this.map.merge(remoteState.map);
        }

        // Save with merge info
        await this.save(remoteState.nodeId);
    }

    // Get the full state of the DB to send to other replicas
    getState() {
        return {
            nodeId: this.nodeId,
            gset: this.gset.toJSON(),         // Array
            counter: this.counter.toJSON(),    // { P: {...}, N: {...} }
            map: this.map.toJSON()             // { key: { value, tag, timestamp, nodeId } }
        };
    }
}

module.exports = DB;
