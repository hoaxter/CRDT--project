#!/bin/bash
# ============================================================
#  CRDT State Replication Script
#  Fetches state from each node, pushes to all other nodes
# ============================================================

NODES=("http://localhost:3000" "http://localhost:3001" "http://localhost:3002")
TMPDIR=$(mktemp -d)

echo "=== CRDT Replication Script ==="
echo ""

# Step 1: Fetch state from all reachable nodes
for i in "${!NODES[@]}"; do
    NODE="${NODES[$i]}"
    echo "Fetching state from $NODE ..."
    if curl -s -o "$TMPDIR/state_$i.json" "$NODE/state" 2>/dev/null; then
        echo "  OK: saved state_$i.json"
    else
        echo "  FAILED: $NODE unreachable"
        rm -f "$TMPDIR/state_$i.json"
    fi
done

echo ""

# Step 2: Push each node's state to all other nodes
for i in "${!NODES[@]}"; do
    SRC="${NODES[$i]}"
    if [ -f "$TMPDIR/state_$i.json" ]; then
        for j in "${!NODES[@]}"; do
            DST="${NODES[$j]}"
            if [ "$SRC" != "$DST" ]; then
                echo "Syncing state from $SRC → $DST ..."
                curl -s -X POST "$DST/sync" \
                    -H "Content-Type: application/json" \
                    -d @"$TMPDIR/state_$i.json" > /dev/null 2>&1 && \
                    echo "  OK" || echo "  FAILED"
            fi
        done
    fi
done

echo ""
echo "=== Final State ==="

for NODE in "${NODES[@]}"; do
    echo ""
    echo "$NODE:"
    curl -s "$NODE/state" 2>/dev/null | python3 -m json.tool 2>/dev/null || echo "  unreachable"
done

# Cleanup
rm -rf "$TMPDIR"

echo ""
echo "=== Replication Complete ==="
