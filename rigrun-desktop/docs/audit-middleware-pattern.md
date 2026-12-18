# Audit middleware pattern

**Shipped:** 2026-06-12 (Phase 0)
**Code:** `go-server/internal/security/audit/middleware.go`
**Tests:** `go-server/internal/security/audit/middleware_test.go`

---

## What it is

A two-part extension to the audit chain that closes the "developer forgets to call `audit.LogEvent` on a new endpoint" failure mode:

1. **Actor types on every audit event** — explicit `ActorType` field on the `Event` struct distinguishes `user`, `system`, and `model` initiators. Backward-compatible: empty actor type reads as `user` via `EffectiveActor()`.
2. **HTTP middleware** that automatically emits a baseline audit entry for every state-changing request (POST/PUT/PATCH/DELETE). Wraps individual handlers or an entire mux.

## Why it exists

The existing chain depended on handlers manually calling `audit.LogEvent(...)`. That works for explicit semantic events ("conversation.deleted") but has two failure modes:

- New state-changing endpoint added → developer forgets to log → audit gap surfaces during a later compliance question
- Existing handler refactored → log call dropped → same gap

The middleware adds a by-construction floor. Semantic events still belong in handlers (they're where you have classification context, redacted bodies, and business semantics). The middleware just guarantees a record exists.

## Actor types

| Type | When | Example |
|---|---|---|
| `ActorUser` (default) | Human user via the API surface | Conversation create, message send, share link creation |
| `ActorSystem` | Server-initiated, no human in the loop | Backfill jobs, scheduled tasks, garbage collection |
| `ActorModel` | LLM-initiated emission | Model emits an artifact, model emits a classification change |

`ActorModel` is distinct from `ActorUser` even when the user's prompt triggered the model — the audit entry records what *the model did*, not what the user *asked for*.

Empty `ActorType` resolves to `ActorUser` via `EffectiveActor()` so existing audit log files (written before the field existed) parse correctly without migration.

## Three log helpers

```go
audit.LogUserEvent(sessionID, "conversation.deleted", map[string]string{...})
audit.LogSystemEvent(sessionID, "artifacts.backfill.completed", map[string]string{...})
audit.LogModelEvent(sessionID, "message.classification.changed", map[string]string{...})
```

Prefer these over plain `audit.LogEvent` — the explicit form makes intent visible at the call site.

## Using the middleware

### Wrap an individual handler

```go
auditMW := audit.HandlerFunc(audit.MiddlewareConfig{
    UserID: func(r *http.Request) string { return s.getUserID(r) },
})
mux.Handle("/v1/conversations", auditMW(s.handleConversations))
```

### Wrap an entire mux

```go
server.Handler = audit.New(audit.MiddlewareConfig{
    UserID:         func(r *http.Request) string { return s.getUserID(r) },
    SkipPaths:      []string{"/health"},
    PathPrefixSkip: []string{"/metrics"},
})(mux)
```

### Override the actor type on internal routes

```go
// An internal cron-triggered backfill endpoint
internalMW := audit.HandlerFunc(audit.MiddlewareConfig{
    Actor: func(r *http.Request) audit.ActorType { return audit.ActorSystem },
})
internalMux.Handle("/internal/cron/backfill", internalMW(s.handleBackfill))
```

## What the middleware logs

For each audited request, it emits an `Event` with:

- `EventType: "http.request"`
- `SessionID`: from the `UserID` extractor
- `ActorType`: from the `Actor` extractor (defaults to `ActorUser`)
- `Metadata`:
  - `http.method` — request method
  - `http.path` — request URL path
  - `http.remote` — client IP (prefers `X-Forwarded-For` first hop, falls back to stripped `RemoteAddr`)

It does NOT log request body, response body, query parameters, or response status. Those belong in handler-emitted semantic events where classification context applies.

## What the middleware does NOT do

- It does not block the request on audit-write failures. Audit errors are silently dropped (consistent with existing handler-emitted `audit.LogEvent` semantics).
- It does not replace handler-emitted semantic events. Both can coexist for the same request.
- It does not introspect request bodies. Bodies are classified, redacted, and logged by the handler.

## PR-template gate

Every PR that introduces a new state-changing endpoint should answer this in the description:

> **State transitions:** What new state transitions does this PR introduce? Are they in the audit chain — either via the middleware (`http.request` baseline) or via a handler-emitted semantic event (e.g., `audit.LogUserEvent(...)`)?

If the answer is no, the PR is incomplete.

## Backward compatibility

- Existing `audit.LogEvent` call sites continue to work unchanged. They write Events with empty `ActorType`, which reads as `ActorUser`.
- Existing audit log files (written before the field existed) parse correctly. The new `actor_type` field is `omitempty`, so unset events produce byte-identical JSON.
- The HMAC chain is unaffected — `actor_type` is part of the event payload that gets HMAC'd, so historical chains validate without re-signing.

## Tests

`middleware_test.go` covers:

- Default actor resolution (empty → user)
- Explicit actor preservation (user, system, model all round-trip)
- JSON omitempty for unset, explicit for set
- HTTP method filtering (only POST/PUT/PATCH/DELETE audited by default)
- Skip-method, skip-path, prefix-skip configuration
- `X-Forwarded-For` and `RemoteAddr` parsing
- HandlerFunc convenience wrapper

Run with: `go test ./internal/security/audit/`.
