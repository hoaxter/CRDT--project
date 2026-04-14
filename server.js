require("dotenv").config();
const express = require("express");
const cors = require("cors");
const DB = require("./db");
const { connectDB } = require("./db-mongo");
const { socket, GROUP, PORT: MULTICAST_PORT } = require("./multicast");

const path = require("path");

const app = express();
app.use(express.json());
app.use(cors());
app.use(express.static(path.join(__dirname, "public")));

// ─── Conflict Resolver ───────────────────────────────────────────────────
const { router: conflictRouter, recordPeerState } = require("./conflict-resolver");
app.use("/conflict", conflictRouter);

// ─── Admin Panel Route ───────────────────────────────────────────────────
app.get("/admin", (req, res) => {
    res.sendFile(path.join(__dirname, "public", "admin.html"));
});

// ❌ REMOVED broken top-level call
// recordPeerState('nodeA', incomingState);

// Configuration
const APP_PORT = process.env.PORT || 3000;
const ID = process.env.NODE_ID || `node-${APP_PORT}`;

// Create DB instance
const db = new DB(ID);

// ─── Broadcast CRDT state via UDP multicast ──────────────────────────────
function broadcast() {
    const state = db.getState();
    const data = JSON.stringify(state);

    socket.send(data, 0, data.length, MULTICAST_PORT, GROUP, (err) => {
        if (err) console.error("Broadcast failed:", err.message);
    });
}

// ─── Receive multicast messages from other nodes ─────────────────────────
socket.on("message", async (msg, rinfo) => {
    try {
        const remoteState = JSON.parse(msg.toString());

        // Ignore our own broadcasts
        if (remoteState.nodeId === ID) return;

        console.log(`[Multicast] Received state from ${remoteState.nodeId}`);

        // ✅ FIX: Record peer state dynamically
        recordPeerState(remoteState.nodeId, remoteState);

        await db.merge(remoteState);
    } catch (e) {
        console.error("Message parse error:", e.message);
    }
});

// ─── GSet Routes ─────────────────────────────────────────────────────────
app.post("/gset", async (req, res) => {
    db.gset.add(req.body.value);
    broadcast();
    await db.save();
    res.json({ success: true, values: db.gset.toJSON() });
});

app.post("/add/:value", async (req, res) => {
    db.gset.add(req.params.value);
    broadcast();
    await db.save();
    res.json({ success: true, message: "Added to GSet" });
});

app.get("/gset", (req, res) => {
    res.json({ values: Array.from(db.gset.values()) });
});

// ─── Counter Routes ──────────────────────────────────────────────────────
app.post("/counter/inc", async (req, res) => {
    const amount = req.body.amount || 1;
    db.counter.inc(amount);
    broadcast();
    await db.save();
    res.json({ success: true, value: db.counter.value() });
});

app.post("/counter/dec", async (req, res) => {
    const amount = req.body.amount || 1;
    db.counter.dec(amount);
    broadcast();
    await db.save();
    res.json({ success: true, value: db.counter.value() });
});

app.post("/inc", async (req, res) => {
    db.counter.inc();
    broadcast();
    await db.save();
    res.json({ success: true, message: "Counter incremented" });
});

app.get("/counter", (req, res) => {
    res.json({ value: db.counter.value() });
});

// ─── ORMap Routes ────────────────────────────────────────────────────────
app.post("/map", async (req, res) => {
    db.map.set(req.body.key, req.body.value);
    broadcast();
    await db.save();
    res.json({ success: true, map: db.map.toJSON() });
});

app.post("/map/:key/:value", async (req, res) => {
    db.map.set(req.params.key, req.params.value);
    broadcast();
    await db.save();
    res.json({ success: true, message: "Map updated" });
});

app.delete("/map/:key", async (req, res) => {
    db.map.delete(req.params.key);
    broadcast();
    await db.save();
    res.json({ success: true, message: `Deleted key: ${req.params.key}` });
});

app.get("/map", (req, res) => {
    res.json({ map: db.map.toJSON() });
});

// ─── Full State ──────────────────────────────────────────────────────────
app.get("/state", (req, res) => {
    res.json(db.getState());
});

// ─── Sync Endpoint ───────────────────────────────────────────────────────
app.post("/sync", async (req, res) => {
    try {
        const remoteState = req.body;

        if (!remoteState || !remoteState.nodeId) {
            return res.status(400).json({ error: "Invalid state: missing nodeId" });
        }

        if (remoteState.nodeId === ID) {
            return res.json({ message: "Skipped self-sync", state: db.getState() });
        }

        console.log(`[HTTP Sync] Merging state from ${remoteState.nodeId}`);

        // ✅ FIX: Record peer state here too
        recordPeerState(remoteState.nodeId, remoteState);

        await db.merge(remoteState);
        broadcast();

        res.json({ success: true, state: db.getState() });
    } catch (e) {
        console.error("Sync error:", e.message);
        res.status(500).json({ error: e.message });
    }
});

// ─── Startup ─────────────────────────────────────────────────────────────
async function start() {
    await connectDB();
    await db.init();

    // Auto-broadcast every 5 sec
    setInterval(broadcast, 5000);

    app.listen(APP_PORT, () => {
        console.log(`\n══════════════════════════════════════════`);
        console.log(`  CRDT Replica [${ID}] running on port ${APP_PORT}`);
        console.log(`  Multicast: ${GROUP}:${MULTICAST_PORT}`);
        console.log(`══════════════════════════════════════════\n`);
    });
}

start().catch((err) => {
    console.error("Failed to start server:", err);
    process.exit(1);
});