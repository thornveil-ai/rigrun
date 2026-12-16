# Pull Request Title

<!--
Provide a clear, concise title that describes the change.
Example: "Add round-robin fallback routing strategy"
-->

## Description

<!--
Explain what this PR does and why.

Focus on:
- What problem it solves for rigrun (local-first, LLM routing, providers, configs, etc.)
- High-level approach and any key trade-offs
-->

## Type of change

<!--
Select all that apply.
-->

- [ ] Bug fix (non-breaking change that fixes an issue)
- [ ] New feature (non-breaking change that adds functionality)
- [ ] Refactor (non-functional change, code structure/cleanup)
- [ ] Performance improvement
- [ ] Documentation update
- [ ] Tests (adding or improving tests only)
- [ ] CI/CD or tooling
- [ ] Chore / maintenance
- [ ] Other (describe below)

## Related issues

<!--
Link any relevant issues, discussions, or PRs.

Examples:
- Closes #123
- Related to #456
-->

- Closes #
- Related to #

## Testing done

<!--
Describe how you tested this change.

Consider:
- Unit tests
- Integration / end-to-end tests
- Manual testing (describe scenarios)
- Different LLM providers, models, or routing configurations
-->

- [ ] Unit tests:
- [ ] Integration / E2E tests:
- [ ] Manual testing:

Commands run (if applicable):

```bash
# Backend (from go-server/):
#   go build ./...
#   go vet ./...
#   go test -count=1 ./internal/<package you touched>/
#
# Desktop (from rigrun-desktop/):
#   npm run check      <- the gate. Runs every gate and prints a table.
#
# `npm run check` is the one to report. Do NOT report `npm run lint`: it is raw
# eslint, it exits 1 on a recorded baseline of pre-existing errors, and it is
# red on a clean checkout. See CONTRIBUTING.md, "npm run check is the gate".
```

## Audit-chain coverage

<!--
Phase 0 (2026-06-12) added an HTTP middleware + actor_type extension to
the audit chain. New state-changing endpoints MUST be in the chain,
either via the middleware (baseline http.request entry) or via a
handler-emitted semantic event (audit.LogUserEvent / LogSystemEvent /
LogModelEvent). See docs/audit-middleware-pattern.md.
-->

- [ ] **State transitions:** What new state transitions does this PR introduce, and are they in the audit chain?

If this PR adds state-changing endpoints, describe (or write "N/A"):

1. **New state transitions introduced:**
2. **How they appear in the chain (middleware baseline / handler-emitted semantic event / N/A):**

## Checklist

<!--
Confirm that these items are complete before requesting review.
-->

- [ ] Code compiles and runs locally
- [ ] New and existing tests pass locally
- [ ] Tests were added or updated to cover this change (if applicable)
- [ ] Code is formatted (`gofmt` for Go) and `npm run check` passes for desktop changes
- [ ] Public APIs and configuration options are documented
- [ ] Documentation updated (README, docs site, comments) as needed
- [ ] Examples, sample configs, or usage snippets updated (if applicable)
- [ ] No secrets or sensitive data are added to the repo
- [ ] For user-facing or API changes, behavior is clearly described in the Description section

## Breaking changes

<!--
If this change breaks existing behavior, document it clearly.

Include:
- What breaks
- Who is affected (users, integrators, operators)
- Migration steps and examples
-->

- [ ] This PR introduces breaking changes

If yes, describe:

1. **What changed:**
2. **Impact:**
3. **Migration steps:**

```diff
# Example migration snippet (config, API, CLI, etc.)
```

## Contributor License Agreement

RigRun is AGPL-3.0-or-later. Every contribution still needs a signed CLA before
it can be merged — read
[**CLA.md**](https://github.com/thornveil-ai/rigrun/blob/main/CLA.md) for why,
and note that you keep your copyright and every right to your own work. A bot
will comment here with the sentence to post.

<!--
  The CLA link above is ABSOLUTE on purpose. This file's text is
  copied verbatim into a pull request BODY, which is not a file at .github/ —
  so a relative `../CLA.md` cannot resolve to the document under any rule
  GitHub applies. Rendered against the repository root it points above the
  repository; rendered against the pull request page it points at
  /thornveil-ai/rigrun/CLA.md, which is not a blob path. It was relative until
  2026-09-15, which means the first thing a first-time contributor was told to
  read was a dead link, in the one section that gates their merge.
-->


- [ ] I have read `CLA.md` and will sign (or have already signed)
- [ ] Every commit author on this PR has signed, including any `Co-authored-by:`
- [ ] Any code I did not write myself is identified above, per section 7 of `CLA.md`

If you are employed, contributing on behalf of an organisation, or a US
Government employee acting in your official duties, read **section 8 of
`CLA.md`** before signing and email `licensing@thornveil.ai` if it applies.
