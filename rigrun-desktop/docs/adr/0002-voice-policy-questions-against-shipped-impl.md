# ADR 0002 — Voice policy questions apply to shipped implementation

**Status:** Accepted, **with its central factual finding CORRECTED 2026-09-13** — see [CORRECTION](#correction-2026-09-13--voice-is-unreachable-by-accident-not-by-design) at the foot of this document. Read that section before relying on anything below it.
**Date:** 2026-06-12
**Decision owner:** Jesse Morgan
**Reviewers:** Claude Code (Opus 4.7)
**Supersedes:** ADR 0001 (retracted same day)
**Superseded by:** N/A

---

## Context

ADR 0001 was drafted as a forward-looking deferral of voice input ("don't build until records-determination lands"). A same-day codebase inventory revealed voice is already shipped end-to-end:

- **Backend:** `go-server/internal/server/audio_handlers.go` — `WhisperConfig` supporting local Whisper or OpenAI transcription, `MaxAudioUploadSize = 25 MB`, `TranscriptionResponse` type, `POST /v1/audio/transcribe` endpoint.
- **Frontend:** `apps/desktop/src/features/chat/components/voice-input-button.tsx` — hold-to-record interaction, waveform visualizer, duration badge, 120-second auto-stop.
- **Glue:** `services/voice-service.ts` mediating the upload + transcript handoff.

The premise of ADR 0001 — "voice not yet built, defer decision until policy lands" — was wrong. The policy questions, however, remain valid. They now apply retroactively to shipped code.

## Decision

**Voice remains operational as currently shipped.** No emergency feature removal. No "coming soon" walkback. The implementation is live and audited like the rest of the system.

> **CORRECTED 2026-09-13.** *"Operational as currently shipped"* was never true and is not true now. Voice has never completed a round trip on any shipped build, and it cannot be made to. See the [CORRECTION](#correction-2026-09-13--voice-is-unreachable-by-accident-not-by-design) section. The *decision* — do not walk it back to "coming soon" — still stands; it is the factual premise underneath it that was wrong.

**Concurrently, the policy-questions surface published in ADR 0001 is treated as an active gap.** Specifically: the records-determination question, classification-handling question, retention-duration question, audit-chain-integration question, transcript-vs-source question, microphone-on-by-default question, and cross-border-PII question all require JAG-level answers — but now in the posture of *"the system is already capturing audio under condition X; we need a determination on whether X is compliant"* rather than *"the system might capture audio; we need a determination before building."*

## Reasoning

### Why not just delete ADR 0001?

The audit trail principle — *"reviewed, no findings is itself an entry the trail can use"* (Fable 5, 2026-06-12) — applies double when the finding is "we got it wrong." Deletion erases the mistake. Retention with retraction documents the failure mode (planning without codebase inventory) and the correction (codebase inventory done, plan re-grounded). Future contributors reading the decision chain will see both the wrong call and the correction.

### Why not pull voice from production until policy lands?

Three reasons:

1. **The questions are not blocking-severity.** Records determination is a compliance question, not a safety question. The audio path is HMAC-audited like the rest of the system; the integrity layer doesn't change based on whether the resulting bytes are formally a "record."
2. **Removal is a different decision** with different costs (regression for active users, accreditation re-scoping if voice was a feature in the original ATO) and should be made deliberately if the determination comes back negative — not pre-emptively under uncertainty.
3. **The shipped implementation already has reasonable defaults** for the conservative case: local Whisper option avoids external API egress, classification-aware storage paths are already established for adjacent features, 25MB upload limit constrains attack surface.

### What this means operationally

The JAG conversation moves from *"can we build this?"* to *"under what conditions can the existing capture path continue, and what do we need to add to satisfy compliance?"* Specifically the things to determine and confirm:

- **Records status of currently-captured audio.** If retained as a record, where does it live now and where should it live? If not a record, when is the existing audio destroyed and is that destruction logged in the audit chain?
- **Classification inheritance.** When voice transcription lands in a conversation at classification level X, does the underlying audio inherit X? If yes, is the storage path classification-aware? (Adjacent classification-aware storage exists for artifacts and conversations — pattern is established.)
- **Microphone-on contexts.** Are there RigRun deployment environments where the voice button should not appear at all? (SCIF builds, TEMPEST-restricted endpoints.) If yes, a deployment-config gate is the right shape, not a per-user setting.

## Open policy questions (the JAG conversation, retroactive posture)

Inherited from ADR 0001, reframed for shipped implementation:

1. **Records determination — retroactive.** Does captured audio constitute a federal record under applicable retention requirements? If yes, what category, and what's the retention/destruction process for already-captured audio?
2. **Classification handling — confirmation.** Voice transcripts inherit conversation classification (the transcript text lands in the conversation). Does the *underlying audio* need the same classification handling? Is the existing audio storage path classification-aware?
3. **Retention duration.** Currently the audio upload path is request-scoped. Is there any persistent audio storage? Should there be? For how long?
4. **Audit chain integration.** `POST /v1/audio/transcribe` — what audit event fires? Is it logged like a conversation message, or in a separate audio-event channel? Is the chain's HMAC integrity extended to cover the audio blob hash?
5. **Transcript-vs-source.** Today: transcript persists in the conversation (we think), audio is request-scoped. Is "audio destroyed at transcript time" acceptable, or do compliance requirements pull the audio into the retention category?
6. **Microphone-on-by-default at deployment time.** Should certain deployment builds compile out the voice UI entirely? (E.g., SCIF builds, TEMPEST-restricted endpoints.) Compile-time gate vs runtime config — which is the correct enforcement layer?
7. **Cross-border / cleared-foreign-national considerations.** Speaker identity as PII in retained audio.

## Open engineering questions (the harden-what-shipped list)

If the records-determination lands and changes the requirements, here's the prioritized harden list:

1. **Audit-chain extension for audio events.** If voice transcription is a state-changing event, audit it with `actor_type` (currently not in chain — see v3 plan Phase 0). Schema additions: `media_type: "audio"`, `media_blob_hash`, `transcript_classification`, `capture_method: "hold_to_record"`.
2. **Classification-aware audio storage path.** Adopt the same pattern artifacts use — classification-prefix the storage path so retention/destruction policies can apply uniformly.
3. **Deployment-build voice gate.** Compile-time flag that strips the voice UI and the `/v1/audio/transcribe` route for builds targeting classified environments.
4. **Local Whisper as default in federally-fit builds.** OpenAI path is already an opt-in; for federal builds, hard-disable the OpenAI option.
5. **Discoverable voice settings.** "Voice input enabled" toggle in settings with classification context — so users in mixed-classification environments can disable per-session if needed.

## Consequences

- **Positive:** Honest reckoning with shipped code. Policy work proceeds with realistic scope (harden, not build). Audit trail captures both the planning error and the correction.
- **Negative:** A retraction document in the decision log is uncomfortable. Worth it — *"a log whose first entry is a 'no' is one that exists for honesty rather than celebration"* (Fable 5, 2026-06-12), and the same logic applies when an entry needs correction.
- **Reversible?** Yes. If records determination lands negative and compels removal, the path is clear (compile-time gate + UI deprecation). If lands positive, the harden list above is the work.

## When to revisit

- Records determination lands (positive or negative)
- A federal customer raises a voice-related compliance question that exposes a gap
- The deployment-environment matrix expands (e.g., a SCIF build target is added)
- Any audit finding touches `/v1/audio/transcribe` or the voice UI

---

## REACHABILITY VERIFICATION (2026-06-12, post-Opus-4.8 review)

Opus 4.8 Max raised a sharper concern during plan-v3 review: *"shipped + policy-unresolved + reachable in deployed configs = possible live compliance gap, not a deferred design question."* That reframing required verifying actual reachability before sustaining ADR 0002's "voice ships as-is" disposition. Verification ran 2026-06-12.

> **THIS ENTIRE SECTION IS SUPERSEDED. Its finding is false.** Retained per this ADR's own audit-trail principle — deletion erases the mistake. The correct finding is in the [CORRECTION](#correction-2026-09-13--voice-is-unreachable-by-accident-not-by-design) below.

**Finding: voice is OPT-IN BY CONFIG, default OFF.** Specifically:

- **Backend:** `WhisperConfig.Enabled` gates `POST /v1/audio/transcribe`. Default = false (no `[whisper]` section in `config.example.toml`). Deployment operator must explicitly enable. — **FALSE.** There is no mechanism by which an operator can enable it. See the CORRECTION.
- **Frontend:** `useVoiceAvailability()` hook (`apps/desktop/src/features/chat/hooks/use-voice-availability.ts`) probes the backend health check. `VoiceInputButton` only renders when `voiceAvailable === true`. If backend is disabled, the button is invisible — not greyed-out, not "coming soon," not present.
- **Net:** A deployment that does not explicitly turn whisper on gets zero voice surface — no button, no endpoint, no audio path reachable from any user action.

**What this means for ADR 0002's disposition:** the "default-off-until-ruled" posture Opus advocated is **already implemented in the codebase, by config design, not by accident.** No emergency flag-gate-off work is required. Federally-fit deployments that haven't enabled whisper are already not-reachable.

**What this does NOT change:**

- The harden list in this ADR still applies to deployments that *do* enable voice (audit-chain audio events, classification-aware audio storage, hard-disable OpenAI in federal builds, deployment-build voice gate).
- The JAG records-determination conversation is still owed — for the case where a deployment wants to turn voice on.
- The "discoverable voice settings" item (toggle in settings with classification context for users in mixed environments) still applies.

**Status update:** ADR 0002 remains the current disposition. No ADR 0003 needed. Documenting the reachability verification here keeps the trail honest about what was checked and when.

**Methodology note (for the audit trail):** This verification took less than 10 minutes — read the config example, grep for the flag, read the hook. It would have been cheap to do *before* Opus's review and would have closed the reachability question in round 4. Lesson reinforces the v3.1 methodology rule: read the tests, trace the flag, grep the synonyms — *before* the next reviewer has to ask.

## References

- `docs/adr/0001-voice-deferred.md` — retracted predecessor, preserved for audit trail
- Historical parity plan v3 (2026-06-12, removed from working tree; preserved in private development history) — reflects voice as shipped
- Historical plan review (2026-06-12, removed from working tree; preserved in private development history) — review thread with codebase-inventory correction
- `go-server/internal/server/audio_handlers.go` — backend implementation
- `apps/desktop/src/features/chat/components/voice-input-button.tsx` — frontend implementation

---

## CORRECTION (2026-09-13) — voice is unreachable BY ACCIDENT, not by design

**Author:** agent 50V, wave 50. **Ledger rows:** `FINISH.md` P3-73, P3-74, P3-76, P3-101, and P3-16 which this supersedes. **Method:** built `go-server/cmd/serve` on a development branch, ran it against a redirected `HOME` on port 18950, and asked it.

### What was claimed, and what is true

| the 2026-06-12 REACHABILITY VERIFICATION said | measured 2026-09-13 |
|---|---|
| "`WhisperConfig.Enabled` gates the endpoint. Default = false … **Deployment operator must explicitly enable**" | **There is no switch.** `WhisperConfig` is a declared type that the shipped binary never assigns. The one `server.ServerConfig{…}` literal in `cmd/serve/main.go` has 42 fields and `WhisperConfig` is not among them. There is no `[whisper]` section in `config.example.toml`, no `RIGRUN_WHISPER_*` environment variable anywhere in the tree, and `cmd/serve` never reaches the TOML loader for one. Repo-wide, the only assignments to `WhisperConfig` are in `audio_handlers_test.go` and `audio_containment_test.go`. |
| "`VoiceInputButton` only renders when `voiceAvailable === true`" | True, and it is the only load-bearing sentence in that section. `GET /health` returned `['cache_enabled','cache_entries','cache_hit_rate','chat_backend','cloud_status','fips_available','fips_mode','memory_status','ollama_status','rolling_alias','status','version']` — **no `whisper` key**, because the handler holds it as a pointer with `omitempty` and nothing ever populates it. |
| "A deployment that does not explicitly turn whisper on gets zero voice surface" | True of **every** deployment, because none can turn it on. `POST /v1/audio/transcribe` → `503 · "audio transcription not configured"`. So does `POST /api/v1/audio/transcribe`. |
| "the default-off-until-ruled posture … is **already implemented in the codebase, by config design, not by accident**" | **Backwards.** It is implemented *entirely* by accident. There is no config design; there is an unassigned struct field. |

### Why the distinction matters, and is not pedantry

A default-off switch and an unwired field produce the same behaviour today and **opposite** behaviour tomorrow. The ADR's disposition — *"no emergency flag-gate-off work is required"* — was reached on the strength of a control that does not exist. It happened to land on the safe answer. It would have landed on the same answer if the field had been wired to `Enabled: true`.

And the day somebody assigns that field, four independently sufficient defects go live at once, none of which this ADR's harden list mentions:

1. **The packaged app denies the microphone unconditionally.** `electron/main/window.ts:422` excepts only `clipboard-sanitized-write` and calls `callback(false)` for every other permission, so `getUserMedia` rejects with `NotAllowedError` and no OS prompt appears. (P3-74)
2. **The voice error channel has no listener.** `voice-input-button.tsx:294` dispatches a `rigrun:toast` `CustomEvent`; a repo-wide grep finds three hits, all in that one file, and zero listeners — while the real toast store is mounted and used by four other modules. "Microphone access denied", "Failed to start recording" and "Transcription failed" all go nowhere. (P3-74, P3-101)
3. **Whisper cannot read what the client records.** The client captures `audio/webm;codecs=opus`; the handler passes the upload straight to the binary with no transcode anywhere. (P3-76)
4. **The 120-second cap silently discards the recording** — two auto-stop timers race and the loser resolves nothing. (P3-76)

That is the real reason not to enable voice, and it is a *capability* reason, not a *policy* reason. The JAG questions in this ADR are downstream of a feature that does not work.

### What the methodology note got right, painfully

The 2026-06-12 note closes: *"read the config example, grep for the flag, read the hook."* Two of those three were done. **The third — grep for the flag — was not run against `WhisperConfig` itself**, and it is the one that would have shown the field appearing only in test files. The lesson the note draws is correct; the note is evidence that stating a lesson is not performing it.

### Disposition

- **Voice ships disabled, and the honest form of that is what already happens:** the backend omits `whisper` from `/health`, the client reads that as a determinate "no", and the microphone renders as nothing at all. No control, no promise, no "coming soon" — the state this repo asks for when a capability is unreachable.
- **This is pinned, so it cannot silently change.** `apps/desktop/src/features/chat/services/__tests__/p3-73-voice-is-unreachable-and-the-adr-says-so.test.ts` reads `go-server/cmd/serve/main.go` and `go-server/config.example.toml` and fails the moment either acquires a whisper knob — with a message naming the four blockers above. Wiring whisper is then a deliberate act that has to answer for them, instead of a one-line change whose consequences are discovered by a user.
- **Do not delete the backend path.** It is 503-ing correctly with a specific reason, it is now containment-tested (P0-82), and it is the thing a future voice implementation attaches to. A dead *control* is a lie; a dead *route that refuses by name* is not.
- **The harden list above still applies** — and gains a fifth item ahead of the other four: *make the feature work at all before making it compliant.*

### Owed elsewhere, not fixed here

`go-server/openapi.yaml:4054` carries the same false claim in a comment — *"whisper.status, which every backend sends"*. No backend sends it. That file belongs to the Go lane this wave; it is reported rather than edited. The correct wording is *"whisper.status, which a backend sends only when transcription is configured — which no shipped build can be"*.

---

## RESOLUTION (2026-09-14) — voice has a switch, the four blockers are answered, and the round trip runs

**Author:** agent 52V, wave 52. **Ledger rows:** `FINISH.md` P3-73, P3-74, P3-76,
P3-101, P3-479, and P0-194 which governs the shape of the fix.

The CORRECTION above closes by saying the harden list "gains a fifth item ahead
of the other four: *make the feature work at all before making it compliant*."
That item is this section.

### The accident is now a decision

`config.Config` has a `[whisper]` section, `cmd/serve` builds a
`server.WhisperConfig` from it, and `config.Default()` states
`Whisper.Enabled = false`. Off is still the answer a deployment that says
nothing gets — but it is a **default** now, which is what the 2026-06-12
verification claimed and could not have been true. Wiring the field to `true` no
longer produces a microphone that fails on every click, because the server
**resolves** the configuration before it advertises it: `ResolveWhisper` looks
for the engine and the model, and `/health` reports

| state | `whisper` key | meaning |
|---|---|---|
| nobody configured voice | **absent** | determinate no. The desktop renders no microphone — unchanged behaviour, now by design |
| engine and model found | `status: "enabled"` | a microphone that appears is one that can transcribe |
| switched on, cannot run | `status: "disabled"` + `reason` | **the state that did not exist before there was a switch** |

That third row is the load-bearing one. Before, "off" and "broken" were the same
fact because the only way to reach "off" was for nobody to have asked. Reporting
a broken setting as an absent key would hide it behind the same silence as an
unused feature, so it carries a sentence naming the missing part, and that
sentence reaches the composer's inert microphone, the settings panel and the
503 body.

### How it is switched on, which is the part that is a judgement call

**Not by editing a TOML file.** A `[whisper]` section on its own would have made
voice switchable and left it undiscoverable — which is the defect P3-73 started
as, one layer down — and it would break the owner's standing rule directly
(P0-194: *RigRun does its own setup and never sends a user to another
application*; a text editor is another application, and P0-354 is filed against
the best-worded refusal in the product for ending in exactly that sentence).

So the switch has a surface, and the TOML section is where that surface
**writes**:

- `GET /v1/voice/config` — what voice is set to, what it resolves to on this
  machine, and what RigRun found without being told: an engine on `PATH`, an
  engine in its own directory under the data directory, the models it can see.
- `PUT /v1/voice/config` — applied to the running server with no restart, then
  written back to `~/.rigrun/config.toml` through the same read-modify-write the
  CLI and `SetParanoidMode` use, so the three surfaces cannot hold three ideas
  of where the setting lives. **Turning voice on when it cannot run is refused
  with 409 and the reason** rather than accepted and reported as broken
  afterwards — a toggle that switches on and produces no microphone is a control
  lying about its own state, and the moment the user is looking is the moment to
  say so.
- **Settings → Capabilities → Voice input** drives both. It is a section rather
  than a fourteenth top-level tab, because a dictation switch does not earn a
  top-level destination.

`RIGRUN_WHISPER_ENABLED` / `_ENGINE` / `_BINARY` / `_MODEL_DIR` / `_MODEL` cover
the headless and fleet cases, which have no desktop app to click.

### The four blockers

| # | blocker | what was done | what fails if it is undone |
|---|---|---|---|
| 1 | `window.ts` denied `media` unconditionally | the grant is narrow on both axes: `mediaTypes` must contain `audio` and must **not** contain `video`, and the requesting URL must pass `isAllowedInAppNavigation`. `setPermissionCheckHandler` is set too, because Electron's default for the synchronous check is ALLOW and leaving it unset had the two gates disagree | `shell-security-controls.test.ts` → *"grants the microphone to in-app content, audio only, and nothing else"* |
| 2 | `rigrun:toast` had zero listeners | one import swap to the `toastStore` four other modules already use. No event, no second mechanism | `voice-toast-channel.test.tsx` — asserts the message lands in the store **and** that nothing is dispatched into the void |
| 3 | nothing transcoded `audio/webm;codecs=opus` | the renderer converts to 16 kHz mono 16-bit WAV before upload (`toWavPcm16Mono`), because Chromium already has an Opus decoder and a resampler — a server-side ffmpeg shell-out would make voice depend on a binary RigRun cannot assume and the user cannot add without being sent somewhere. The server refuses a non-RIFF upload **by name**, so a transcode regression does not read as an engine failure | `p3-76-voice-blockers.test.ts` (header, byte for byte) + `TestLocalTranscriptionRefusesAWebmUploadByName` |
| 4 | two 120-second timers raced and the loser dropped the audio | one timer, in the service, and reaching the cap hands the stop **back** to its owner so it goes through the same promise a click does. A stop nobody was waiting for records why, so audio never goes nowhere silently | `p3-76-voice-blockers.test.ts` → *"hands the stop back to its owner instead of stopping behind its back"* and *"runs exactly one timer"* |

A fifth defect closed with blocker 3: `transcribeLocal` estimated duration as
`fileSize / (16000 * 2)` — a raw-PCM formula applied to compressed Opus,
roughly an order of magnitude low, reported to the client as fact. The server
reads the WAV header now.

### What is proven, and what is not

`TestVoiceGoesFromOffToTranscribingThroughTheHTTPSurfaceAlone` drives the whole
mechanism and nothing else: a server with voice off, turned on through the
settings endpoint, `/health` flipping to `enabled`, a recording posted to the
transcribe route and coming back as text — with no struct field written by hand.

**The engine in that run is a stand-in, and that is stated rather than hidden.**
It proves every line of RigRun's own path — configuration, resolution, health,
routing, containment, the argument vector, the response, the composer. It does
**not** prove whisper.cpp's speech recognition, which is a third party's job.
No whisper.cpp binary and no `faster-whisper` server was reachable on the
machine this ran on, and the brief forbade installing one without saying so
first, so that half is reported as **could not check** rather than claimed. The
run's own log sits in an internal, unpublished review; the part of it that
bears on this decision is the paragraph above, and the behaviour it describes
is re-derivable from `go-server/internal/server/p3_73_voice_can_be_enabled_test.go`
and `apps/desktop/src/features/chat/services/__tests__/p3-73-voice-can-be-enabled.test.ts`,
both of which a clone contains. (66A: this sentence used to be a path into a
gitignored directory, which sent every reader of a public ADR to a document
they cannot obtain.)

### Still owed

- **`setup:install-whisper`.** This is the honest limit of what was built: a
  machine with no whisper.cpp anywhere still cannot turn voice on, and the
  panel says so in a sentence with no URL and no command in it. The complete
  P0-194 answer is an installer alongside `setup:install-ollama`, carrying
  P0-301's confirmation, size, progress and cancel. Filed, not pretended.
- The **JAG questions above are now live** rather than hypothetical, because
  audio can actually be captured. Item 3 of the harden list (a compile-time
  voice gate for classified deployment targets) is the one that changes
  character: there is now something to gate.
- `go-server/openapi.yaml` no longer carries the *"whisper.status, which every
  backend sends"* claim's practical falsehood — a backend can send it now — but
  the comment should be re-read for tone by whoever owns that file next.

### The live run, and the regression it hid

Everything above was driven against `cmd/serve` built from this tree, on a
redirected `HOME`, ports 18952-18955. Six measurements, in order:

1. Fresh start: `/health` carried **13 keys and no `whisper`**.
2. `PUT {"enabled":true}` with no engine → **409** with the reason; `/health`
   still had no `whisper` key, so a refused toggle is not applied.
3. A model dropped into `<dataDir>/whisper/models` flipped `can_enable`
   **false → true with no restart**.
4. `PUT` with an engine → **200**; `/health` →
   `{"status":"enabled","model":"base.en","mode":"local"}`.
5. A real 1-second 16 kHz mono WAV → **200**,
   `{"text":"…","duration_secs":1.0010625}`, scratch directory empty after.
   A real `libopus` WebM → **400**, refused by name.
6. Restart: the setting came back from `~/.rigrun/config.toml`. Engine moved
   away, restart: `status:"disabled"` with a reason.

**A regression in this work bricked startup for every user before that run
happened, and it is the most useful thing here.** `SetWhisperConfig` took
`s.mu`; `NewServerWithConfig` calls it while holding `s.mu` for its whole body.
Go mutexes are not reentrant, so the constructor blocked on itself and never
returned — the server sat at `BOOT_PHASE | building-routes` forever and the
desktop showed "Starting the API" permanently, **unconditionally**, because
`WhisperConfigFromFile` always returns a non-nil pointer. A pre-whisper build
reached chat in ~2,400 ms; the tree carrying the bug was still
`{"status":"starting","phase":"building-routes"}` at 181,145 ms at ~0.09 CPU.

**`go build` passed and the entire unit suite passed.** Every existing test
built its server with `NewServer(0)` and then called `SetWhisperConfig` — the
path with no lock held — so nothing in the unit suite ever went through
`NewServerWithConfig` with a whisper config. The only instrument that could see
it was the boot-gate e2e in `cmd/serve`, which takes four minutes to fail.

The fix is `setWhisperConfigLocked`, and the guard is two new tests that take
the constructor path with a 10-second timeout, so a self-deadlock fails a test
in ten seconds instead of stalling a suite with no attribution. One of them
passes several optional dependencies rather than only `WhisperConfig`, because
the specific bug was voice's and the **class** is "a constructor holding a lock
calls a public setter that takes it".
