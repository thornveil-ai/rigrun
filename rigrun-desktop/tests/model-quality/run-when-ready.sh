#!/bin/bash
# Wait for gemma4:26b to finish downloading, then run test suite
echo "Waiting for gemma4:26b download to complete..."
while true; do
  if ollama list 2>/dev/null | grep -q "gemma4:26b"; then
    echo "Model ready! Starting test suite..."
    break
  fi
  sleep 30
  echo "  Still downloading... $(date +%H:%M:%S)"
done

cd /c/rigrun/rigrun-desktop
MODEL_FILTER="gemma4:26b" npx tsx tests/model-quality/model-test-runner.ts 2>&1
