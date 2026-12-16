#!/usr/bin/env bash
# Clean Mycelium showcase E2E: kill ALL stale dev servers, wipe the .next cache
# (forces a fresh compile of the CURRENT UnifiedMyceliumPanel code), start one
# server, wait for compile, run the self-seeding Playwright walkthrough.
set +e
cd /d/projects/rigrun/rigrun-desktop || exit 1
PORT=3464

echo ">>> killing all stale dev servers"
for p in 3456 3460 3461 3462 3463 3464; do
  pid=$(powershell -NoProfile -Command "(Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue).OwningProcess" 2>/dev/null | tr -d '\r' | head -1)
  [ -n "$pid" ] && powershell -NoProfile -Command "Stop-Process -Id $pid -Force -ErrorAction SilentlyContinue" 2>/dev/null && echo "  killed :$p pid=$pid"
done
sleep 3

echo ">>> wiping .next (fresh compile of current code)"
rm -rf .next 2>/dev/null
echo "  .next exists=$(test -d .next && echo yes || echo no)"

echo ">>> sim:  $(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://localhost:8799/mesh/convergence 2>/dev/null)"
echo ">>> node: $(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://localhost:8092/mesh/convergence 2>/dev/null)"

echo ">>> starting fresh server on :$PORT"
nohup npx next dev -p $PORT --webpack > /tmp/dev$PORT.log 2>&1 &
echo "  pid=$!"
for i in $(seq 1 120); do
  curl -s -o /dev/null --max-time 4 http://localhost:$PORT 2>/dev/null
  grep -q "GET / 200" /tmp/dev$PORT.log 2>/dev/null && { echo ">>> ready after ${i} probes"; break; }
  sleep 2
done
tail -3 /tmp/dev$PORT.log

echo ">>> Playwright walkthrough"
SHOWCASE_URL=http://localhost:$PORT node tests/mycelium-showcase.mjs 2>&1
echo ">>> PW_EXIT=$?"
