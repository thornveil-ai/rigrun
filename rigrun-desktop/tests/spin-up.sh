#!/usr/bin/env bash
# Bring up ONE plain RigRun dev server for hands-on use, verify it serves root,
# smoke it with Playwright, and write a clear RESULT line to /tmp/spin-result.txt.
# Leaves the server running for the user.
set +e
cd /d/projects/rigrun/rigrun-desktop || { echo "RESULT: FAIL cd" > /tmp/spin-result.txt; exit 1; }
PORT=3472
R=/tmp/spin-result.txt
: > "$R"

echo ">>> killing stale servers" >> "$R"
for p in 3456 3460 3461 3462 3463 3464 3465 3470 3471 3472; do
  for attempt in 1 2; do
    pid=$(powershell -NoProfile -Command "(Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue).OwningProcess" 2>/dev/null | tr -d '\r' | head -1)
    [ -z "$pid" ] && break
    powershell -NoProfile -Command "Stop-Process -Id $pid -Force -ErrorAction SilentlyContinue" 2>/dev/null
    sleep 1
  done
done
sleep 2
rm -f .next/dev/lock 2>/dev/null
echo ">>> lock: $(test -f .next/dev/lock && echo present || echo absent)" >> "$R"

echo ">>> starting plain server on :$PORT" >> "$R"
nohup npx next dev -p $PORT --webpack > /tmp/rigrun-$PORT.log 2>&1 &
SRV=$!
echo ">>> server pid=$SRV" >> "$R"

# Wait for a real 200 on root.
ready=0
for i in $(seq 1 120); do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 4 "http://localhost:$PORT/" 2>/dev/null)
  if [ "$code" = "200" ]; then ready=1; echo ">>> root 200 after ${i} probes" >> "$R"; break; fi
  if grep -q "EADDRINUSE" /tmp/rigrun-$PORT.log 2>/dev/null; then echo ">>> EADDRINUSE on :$PORT" >> "$R"; break; fi
  sleep 2
done

if [ "$ready" != "1" ]; then
  echo "RESULT: FAIL server not serving root on :$PORT (last code=$code)" >> "$R"
  echo "--- log tail ---" >> "$R"; tail -8 /tmp/rigrun-$PORT.log >> "$R" 2>/dev/null
  exit 1
fi

echo ">>> backends sim=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://localhost:8799/mesh/convergence 2>/dev/null) node=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://localhost:8092/mesh/convergence 2>/dev/null)" >> "$R"

echo ">>> Playwright smoke" >> "$R"
SHOWCASE_URL=http://localhost:$PORT node tests/mycelium-showcase.mjs >> "$R" 2>&1
echo ">>> PW_EXIT=$?" >> "$R"
echo "RESULT: SERVER_UP url=http://localhost:$PORT  pid=$SRV" >> "$R"
