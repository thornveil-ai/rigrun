# RigRun Go Server Runbook

Operational procedures for the RigRun API server (`go-server/`).

## Starting the Server

```bash
# Default (port 8787, auth enabled)
./rigrun-server

# Custom port
./rigrun-server -port 9090
```

### `-no-auth` is not an operating mode

This runbook used to list `./rigrun-server -no-auth` under "Development
mode", beside the two supported invocations, which read as a third one.
It is not ([[P3-174]]). The flag disables authentication entirely, and the
server refuses to bind to anything but loopback when the resolved auth mode
is off -- a refusal that keys on the OUTCOME rather than on the flag,
precisely because an operator can reach the unauthenticated path without
typing it (`cmd/serve/main.go:1252`).

`.github/scripts/check-no-auth-launchers.mjs` exists to keep it out of every
launcher this product ships, and now runs on every pull request as well as
at release. A runbook is not a launcher, so that gate deliberately does not
read this file -- which is exactly how the retired posture survived here in
prose after it had been removed from the code that starts the server. If you
need an unauthenticated server for development, it is loopback-only and it
is a debugging act, not a deployment.

### Required Environment Variables

| Variable | Purpose |
|---|---|
| `RIGRUN_DEMO_USER` | Seed admin username |
| `RIGRUN_DEMO_PASS` | Seed admin password |
| `RIGRUN_AUDIT_HMAC_KEY` | HMAC key for audit log chain (AU-9) |

### Optional Environment Variables

| Variable | Purpose |
|---|---|
| `RIGRUN_MODEL_BACKEND` | Backend type (default: ollama) |
| `RIGRUN_DATA_DIR` | Data directory (default: `~/.rigrun`). Moves the chat store, the auth stores **and the master key** (`$RIGRUN_DATA_DIR/master.key`) together -- see "Master key" below. It does NOT move the audit log. |
| `RIGRUN_CLASSIFIER_URL` | Dedicated classifier backend URL |
| `RIGRUN_VISION_URL` | Vision model backend URL |
| `RIGRUN_VISION_MODEL` | Vision model name (default: gemma4:e4b) |
| `RIGRUN_SGLANG_URL` | SGLang backend URL (MTP speculative decoding) |
| `RIGRUN_SGLANG_MODEL` | SGLang model name (default: gemma4:31b) |
| `RIGRUN_COMFYUI_URL` | ComfyUI image generation URL |
| `RIGRUN_SDWEBUI_URL` | Stable Diffusion WebUI URL |
| `RIGRUN_FIPS_MODE` | Set to `true` for FIPS runtime verification |
| `OPENROUTER_API_KEY` | OpenRouter cloud routing API key |
| `RIGRUN_CODEBASE_ROOT` | Repository indexed by `@codebase` (default: working directory) |
| `RIGRUN_CODEBASE_DB` | Index database file (default: `~/.rigrun/codebase/<repo>-<hash>.db`) |
| `RIGRUN_CODEBASE_REFRESH` | Staleness window before a read re-indexes, e.g. `5m`; `0` disables (default: `15m`) |
| `RIGRUN_CODEBASE_TIMEOUT` | Time budget for one indexing pass (default: `2m`) |
| `RIGRUN_CODEBASE_MAX_FILE_SIZE` | Per-file size cap in bytes (default: 10485760) |
| `RIGRUN_CACHE_SEMANTIC` | `off` disables semantic response caching (default: on) |
| `RIGRUN_CACHE_EMBED_PROVIDER` | `ollama` (default) or `hash` (lexical n-grams, not semantic) |
| `RIGRUN_CACHE_EMBED_URL` | Embedding host for the cache (default: `RIGRUN_EMBED_URL`, else `http://127.0.0.1:11434`) |
| `RIGRUN_CACHE_EMBED_MODEL` | Embedding model for the cache (default: `RIGRUN_EMBED_MODEL`, else `nomic-embed-text`) |
| `RIGRUN_CACHE_SEMANTIC_THRESHOLD` | Cosine similarity required for a semantic cache hit, 0-1 (default: 0.92) |
| `RIGRUN_CACHE_SEMANTIC_MAX` | Maximum semantic cache entries (default: 500) |
| `RIGRUN_CONV_INDEX` | `off` disables background conversation indexing (default: on) |
| `RIGRUN_CONV_INDEX_INTERVAL` | Refresh interval for the conversation index (default: `15m`) |
| `RIGRUN_CONV_INDEX_DELAY` | Delay before the first indexing pass (default: `10s`) |
| `RIGRUN_CONV_INDEX_BATCH` | Conversations re-embedded per pass (default: 250) |
| `RIGRUN_CONV_INDEX_CHUNK_CHARS` | Target characters per embedded chunk (default: 1200) |
| `RIGRUN_CODEBASE_WATCH` | `true` to watch the tree and update the index incrementally (default: off) |

## Codebase Index

`@codebase` in a chat message, the `/index` and `/codesearch` commands, and the
`/v1/codebase/*` endpoints all read one index per repository. Nothing has to be
set up: the first `@codebase` mention indexes the working directory and later
mentions reuse that index, re-indexing when it is more than 15 minutes old.

| Endpoint | Purpose |
|---|---|
| `GET /v1/codebase/status` | What the index holds now; does not build it |
| `POST /v1/codebase/index` | Force a full re-index |
| `GET /v1/codebase/search?q=<symbol>` | Symbol search; indexes first if needed |

All three take an optional `?root=<path>` to act on a repository other than
`RIGRUN_CODEBASE_ROOT`.

Indexing this repository (865 files, 17,396 Go/JS/TS/Python symbols) takes
about 0.9 s and produces a 5.8 MB database; the whole `C:\rigrun` tree (2,999
files, 25,147 symbols) takes about 1.8 s. Searches are sub-millisecond.

If indexing is impossible or finds no parseable source, `@codebase` returns an
error and no content, and the endpoints return 4xx/5xx naming the root that was
tried. It never substitutes a directory listing: an ungrounded answer that
looks grounded cannot be detected downstream.

## Stopping the Server

The server handles `SIGINT` and `SIGTERM` for graceful shutdown with a 15-second timeout.

```bash
# Graceful stop
kill -TERM <pid>

# Or press Ctrl+C if running in foreground
```

## Health Checks

```bash
# Basic liveness check
curl -s http://localhost:8787/health

# Check available models
curl -s http://localhost:8787/api/v1/models
```

## Reading Logs

Application logs go to stderr via Go's standard `log` package.

```bash
# If running via systemd
journalctl -u rigrun-server -f

# If running in a container
docker logs -f rigrun-server
```

The audit log is written to `~/.rigrun/audit.log` (`DefaultAuditPath`; it does NOT follow `RIGRUN_DATA_DIR` -- the master key DOES, see below) with built-in file rotation. HMAC chain protection covers records written on or after 2026-08-23; earlier records carry no integrity marker -- run `rigrun audit verify-integrity` for the current proportion. Application logs (stdout/stderr) do **not** have built-in rotation -- use `logrotate`, `journald`, or your container runtime's log driver.

## Master key (SC-28)

The key that seals the chat history lives at **`$RIGRUN_DATA_DIR/master.key`** --
`~/.rigrun/master.key` on a default install, which is where it has always been.
It sits beside the store it seals rather than in the home directory, so a
redirected profile (a container with `RIGRUN_DATA_DIR=/data`, a second profile on
one machine) keeps its key and its conversations together and can actually read
them back. Two profiles no longer share one key by accident.

Two behaviours worth knowing before an incident rather than during one:

- **RigRun never regenerates a master key.** If a key exists and cannot be
  loaded -- a profile copied from another machine, changed platform credentials
  -- the server refuses to save conversations and says so. It does not mint a
  replacement, because the existing key is the only thing that can decrypt what
  is already on disk. Repair or restore the key store; do not delete it.
  `rigrun encrypt rotate` is the deliberate way to replace a key, and it
  re-encrypts the data first.
- **An upgrade that moves the key is a refusal, not a guess.** If the data
  directory holds encrypted conversations but the key is still at the old
  `~/.rigrun/master.key`, startup fails with a message naming both paths and the
  `mv` that fixes it.

## Container deployments: what has to be durable (P3-187)

`docker-compose.production.yml` mounts ONE volume, `rigrun-data`, at `/data`,
and three separate things have to land inside it or a container recreate is a
data-loss event.

- **`RIGRUN_DATA_DIR=/data`** puts the chat store, the auth stores and the
  master key on the volume.
- **`HOME=/data`** puts the audit log there. The audit log is deliberately
  pinned to `$HOME/.rigrun/audit.log` and does not follow `RIGRUN_DATA_DIR`
  (see above), so without this it resolves inside the image layer -- which is
  wiped on every recreate and, because the service runs `read_only: true`,
  cannot even be created. The server FATALs at startup rather than running
  without a tamper-evident chain, which is correct behaviour and made the
  profile undeployable until `HOME` was set. Everything else under
  `internal/security` that resolves its own path off `HOME` (lockout state,
  MFA enrolment, incident records, integrity baselines) becomes durable with
  it.
- **`/data` must be writable by UID 65532.** `VOLUME ["/data"]` alone does not
  arrange that: Docker seeds a new named volume from whatever the image has at
  the mount point, and with nothing there the volume is created `root:root`.
  `Dockerfile.production` therefore ships an empty `/data` owned by
  `65532:65532`. There is no shell in the distroless runtime to fix this at
  start-up, and `cap_drop: ALL` plus `no-new-privileges` correctly rule out an
  entrypoint that would try.

**`envutil.DataDir()` now runs on the keystore path**, so the profile guard
applies to it. That is consistent with the chat store, which already went
through it, but it IS a behaviour change for a development-built binary opened
against a production profile: such a run is refused unless
`RIGRUN_ALLOW_DEV_AUDIT_WRITE=1` is set. That is the same opt-in the audit
write-guard uses, and it is deliberate -- see `internal/envutil/profileguard.go`.

**A seeded admin keeps its identity.** `RIGRUN_DEMO_USER` seeds an account into
a user store that lives in memory and is rebuilt on every boot. Its id is now
derived from the username (`auth.SeededUserID`) rather than minted fresh, so it
is the same account after a restart. It was not, and because conversations are
keyed to their owner by user id, every container recreate left the whole
history on the volume -- intact, decrypting, and belonging to nobody.
**Changing `RIGRUN_DEMO_USER` on a running deployment changes the account**, and
the conversations owned by the old username will not appear under the new one.

## Kill Switch Recovery (IR-4)

If the server shuts down due to kill switch activation:

1. Check the audit log for the triggering incident:
   ```bash
   cat ~/.rigrun/audit/*.log | grep "KILL_SWITCH"
   ```
2. Investigate and resolve the security incident.
3. Clear the kill switch state:
   ```bash
   rm ~/.rigrun/incidents/kill-switch.json
   ```
4. Restart the server normally.

## Updating Models

```bash
# Pull a new model via Ollama
ollama pull gemma4:31b

# The server auto-detects available models on startup.
# Restart the server to pick up newly pulled models.
```

For dedicated backends (classifier, vision, SGLang), update the model on the respective llama-server or SGLang instance and restart both the backend and the RigRun server.

## Backup and Restore

### Data Directory Layout

```
~/.rigrun/
  audit/           # Audit logs (HMAC-protected)
  auth/            # User store (users.json), API keys (apikeys.json)
                   # plus apikey_store.key, the integrity key for apikeys.json --
                   # back the two up together or the store fails its check
  files/           # Uploaded file storage
  file_metadata/   # File metadata DB
  sessions.json    # Active sessions
  project_docs/    # Project document store
```

### Backup

```bash
# Stop the server first for a consistent snapshot
kill -TERM <pid>

# Archive the data directory
tar czf rigrun-backup-$(date +%Y%m%d).tar.gz ~/.rigrun/

# Restart the server
./rigrun-server
```

### Restore

```bash
kill -TERM <pid>
rm -rf ~/.rigrun
tar xzf rigrun-backup-YYYYMMDD.tar.gz -C ~/
./rigrun-server
```

## API Keys

API keys are the credential for anything that cannot hold a login session:
scripts, CI, the OpenAI-compatible endpoints, and other tools pointed at this
server. They are long-lived bearer tokens of the form `rr_live_<40 hex>`, and
they are shown exactly once, at creation.

**Where they live:** `$RIGRUN_DATA_DIR/auth/apikeys.json` (default
`~/.rigrun/auth/apikeys.json`). Only the SHA-256 hash of each key is stored, so
a lost key cannot be recovered -- revoke it and issue another. The file is
HMAC-signed with `$RIGRUN_DATA_DIR/auth/apikey_store.key`, which is created
automatically on first start.

**Managing them from the desktop app:** Settings -> API Keys. Create, list, and
revoke are all there; copy the key when it is shown, because it is not shown
again.

**Managing them over HTTP:** authenticate first, then

```bash
# Create (the response is the only time the raw key appears)
curl -s -X POST http://localhost:8787/api/v1/auth/apikeys   -H "Authorization: Bearer $ACCESS_TOKEN"   -H "Content-Type: application/json"   -d '{"name":"ci-runner","scopes":["read","write"]}'

# List (metadata only, never the key)
curl -s http://localhost:8787/api/v1/auth/apikeys   -H "Authorization: Bearer $ACCESS_TOKEN"

# Use the key -- it goes in the same header a JWT would
curl -s http://localhost:8787/api/v1/models   -H "Authorization: Bearer rr_live_..."

# Revoke (takes effect on the very next request)
curl -s -X DELETE http://localhost:8787/api/v1/auth/apikeys/$KEY_ID   -H "Authorization: Bearer $ACCESS_TOKEN"
```

**Permissions.** Creating or revoking a key needs the `apikeys` scope or the
`admin` role. If the account has multi-factor authentication enabled, it also
needs a session that actually verified the second factor -- sign in with the
authenticator code first. Accounts with no second factor (the default local
owner) need only be signed in.

**Scopes.** A key carries the scopes it was created with; they become the
caller's permissions on every request made with it. A key created with
`"scopes":["admin"]` authenticates as an admin, so scope it to what the client
actually needs.

**Revoking everything at once:** stop the server, delete
`$RIGRUN_DATA_DIR/auth/apikeys.json`, and start it again. Every key is then
invalid.

## Common Issues

| Symptom | Cause | Fix |
|---|---|---|
| `FIPS CRITICAL` on startup | FIPS self-test failed | Ensure Go binary was built with FIPS-compliant crypto |
| `audit HMAC chain required` | Missing HMAC key | Set `RIGRUN_AUDIT_HMAC_KEY` env var |
| `no models installed` | Ollama has no models | Run `ollama pull <model>` |
| Model warmup timeout | Backend not responding | Check that the inference backend is running |
| Kill switch shutdown | Security incident triggered | See Kill Switch Recovery above |
| `API key store unavailable` on startup | `auth/apikeys.json` is corrupt, or its `apikey_store.key` does not match it | Restore both files from a backup together, or delete `auth/apikeys.json` and re-issue keys. The server refuses to start rather than come up silently accepting no keys. |
| API key returns 401 `API key store not configured` | Server built without the key store wired (regression) | See `cmd/serve/apikey_wiring_test.go` |
| API key returns 403 `MFA Required` on create | The account has MFA enabled and the session did not verify it | Sign in again supplying the authenticator code |
