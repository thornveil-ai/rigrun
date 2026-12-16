# Artifact Marker Convention — v1

**Status:** Active
**Shipped:** 2026-06-12 (Phase 9.0 hardening)
**Stability:** Version-stable. Future syntax changes must bump the `v="N"` attribute and remain readable by the v1 parser for backfill purposes.

---

## Format

```
<artifact v="1" id="art_<unique>" nonce="<request-nonce>" type="code" language="python" title="Title">
content
</artifact id="art_<unique>">
```

## Required attributes (open tag)

| Attribute | Value | Failure mode |
|---|---|---|
| `v` | Exactly `"1"` | Tag rejected, emitted as text |
| `id` | `art_` + at least 4 chars from `[a-zA-Z0-9_-]` | Tag rejected, emitted as text |
| `nonce` | Per-request nonce from system prompt | Tag rejected, emitted as text |

## Required attributes (close tag)

| Attribute | Value | Failure mode |
|---|---|---|
| `id` | MUST match the open tag's `id` | Close ignored, artifact stays open, Flush closes loudly |

## Optional attributes (open tag)

| Attribute | Values | Default |
|---|---|---|
| `type` | `code`, `document`, `mermaid`, `html`, `svg`, `react-component` | `code` |
| `language` | Programming language identifier (for `type="code"`) | empty |
| `title` | Short artifact title | empty |

## Line-anchoring requirement

**Both the open tag and the close tag MUST start at column 0 on their own line.** This means:

- The open tag must be preceded by `\n` OR be at the start of the model's output
- The close tag must be preceded by `\n` OR be at the start of the model's output

In-prose mentions like `"see <artifact> below"` are NOT treated as artifact tags. This is enforcement, not advice.

## No nesting

The parser does not support nested artifacts. Once an open tag is accepted, the parser is looking for the matching close — any subsequent `<artifact>`-looking text inside the artifact is treated as artifact content. The convention requires the model to never emit nested artifacts.

## Per-request nonce

Each chat completion turn generates a fresh 128-bit nonce (32-char hex) at the server. The nonce is:

1. Injected into the artifact system prompt instructing the model to include it on open tags
2. Passed to `NewArtifactParser(callbacks, nonce)` for validation

User-pasted content cannot know the nonce, so echoed-back artifact markers fail validation as "dead markers." This separates two distinct cases:

- **Parser confused** — impossible under the v1 hardened parser
- **Model persuaded** — model decided to wrap user content in a fresh marker WITH the correct nonce. This is a policy question for the 5-layer safety proxy, not a parser bug.

If artifacts start being created from user-injected content, look at the model's behavior (was it persuaded?), not at the parser (was it confused?).

## Loud failure

When the parser rejects an open tag (any of the four required attributes missing or wrong):

- The rejected tag is emitted as TEXT, not silently dropped
- The renderer will see the literal `<artifact v="..." id="..." ...>` string in the message body
- This makes parser misses visible during testing and triages

When a stream ends mid-artifact (no matching close arrived):

- `Flush()` closes the artifact via `OnArtifactStop`
- The partial content is preserved via `OnArtifactDelta`
- The renderer sees an artifact with truncated content rather than vanished content

## Versioning policy

The `v="1"` attribute is the convention's compatibility hinge. Future revisions:

- Add `v="2"` and the v1 parser MUST be retained to parse historical conversations
- Backfill jobs over old conversations will see `v="1"` tags forever
- New constraints can be added to `v="2"` without breaking historical data

Do not change the meaning of `v="1"` once shipped. If a hardening change is needed, bump the version and add a `v="2"` parser alongside.

## Test coverage

Each constraint is covered by an attack-class test in `go-server/internal/server/artifact_parser_test.go`:

- `TestParser_AttackClass_NonLineAnchoredOpen_TreatedAsText` (constraint 1)
- `TestParser_AttackClass_NonLineAnchoredClose_StaysOpen` (constraint 1)
- `TestParser_AttackClass_MismatchedCloseID_StaysOpen` (constraint 2)
- `TestParser_AttackClass_NestedAttempt_FirstIDWins` (constraint 2)
- `TestParser_AttackClass_MissingVersion_Rejected` (constraint 3)
- `TestParser_AttackClass_WrongVersion_Rejected` (constraint 3)
- `TestParser_AttackClass_MissingNonce_Rejected` (constraint 4)
- `TestParser_AttackClass_WrongNonce_Rejected_UserInjectionScenario` (constraint 4 — critical)
- `TestParser_LoudFailure_RejectedOpenAppearsInText` (loud failure)
- `TestParser_StreamEndsMidArtifact_FlushClosesLoudly` (flush behavior)

Plus partial-tag-across-chunk handling, ID schema validation, and helper unit tests.

## What changed from pre-v1 (legacy format)

The legacy parser accepted:

```
<artifact type="code" language="python" title="Title">content</artifact>
```

This format had four exploitable weaknesses, all closed by v1:

1. No line anchoring → in-prose `<artifact>` mentions were parsed as tags
2. No id-matched close → first `</artifact>` substring closed any open artifact
3. No nonce → user-pasted markers echoed back by the model were accepted as legitimate
4. No version → no upgrade path

Legacy artifacts already persisted in the database are unaffected — they're stored data, not re-parsed. Going forward, every parsed artifact uses v1 format.
