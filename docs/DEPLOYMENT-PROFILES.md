# Deployment Profiles

RigRun's Go backend runs in one of three postures. The distinction matters to
an evaluator, so it is explicit here rather than implied by whatever process
happens to be running.

| Profile | File / launch | Auth | Bind | Intended use |
|---|---|---|---|---|
| **Enterprise (auth-ON)** | `go-server/docker-compose.production.yml` | **Enforced** — JWT on user routes, admin scope on admin routes, MFA on config changes | `0.0.0.0` inside container, ingress only via compose port map | Multi-user / networked deployment, the posture a federal deployment uses |
| **Local container** | `go-server/docker-compose.local.yml` | Off (`-no-auth`) | `0.0.0.0` inside the container; host port published to a **hardcoded** `127.0.0.1` | Single-user desktop backend in a supervised container on the user's own machine |
| **Loopback dev** | `serve -no-auth` bare process | Off | `127.0.0.1` | Developer inner loop on localhost |

## The no-auth guardrail (AC-3)

`-no-auth` disables authentication, so the server refuses to combine it with a
non-loopback bind unless you opt in explicitly:

- `-no-auth` + loopback bind (`127.0.0.1`, `127.0.0.2`, `::1`, `localhost`, or
  unset) → allowed.
- `-no-auth` + non-loopback bind (e.g. `0.0.0.0`) → **FATAL at startup**,
  unless `RIGRUN_ALLOW_NOAUTH_NONLOCAL=1` (also accepts `true`/`yes`/`on`).

The local-container profile sets that override because inside Docker the only
way the host reaches the server is `0.0.0.0` + the compose port map — a
deliberate, contained case. A networked deployment must NOT use the override;
it uses the enterprise profile with auth on.

Because that override spends the AC-3 guardrail, the host-side bind is the only
refusal left, so it is a literal `127.0.0.1` in the compose file and **not** a
variable. It previously read `${RIGRUN_HOST_BIND:-127.0.0.1}`, which put an
unauthenticated RigRun one environment variable away from every host interface.
`.github/scripts/check-no-auth-launchers.mjs` fails the release if that escape
comes back, or if any other launcher starts the server with `-no-auth`
(FINISH.md P3-172).

The **Loopback dev** row is a command a developer types, not a file the
repository ships. `go-server/start-rigrun.ps1` used to be the shipped version of
it and was deleted: it hardcoded a `D:\` path that exists on no current machine,
and it kept `-no-auth` alive after P0-112 removed that posture from the desktop.

Loopback classification uses `net.ParseIP().IsLoopback()`, so it agrees with
what the bind actually does (any 127/8 address counts), not a hardcoded list.

## Required environment (all profiles)

- `RIGRUN_AUDIT_HMAC_KEY` — 64 hex chars. **The server FATALs without it.**
  The AU-9 tamper-evident audit chain cannot be established otherwise, and
  running unaudited is not an allowed state. Generate with
  `openssl rand -hex 32`. Never commit it.

## Enterprise profile first-boot

`docker-compose.production.yml` seeds an initial admin from `RIGRUN_ADMIN_USER`
/ `RIGRUN_ADMIN_PASS` (in `.env.production`, uncommitted) so the auth-ON
deployment is reachable on first boot. Log in, enroll MFA, create real
accounts, and rotate the seed credentials immediately.

## Memory & FIPS knobs (any profile)

- `RIGRUN_MEMORY_DISABLE` (`1`/`true`/`yes`/`on`) — disables all semantic
  memory *processing* (no embedding, no chat context injection, no
  write-back; `/api/v1/memory/search` returns 503). The vector store stays
  readable so the memory UI can list and purge existing records.
- `RIGRUN_FIPS_MODE=true` — requires a BoringCrypto build; on a non-Boring
  binary the server refuses to start rather than pretend. The FIPS build lane
  is exercised in CI (`fips-build` job) but is not the default release build.
