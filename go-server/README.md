<!-- Copyright (c) 2024-2026 Jesse Morgan -->
<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->

# RigRun backend

The Go server behind the RigRun desktop and mobile apps, and the administration
CLI that goes with it. Licensed **AGPL-3.0-or-later**, same as the rest of the
repository — see [`../LICENSE`](../LICENSE).

If you installed the desktop app you do not need anything on this page: the
installer bundles this server and starts it for you. This is for running it
yourself.

---

## Two binaries, and they are not interchangeable

| Binary | Built from | Does |
|--------|-----------|------|
| `rigrun-server` | `./cmd/serve` | Serves HTTP and SSE. **Nothing else** — it refuses a subcommand rather than ignoring it. |
| `rigrun` | the module root (`.`) | The CLI: `ask`, `chat`, `audit`, `verify`, `consent`, `classify`, `crypto`, `backup`, `doctor` and the rest. |

They are built separately and doing the wrong one is the most common way to get
stuck.

```bash
go build -o rigrun-server ./cmd/serve   # the HTTP server
go build -o rigrun .                    # the CLI
```

Go 1.24 or newer. No cgo, no database, no external services required to start.

---

## Run it

```bash
RIGRUN_ALLOW_DEV_AUDIT_WRITE=1 ./rigrun-server -port 8787
```

The server prints `Profile root: …` as one of its first lines and **refuses to
start** rather than guess which profile it owns. On first run it generates an
AU-9 audit signing key at `~/.rigrun/.audit_hmac_key`, owner-only, and reuses it
for every later session so the audit chain verifies across restarts. There is
nothing to export and nothing to remember.

**Why `RIGRUN_ALLOW_DEV_AUDIT_WRITE=1`.** A binary built inside a RigRun source
checkout refuses by default to open a real profile at all, because an agent
smoke-testing a dev build against the live profile is how forgeable records got
into one twice in a day. Setting the variable says "this dev build *is* my
install". The name is narrower than what it now permits — it grants the whole
profile, not just the audit log — and is kept only because every existing script
and document already sets it.

If you are only testing, redirect the profile instead and leave the guard on:

```bash
HOME=/tmp/rigrun-test USERPROFILE=/tmp/rigrun-test RIGRUN_DATA_DIR=/tmp/rigrun-test/.rigrun \
  ./rigrun-server -port 8798
```

A second instance needs **its own port and its own profile**. Two servers
sharing `~/.rigrun` is not an error you will be shown; it is two applications
writing one conversation store.

### Signing in

On first start the server provisions a local owner account and writes the
credential to `~/.rigrun/local-credential.json`, owner-readable. The desktop app
reads that file and signs in with it. Anything else — curl, a script, another
client — authenticates the same way:

```bash
curl -s -X POST http://127.0.0.1:8787/api/v1/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"local-owner","password":"<from local-credential.json>"}'
```

The `-no-auth` flag still exists for a from-source dev loop that wants no
identity at all. **No shipped launcher uses it**, and
`node ../.github/scripts/check-no-auth-launchers.mjs` fails the build if one
starts to. With `-no-auth` there is no login event, so there is no session to
terminate, and the server says so at startup: `AC-12 | session idle timeout NOT
enforced: no authenticated login event to bound`.

---

## The administration CLI

```bash
RIGRUN_ALLOW_DEV_AUDIT_WRITE=1 ./rigrun consent accept          # AC-8, once per profile
RIGRUN_ALLOW_DEV_AUDIT_WRITE=1 ./rigrun audit verify-integrity  # AU-9
```

`consent accept` is required once before any gated command. The IL5 startup
controls (AC-8, SI-7, SC-28) run on **every** invocation and will otherwise stop
you with the remedy printed.

`audit verify-integrity` exits non-zero when the chain is broken, so it can be
wired into CI. It reports coverage for both the active log and the full rotated
corpus under separate headings, because those are different numbers and
collapsing them would silently change the meaning of a figure already published.

---

## Ask the server what it enforces

```bash
curl -s http://127.0.0.1:8787/v1/admin/security/compliance -H "Authorization: Bearer $TOKEN"
```

Eleven NIST 800-53 controls are re-evaluated on every call, each with the
evidence behind its verdict, plus `"level"`, `"compliant"` and a list of issues.
On a default install it answers `"level": "UNACCREDITED"`, `"compliant": false`,
and names the four controls that are not enforced and why — transport encryption
(loopback plaintext), encryption at rest (no key loaded), MFA (no service wired)
and RBAC (no route consults an engine).

That is the intended behaviour. A compliance endpoint that answers "yes"
regardless is worth nothing. **Trust this endpoint over any document, including
this one**, and see [`../README.md#security--compliance`](../README.md#security--compliance)
for what the number does and does not mean. RigRun's posture is **self-assessed**:
no ATO, no FedRAMP, no third-party assessment of any kind.

---

## Configuration

Configuration lives at `~/.rigrun/config.toml`; environment variables override
it. The ones worth knowing:

| Variable | Effect |
|----------|--------|
| `RIGRUN_DATA_DIR` | Profile root. Authoritative; the server refuses to start if it cannot establish one. |
| `RIGRUN_BACKEND_PORT` | The port this server listens on, equivalent to `-port`. **Set one or the other, not both with different values** — two callers disagreeing about the port is refused rather than resolved silently. A value that is not a port (1-65535) is fatal: the server does **not** fall back to 8787, because this variable is most often set to keep a process away from it. |
| `RIGRUN_TLS=1` | Serve HTTPS with a generated self-signed certificate under `~/.rigrun/tls/`. **Off by default** — the desktop app talks to this server over loopback plaintext. |
| `RIGRUN_TLS_CERT` + `RIGRUN_TLS_KEY` | Serve HTTPS with your own certificate. Overrides `RIGRUN_TLS`. |
| `RIGRUN_BACKEND_URL` | Where the inference engine is (default Ollama at `http://127.0.0.1:11434`). Not to be confused with `RIGRUN_SERVER_URL`, which tells the *desktop UI* where this server is. |
| `OPENROUTER_API_KEY` | Enables cloud routing. Absent, the server is local-only. |
| `RIGRUN_DAILY_BUDGET_CENTS` | Caps cloud spend per day. Unlimited if unset. |
| `security.session_timeout_secs` (config) | AC-12 idle window. Default 1800 (30 min); valid range 900-1800. |

---

## Tests

```bash
go test -count=1 ./...        # internal/orchestrator alone is about six minutes
go test -race ./...
go vet ./...
```

3,932 test functions in 500 files across 63 packages
(`git ls-files '*_test.go' | xargs grep -hoE '^func Test[A-Za-z0-9_]*' | wc -l`).
Table-driven tests run additional `t.Run` subtests beyond that.

---

## More

- [`INSTALL.md`](INSTALL.md) — installing a built binary
- [`DEVREF.md`](DEVREF.md) — package map and developer reference
- [`openapi.yaml`](openapi.yaml) — the HTTP contract. Every operation in it is a
  route the server registers; `internal/server/openapi_contract_test.go` fails
  the build if one is not. `rigrun-desktop/packages/shared` generates its API
  types from this file.
- [`docs/`](docs/) — the compliance artefacts: POA&M, STIG checklist, test plan,
  system security plan. All four are tracked, and
  `../.github/scripts/check-evidence.mjs` verifies every path and symbol they
  cite against real Go source.
