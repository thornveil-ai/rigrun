# ADR 0001 — Voice input deferred pending records determination

**Status:** RETRACTED 2026-06-12 (same day) — superseded by ADR 0002. Implementation was already shipped at write time; the engineering deferral premise was wrong. The policy questions enumerated below are still valid and now apply to existing shipped code, not future work.

**Date:** 2026-06-12
**Decision owner:** Jesse Morgan
**Reviewers:** Claude Code (Opus 4.7), Fable 5 Max
**Supersedes:** N/A
**Superseded by:** `docs/adr/0002-voice-policy-questions-against-shipped-impl.md`

---

## RETRACTION NOTICE (2026-06-12, same day)

**What was wrong:** This ADR was drafted as a *deferral* — "voice deferred pending records determination, no audio capture path in v1." That premise was false. A post-write codebase inventory found voice already implemented end-to-end:

- Backend: `go-server/internal/server/audio_handlers.go` with `WhisperConfig` (local Whisper or OpenAI), 25MB upload limit, `TranscriptionResponse`, `POST /v1/audio/transcribe`
- Frontend: `apps/desktop/src/features/chat/components/voice-input-button.tsx` with hold-to-record button, waveform visualizer, duration badge, 120s auto-stop
- `services/voice-service.ts` glue layer

**How this happened:** I drafted the claude.ai-parity plan v1 from a screenshot audit without reading the backend first. Fable 5's review of v1 accepted the "voice not yet built" premise and produced strong reasoning for cutting it. Both rounds of analysis were rigorous *given the false premise.* Neither of us verified the premise.

**What stays valid from the original ADR:** Every policy question in the "Open policy questions" section is still real. They now apply to *existing shipped code* — which arguably is the more urgent posture, because the records-determination conversation is now overdue rather than pre-emptive.

**What this means going forward:** See ADR 0002 (drafted same day). Voice ships as it stands. The JAG conversation is now retroactive: the records-determination question gates *continued* use, not initial implementation. If the determination lands negative for retention, the path forward is "what we change about the shipped implementation," not "what we cancel before building."

**Why we left this file in the repo instead of deleting it:** The audit trail principle — *"reviewed, no findings is itself an entry the trail can use"* (Fable 5, 2026-06-12) — applies double when the finding is *we got it wrong.* Deleting the file would erase the mistake. Keeping it with this retraction notice documents how the error was made and caught. Future contributors reading the decision chain will see both the wrong call and the correction.

---

# ORIGINAL ADR CONTENT (below) — preserved verbatim for audit trail. Do not act on this content. See ADR 0002 for current posture.

---

## Context

The claude.ai vs RigRun audit (2026-06-12) identified voice input as a discoverability gap relative to consumer Claude. The initial parity plan v1 proposed a Phase 10 with hold-to-record + voice mode overlay at ~6 hours estimated effort. Plan review by Fable 5 Max revised the engineering estimate to 12-20 hours and surfaced two policy gates that sit upstream of the engineering work.

## Decision

**Voice input is deferred from v1.** No `<button>`. No "coming soon" stub. No grayed-out microphone icon. The composer ships without an audio-capture affordance until the policy questions enumerated below have JAG-level answers.

## Reasoning

Three reasons, in order of weight:

### 1. The policy gate is sequential, not parallel

If the records-retention determination concludes that captured audio is a retained record, the entire data pipeline changes shape:

- Audio storage: where, what encryption-at-rest, what retention period
- Audit chain entries for binary blobs (the current chain assumes structured text events)
- Backup posture for binary data at federal classification levels
- Discoverability for legal hold

Building the audio capture path before the policy answer means building on a guess. The guess is more likely to be wrong than right because the conservative answer (audio is a record) is the federally common one.

### 2. The parity frame fails on deployment environment

The claude.ai-parity audit is a *discovery lens* for the backlog — useful for identifying gaps. It is not a *requirements list*.

A meaningful fraction of RigRun's differentiated users sit in spaces where:
- Microphones are physically restricted (SCIFs, classified workspaces, secure facilities)
- Microphones are policy-restricted (TEMPEST controls, technical security policy)
- Speaking to a computer in shared classified workspace is operationally inappropriate

In those environments, "no audio capture path" is not a missing feature — **it is a listable security property.** The federal context disposes of the parity proposal here.

### 3. UI debt invites premature accreditor questions

A "coming soon" mic button is a *promise in UI form.* A grayed-out microphone icon in a screenshot invites the accreditor question:

> "What does your system do with audio?"

before there is an answer. The minimum-viable steelman (desktop-only, behind a feature flag, hold-to-record with discard-on-release) fails on the same gate: the records-question attaches at first audio capture, flag or no flag.

## Open policy questions (the JAG conversation starter)

These must be answered before voice work can be unblocked:

1. **Records determination.** Does captured user audio constitute a federal record under applicable retention requirements? If yes, what category?
2. **Classification handling.** If a user speaks classified information, is the captured audio treated at the classification level of the conversation, the highest-classification-utterance, or marked separately?
3. **Retention duration.** If captured audio is retained, for how long, and what is the destruction process?
4. **Audit chain integration.** If audio is retained, does it land in the existing HMAC-chained audit log (which currently assumes structured text)? What's the schema?
5. **Transcript-vs-source.** Is the audio retained, only the transcript retained, or both? Does the transcript inherit the classification of the speech act?
6. **Microphone-on-by-default.** What does the OS/browser permission state look like at the federally-fit deployment baseline? Are there environments where capture is policy-prohibited even with user consent?
7. **Cross-border / cleared-foreign-national considerations.** If voice is used, does the speaker identity become PII tied to the recording?

## Open engineering questions (the design sketch, when unblocked)

Documented now so they're not re-discovered at unblock time:

### STT locality

- **Local Whisper-class model on the same GPU as the 122B:** contention for VRAM. Likely needs scheduled inference or a separate small GPU.
- **Local distil model on CPU:** acceptable latency for short utterances, poor for long-form. VAD vs PTT decision affects this.
- **Local distil model on a second small GPU:** budget question.
- **External STT API:** out of scope — violates the local-first / no-frontier-APIs posture.

### Capture pattern

- **Hold-to-record** (push-to-talk): clearest user intent signal, simplest permission story. Pairs naturally with the audit-chain "speech act with explicit user trigger" story.
- **Voice mode (continuous VAD):** richer UX but harder permission story, harder records story, mobile-Safari quirks.

For v1 (when unblocked): hold-to-record only. Voice mode is its own follow-on decision.

### Browser compatibility

- Desktop Chromium: MediaRecorder API stable.
- Desktop Safari: MediaRecorder shipping but with format quirks (webm vs mp4 codec defaults).
- Mobile Safari: permission churn, format quirks, autoplay restrictions interact with playback if any.

### Audit chain extension

If audio is retained, the audit chain entry schema needs:
- `actor_type` (already added in Phase 0 of the parity plan)
- `media_type: "audio"`
- `media_uri` (with classification-aware storage path)
- `transcript` (if transcription happened) — itself classified
- `capture_method: "hold_to_record" | "voice_mode"`
- `device_id` (or `device_class` if PII concerns)

## Alternatives considered

### A. Ship voice in v1 with a runtime feature flag, no records-policy answer

Rejected. The records question attaches at first audio capture. A flag doesn't move the question; it only changes who triggers it (developers in testing instead of users in production). Building before the answer means building the wrong storage/audit pipeline with non-zero probability.

### B. Ship a "coming soon" stub button

Rejected. UI debt, accreditor-question-magnet (see Reasoning #3), and a promise we can't predict whether we'll keep. The ADR is the parity-preserving artifact, not the button.

### C. Ship desktop-only push-to-talk, transcript-only-retained, discard-audio-on-release

Rejected for v1 *because* it requires a policy pre-decision that "transcript-only-retained satisfies records requirements when the speech act is captured for system input." That pre-decision is JAG-level. If it lands and the answer is yes, this becomes the v2-unblock design sketch — but the pre-decision is the unblock, not the engineering.

### D. Cut entirely, write this ADR

**Accepted.** Costs ~1 hour of writing. Gives the JAG conversation a concrete starting point. Satisfies the "we thought about it" instinct. Answers *"why no voice?"* in the audit-native way. Slots into the existing decision chain.

## Consequences

- **Positive:** No accreditor-question liability at parity-screenshot time. No premature commit. Policy work proceeds without a fait-accompli engineering bet driving it.
- **Negative:** Visible feature gap vs claude.ai in side-by-side demos for non-federal audiences. Acceptable trade for the user-environment fit and the audit-clean posture.
- **Reversible?** Yes. This ADR is superseded when records determination lands. The Phase 10 spec lives intact in the parity plan v1/v2 for re-activation, with the engineering already estimated and the open questions enumerated.

## When to revisit

Triggers for re-opening this ADR:

- Records determination lands (positive or negative result both unblock)
- A federal customer explicitly requires voice and accepts the policy delta in writing
- The deployment-environment assumption changes (e.g., consumer-channel deployment for non-federal use)
- A demo opportunity makes a "voice-capable on enclave-isolated build" worth the engineering bet (with the policy carve-out explicitly documented for that build)

## References

- Historical parity plan v2 (2026-06-12, removed from working tree; preserved in private development history) — Phase 10 entry, replaced by reference to this ADR
- Historical plan review (2026-06-12, removed from working tree; preserved in private development history) — review-round-2 voice commit
- Historical parity audit (2026-06-12, removed from working tree; preserved in private development history) — original audit identifying voice as a discoverability gap (audit item #3)
