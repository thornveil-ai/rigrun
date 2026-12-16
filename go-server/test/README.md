# RigRun TRL 5 Integration Test Environment

Docker-based test environment that simulates a restricted Army developer workstation for TRL 5 (Technology Readiness Level 5) relevant environment validation.

## Purpose

TRL 5 requires demonstrating that the system works in a "relevant environment" -- not just on a developer laptop, but under conditions that approximate the target deployment. This test environment provides:

- **Real Ollama integration**: Tests run against an actual Ollama instance with a real model (tinyllama), not mocks
- **Non-root execution**: The `soldier` user has no sudo, no package managers -- matching a locked-down Army workstation
- **Restricted PATH**: Only essential binaries are available, simulating Group Policy restrictions
- **Air-gapped mode (SC-7)**: The `airgap` profile runs tests with `network_mode: "none"`, validating that RigRun functions with zero network access
- **Session/cost directory structure**: Pre-created under `/home/soldier/.rigrun/` to match expected operational layout

## Prerequisites

- Docker Engine 20.10+
- Docker Compose v2+

## Quick Start

Run the full integration test suite with a live Ollama backend:

```bash
docker compose -f test/docker-compose.yml up --build
```

This will:
1. Start an Ollama server
2. Pull the `tinyllama` model (~637MB, cached on subsequent runs)
3. Build the RigRun test image
4. Run integration tests against the live Ollama instance

## Air-Gapped Tests (SC-7 Validation)

Run the air-gapped test variant, which has no network access at all:

```bash
docker compose -f test/docker-compose.yml --profile airgap up --build
```

The `rigrun-airgap-test` service uses `network_mode: "none"` to enforce true network isolation. It runs only tests tagged with `TestIntegration_Offline` or `TestAC4` patterns.

Note: The air-gapped container depends on model-setup completing first. The model is available in the Ollama volume, but the test container itself cannot reach Ollama -- validating that RigRun degrades gracefully when the network is unavailable.

## Environment Variables

| Variable | Description | Default |
|---|---|---|
| `OLLAMA_HOST` | Ollama API endpoint | `http://ollama:11434` |
| `RIGRUN_TEST_INTEGRATION` | Enable integration tests | `1` |
| `RIGRUN_OFFLINE_MODE` | Force offline/air-gapped behavior | `0` |
| `RIGRUN_PARANOID_MODE` | Enable paranoid security checks | `0` |
| `RIGRUN_USER_ID` | Simulated user identity | `test-soldier` |

## Manual Model Setup

If running Ollama outside Docker, use the setup script:

```bash
OLLAMA_HOST=http://127.0.0.1:11434 bash test/scripts/setup_test_model.sh
```

## TRL 5 Mapping

| TRL 5 Requirement | How This Environment Addresses It |
|---|---|
| Relevant environment | Docker container simulates restricted Army workstation |
| Non-root operation | `soldier` user with no elevated privileges |
| Restricted tooling | Minimal PATH, no sudo, no package managers |
| Real LLM backend | Live Ollama with tinyllama model (not mocked) |
| Air-gap capability | `network_mode: "none"` profile validates SC-7 compliance |
| Operational directory layout | Pre-created `.rigrun/sessions`, `.rigrun/logs`, `.rigrun/costs` |

## Troubleshooting

**Ollama health check fails**: The Ollama container may take 10-30 seconds to initialize. The health check retries 30 times at 5-second intervals. If it still fails, check Docker resource limits (Ollama needs at least 2GB RAM).

**Model pull is slow**: The tinyllama model is ~637MB. On first run this may take several minutes. The `ollama-models` volume caches the model for subsequent runs.

**Air-gapped tests fail unexpectedly**: Ensure the tests being run are actually designed for offline mode. Only tests matching `TestIntegration_Offline` or `TestAC4` are executed in the air-gapped profile.
