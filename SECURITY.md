<!--
  Copyright (c) 2024-2026 Jesse Morgan
  SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Security Policy

RigRun runs language models locally, stores credentials on the machine it runs
on, and enforces classification markings on the text that passes through it.
Defects in any of those are worth reporting, and this file says where to send
them and what happens next.

---

## Reporting a vulnerability

**Do not open a public issue, pull request, or discussion for a security
defect.** A public report is readable by everyone, including people who will use
it before a fix exists.

Use either of these instead.

### 1. GitHub private vulnerability reporting (preferred)

Go to the **[Security tab](https://github.com/thornveil-ai/rigrun/security)** of
this repository and choose **Report a vulnerability**. The report is visible
only to the maintainers, the thread stays private until an advisory is
published, and it keeps the discussion, the fix and the eventual CVE attached to
one another.

If that button is not present, the feature has not been enabled on this
repository yet. **Do not describe the vulnerability in a public issue.** Use
the private email address below instead.

### 2. Private email

Send your report directly to **`jesse@thornveil.ai`** with `[SECURITY]` in the
subject line. Use this route if GitHub private vulnerability reporting is not
enabled yet, if you do not have a GitHub account, or if you have not received
an acknowledgement on GitHub within 10 business days.

### What to include

A report is easiest to act on when it has:

- what the defect lets an attacker do, stated as an outcome rather than a scanner
  rule ("a conversation marked at one level can be exported into a file carrying
  a lower marking", not "CWE-200");
- the version — see `rigrun --version`, or the About panel in the desktop app —
  and the OS and architecture;
- whether the backend was reachable from anything other than the loopback
  interface, since that changes the severity of most findings here;
- the smallest set of steps that reproduces it, and what you saw versus what you
  expected;
- any proof-of-concept, as an attachment rather than a link to a third-party
  host.

Please redact your own conversation contents, credentials and classification
markings before attaching anything. We do not need your data to fix the bug.

---

## What to expect

RigRun is maintained by a very small team. These are commitments about
*communication*, not about how fast a fix ships:

| Stage | Target |
| --- | --- |
| Acknowledgement that a human has read your report | 3 business days |
| Initial assessment — in scope or not, and a severity | 10 business days |
| Progress update while a fix is being written | every 14 days |
| Fix released, or a decision not to fix, with reasons | stated in the assessment |

If you have not heard anything in **10 business days**, assume the message did
not arrive and try the other channel. Silence here is a delivery failure, not a
decision.

We will tell you when the fix lands, credit you in the advisory under whatever
name you choose, and are glad to review a draft of anything you plan to publish.
There is no bug-bounty programme and no payment.

### Coordinated disclosure

We ask for **90 days** from acknowledgement before public details are published,
or until a fix is released, whichever comes first. If a fix is going to take
longer than that we will say so and agree a date with you rather than let the
deadline lapse quietly. If a defect is already being exploited, tell us and we
will move on your timeline instead of ours.

---

## Supported versions

RigRun is pre-1.0 and ships from a single line of development. Fixes land on the
current release; there are no long-term-support branches and no backports to
earlier versions.

| Version | Supported |
| --- | --- |
| 0.3.x (current) | Yes |
| < 0.3 | No — upgrade to the current release |

A report against an older version is still welcome. It will be assessed against
the current release first, because that is where a fix can go.

---

## Scope

RigRun is built for one owner per install. Do not share one server between several people: projects, skills, connectors and server settings are not separated between accounts.

### In scope

These are the properties RigRun is built to hold. A credible way to break any of
them is a vulnerability:

- **Classification-marking enforcement.** Any path that lets marked content lose,
  downgrade or dodge its marking — through export, share, copy, branch, search
  results, template adoption, artifacts, tool output, or an error or log
  message. Spillage detection that can be made to pass on content it should
  catch is in scope.
- **The audit chain.** Forging, truncating, reordering or silently dropping audit
  records; making the tamper-evidence check pass over modified content; causing
  the server to start without a durable signing key.
- **Credential and key handling.** Recovering a stored API key, token or local
  credential from disk, memory, logs, crash output or an export; a path that
  writes any of them in the clear; permissions on the profile directory that let
  another local account read them.
- **Authentication and authorisation.** Session fixation or forgery, lockout
  bypass, MFA bypass, and any route that performs a privileged action without
  the role it declares — including role elevation in the security dashboard.
- **Network exposure.** The backend binding somewhere broader than it was
  configured to, an endpoint reachable without the authentication it claims, TLS
  negotiated below the documented floor, or the desktop app trusting a backend
  it should have rejected.
- **Sandbox and tool execution.** Escaping the code sandbox, executing a command
  or reading a file outside it, or reaching the host through a tool call.
- **The desktop application.** Electron main-process IPC that a renderer can
  drive into privileged work, path traversal in file handling, the upload
  allowlist disagreeing with the gate that enforces it, and remote content
  reaching a context where it can execute.
- **Supply chain and updates.** Installer or update integrity, and anything that
  lets a modified artifact be accepted as genuine.
- **Cross-conversation and cross-user leakage** of any kind.

### Not in scope

Not because they do not matter, but because they are not security defects and a
security channel is the wrong place for them:

- **Model output.** The application will run a model that says something wrong,
  biased, or confidently false. Hallucination, refusal, poor answer quality and
  reasoning failures are product bugs — please open a normal issue.
- **Prompt injection, in itself.** Content that persuades the model to produce
  undesirable *text* is a model-behaviour issue. It becomes in scope the moment
  it crosses a security boundary: if injected content can exfiltrate a
  credential, defeat a marking gate, invoke a tool the user did not authorise,
  or escape the sandbox, report it and say which boundary it crossed.
- **Defects in third-party models or weights**, and in their training data.
  Report those to whoever publishes them.
- **The absence of an accreditation.** RigRun holds no third-party certification
  — not FedRAMP, not a DoD ATO, and no cryptographic-module validation — and
  says so in its own compliance documentation. "This is not FIPS 140-2
  validated" is a correct observation, not a finding. A place where the software
  *claims* an accreditation it does not hold is a documentation bug and we want
  to hear about it, through a normal issue.
- **Findings that require what they are trying to prove**: an already-compromised
  host, an attacker with physical access or an existing administrator account,
  or a user who has been talked into running an attacker's commands.
- **Locally-scoped hardening opinions with no demonstrated impact** — missing
  headers, cookie flags or rate limits on a loopback-bound service, absent
  hardening flags, self-XSS, and software-version banners.
- **Resource exhaustion on the user's own machine** by that same user — loading
  an oversized model, or a prompt that fills the context window.
- **Raw automated-scanner output** with no demonstrated path to impact. A
  dependency advisory is welcome when you can say how the vulnerable code is
  reached from RigRun.

If you are unsure which side of this line something falls on, report it
privately. Being told "that one is fine" costs far less than a public issue that
should have been private.

---

## Synthetic credentials in test fixtures

RigRun's redaction, masking and key-validation code is tested against values
that have the **shape** of real credentials, because a redactor tested only on
strings that do not look like secrets is not tested at all. Several of those
fixtures match GitHub's published secret-scanning patterns exactly, so on a
public repository **secret scanning will report them**.

They are counterfeit. Every one is a repeated digit run, a vendor's own
documentation sample (`AKIAIOSFODNN7EXAMPLE`), or the jwt.io example token.
None has ever been valid anywhere.

To see every such site at once:

```
grep -rn "SYNTHETIC-CREDENTIAL-FIXTURE" .
```

Each marked site says what it is and why it is shaped that way.

**Secret scanning is deliberately NOT narrowed to make these go away.** A
`paths-ignore` entry covering the test trees would silence exactly the report
a genuinely leaked credential in a fixture file would produce, and a real leak
has reached a test file in this project's history before. An explicable alert
is cheaper than a blind spot: the alert can be dismissed in one click, the
blind spot cannot be noticed at all.

If you find a credential in this repository that is **not** marked as a
fixture, treat it as live and report it privately using the process above.

---

## Safe harbour

We will not pursue or support legal action against anyone who, in good faith,
finds and reports a vulnerability under this policy — provided you make a
genuine effort to avoid privacy violations, data destruction and disruption of
anyone else's service, only interact with accounts and installations you own or
have permission to test, and give us a reasonable chance to fix the defect
before telling anyone else.

This is not a licence to test infrastructure that is not ours. RigRun is
software you run on your own machine; test it there.

## Maintainer note: switching the private channel on

Private vulnerability reporting is a public-repository feature: GitHub's
endpoint answers 404 while a repository is private. It is switched on in the
same session the repository is made public, under **Settings â†’ Code security**,
or with the `gh` CLI:

    gh api -X PUT repos/thornveil-ai/rigrun/private-vulnerability-reporting

Success is HTTP 204 with no body. The same path with `-X DELETE` switches it
off again.
