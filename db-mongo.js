const mongoose = require('mongoose');

const stateSchema = new mongoose.Schema({
    nodeId: { type: String, required: true, unique: true },
    state: { type: Object, default: {} },
    lastUpdated: { type: Date, default: Date.now }
});

const StateModel = mongoose.model('CRDTState', stateSchema);

let mongoConnected = false;

async function connectDB(uri) {
    const mongoUri = uri || process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/crdt-store';
    try {
        await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 3000 });
        mongoConnected = true;
        console.log('Connected to MongoDB at', mongoUri);
    } catch (err) {
        mongoConnected = false;
        console.error('MongoDB connection error:', err.message);
        console.warn('Continuing without MongoDB persistence...');
    }
}

function isMongoConnected() {
    return mongoConnected;
}

module.exports = { StateModel, connectDB, isMongoConnected };
