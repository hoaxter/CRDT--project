// ─── Config ──────────────────────────────────────────────────────
let BASE = window.location.origin; // defaults to current server

const nodeSelect = document.getElementById('nodeSelect');
const statusBadge = document.getElementById('statusBadge');

// ─── Switch node ─────────────────────────────────────────────────
nodeSelect.addEventListener('change', () => {
    BASE = nodeSelect.value;
    refreshState();
});

// ─── API helpers ─────────────────────────────────────────────────
async function api(method, path, body) {
    try {
        const opts = { method, headers: { 'Content-Type': 'application/json' } };
        if (body) opts.body = JSON.stringify(body);
        const res = await fetch(BASE + path, opts);
        const data = await res.json();
        return data;
    } catch (e) {
        toast('Connection failed: ' + e.message, 'err');
        return null;
    }
}

// ─── Refresh full state ──────────────────────────────────────────
async function refreshState() {
    const data = await api('GET', '/state');
    if (!data) {
        statusBadge.className = 'badge offline';
        statusBadge.textContent = '* Offline';
        return;
    }

    statusBadge.className = 'badge online';
    statusBadge.textContent = '* ' + (data.nodeId || 'Connected');

    // GSet
    const gsetEl = document.getElementById('gsetItems');
    if (data.gset && data.gset.length > 0) {
        gsetEl.innerHTML = data.gset.map(v =>
            `<div class="item"><span class="dot"></span>${escHtml(String(v))}</div>`
        ).join('');
    } else {
        gsetEl.innerHTML = '<em class="muted">Empty</em>';
    }

    // Counter
    const counterP = data.counter?.P || {};
    const counterN = data.counter?.N || {};
    const total = Object.values(counterP).reduce((a, b) => a + b, 0)
                - Object.values(counterN).reduce((a, b) => a + b, 0);
    document.getElementById('counterVal').textContent = total;

    // OR-Map
    const mapEl = document.getElementById('mapItems');
    const mapEntries = Object.entries(data.map || {});
    if (mapEntries.length > 0) {
        mapEl.innerHTML = mapEntries.map(([k, entry]) => {
            const val = typeof entry.value === 'object' ? JSON.stringify(entry.value) : entry.value;
            const ts = entry.timestamp ? `ts:${entry.timestamp}` : '';
            return `<div class="item">
                <span class="key">${escHtml(k)}</span>
                <span class="arrow">-></span>
                <span class="val">${escHtml(String(val))}</span>
                <span class="meta">${ts}</span>
                <button class="del-btn" onclick="delMap('${escAttr(k)}')">x</button>
            </div>`;
        }).join('');
    } else {
        mapEl.innerHTML = '<em class="muted">Empty</em>';
    }

    // Raw state
    document.getElementById('rawState').textContent = JSON.stringify(data, null, 2);
}

// ─── GSet ────────────────────────────────────────────────────────
async function addGSet(e) {
    e.preventDefault();
    const input = document.getElementById('gsetInput');
    const val = input.value.trim();
    if (!val) return;
    const res = await api('POST', '/gset', { value: val });
    if (res?.success) {
        toast('Added "' + val + '" to G-Set', 'ok');
        input.value = '';
        refreshState();
    }
}

// ─── Counter ─────────────────────────────────────────────────────
async function incCounter() {
    const amt = parseInt(document.getElementById('counterAmt').value) || 1;
    const res = await api('POST', '/counter/inc', { amount: amt });
    if (res?.success) {
        toast('Counter +' + amt, 'ok');
        refreshState();
    }
}

async function decCounter() {
    const amt = parseInt(document.getElementById('counterAmt').value) || 1;
    const res = await api('POST', '/counter/dec', { amount: amt });
    if (res?.success) {
        toast('Counter -' + amt, 'ok');
        refreshState();
    }
}

// ─── OR-Map ──────────────────────────────────────────────────────
async function setMap(e) {
    e.preventDefault();
    const key = document.getElementById('mapKey').value.trim();
    const val = document.getElementById('mapVal').value.trim();
    if (!key || !val) return;
    const res = await api('POST', '/map', { key, value: val });
    if (res?.success) {
        toast('Set ' + key + ' -> ' + val, 'ok');
        document.getElementById('mapKey').value = '';
        document.getElementById('mapVal').value = '';
        refreshState();
    }
}

async function delMap(key) {
    const res = await api('DELETE', '/map/' + encodeURIComponent(key));
    if (res?.success) {
        toast('Deleted key: ' + key, 'ok');
        refreshState();
    }
}

// ─── Force Sync ──────────────────────────────────────────────────
async function forceSync() {
    toast('Syncing nodes...', 'ok');
    const nodes = ['http://localhost:3000', 'http://localhost:3001', 'http://localhost:3002'];
    const states = [];

    for (const n of nodes) {
        try {
            const res = await fetch(n + '/state');
            if (res.ok) states.push({ url: n, state: await res.json() });
        } catch (e) { /* skip offline nodes */ }
    }

    for (const src of states) {
        for (const dst of states) {
            if (src.url === dst.url) continue;
            try {
                await fetch(dst.url + '/sync', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(src.state)
                });
            } catch (e) { /* skip */ }
        }
    }

    toast('Sync complete!', 'ok');
    refreshState();
}

// ─── Toast ───────────────────────────────────────────────────────
function toast(msg, type) {
    const el = document.createElement('div');
    el.className = 'toast ' + (type || 'ok');
    el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 3000);
}

// ─── Helpers ─────────────────────────────────────────────────────
function escHtml(s) { return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
function escAttr(s) { return s.replace(/'/g, "\\'").replace(/"/g, '\\"'); }

// ─── Auto refresh every 3s ───────────────────────────────────────
refreshState();
setInterval(refreshState, 3000);
