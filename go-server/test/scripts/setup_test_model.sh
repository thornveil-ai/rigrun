#!/bin/bash
# Setup script for RigRun integration test models
# Pulls the smallest possible model for fast CI testing

set -euo pipefail

OLLAMA_HOST="${OLLAMA_HOST:-http://127.0.0.1:11434}"

echo "=== RigRun Test Model Setup ==="
echo "Ollama host: $OLLAMA_HOST"

# Wait for Ollama to be ready
echo "Waiting for Ollama..."
for i in $(seq 1 60); do
    if curl -sf "$OLLAMA_HOST/api/tags" > /dev/null 2>&1; then
        echo "Ollama is ready"
        break
    fi
    if [ "$i" -eq 60 ]; then
        echo "ERROR: Ollama did not start within 60 seconds"
        exit 1
    fi
    sleep 1
done

# Pull smallest model for integration tests
echo "Pulling tinyllama (smallest available model)..."
curl -sf -X POST "$OLLAMA_HOST/api/pull" \
    -H "Content-Type: application/json" \
    -d '{"name":"tinyllama"}' | while read -r line; do
    status=$(echo "$line" | grep -o '"status":"[^"]*"' | head -1)
    if [ -n "$status" ]; then
        echo "  $status"
    fi
done

# Verify model is available
echo ""
echo "Verifying model availability..."
models=$(curl -sf "$OLLAMA_HOST/api/tags")
if echo "$models" | grep -q "tinyllama"; then
    echo "SUCCESS: tinyllama is available"
else
    echo "ERROR: tinyllama not found in model list"
    echo "Available models: $models"
    exit 1
fi

echo ""
echo "=== Test model setup complete ==="
