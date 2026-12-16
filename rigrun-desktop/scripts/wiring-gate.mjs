// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * WIRING GATE — an SSE event with no other half fails the build, and every
 * other zero-consumer declaration the gate can see is counted in the open.
 *
 * ===========================================================================
 * WHY THIS EXISTS (FINISH.md: GATE-ZEROCALLER / P3-159 / P3-186 / P3-199, wave 37)
 * ===========================================================================
 * "Built but never joined" is this repository's other dominant defect: a
 * complete, typed, tested subsystem with nothing calling it. Twelve waves have
 * found instances one at a time and every one of them compiled:
 *
 *   TruncateForContext, CodeModeController, loadArtifacts   zero callers each
 *   importExportFile          an endpoint whose first caller arrived in wave 30
 *                             and whose first BUTTON arrived in wave 33
 *   initSecureStorage +       both halves of one built bridge, each with zero
 *   storage-encryption.ts     callers on its own end
 *   SelectModel/RecordFeedback A/B testing never split traffic and declared
 *                             Model A the winner at zero requests
 *   onShareConversation       declared, threaded to the header, never passed by
 *                             any caller, so Share never rendered
 *   SynthesisPrompt           a zero-caller duplicate enforcing a citation
 *                             quota on a prompt no model ever saw
 *   runGoal, ProviderHealth.IsAvailable, ChatStore.DeleteConversation
 *
 * scripts/orphan-check.mjs already makes one shape of this uncreatable: a
 * MODULE no product entry point can reach. That gate is green over 477 modules
 * and it did not catch a single item in the list above, because every one of
 * them lives INSIDE a module the product does reach. The unit of this defect is
 * the declaration, not the file.
 *
 * ===========================================================================
 * WHAT THIS GATE DELIBERATELY DOES NOT COVER — READ THIS BEFORE TRUSTING IT
 * ===========================================================================
 * Stated first, and above the rules, because 36H's contract gate is right that
 * the coverage statement is worth more than the coverage.
 *
 *   * ONLY RULES 1-3, 8 AND 9 FAIL THE BUILD. Rules 4, 5 and 6 are measured, printed on
 *     every run, and do not fail: 21 props never passed, 2 useState values
 *     never read, and 359 Go declarations with zero references (116 of them in
 *     internal/security). The full argument is at `const census` below; the
 *     short version is that gating them today needs either a 382-entry
 *     exemption list or a scope drawn around whichever files happen to be
 *     clean, and both are the baseline this gate exists to avoid. The counts
 *     print on a PASS so the number stays visible, and they are the numbers
 *     this script printed on the day it was written — if they have drifted,
 *     run it and see, because the tool is the authority and this is prose.
 *
 *   * TYPESCRIPT EXPORTS WITH NO IMPORTER ARE NOT GATED. Measured on the tree
 *     this was written against: 351 of 1,201 exported names in the subject are
 *     never imported by name anywhere. Most are type aliases used only inside
 *     their own file, Next.js route conventions (`metadata`, `RootLayout`), and
 *     barrel re-exports through `stores/index.ts` that every consumer bypasses.
 *     Turning that on today would need a 351-entry grandfather list, and a
 *     grandfather list is the failure mode this gate exists to prevent (Wave 31:
 *     baselines absorb signal). The Go half of the same question is MEASURED
 *     (RULE 6) and not gated, for the same reason at ten times the scale.
 *     Shrinking either is a row of its own.
 *
 *   * NO DATAFLOW BELOW THE EVENT NAME. This gate matches names and shapes.
 *     RULE 9 (P0-950) is the one exception and it is a narrow one: it follows
 *     the event NAME from a router's case arm to the callback that handles it,
 *     through `useRef` aliases, and it abstains wherever that chain is not
 *     literal. It knows nothing about PAYLOADS. RULE 1/2 prove an
 *     event name has a case, RULE 9 proves the case can run, and none of the
 *     three says anything about whether the payload the
 *     handler reads is the payload the server sends. P3-165's finding — the
 *     server sends `isolation`/`runs_code_on_host`/`risk_level` on
 *     `tool_pending_approval` and the dialog rendered none of them — is a
 *     PRODUCER AHEAD OF ITS CONSUMER at field granularity, and this gate is
 *     blind to it. A field-level gate is a bigger job than one wave.
 *
 *   * RULE 4 SEES JSX ONLY. A component rendered through
 *     `React.createElement`, through a registry of components keyed by string,
 *     or by cloning an element and injecting props, has call sites this gate
 *     cannot see. It reports such a component as having ZERO call sites and
 *     skips it rather than guessing (a component with no call site is
 *     orphan-check's question, not this one).
 *
 *     IT USED TO SEE `.tsx` ONLY, WHICH IS A DIFFERENT AND WORSE THING, and
 *     FINISH.md P0-207 is that repair. Two loops carried `if
 *     (!f.endsWith('.tsx')) continue;` BEFORE any counter -- one collecting
 *     call sites, one collecting prop declarations -- and `walk()` hands back
 *     `.js`, `.jsx`, `.mjs` and `.cjs`. So a control rendered from a `.jsx`
 *     file had zero call sites as far as THE GATE THAT EXISTS TO FIND
 *     UNRENDERED CONTROLS could tell, the summary line called the remainder
 *     "N TypeScript files", and nothing anywhere said four extensions had been
 *     dropped. The test is `JSX_CAPABLE` now (`.tsx`/`.jsx`), extension decides
 *     WHICH PARSER and never WHETHER TO LOOK, and BOTH exclusions are counted
 *     and printed on every run in the `wiring-gate: subject:` line -- including
 *     the `TEST_FILE` exclusion, which is a legitimate scope limit that was
 *     equally invisible. Verified by planting a `.jsx` call site and watching
 *     the JSX-tag count move.
 *
 *     WHAT IS STILL NOT LOOKED AT, as a number rather than a discovery: the
 *     non-JSX files RULE 4 cannot read for call sites, and the `.d.ts`
 *     declarations dropped before any rule. Both print. If the walked count and
 *     the accounted count ever disagree, the gate BLINDs (exit 2) rather than
 *     reporting a sweep it did not do.
 *
 *   * RULE 5 SEES `useState` ONLY. A `useRef` written and never read, a store
 *     field written and never read (`activeProjectId`, P3-150), and a
 *     `useReducer` state never rendered are the same defect and are not gated.
 *     The store-field half is genuinely hard: a Zustand field is read through
 *     a selector that may be constructed anywhere.
 *
 *   * RULE 6 IS TEXTUAL, NOT TYPED. It counts identifier occurrences in Go
 *     source with comments and string literals stripped. It therefore cannot
 *     distinguish two packages that both declare `Handler`; a name declared in
 *     one package and used in another counts as consumed even if the two are
 *     unrelated. That direction is SAFE (it under-reports, never fabricates)
 *     and it is why the rule finds only the OUTER shell of a dead cluster:
 *     P0-143's `ValidateAndEnforceClassification` had zero references, and
 *     `ValidateClassificationHeaders` beneath it had exactly one — the dead
 *     function above it. Peeling is iterative and that is by design; the run
 *     after a deletion finds the next layer.
 *
 *   * THE GO HALF IS NOT PACKAGE-SCOPED. `internal/` and `cmd/` are read as one
 *     namespace. See above.
 *
 *   * RULE 8 SEES ONE LEVEL, AND ONLY BY NAME. FINISH.md P3-285. It reads the
 *     object members of each preload bridge method's resolved value and counts
 *     renderer occurrences of each NAME. Two consequences, both stated rather
 *     than discovered:
 *
 *       - NESTED MEMBERS ARE NOT MEASURED. `chatBackend.detail` — the exact
 *         field P3-285 is about — is not a RULE 8 subject, because `detail` is
 *         a name hundreds of unrelated objects use and counting it would
 *         report a read that is not this field's. The composite PARENT is
 *         measured; the members inside it are the sanitiser gate's job
 *         (electron/main/__tests__/backend-health-sanitiser.test.ts), and
 *         that gate proves they cross, not that they are rendered. Nothing in
 *         this tree proves a nested IPC member is read by anyone.
 *
 *       - A NAME IS NOT A DATAFLOW. A renderer that declares its own unrelated
 *         `version` counts as reading the bridge's. That direction is SAFE
 *         (it under-reports, never fabricates) and it is the same trade
 *         RULE 6 makes in Go, for the same reason.
 *
 *     It is also ONE boundary — electron/preload/api.ts. Every other IPC
 *     surface, and every HTTP response the renderer fetches directly, is
 *     unmeasured by it.
 *
 *   * MOBILE IS NOT IN SCOPE. rigrun_mobile is its own repository (P5-9).
 *
 * ===========================================================================
 * THE RULES
 * ===========================================================================
 * RULE 0  DISCOVERY IS FATAL WHEN IT FINDS NOTHING. Every extraction below —
 *         Go SSE emitters, event names, dispatch switches, prop declarations,
 *         Go declarations — asserts a non-empty result and EXITS 2 if it gets
 *         one. That is P0-130's lesson: a gate that cannot perceive its own
 *         subject prints a confident pass. This is the first rule because
 *         every other rule is worthless without it.
 *
 * RULE 1  EVERY EMITTED SSE EVENT HAS A CONSUMER. FINISH.md P3-159. A server
 *         event name with no `case` in any client dispatch switch is the
 *         zero-caller defect on the event path, and until now nothing could
 *         see it: a new producer could ship with a dead consumer and nothing
 *         complained.
 *
 * RULE 2  EVERY CONSUMED SSE EVENT HAS A PRODUCER. FINISH.md P3-199, the same
 *         defect inverted, and the first thing this gate found.
 *         `research_query_refinement` and `research_synthesis_progress` were
 *         declared in `SSE_EVENT`, routed by `useStreamingChat`, handled in
 *         `useSendMessage`, written into `researchStore` through two store
 *         actions, typed on the Go side as `QueryRefinementData` and
 *         `SynthesisProgressData`, and fed by `RefinedSearch` — and no
 *         pipeline phase ever mapped to either name, so neither had left the
 *         server once. P3-199 removed all of it. `research_error` was the
 *         same shape with the opposite answer: its consumer was correct and
 *         valuable (it sets the research error state and marks the message
 *         metadata), a failure was arriving as ordinary report content reading
 *         "Research failed: ...", and the server now emits the event. Delete
 *         the dead one, wire the live one; the rule does not say which.
 *
 * RULE 3  EVERY SSE DISPATCH SWITCH HAS A LOUD `default`. P3-159's mechanism,
 *         and the reason the whole class is invisible on the event path: an
 *         unrecognised event is silently discarded. The arm must exist AND
 *         must reach a loud sink — a `console.` call, or the shared
 *         `reportUnhandledSSEEvent` — because `default: break` is the bug with
 *         a label on it. useStreamingChat's router said so in its own comment:
 *         "Unknown event types are silently ignored".
 *
 * RULE 4  EVERY DECLARED PROP IS PASSED BY SOME CALLER. FINISH.md P3-186 and
 *         P3-149. `onShareConversation` was declared, threaded to the header,
 *         and never passed — so Share never rendered. `onClear` is the same
 *         shape in the same file and SURVIVED the wave that fixed its twin,
 *         because the fix was to the instance and not to the class.
 *
 * RULE 5  NO `useState` VALUE THAT IS SET AND NEVER READ. FINISH.md P3-151:
 *         onboarding's `ConfigureStep` set `cloudKeyStatus` and
 *         `cloudKeyError` and rendered neither, so a failed cloud-key save was
 *         swallowed and the key was persisted as validated anyway. eslint
 *         flags an unused variable; it does not flag a written one nobody
 *         reads.
 *
 * RULE 6  NO GO DECLARATION WITH ZERO REFERENCES. FINISH.md P0-143 is the
 *         reason this rule is not optional: `ValidateAndEnforceClassification`
 *         was a SECURITY CONTROL with no caller and no test, and it was the
 *         only caller of the entire `X-Classification` allow-list. A dead
 *         security control is worse than an absent one because its name
 *         implies coverage.
 *
 * RULE 8  EVERY FIELD THAT CROSSES THE IPC BOUNDARY IS READ BY SOMEBODY.
 *         FINISH.md P3-285, and the half of the boundary no gate covered.
 *         `chatBackend` was set by the Go handler, declared in openapi.yaml,
 *         projected by the main-process sanitiser, typed on the preload
 *         bridge — and `use-backend-status.ts` dropped it on arrival. Zero
 *         renderer readers for a full day, with every gate green, because each
 *         of them proves a field CROSSES the boundary and none proves anything
 *         on the far side READS it. ENFORCED since P3-307, at 0 of 73.
 *
 *         It was 8 of 80 when written, and P3-307 closed every one rather than
 *         listing them. What it found is worth keeping:
 *
 *           `rollingAlias`  THE LIVE ONE. P3-82 added it so the desktop would
 *                           stop inferring backend identity from a port probe,
 *                           and the desktop was still inferring: lib/api.ts and
 *                           hooks/use-backend-status.ts each hardcoded port
 *                           8096. The server can MOVE that port
 *                           (RIGRUN_ROLLING_MEMORY_PORT) and can report
 *                           `bound: false` when a stranger holds it — in which
 *                           case the probe SUCCEEDS against the stranger, no
 *                           banner fires, and chat completions were POSTed
 *                           there. A green probe was the failure mode. Joined.
 *           `fipsMode`      All four P3-77 fields, joined to
 *           `fipsAvailable` features/sidebar/system-status-card.tsx — the
 *           `cacheEntries`  "what actually works right now" surface, which
 *           `cacheHitRate`  already called getHealth() and already threw these
 *                           away on arrival. They could NOT be deleted instead:
 *                           backend-health-sanitiser.test.ts pins the
 *                           sanitiser's key list to openapi.yaml and the
 *                           preload declaration mirrors that list by hand, so
 *                           dropping a field re-creates P3-77's silent
 *                           truncation with a different name on it.
 *           `minDesktopVersion`  DELETED. The one with NO PRODUCER EITHER:
 *                           'backend:version' fetched /health, not /v1/version,
 *                           so the compatibility floor this field declared
 *                           could never have been filled in by anything. RULE 8
 *                           measures the consumer side and found a field with
 *                           no side at all.
 *           `backendReady`  DELETED with `setup.systemInfo`, whose whole method
 *                           had zero renderer callers and which was a THIRD
 *                           projection of GET /health.
 *           `authorizationUrl`  DELETED from the return type. The main process
 *                           opens the browser itself; handing the renderer a URL
 *                           carrying the code_challenge and the state nonce is
 *                           the opposite of what AUTH-C03 is for.
 *
 *         WHAT THAT LAST ONE DID NOT FIX, stated rather than left to be found:
 *         the ENTIRE `oauth` bridge — `startFlow`, `exchangeToken`,
 *         `cancelFlow` — has zero renderer callers, and
 *         settings-connectors-tab.tsx says so in its own comment ("connector
 *         CRUD works, but no OAuth"). RULE 8 saw one field of it because
 *         `authorizationUrl` is a name no renderer utters; `state` beside it is
 *         the identical defect and is invisible, for the reason in the
 *         blind-spot list above. A zero-caller BRIDGE METHOD is a rule this
 *         gate does not have.
 *
 *         THAT ZERO-CALLER IS NOW DELIBERATE, AND REGISTERED ELSEWHERE.
 *         FINISH.md P0-206 settled it: OAuth is not a v1 feature, so the
 *         product does not offer it, and the AUTH-C03/AUTH-M05 remediation
 *         these channels carry is kept rather than deleted with them. It is NOT
 *         listed in EXPECTED_UNCONSUMED below, because an entry there whose
 *         rule does not exist would be a stale entry, and a stale entry fails
 *         the run (RULE 7) — which is the discipline, not a loophole. The
 *         registration lives where the rule that would catch it would look:
 *         the header of electron/main/ipc/oauth.ts, and
 *         electron/main/__tests__/p0-206-oauth-is-deliberately-unreachable.test.ts,
 *         which fails if a handler is removed AND fails if a renderer starts
 *         calling one without that record being rewritten. Whoever adds the
 *         missing bridge-method rule to this gate should exempt `oauth.*` with
 *         a pointer to that file — and should expect company: the `credentials`,
 *         `file` and `storageEncryption` surfaces are the same shape and are
 *         FINISH.md P3-110, not this row.
 *
 * RULE 9  A CASE ARM IS REACHED, NOT MERELY PRESENT. FINISH.md P0-950, and the
 *         hole under RULE 1. RULE 1 qualifies a consumer as a switch with a
 *         case label; it has no model of whether the event can ARRIVE there.
 *         `useSendMessage.ts` carried a full `case 'codegen.isolation'` arm --
 *         the notice the server emits at the instant sandboxing FAILS and
 *         generated code falls back to the HOST machine, sent while the code
 *         runs so the user can stop it -- and `useStreamingChat.ts` forwarded
 *         four codegen events, not five. The arm could not run. RULE 1 called
 *         the event consumed, and the EXEMPTION that had tracked it as a named
 *         debt was deleted on that certificate. `tool_always_allow_granted` was
 *         the same shape through the same router.
 *
 *         The analysis is scripts/lib/sse-routing.mjs. Each dispatch switch is
 *         either an ENTRY POINT (its discriminant is read off the wire, or one
 *         of its callers hands it an unconstrained value) or DOWNSTREAM (its
 *         event name is a parameter some router fills in). A finding is a
 *         (event, switch) PAIR: the switch has the case, and every call site
 *         that can reach it is narrowed to a label set that excludes the event.
 *         The unit is the pair rather than the event because an event the
 *         ROUTER also has a case for would otherwise certify a downstream arm
 *         that is gated shut -- measured, by mutating the analysis and watching
 *         the gate stay green (scripts/__tests__/p0-951-*.test.ts).
 *
 *         IT ABSTAINS RATHER THAN GUESSES, and says so on every run. A handler
 *         whose caller cannot be resolved, a caller outside any dispatch arm,
 *         an argument that is not textually the discriminant -- each is
 *         "cannot check", printed beside the OK line with the switches named.
 *         Two of those abstentions are fatal instead: zero downstream switches,
 *         or zero resolved router call sites, exit 2 as BLIND.
 *
 * RULE 7  EXEMPTIONS ARE CHECKED AND MUST SHRINK. Every entry in
 *         EXPECTED_UNCONSUMED carries a reason and what would make it
 *         deletable, and the run FAILS when an entry stops being true. Copied
 *         from orphan-check.mjs, which took it from reachability.spec.ts — the
 *         only exception lists in this repo that have not decayed.
 *
 * Usage:
 *   node scripts/wiring-gate.mjs                  # fail on an unconsumed declaration
 *   node scripts/wiring-gate.mjs --report         # print the full classification
 *   node scripts/wiring-gate.mjs --census-ratchet # fail when the RULE 4/5/6 census GROWS
 *   node scripts/wiring-gate.mjs --update-census  # regenerate scripts/census.lock
 *
 * THE CENSUS RATCHET -- FINISH.md P0-235.
 *
 * RULES 4, 5 and 6 measure 587 things and enforce none of them, because
 * landing 392 Go deletions is a multi-wave mechanical sweep and demoting them
 * to a printed number was the honest interim. The ratchet is what gives the
 * report teeth WITHOUT deleting anything first: `scripts/census.lock` records
 * the census as a committed SET of `kind\0id` lines, and `--census-ratchet`
 * fails only on ADDITIONS, naming them.
 *
 * It is not the exemption list this gate's header rejects. A ceiling excuses
 * nothing and names nothing; it only forbids adding.
 *
 * WHY THE LOCK IS NOT IN THE SAME COMMIT AS THE CODE, which is the whole
 * reason this row sat open for three waves: a lock generated while other lanes
 * have edits in flight records their half-finished state as the permanent
 * floor, which is worse than no lock. 47H recorded that objection and wave 68
 * reproduced it -- the census moved by fifteen with nobody sweeping, and moved
 * again mid-wave because a lane added two Go test files. So the mechanism
 * lands under lanes and `--census-ratchet` exits **2 -- COULD NOT CHECK** --
 * until someone runs `--update-census` on a quiet tree. Exit 2 is the right
 * code and not a detail: "there is no lock" is a defect in the GATE's inputs,
 * not a verdict about the code.
 *
 * THE LOCK'S OWN FRESHNESS IS GATED. It records the `goDecls` count it was
 * generated against. A parser regression that SHRINKS the census would
 * otherwise let `--update-census` ratchet the ceiling DOWN and call it
 * progress -- the same shape as an i18n baseline absorbing a live error.
 */

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

import {
  ROOT,
  abs,
  rel,
  SUBJECT_DIRS,
  TEST_FILE,
  existsFile,
  walk,
  OVERSIZED,
} from './lib/module-graph.mjs';

import { readTextBounded, oversizeError } from './lib/file-census.mjs';
import { printCoverageNote } from './lib/coverage-note.mjs';

import { walkGo, stripGo, stripGoComments, stripGoPreservingLines } from './lib/go-source.mjs';
import { calleeTextsIn } from './lib/source-syntax.mjs';
import { extractGoProducers, resolveMapper, PHASE_MAPPERS } from './lib/sse-producers.mjs';
import { analyzeRouting } from './lib/sse-routing.mjs';

const GO_ROOT = path.resolve(ROOT, '..', 'go-server');
const WANT_REPORT = process.argv.includes('--report');
const WANT_CENSUS_RATCHET = process.argv.includes('--census-ratchet');
const WANT_CENSUS_UPDATE = process.argv.includes('--update-census');
/** P0-235. The committed census, beside this script so a clone carries it. */
const CENSUS_LOCK = path.resolve(ROOT, 'scripts', 'census.lock');

/** Fatal: the gate cannot perceive its own subject. RULE 0. */
function blind(what, detail) {
  console.error('');
  console.error(`wiring-gate: BLIND — ${what}.`);
  console.error(detail);
  console.error('');
  console.error('A gate that finds nothing must fail, never pass. This one measured an empty');
  console.error('subject, which means the shape it reads for changed and every rule below it');
  console.error('is now reporting a pass it did not earn (FINISH.md P0-130).');
  process.exit(2);
}

// ---------------------------------------------------------------------------
// Documented exemptions.
//
// `id` is the exact string the rule prints. `kind` must match the rule that
// produced it, so a finding that changes shape still surfaces. A stale entry
// FAILS THE RUN — that is the whole discipline, and it is why this list can
// only shrink.
// ---------------------------------------------------------------------------

/** @type {Array<{kind: string, id: string, why: string}>} */
const EXPECTED_UNCONSUMED = [
  // -- RULE 1 ---------------------------------------------------------------
  {
    kind: 'sse-producer-no-consumer',
    id: 'heartbeat',
    why:
      'A keep-alive, deliberately consumed by nobody. TWO senders: research_handlers.go ' +
      'writes it inline so the SSE parser yields SOMETHING during a long digest, and ' +
      'agenticSSE.startHeartbeat writes it on a ticker for the agentic loop -- both so the ' +
      'idle watchdog does not fire. The client needs no case because receiving the bytes is ' +
      'the entire point. Deletable the day the transport carries its own keep-alive, and it ' +
      'takes BOTH senders going away, which is worth knowing before anyone tries.',
  },

  // -- RULE 1, the isolation downgrade notice: PAID OFF, not exempted -------
  //
  // FINISH.md P0-540. The `codegen.isolation` entry that stood here was a DEBT
  // with a named owner, and its own text set the terms: deletable the day
  // useSendMessage handles it, and if the decision went the other way, delete
  // the EVENT rather than leave the exemption standing. useSendMessage.ts now
  // has a `case 'codegen.isolation'` arm that records the downgrade on the
  // store and on the persisted message metadata, and
  // codegen-message-block.tsx renders it. So the exemption is removed rather
  // than reworded -- this list can only shrink (RULE 7).
  //
  // ------------------------------------------------------------------------
  // P0-952 -- WHAT THE PARAGRAPH ABOVE GOT WRONG, AND WHY IT IS NOT REWRITTEN
  // ------------------------------------------------------------------------
  // Every sentence above was true and the retirement was still unearned. The
  // arm existed; nothing could reach it. `useStreamingChat.ts` forwarded four
  // codegen events and `codegen.isolation` was not among them, so the store
  // action never ran, the renderer never had anything to render, and the block
  // went on saying "sandbox" while the code ran on the host. The debt was
  // retired on RULE 1's certificate, and RULE 1 cannot see reachability.
  //
  // CAN A RETIRED ENTRY BE RESTORED? NO -- AND THAT IS THE RIGHT ANSWER.
  // Putting the entry back was tried and the gate rejected it in the same run:
  // RULE 7 fails a stale exemption, and the entry IS stale, because the finding
  // it excused ("emitted, and no switch has a case") is genuinely gone. It was
  // gone on the day it was retired, too. An exemption list restored on a
  // technicality would have excused a RULE 1 finding that did not exist in
  // order to stand in for a RULE 9 finding that had no rule yet -- a
  // mislabelled entry is exactly the decay this list is disciplined against.
  //
  // SO "CAN ONLY SHRINK" SURVIVES, AND WHAT CHANGES IS THE EVIDENCE.
  // The failure was never the direction of the list; it was that a retirement
  // could rest on a gate blind to the thing that mattered. Two things now stand
  // between here and the next false retirement:
  //
  //   1. RULE 9 exists, and it is per (event, switch) pair. An arm that cannot
  //      be reached fails the build whether or not anybody wrote an exemption
  //      for it, so the retirement no longer depends on the retiree's judgment.
  //   2. THIS BLOCK IS THE TOMBSTONE and it stays. A retired entry leaves its
  //      reasoning in place, naming the rule that certified it -- so when that
  //      rule is later found insufficient, the record is amended here rather
  //      than resurrected in the list. That is what this paragraph is.
  //
  // THE OWED SHAPE, NOT BUILT THIS WAVE: a retirement should have to name the
  // rule that certifies it, mechanically, rather than in prose a reader has to
  // trust. `why` is a free-text field; a `retiredBy: 'RULE 9'` field checked
  // against the rules that actually ran would make the tombstone enforceable.
  // It is not written because there is exactly one retirement to test it on,
  // and a mechanism validated by a single instance is a mechanism validated by
  // nothing.

  // -- RULE 1, the sandbox family ------------------------------------------
  //
  // Six entries and ONE reason, already written down in
  // packages/network/src/sse-constants.ts by P3-66: the backend emits these
  // only from /v1/sandbox/{id}/exec/stream, the desktop listened for them on
  // the chat completions stream where they have never appeared, and the whole
  // receiving surface (sandbox-output-block.tsx, sandboxStore,
  // content-panel-output) was REMOVED rather than wired, because wiring it
  // meant building the sandbox exec UI and a facade that reports success is
  // worse than an absent feature.
  //
  // All six are deletable the day either the exec UI is built or the endpoint
  // stops being served. They go together or not at all: five consumed and one
  // not would be a worse state than six unconsumed.
  ...['sandbox_start', 'sandbox_stdout', 'sandbox_stderr', 'sandbox_output', 'sandbox_complete', 'sandbox_error'].map(
    (id) => ({
      kind: 'sse-producer-no-consumer',
      id,
      why:
        'Emitted only from /v1/sandbox/{id}/exec/stream, which no desktop code calls. P3-66 ' +
        'removed the receiving surface rather than build a sandbox exec UI it was not sent to ' +
        'build; the names stay because the endpoint is real and still served. Deletable with ' +
        'the other five when that UI exists or the endpoint is retired.',
    }),
  ),

  // -- RULE 1, the three status events -------------------------------------
  //
  // These are NOT the sandbox case and the difference matters. They are emitted
  // on the SAME chat-completions stream the desktop is already reading, through
  // the same SSEWriter as the message deltas, carrying a "phase" field and real
  // progress data. The client simply has no arm for them.
  //
  // The other half of this bridge is already built and also unreachable:
  // features/chat/components/streaming-phase-indicator.tsx declares 'phase' and
  // 'dotColor', and no caller passes either (RULE 4 finds it). A component that
  // renders a phase, and three server events carrying a phase, and nothing
  // between them. That is the initSecureStorage / storage-encryption.ts shape
  // exactly, and joining it is a feature row, not a gate fix.
  //
  // What HAS changed this wave: these used to vanish into a switch with no
  // default. They now reach reportUnhandledSSEEvent, so a developer sees them
  // and a support bundle counts them. Deletable when the phase indicator is
  // wired to them or the server stops sending them.
  {
    kind: 'sse-producer-no-consumer',
    id: 'moa_status',
    why:
      'internal/server/moa.go sends generating/synthesizing/complete phases on the live chat ' +
      'stream and no client arm reads them. StreamingPhaseIndicator is the unwired other half ' +
      '(RULE 4). Deletable when the two are joined or the server stops sending it.',
  },
  {
    kind: 'sse-producer-no-consumer',
    id: 'entropy_status',
    why:
      'internal/server/server.go sends escalation_triggered with token count and mean entropy ' +
      'on the live chat stream; nothing consumes it. Same unwired other half as moa_status.',
  },
  {
    kind: 'sse-producer-no-consumer',
    id: 'verify_status',
    why:
      'internal/server/verification.go sends executing/passed/failed with exit codes and stdout ' +
      'on the live chat stream; nothing consumes it. Same unwired other half as moa_status.',
  },
];

// ===========================================================================
// GO SIDE — the producer half, and RULE 6.
// ===========================================================================

const goFiles = walkGo(GO_ROOT);
if (goFiles.length === 0) {
  blind(
    'no Go source found',
    `Looked under ${GO_ROOT}. Either the server tree moved or this script is being run from ` +
      'somewhere other than rigrun-desktop/.',
  );
}

const goProd = goFiles.filter((f) => !f.endsWith('_test.go'));
const goRaw = new Map();
const goStripped = new Map();
// Comments blanked, string literals kept, offsets unchanged. The PHASE_MAPPERS
// probe below reads this rather than the raw source so a commented-out
// `Phase: "x"` cannot keep a dead mapper arm looking alive.
const goCode = new Map();
// Comments AND literals blanked, offsets unchanged — the only source RULE 6's
// line-anchored declaration scanner can trust. P0-222: `stripGo` collapses a
// multi-line raw string to one space, so its line 700 is not the file's line
// 700; `stripGoComments` keeps literals, so a `const (` inside a raw SQL string
// opens a block the scanner never leaves.
const goBare = new Map();
// P3-362: the Go tree is read here, all 1,100-odd files of it, and one absurd
// file among them would abort the whole gate with an error naming none of them.
const goOversized = [];
for (const f of goFiles) {
  const { text: src, bytes } = readTextBounded(f);
  if (src === null) {
    goOversized.push({ rel: path.relative(GO_ROOT, f).split(path.sep).join('/'), bytes });
    continue;
  }
  goRaw.set(f, src);
  goStripped.set(f, stripGo(src));
  goCode.set(f, stripGoComments(src));
  goBare.set(f, stripGoPreservingLines(src));
}
{
  const err = oversizeError('wiring-gate (Go tree)', goOversized);
  if (err) {
    console.error(err);
    process.exit(2);
  }
}

const goRel = (f) => path.relative(GO_ROOT, f).split(path.sep).join('/');

// ---------------------------------------------------------------------------
// SSE producers, DISCOVERED from the wire format rather than listed.
//
// The extraction lives in scripts/lib/sse-producers.mjs and its header argues
// the design; the short version is that it anchors on the literal wire bytes
// (`event: <name>` and `event: %s`) and then walks the dynamic case back to
// whatever fills that verb -- through helper parameters, through closures, and
// through one registered phase mapper -- rather than sweeping up string
// literals that look like event names. Reading the mapper naively is precisely
// what would have hidden P3-199.
//
// Listing emitters by hand is how a gate goes stale: this tree has nine write
// sites across six files today (agenticSSE.writeSSE and its per-handler
// closure, emitArtifactEvent, emitCodegenEvent, imagegenapi.writeSSEEvent,
// sandboxapi.emitSSEEvent, streaming.SSEWriter.WriteEvent and
// WriteEventBuffered, and the two orchestrator handlers that inline the
// Fprintf), and a tenth added next month would be invisible to a list.
// ---------------------------------------------------------------------------

const {
  producers,
  emitters: goEmitters,
  unresolved: unresolvedEmits,
} = extractGoProducers(goProd, goRaw, goRel);

if (goEmitters.size === 0 && producers.size === 0) {
  blind(
    'no SSE write site found in the Go tree',
    'Nothing writes an `event: ` line to a stream. Either the wire format changed or the ' +
      'server stopped streaming, and RULE 1 has nothing to compare the client against.',
  );
}

// A registered phase mapper that no longer exists, or whose input field nothing
// assigns, is a silent hole rather than a finding: every event it can return
// would be reported as dead. Both are fatal.
for (const mapper of PHASE_MAPPERS) {
  const probe = resolveMapper(mapper, 'probe', () => {}, goProd, goCode);
  if (!probe.ok && probe.reason === 'mapper-missing') {
    blind(
      'phase mapper ' + mapper.fn + ' is registered and does not exist',
      'PHASE_MAPPERS names a function this gate cannot find in the Go tree. Either it was ' +
        'renamed (fix the entry) or deleted (delete the entry).',
    );
  }
  if (!probe.ok && probe.reason === 'no-input-literals') {
    blind(
      'no ' + mapper.inputField + ' literal found anywhere in the Go tree',
      'PHASE_MAPPERS says ' + mapper.fn + ' is fed from a ' + mapper.inputField + ' field and ' +
        'no assignment to it exists. Either the field was renamed or the producer moved; ' +
        'either way every event this mapper can return would be reported as dead.',
    );
  }
}

if (producers.size === 0) {
  blind(
    'no SSE event name extracted from the Go tree',
    'Write sites were found and not one produced a name. The call shape changed and RULE 1 ' +
      'would now pass by comparing the client against an empty set.',
  );
}

// ---------------------------------------------------------------------------
// RULE 6 — Go declarations with zero references.
// ---------------------------------------------------------------------------

const goIdentProd = new Map();
const goIdentTest = new Map();
const ID = /[A-Za-z_][A-Za-z0-9_]*/g;
for (const f of goFiles) {
  const target = f.endsWith('_test.go') ? goIdentTest : goIdentProd;
  const s = goStripped.get(f);
  let m;
  ID.lastIndex = 0;
  while ((m = ID.exec(s))) target.set(m[0], (target.get(m[0]) || 0) + 1);
}
if (goIdentProd.size === 0) {
  blind('no identifier found in the Go tree', 'The comment/string stripper returned nothing usable.');
}

const GO_DECL_FUNC = /^func\s+(?:\((?:[A-Za-z_]\w*\s+)?\*?([A-Za-z_]\w*)\)\s+)?([A-Za-z_]\w*)\s*[(\[]/;
/**
 * A single-line `var`/`const`/`type` declaration, INCLUDING the comma list.
 *
 * `var a, b int` used to yield `a` and drop `b` silently — the same
 * one-name-per-line assumption as the grouped-block hole below, one scale down.
 */
const GO_DECL_TYPE = /^(?:var|const|type)\s+([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\b/;

/**
 * FINISH.md P0-222 — THE GROUPED BLOCK, which this parser could not see at all.
 *
 * `GO_DECL_TYPE` requires `^(var|const|type)\s+NAME`. Go's other, equally
 * common spelling is
 *
 *     const (
 *         DefaultTimeout = 30 * time.Second
 *         MaxRetries     = 3
 *     )
 *
 * and there is no NAME on the `const` line, so the whole block was invisible.
 * 44D measured the consequence precisely: RULE 6's count was **a floor, not a
 * total**, and the gate's own output never said so — only a comment in this
 * file did, where nobody reading a CI log will find it.
 *
 * This tree carries 309 such blocks (192 const, 116 var, 1 type).
 *
 * Three things make the scanner safe rather than clever:
 *
 *   1. IT READS `stripGoPreservingLines`, not the raw source. A `const (` inside
 *      a backtick raw string would otherwise open a block the scanner never
 *      leaves, and it would swallow every declaration below it in that file.
 *   2. IT TRACKS BRACKET DEPTH. `type ( A struct { X int } )` must yield `A`
 *      and NOT `X` — a struct body, a map literal and a func literal all live
 *      inside a group at depth > 0, and only depth 0 is a declaration head.
 *   3. IT REFUSES TO RUN PAST A TOP-LEVEL KEYWORD. If a `)` is ever missed, a
 *      `func` at column 0 ends the block and increments `groupAnomalies`,
 *      which is PRINTED. A scanner that silently ate the rest of a file would
 *      report those declarations as absent, which is the same lie one level in.
 */
const GO_GROUP_OPEN = /^(var|const|type)\s*\(\s*$/;
const GO_GROUP_CLOSE = /^\s*\)/;
const GO_GROUP_NAMES = /^\s+([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)/;
const GO_TOP_KEYWORD = /^(?:func|var|const|type|import|package)\b/;

/**
 * Does this line END a Go statement, or is the next line a continuation of it?
 *
 * Go's automatic-semicolon rule: a newline terminates the statement only when
 * the last token is an identifier, a literal, or one of `) ] }` (plus a few
 * keywords that cannot appear here). Anything else — a trailing `.`, `=`, `+`,
 * `,`, `(`, `{` — continues onto the next line.
 *
 * THIS FUNCTION EXISTS BECAUSE ITS ABSENCE PRODUCED A WALL OF FICTION. The
 * first cut of the grouped-block scanner tracked bracket depth only, and this
 * shape — which `internal/cli` uses in almost every file —
 *
 *     var (
 *         agreementTitleStyle = lipgloss.NewStyle().
 *                 Bold(true).
 *                 MarginBottom(1)
 *     )
 *
 * has BALANCED brackets on every continuation line, so depth never left 0 and
 * `Bold`, `Foreground` and `MarginBottom` were each recorded as a top-level
 * declaration of this repository. They were then reported as dead code in a
 * gate whose entire purpose is to be believed. A parser that invents
 * declarations is worse than one that misses them.
 */
function endsStatement(line) {
  const t = line.replace(/\s+$/, '');
  if (!t) return null; // blank: carries the previous line's state
  // Identifier, number, `)`/`]`/`}`, or a literal — `stripGoPreservingLines`
  // keeps the quote characters precisely so this test can see one.
  return /[\w)\]}"'`]$/.test(t);
}

/** Net bracket delta of a line whose comments and literals are already blank. */
function bracketDelta(line) {
  let d = 0;
  for (const ch of line) {
    if (ch === '(' || ch === '[' || ch === '{') d += 1;
    else if (ch === ')' || ch === ']' || ch === '}') d -= 1;
  }
  return d;
}

const goDecls = [];
let goGroups = 0;
let goGroupDecls = 0;
let groupAnomalies = 0;
for (const f of goProd) {
  const lines = goBare.get(f).split('\n');
  const relf = goRel(f);
  let group = null;
  let depth = 0;
  let continued = false; // the previous line did not end its statement
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (group !== null) {
      if (depth === 0 && !continued && GO_GROUP_CLOSE.test(line)) {
        group = null;
        continued = false;
        continue;
      }
      if (depth === 0 && !continued && GO_TOP_KEYWORD.test(line)) {
        // Unbalanced group. End it here rather than eating the file.
        groupAnomalies += 1;
        group = null;
        // fall through and parse this line as a normal top-level declaration
      } else {
        if (depth === 0 && !continued) {
          const m = GO_GROUP_NAMES.exec(line);
          if (m) {
            for (const raw of m[1].split(',')) {
              const name = raw.trim();
              if (!name || name === '_') continue;
              goDecls.push({ name, recv: null, file: relf, line: i + 1, group });
              goGroupDecls += 1;
            }
          }
        }
        depth += bracketDelta(line);
        if (depth < 0) depth = 0;
        const ends = endsStatement(line);
        if (ends !== null) continued = !ends;
        continue;
      }
    }

    continued = false;
    let m = GO_DECL_FUNC.exec(line);
    if (m) {
      goDecls.push({ name: m[2], recv: m[1] ?? null, file: relf, line: i + 1, group: null });
      continue;
    }
    m = GO_GROUP_OPEN.exec(line);
    if (m) {
      group = m[1];
      goGroups += 1;
      depth = 0;
      continue;
    }
    m = GO_DECL_TYPE.exec(line);
    if (m) {
      for (const raw of m[1].split(',')) {
        const name = raw.trim();
        if (!name || name === '_') continue;
        goDecls.push({ name, recv: null, file: relf, line: i + 1, group: null });
      }
    }
  }
}
// `--dump-decls` prints every declaration RULE 6 parsed, as `id<TAB>file:line`.
//
// It exists so this hand-written line scanner can be DIFFED AGAINST GO'S OWN
// PARSER instead of against itself. P0-222's grouped-block fix was verified by
// walking `go-server` with `go/ast` and comparing the two lists; the first cut
// disagreed by 801 fabricated declarations (method-chain continuation lines),
// which no amount of re-reading the regex would have found. Re-run that
// comparison whenever these regexes change — the gate's own number is not
// evidence about the gate.
if (process.argv.includes('--dump-decls')) {
  for (const d of goDecls) {
    process.stdout.write(`${d.recv ? d.recv + '.' : ''}${d.name}\t${d.file}:${d.line}\n`);
  }
  process.exit(0);
}

if (goGroups === 0) {
  blind(
    'no grouped var/const/type block parsed',
    'This tree had 309 of them when P0-222 was measured. Zero means the `var (` line shape ' +
      'changed or the stripper stopped preserving lines, and RULE 6 is back to reporting a ' +
      'floor while printing it as a total.',
  );
}
if (goDecls.length === 0) {
  blind(
    'no Go declaration parsed',
    'The `func` / `var` / `const` / `type` line shapes changed. RULE 6 would report a clean tree.',
  );
}

/**
 * `main` and `init` are called by the runtime, `String`/`Error` by fmt, and a
 * test helper's name may legitimately appear once. These are language
 * contracts, not exemptions, and are excluded before counting rather than
 * listed in EXPECTED_UNCONSUMED.
 */
const GO_RUNTIME_CONTRACT = new Set([
  'main',
  'init',
  'String',
  'Error',
  'ServeHTTP',
  'MarshalJSON',
  'UnmarshalJSON',
  'Read',
  'Write',
  'Close',
  'Unwrap',
]);

const goDead = [];
for (const d of goDecls) {
  if (GO_RUNTIME_CONTRACT.has(d.name)) continue;
  const p = goIdentProd.get(d.name) ?? 0;
  const t = goIdentTest.get(d.name) ?? 0;
  if (p <= 1 && t === 0) {
    goDead.push({
      kind: 'go-decl-no-reference',
      id: `${d.recv ? d.recv + '.' : ''}${d.name}`,
      where: `${d.file}:${d.line}`,
    });
  }
}

// ---------------------------------------------------------------------------
// RULE 6b — ITERATIVE PEEL TO FIXPOINT. FINISH.md P0-222.
//
// The rule above asks "does this name occur anywhere else?" — one pass, and it
// stops there. That single pass is EXACTLY what hid P0-219: a declaration with
// one reference, and the only thing referencing it was itself dead. One pass
// sees a reference and calls it alive; the reference is to a corpse.
//
// So the graph is peeled until it stops shrinking. A declaration is LIVE only
// if something live reaches it:
//
//   roots = the runtime contracts (main/init/String/…), anything a _test.go
//           file names, anything named in a file's pre-declaration preamble.
//   edge  = declaration D references name N if N occurs inside D's extent.
//   dead  = everything the roots cannot reach, transitively.
//
// An extent is "this declaration's line up to the line before the next one",
// which is where the line-preserving stripper earns its keep — the extents come
// from `goBare`, so a 40-line raw string inside a function does not shift every
// boundary after it.
//
// WHAT THIS STILL CANNOT SEE, stated because a number that hides its own
// limits is the defect this row is about:
//
//   * MATCHING IS TEXTUAL AND PACKAGE-BLIND. Two packages that both declare
//     `New` are one node here. That makes the peel CONSERVATIVE — it keeps
//     things alive that may not be — so 6b is a floor too, never a ceiling.
//   * REFLECTION, struct tags and `go:linkname` are invisible to any textual
//     rule, which is why 6b is reported SEPARATELY and does not move RULE 6's
//     number. A reader can watch both.
// ---------------------------------------------------------------------------

/** Per file, the declaration start lines in order, so an extent is a lookup. */
const declsByFile = new Map();
goDecls.forEach((d, idx) => {
  if (!declsByFile.has(d.file)) declsByFile.set(d.file, []);
  declsByFile.get(d.file).push({ line: d.line, idx });
});
for (const arr of declsByFile.values()) arr.sort((a, b) => a.line - b.line);

/** name -> every declaration index carrying it. Textual, package-blind. */
const declIdxByName = new Map();
goDecls.forEach((d, idx) => {
  if (!declIdxByName.has(d.name)) declIdxByName.set(d.name, []);
  declIdxByName.get(d.name).push(idx);
});

/** declaration index -> the set of names appearing inside its extent. */
const refsFrom = goDecls.map(() => new Set());
/** names occurring above the first declaration of any prod file — imports, build tags. */
const preambleNames = new Set();

for (const f of goProd) {
  const relf = goRel(f);
  const starts = declsByFile.get(relf) ?? [];
  const lines = goBare.get(f).split('\n');
  let k = -1; // index into `starts` of the declaration this line belongs to
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    while (k + 1 < starts.length && starts[k + 1].line <= lineNo) k += 1;
    const owner = k >= 0 ? starts[k].idx : null;
    const bucket = owner === null ? preambleNames : refsFrom[owner];
    ID.lastIndex = 0;
    let m;
    while ((m = ID.exec(lines[i]))) bucket.add(m[0]);
  }
}
// A declaration does not keep ITSELF alive, and its own name is on its own
// line. Recursion between two dead functions is still two dead functions.
goDecls.forEach((d, idx) => refsFrom[idx].delete(d.name));

const goLive = new Set();
const queue = [];
const enliven = (idx) => {
  if (goLive.has(idx)) return;
  goLive.add(idx);
  queue.push(idx);
};
goDecls.forEach((d, idx) => {
  if (GO_RUNTIME_CONTRACT.has(d.name)) enliven(idx);
  else if ((goIdentTest.get(d.name) ?? 0) > 0) enliven(idx);
  else if (preambleNames.has(d.name)) enliven(idx);
});
const peelRoots = goLive.size;
while (queue.length) {
  const idx = queue.pop();
  for (const name of refsFrom[idx]) {
    const targets = declIdxByName.get(name);
    if (targets) for (const t of targets) enliven(t);
  }
}

// Keyed on id AND position: `A, B = 1, 2` puts two declarations on one line, so
// `where` alone would silently merge them.
const goDeadKeys = new Set(goDead.map((x) => x.id + '\u0000' + x.where));
const goPeelOnly = [];
goDecls.forEach((d, idx) => {
  if (goLive.has(idx)) return;
  const where = `${d.file}:${d.line}`;
  const id = `${d.recv ? d.recv + '.' : ''}${d.name}`;
  if (goDeadKeys.has(id + '\u0000' + where)) return; // RULE 6 already has it
  goPeelOnly.push({ kind: 'go-decl-peel-only', id, where });
});

// ===========================================================================
// TYPESCRIPT SIDE — the consumer half, RULES 2-5.
// ===========================================================================

const subject = [];
for (const d of SUBJECT_DIRS) subject.push(...walk(d));
const devTrees = [];
for (const d of ['stories', 'apps/desktop/e2e', 'tests']) devTrees.push(...walk(d));

// ---------------------------------------------------------------------------
// SUBJECT SELECTION - FINISH.md P0-207.
//
// This line used to read
//
//     .filter((f) => /\.(ts|tsx)$/.test(f));
//
// and `walk` hands back `.js`, `.jsx`, `.mjs` and `.cjs` too, so four
// extensions were dropped by a predicate that reached no counter, and the
// summary line then said "N TypeScript files" about the remainder. A bucket
// with a name and a printed count is the difference between a stated scope and
// an invisible one.
//
// Nothing is discarded now. `allFiles` is everything walk enumerated,
// `skippedByExt` names and counts what each rule below cannot read, and the
// arithmetic has to close.
// ---------------------------------------------------------------------------
// FINISH.md P3-362 — everything below reads these files. `walk()` leaves a file
// over the read bound OUT of its result and records it; ask before reading, and
// name it rather than dying on `RangeError: Invalid string length`.
{
  const err = oversizeError('wiring-gate', OVERSIZED);
  if (err) {
    console.error(err);
    process.exit(2);
  }
}

const allFiles = [...new Set([...subject, ...devTrees])];
const skippedByExt = new Map();
const countSkip = (name) => skippedByExt.set(name, (skippedByExt.get(name) ?? 0) + 1);

/** `.d.ts` declares types; it has no runtime half for a wiring rule to join. */
const DECLARATION = /\.d\.[mc]?ts$/;
const allTs = allFiles.filter((f) => {
  if (DECLARATION.test(f)) {
    countSkip('declaration');
    return false;
  }
  return true;
});
if (allTs.length === 0) {
  blind('no TypeScript source in the subject', `SUBJECT_DIRS = ${SUBJECT_DIRS.join(', ')}`);
}
{
  const accounted = allTs.length + [...skippedByExt.values()].reduce((a, b) => a + b, 0);
  if (accounted !== allFiles.length) {
    blind(
      `${allFiles.length} walked file(s) but ${accounted} accounted for`,
      'A path is being dropped by no rule that says so, so every count this gate prints '
        + 'below would overstate its sweep (FINISH.md P0-207).',
    );
  }
}

/**
 * Can this file carry JSX?
 *
 * RULES 4 and 5 read JSX positions, so they need the TSX parse. `.tsx` and
 * `.jsx` get it; `.mts`/`.cts` and the rest are read as plain script. This is
 * the one place an extension decides anything, and it decides WHICH PARSER,
 * never WHETHER TO LOOK.
 */
const JSX_CAPABLE = /\.[jt]sx$/;

const sfCache = new Map();
function sourceFile(f) {
  let hit = sfCache.get(f);
  if (!hit) {
    hit = ts.createSourceFile(
      f,
      fs.readFileSync(abs(f), 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      JSX_CAPABLE.test(f) ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    sfCache.set(f, hit);
  }
  return hit;
}

// ---------------------------------------------------------------------------
// SSE_EVENT constant values, so `case SSE_EVENT.RESEARCH_FOLLOWUP:` compares.
// ---------------------------------------------------------------------------

const SSE_CONSTANTS_FILE = 'packages/network/src/sse-constants.ts';
if (!existsFile(abs(SSE_CONSTANTS_FILE))) {
  blind(
    `${SSE_CONSTANTS_FILE} is gone`,
    'The declared SSE vocabulary moved. Every `case SSE_EVENT.X:` would stop resolving and ' +
      'RULE 1 would report the whole client as having no consumers.',
  );
}
const sseConstants = new Map(); // SSE_EVENT.MEMBER -> 'value'
{
  const sf = sourceFile(SSE_CONSTANTS_FILE);
  const visit = (n) => {
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.name.text === 'SSE_EVENT' &&
      n.initializer
    ) {
      const obj = ts.isAsExpression(n.initializer) ? n.initializer.expression : n.initializer;
      if (ts.isObjectLiteralExpression(obj)) {
        for (const p of obj.properties) {
          if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && ts.isStringLiteral(p.initializer)) {
            sseConstants.set(p.name.text, p.initializer.text);
          }
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}
if (sseConstants.size === 0) {
  blind(
    'SSE_EVENT parsed to zero members',
    `${SSE_CONSTANTS_FILE} exists but its shape changed. RULE 2 would have nothing to check.`,
  );
}

// ---------------------------------------------------------------------------
// CLIENT-SIDE PRODUCERS.
//
// Three of the most-used events in the product are not on the wire at all.
// `useStreamingChat.ts` translates the upstream OpenAI chunk shape
// (`choices[0].delta`) into this app's typed event model and pushes
// `{ event: SSE_EVENT.MESSAGE_START }`, `CONTENT_DELTA`, `CONTENT_STOP`,
// `THINKING_START/DELTA/STOP` itself. A producer set read only from Go would
// call all six unproduced and RULE 2 would fire on the busiest code path in
// the app — six false accusations that would have taught the next reader to
// stop believing this gate.
//
// So an object literal property `event: SSE_EVENT.X` or `event: 'name'`
// anywhere in the subject is a producer, recorded with the file that emits it.
// ---------------------------------------------------------------------------

let clientProducerSites = 0;
for (const f of subject) {
  if (!/\.(ts|tsx)$/.test(f) || TEST_FILE.test(f)) continue;
  const sf = sourceFile(f);
  const visit = (n) => {
    if (ts.isPropertyAssignment(n) && ts.isIdentifier(n.name) && n.name.text === 'event') {
      let value = null;
      if (ts.isStringLiteral(n.initializer)) value = n.initializer.text;
      else if (
        ts.isPropertyAccessExpression(n.initializer) &&
        ts.isIdentifier(n.initializer.expression) &&
        n.initializer.expression.text === 'SSE_EVENT'
      ) {
        value = sseConstants.get(n.initializer.name.text) ?? null;
      }
      if (value !== null && /^[a-z][a-z0-9_.]*$/.test(value)) {
        clientProducerSites += 1;
        if (!producers.has(value)) producers.set(value, []);
        producers.get(value).push(`${f} (client-side)`);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}

/** Every name that is an SSE event as far as this repo is concerned. */
const knownEventNames = new Set([...producers.keys(), ...sseConstants.values()]);

// ---------------------------------------------------------------------------
// SSE dispatch switches, DISCOVERED.
//
// Discovery rather than a registered file list, for the reason the emitters are
// discovered: `useSendMessage.ts` alone holds SIX sub-switches (research,
// codegen, tool, artifact, sandbox, imagegen), `useStreamingChat` holds the
// router above them, and `imagegenStore` holds a seventh on its own fetch. A
// list would have gone stale on the eighth.
//
// A switch qualifies when it has at least two case labels naming a known SSE
// event AND either its discriminant mentions "event", or EVERY one of its
// labels is a known event name.
//
// The discriminant clause is not decoration. Without it,
// `export-utils.ts renderContentPart` qualifies: it switches on
// `part.type` over `text | tool_use | tool_result | image | file`, two of which
// are genuine SSE event names — so the gate would have reported `text`, `image`
// and `file` as client events with no producer, and demanded a Go emitter for a
// markdown renderer. The three real dispatchers switch on `event.event`,
// `eventName` and `currentEvent` respectively.
// ---------------------------------------------------------------------------

function caseLabelValue(clause) {
  const e = clause.expression;
  if (!e) return null;
  if (ts.isStringLiteral(e)) return e.text;
  if (
    ts.isPropertyAccessExpression(e) &&
    ts.isIdentifier(e.expression) &&
    e.expression.text === 'SSE_EVENT'
  ) {
    return sseConstants.get(e.name.text) ?? null;
  }
  return null;
}

const dispatchSwitches = [];
for (const f of subject) {
  if (!/\.(ts|tsx)$/.test(f) || TEST_FILE.test(f)) continue;
  const sf = sourceFile(f);
  const visit = (n) => {
    if (ts.isSwitchStatement(n)) {
      const labels = [];
      let hasDefault = false;
      // P0-284. The CALLS the default arm makes, as callee text, collected from
      // the AST. RULE 3 used to run its LOUD_SINKS regexes over
      // `clause.getText()` -- the raw source of the arm, comments and string
      // literals included -- so `default: /* TODO: console.warn one day */
      // break;` satisfied the rule whose entire purpose is to stop the silent
      // discard, and so did `const label = 'console.warn';`. Both verified
      // fooling the old matcher. A callee list cannot contain a sentence.
      let defaultCallees = [];
      for (const clause of n.caseBlock.clauses) {
        if (ts.isDefaultClause(clause)) {
          hasDefault = true;
          defaultCallees = calleeTextsIn(clause);
          continue;
        }
        const v = caseLabelValue(clause);
        if (v !== null) labels.push(v);
      }
      const known = labels.filter((l) => knownEventNames.has(l));
      const discriminant = n.expression.getText(sf);
      const looksLikeDispatch =
        /event/i.test(discriminant) || (labels.length > 0 && known.length === labels.length);
      if (known.length >= 2 && looksLikeDispatch) {
        dispatchSwitches.push({
          file: f,
          line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
          labels,
          hasDefault,
          defaultCallees,
          // RULE 9 needs the node itself: a label list cannot answer whether
          // the event ever ARRIVES at the label. See scripts/lib/sse-routing.mjs.
          node: n,
          sf,
          labelOf: caseLabelValue,
        });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}
if (dispatchSwitches.length === 0) {
  blind(
    'no SSE dispatch switch found in the desktop subject',
    'Not one switch in the app has two case labels naming a known SSE event. The client stopped ' +
      'dispatching on event names, or the extraction broke — and RULE 1 would report every ' +
      'server event as unconsumed while RULE 2 reported nothing at all.',
  );
}

const consumers = new Map(); // name -> [where]
for (const s of dispatchSwitches) {
  for (const l of s.labels) {
    if (!consumers.has(l)) consumers.set(l, []);
    consumers.get(l).push(`${s.file}:${s.line}`);
  }
}

// RULE 1 / RULE 2.
const producerNoConsumer = [];
for (const [name, where] of producers) {
  if (consumers.has(name)) continue;
  producerNoConsumer.push({
    kind: 'sse-producer-no-consumer',
    id: name,
    where: [...new Set(where)].join(', '),
  });
}

const consumerNoProducer = [];
for (const [name, where] of consumers) {
  if (producers.has(name)) continue;
  consumerNoProducer.push({
    kind: 'sse-consumer-no-producer',
    id: name,
    where: [...new Set(where)].join(', '),
  });
}
// A declared SSE_EVENT member nothing emits is the same finding one step
// earlier: the constant is the declaration, the case arm is its only reader.
for (const [member, value] of sseConstants) {
  if (producers.has(value)) continue;
  if (consumerNoProducer.some((x) => x.id === value)) continue;
  consumerNoProducer.push({
    kind: 'sse-consumer-no-producer',
    id: value,
    where: `${SSE_CONSTANTS_FILE} (SSE_EVENT.${member}) — declared, never emitted`,
  });
}

// ---------------------------------------------------------------------------
// RULE 9 — THE CASE ARM IS REACHED, not merely present.
//
// FINISH.md P0-950. RULE 1 above qualifies a consumer as a switch with a case
// label. It has no model of whether the event can ARRIVE at that label, and two
// arms in this tree proved the difference:
//
//   codegen.isolation          the notice the server emits at the instant
//                              sandboxing FAILS and generated code falls back
//                              to the host machine. useStreamingChat forwarded
//                              four codegen events and this was not one of them.
//   tool_always_allow_granted  same router, same silence.
//
// RULE 1 called both consumed. Worse: the EXEMPTION for the first was deleted
// on the strength of that call — a named, owner-assigned debt retired for a
// handler that could not run. A list that "can only shrink" shrank on a false
// premise, and nothing in this file could tell.
//
// The analysis is in scripts/lib/sse-routing.mjs and its header argues the
// design. The property that matters here: it accuses ONLY when every switch
// holding a case for the event is provably gated against it. An unresolved
// caller, an unconstrained one, or a switch that reads the wire directly all
// mean "cannot prove", and cannot-prove is printed, never failed.
// ---------------------------------------------------------------------------

const routing = analyzeRouting({
  files: subject,
  sourceFile,
  isTest: (f) => TEST_FILE.test(f),
  dispatchSwitches,
});

if (routing.downstream.length === 0) {
  blind(
    'no downstream SSE dispatch switch found',
    `All ${dispatchSwitches.length} dispatch switch(es) were classified as reading the wire ` +
      'directly, so RULE 9 has nothing to check and would report every arm reachable. Either ' +
      'the client stopped routing events through callbacks, or the classifier broke.',
  );
}
if (routing.callSites === 0) {
  blind(
    'no router call site found for any downstream SSE switch',
    `${routing.downstream.length} switch(es) take their event name from a parameter and NOT ONE ` +
      'has a caller this gate can resolve. RULE 9 would then abstain on every event — a silent ' +
      'pass over its entire subject.',
  );
}

// PER ARM, not per event. The first cut of this rule asked "is the event
// reachable ANYWHERE" and skipped it the moment any switch could see it — which
// meant an event the ROUTER itself has a case for was certified even when the
// downstream arm it is supposed to feed was gated shut. The fixture in
// scripts/__tests__/p0-951-*.test.ts is what caught it: a deliberate mutation
// that broke the fallthrough walk made RULE 9 hand back four wrong answers and
// the gate still exited 0. A rule whose own breakage is invisible is the eighth
// blind instrument, so the unit is the (event, switch) pair.
//
// The id is `<event> -> <handler>()` rather than a file:line so that an
// exemption, if one is ever written, survives the arm moving down its file.
const armUnreachable = [];
for (const [name, r] of routing.routes) {
  if (!knownEventNames.has(name)) continue;
  for (const g of r.gated) {
    armUnreachable.push({
      kind: 'sse-arm-unreachable',
      id: `${name} -> ${g.handler}()`,
      where:
        `the case arm at ${g.where} cannot run — the router at ` +
        `${g.routers || '(no resolved router)'} forwards only [${g.forwards.join(', ')}] ` +
        `into ${g.handler}()`,
    });
  }
}

// RULE 3.
//
// What counts as LOUD. `default: break` is the bug with a label on it, so the
// arm has to reach something that leaves a trace. Two sinks qualify: a direct
// `console.` call, and `reportUnhandledSSEEvent` — the shared reporter added
// for P3-159, which warns once per unknown name and accumulates the rest in
// `unhandledSSEEvents` so a support bundle can answer the question in
// production, where nobody is watching a console.
//
// This is a LIST, not a regex over "anything that looks like logging", because
// the whole point of the rule is that the arm does something a human will
// eventually see. A third sink is a deliberate edit here, not an accident.
//
// P0-284 — THESE MATCH A CALLEE, NOT A SOURCE RANGE. They are applied to
// `defaultCallees`, the callee text of every call the arm makes, and they are
// ANCHORED: `^console\.` is the `console` object, not the word `console`
// anywhere in a sentence, and `reportUnhandledSSEEvent` must END the callee so
// it is the function being called rather than a substring of a longer name.
// Run over `clause.getText()` instead — as this did until wave 49 — and
// `default: // TODO: console.warn one day` is loud, which is the exact defect
// RULE 3 exists to make uncreatable.
const LOUD_SINKS = [/^console\./, /(^|\.)reportUnhandledSSEEvent$/];

const switchNoDefault = [];
for (const s of dispatchSwitches) {
  if (!s.hasDefault) {
    switchNoDefault.push({
      kind: 'sse-switch-no-default',
      id: `${s.file}:${s.line}`,
      where: 'no default arm — an unrecognised event is silently discarded',
    });
  } else if (!s.defaultCallees.some((callee) => LOUD_SINKS.some((re) => re.test(callee)))) {
    switchNoDefault.push({
      kind: 'sse-switch-no-default',
      id: `${s.file}:${s.line}`,
      where:
        'default arm reaches no loud sink — a silent discard with a label on it; ' +
        'the arm calls ' +
        (s.defaultCallees.length ? s.defaultCallees.join(', ') : 'nothing'),
    });
  }
}

// ---------------------------------------------------------------------------
// RULE 4 — declared props no caller passes.
// ---------------------------------------------------------------------------

/** `<X ...>` attribute names and whether any call site spreads. */
const jsxUse = new Map(); // component -> {sites: n, attrs: Set, spread: bool}
// P0-207. `if (!f.endsWith('.tsx')) continue;` stood here, before any counter.
// A component rendered from a `.jsx` file had ZERO call sites as far as this
// gate could tell, and RULE 4 would then report every prop it declares as one
// no caller passes -- in the gate whose whole purpose is finding controls
// nothing renders. `JSX_CAPABLE` widens it to `.jsx`, and the files that
// genuinely cannot carry JSX are counted in `rule4NonJsx` and printed.
let rule4NonJsx = 0;
for (const f of allTs) {
  if (!JSX_CAPABLE.test(f)) {
    rule4NonJsx++;
    continue;
  }
  const sf = sourceFile(f);
  const visit = (n) => {
    let opening = null;
    if (ts.isJsxSelfClosingElement(n)) opening = n;
    else if (ts.isJsxElement(n)) opening = n.openingElement;
    if (opening && ts.isIdentifier(opening.tagName)) {
      const name = opening.tagName.text;
      if (/^[A-Z]/.test(name)) {
        let rec = jsxUse.get(name);
        if (!rec) {
          rec = { sites: 0, attrs: new Set(), spread: false, children: false };
          jsxUse.set(name, rec);
        }
        rec.sites += 1;
        // `children` is the one prop that is not an attribute. It arrives as
        // element CONTENT, and a rule that only reads the attribute list
        // reports every wrapper component in the app — ErrorBoundary,
        // PageTransition, AnimatedOverlay, ToolbarButton — as declaring a prop
        // nobody passes, while `<ErrorBoundary fallback={…}>{rows}</ErrorBoundary>`
        // sits right there passing it. Six of RULE 4's first 34 findings were
        // this, and six fabricated findings is how a gate teaches its readers
        // to stop reading it.
        if (ts.isJsxElement(n) && n.children.some((c) => !ts.isJsxText(c) || c.text.trim() !== '')) {
          rec.children = true;
        }
        for (const a of opening.attributes.properties) {
          if (ts.isJsxAttribute(a) && ts.isIdentifier(a.name)) rec.attrs.add(a.name.text);
          else if (ts.isJsxSpreadAttribute(a)) rec.spread = true;
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}
if (jsxUse.size === 0) {
  blind('no JSX element usage found', 'RULE 4 would report every declared prop as never passed.');
}

/**
 * `interface FooProps { ... }` in a file that also declares `Foo`.
 *
 * Interfaces that EXTEND something are skipped: the inherited members are not
 * in this file and reporting only the local half would be a partial answer
 * presented as a whole one.
 */
// P0-207. Both exclusions are counted and both print. `TEST_FILE` is a real
// scope limit -- a Props interface declared in a test describes a fixture, not
// a product control -- and a limit that reaches no counter is the same shape of
// lie as a missing extension.
let rule4DeclNonJsx = 0;
let rule4DeclTest = 0;
const propDecls = [];
for (const f of subject) {
  if (!JSX_CAPABLE.test(f)) {
    rule4DeclNonJsx++;
    continue;
  }
  if (TEST_FILE.test(f)) {
    rule4DeclTest++;
    continue;
  }
  const sf = sourceFile(f);
  const visit = (n) => {
    if (ts.isInterfaceDeclaration(n) && /Props$/.test(n.name.text)) {
      if (n.heritageClauses && n.heritageClauses.length) return;
      const component = n.name.text.replace(/Props$/, '');
      const members = [];
      for (const m of n.members) {
        if (ts.isPropertySignature(m) && ts.isIdentifier(m.name)) members.push(m.name.text);
      }
      if (members.length) {
        // How many times each member name appears in the whole file. The
        // declaration is one; the destructure in the component signature is a
        // second. Anything beyond that is the component actually USING it, and
        // the distinction changes what the fix is:
        //
        //   read (>2)  a live feature branch that no caller can ever reach —
        //              onShareConversation's exact shape, where Share rendered
        //              only if the prop was defined and nothing defined it.
        //              WIRE IT or delete the branch with it.
        //   unread     a declaration and nothing else. eslint does not flag a
        //              destructured prop that goes unused, and tsc does not
        //              either. DELETE.
        const occurrences = new Map();
        const countIdent = (x) => {
          if (ts.isIdentifier(x)) occurrences.set(x.text, (occurrences.get(x.text) ?? 0) + 1);
          ts.forEachChild(x, countIdent);
        };
        countIdent(sf);
        propDecls.push({
          file: f,
          line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
          component,
          members,
          occurrences,
        });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}
if (propDecls.length === 0) {
  blind(
    'no `*Props` interface parsed in the desktop subject',
    'RULE 4 has no subject. The component convention changed.',
  );
}

const propNeverPassed = [];
for (const d of propDecls) {
  const use = jsxUse.get(d.component);
  // No call site at all is orphan-check's question, not this one. A spread
  // could be passing anything, so this gate declines to guess.
  if (!use || use.sites === 0 || use.spread) continue;
  for (const p of d.members) {
    if (use.attrs.has(p)) continue;
    if (p === 'children' && use.children) continue;
    const read = (d.occurrences.get(p) ?? 0) > 2;
    propNeverPassed.push({
      kind: 'prop-never-passed',
      id: `${d.component}.${p}`,
      where:
        `${d.file}:${d.line} — ${use.sites} call site(s), none pass it; ` +
        (read ? 'the component READS it, so a live branch is unreachable' : 'never read either'),
    });
  }
}

// ---------------------------------------------------------------------------
// RULE 5 — useState values that are set and never read.
// ---------------------------------------------------------------------------

const stateNeverRead = [];
let stateDeclCount = 0;
for (const f of subject) {
  if (!/\.(ts|tsx)$/.test(f) || TEST_FILE.test(f)) continue;
  const sf = sourceFile(f);
  const reads = new Map();
  const countIdent = (n) => {
    if (ts.isIdentifier(n)) reads.set(n.text, (reads.get(n.text) ?? 0) + 1);
    ts.forEachChild(n, countIdent);
  };
  countIdent(sf);

  const visit = (n) => {
    if (
      ts.isVariableDeclaration(n) &&
      ts.isArrayBindingPattern(n.name) &&
      n.name.elements.length === 2 &&
      n.initializer &&
      ts.isCallExpression(n.initializer) &&
      ts.isIdentifier(n.initializer.expression) &&
      n.initializer.expression.text === 'useState'
    ) {
      const [valueEl, setterEl] = n.name.elements;
      if (
        ts.isBindingElement(valueEl) &&
        ts.isIdentifier(valueEl.name) &&
        ts.isBindingElement(setterEl) &&
        ts.isIdentifier(setterEl.name)
      ) {
        stateDeclCount += 1;
        const value = valueEl.name.text;
        const setter = setterEl.name.text;
        // The binding itself is one occurrence. A setter that is never called
        // is an ordinary unused variable and eslint already has it; the defect
        // this rule exists for is a value that IS written and never read.
        const valueUses = (reads.get(value) ?? 0) - 1;
        const setterUses = (reads.get(setter) ?? 0) - 1;
        if (valueUses === 0 && setterUses > 0) {
          stateNeverRead.push({
            kind: 'state-set-never-read',
            id: `${value} (via ${setter})`,
            where: `${f}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1} — set ${setterUses}x, read 0x`,
          });
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}
if (stateDeclCount === 0) {
  blind('no useState declaration found in the subject', 'RULE 5 has no subject.');
}

// ---------------------------------------------------------------------------
// RULE 8 (MEASURED) — a field that crosses the IPC boundary and nobody reads.
//
// FINISH.md P3-285. `chatBackend` was set by the Go handler, declared in
// openapi.yaml, projected by the main-process sanitiser, typed on the preload
// bridge — and `use-backend-status.ts` dropped it on arrival. It had ZERO
// readers in the renderer for a full day. Every gate in the tree was green
// throughout, because each of them proves a field CROSSES the boundary and
// none of them proves anything on the far side READS it. That is the
// zero-caller defect (RULES 4-6) standing on the one edge in this app where
// the two halves are compiled separately and cannot see each other.
//
// SUBJECT: `electron/preload/api.ts` is the boundary contract — the literal
// list of what the renderer is allowed to ask for and what comes back. Every
// object member of every bridge method's resolved value is a field that
// crosses. READER SCOPE is the renderer trees only, product code only:
// `electron/` is excluded because a field the main process reads back to
// itself has not crossed anything, and tests are excluded because a field
// whose only reader is its own test is the defect with an alibi.
// ---------------------------------------------------------------------------

const PRELOAD_API = 'electron/preload/api.ts';
/** @type {Array<{kind: string, id: string, where: string}>} */
const ipcFieldNeverRead = [];
let ipcCrosserCount = 0;

if (!existsFile(abs(PRELOAD_API))) {
  blind(
    `${PRELOAD_API} is gone`,
    'The IPC boundary contract moved. RULE 8 would report every renderer field as unread.',
  );
}

{
  const sf = sourceFile(PRELOAD_API);

  /** `Promise<T>` -> `T`; anything else unchanged. */
  const unwrapPromise = (t) =>
    t && ts.isTypeReferenceNode(t) && t.typeName.getText(sf) === 'Promise' && t.typeArguments?.length === 1
      ? t.typeArguments[0]
      : t;

  /** The object half of the resolved type, including `{...} | null`. */
  const objectLiteral = (t) => {
    if (!t) return null;
    if (ts.isTypeLiteralNode(t)) return t;
    if (ts.isUnionTypeNode(t)) return t.types.find((m) => ts.isTypeLiteralNode(m)) ?? null;
    return null;
  };

  /** @type {Array<{method: string, field: string, line: number}>} */
  const crossers = [];
  const group = [];
  const visitPreload = (n) => {
    if (ts.isPropertySignature(n) && n.name) {
      const name = n.name.getText(sf);
      if (n.type && ts.isFunctionTypeNode(n.type)) {
        const lit = objectLiteral(unwrapPromise(n.type.type));
        if (lit) {
          for (const m of lit.members) {
            if (ts.isPropertySignature(m) && m.name) {
              crossers.push({
                method: [...group, name].join('.'),
                field: m.name.getText(sf),
                line: sf.getLineAndCharacterOfPosition(m.getStart(sf)).line + 1,
              });
            }
          }
        }
      } else if (n.type && ts.isTypeLiteralNode(n.type)) {
        // A bridge namespace (`backend`, `setup`, `oauth`). Descend, carrying
        // its name so the finding reads `backend.getHealth.rollingAlias`.
        group.push(name);
        ts.forEachChild(n, visitPreload);
        group.pop();
        return;
      }
    }
    ts.forEachChild(n, visitPreload);
  };
  visitPreload(sf);

  ipcCrosserCount = crossers.length;
  if (ipcCrosserCount === 0) {
    blind(
      `no IPC return field readable in ${PRELOAD_API}`,
      'RULE 8 has no subject, so it would report a clean boundary over an empty set.',
    );
  }

  // Readers: the renderer trees, product code only.
  const rendererFiles = [];
  for (const d of SUBJECT_DIRS) {
    if (d === 'electron') continue;
    rendererFiles.push(...walk(d));
  }
  const renderer = rendererFiles.filter((f) => /\.(ts|tsx)$/.test(f) && !TEST_FILE.test(f));
  if (renderer.length === 0) {
    blind('no renderer source outside electron/', 'RULE 8 has nobody who could read a field.');
  }

  const rendererReads = new Map();
  for (const f of renderer) {
    const rf = sourceFile(f);
    const count = (n) => {
      if (ts.isIdentifier(n)) rendererReads.set(n.text, (rendererReads.get(n.text) ?? 0) + 1);
      ts.forEachChild(n, count);
    };
    count(rf);
  }

  for (const c of crossers) {
    if ((rendererReads.get(c.field) ?? 0) > 0) continue;
    ipcFieldNeverRead.push({
      kind: 'ipc-field-never-read',
      id: `${c.method}.${c.field}`,
      where: `${PRELOAD_API}:${c.line} — crosses the boundary, 0 renderer readers`,
    });
  }
}

// ===========================================================================
// Verdict.
// ===========================================================================

// ===========================================================================
// ENFORCED versus MEASURED — read this before believing an exit code of 0.
// ===========================================================================
//
// RULES 1, 2 and 3 FAIL THE BUILD. They are the SSE half, they are at zero on
// this tree, and nothing can add a producer with no consumer or a consumer with
// no producer without this gate saying so.
//
// RULES 4, 5 and 6 are MEASURED AND PRINTED, and do not fail. That is a
// deliberate, uncomfortable choice and the numbers are why:
//
//     RULE 4   21 declared props no caller passes, and 21 of the 25 found
//              before this wave were "the component READS it" -- a live branch
//              nothing can reach, the onShareConversation shape, twenty-one
//              times over, spread across the sidebar, the chat components and
//              the auth surface. The other four were chat-layout own, and
//              P3-186 deleted them, which is why this is not 25.
//     RULE 5    2 useState values written and never read.
//     RULE 6  359 Go declarations with zero references, 116 of them in
//              internal/security alone.
//
// Enforcing those today has exactly two possible shapes and both are worse than
// this one. A 382-entry EXPECTED_UNCONSUMED list is the failure mode this gate
// was built to prevent -- wave 31's finding is that baselines absorb signal,
// and an exemption list longer than the rule it exempts IS the baseline. And
// scoping the rules to the files that happen to be clean today is that same
// list wearing a different hat.
//
// So the count is printed on EVERY run, including a clean one, and it is
// printed as a number a reader can watch move. What is not done is pretending
// the number is zero. When RULE 4 or RULE 5 reaches zero its section moves into
// ENFORCED below and this paragraph shrinks; RULE 6 is a longer road, and
// P0-143 -- one dead security control, deleted this wave -- is one of 360.
const findings = [
  ...producerNoConsumer,
  ...consumerNoProducer,
  ...armUnreachable,
  ...switchNoDefault,
  ...ipcFieldNeverRead,
];

/** Measured, printed, and not enforced. See the note above. */
const census = [...propNeverPassed, ...stateNeverRead, ...goDead, ...goPeelOnly];

// ---------------------------------------------------------------------------
// THE CENSUS RATCHET (FINISH.md P0-235)
// ---------------------------------------------------------------------------

/** One census entry as a stable, sortable line. */
const censusKey = (x) => `${x.kind}\u0000${x.id}`;

/**
 * The lock file's text: a header naming the parse size it was taken against,
 * then the sorted keys.
 *
 * `goDecls.length` is in the header because it is the freshness signal. If the
 * parser later sees FEWER declarations, the census shrinks for a reason that
 * has nothing to do with the tree improving, and regenerating then would lower
 * the ceiling permanently on the strength of a regression.
 */
function censusLockText() {
  const keys = [...new Set(census.map(censusKey))].sort();
  return (
    `# wiring-gate census lock -- FINISH.md P0-235\n` +
    `# Generated by: node scripts/wiring-gate.mjs --update-census\n` +
    `# This is a CEILING, not an exemption list: it excuses nothing and names\n` +
    `# nothing. It only forbids adding. Regenerate ONLY on a tree with no edits\n` +
    `# in flight -- a lock taken mid-wave records a peer's half-finished state\n` +
    `# as the permanent floor.\n` +
    `godecls ${goDecls.length}\n` +
    keys.map((k) => k.replace('\u0000', '\t')).join('\n') +
    (keys.length ? '\n' : '')
  );
}

/** Parse the lock back into { godecls, keys:Set }, or null if absent. */
function readCensusLock() {
  if (!fs.existsSync(CENSUS_LOCK)) return null;
  const raw = fs.readFileSync(CENSUS_LOCK, 'utf8');
  const keys = new Set();
  let godecls = null;
  for (const line of raw.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('godecls ')) {
      godecls = Number(line.slice('godecls '.length).trim());
      continue;
    }
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    keys.add(line.slice(0, tab) + '\u0000' + line.slice(tab + 1));
  }
  return { godecls, keys };
}

if (WANT_CENSUS_UPDATE) {
  const prev = readCensusLock();
  // The freshness guard, and it runs BEFORE the write rather than after it.
  if (prev && Number.isFinite(prev.godecls) && goDecls.length < prev.godecls) {
    console.error('');
    console.error('wiring-gate: REFUSING to regenerate scripts/census.lock.');
    console.error(
      `  The parser sees ${goDecls.length} Go declarations; the lock was taken against ${prev.godecls}.`,
    );
    console.error('  A census that shrank because the PARSER got worse would lower this ceiling');
    console.error('  permanently, on the strength of a regression. Fix the parse, or delete the');
    console.error('  lock deliberately if the tree really did lose that much source.');
    console.error('');
    process.exit(2);
  }
  fs.writeFileSync(CENSUS_LOCK, censusLockText(), 'utf8');
  const after = readCensusLock();
  console.log(
    `wiring-gate: wrote scripts/census.lock -- ${after.keys.size} census entr(ies) against ${after.godecls} Go declarations.`,
  );
  process.exit(0);
}

if (WANT_CENSUS_RATCHET) {
  const lock = readCensusLock();
  if (!lock) {
    console.error('');
    console.error('wiring-gate: COULD NOT CHECK -- scripts/census.lock does not exist.');
    console.error('');
    console.error('  This is exit 2, not exit 1: nothing is wrong with the code, the gate has no');
    console.error('  baseline to compare against. Generate one ON A QUIET TREE:');
    console.error('');
    console.error('      node scripts/wiring-gate.mjs --update-census');
    console.error('');
    console.error('  Not mid-wave. A lock taken while other lanes have edits in flight records');
    console.error('  their unfinished state as the permanent floor (FINISH.md P0-235).');
    console.error('');
    process.exit(2);
  }

  const now = [...new Set(census.map(censusKey))];
  const added = now.filter((k) => !lock.keys.has(k)).sort();
  const gone = [...lock.keys].filter((k) => !now.includes(k));

  if (added.length) {
    console.error('');
    console.error(`wiring-gate: the RULE 4/5/6 census GREW by ${added.length}. New entr(ies):`);
    for (const k of added.slice(0, 40)) {
      const [kind, id] = k.split('\u0000');
      console.error(`  ${kind}  ${id}`);
    }
    if (added.length > 40) console.error(`  ... and ${added.length - 40} more`);
    console.error('');
    console.error('  Each is a declaration nothing references, a prop no caller passes, or a');
    console.error('  useState value never read. The ceiling forbids adding; it excuses nothing');
    console.error('  already in it. Wire it, delete it, or say why in EXPECTED_UNCONSUMED.');
    console.error('');
    process.exit(1);
  }

  console.log(
    `wiring-gate: census ratchet OK -- ${now.length} entr(ies) against a ceiling of ${lock.keys.size}` +
      (gone.length ? `; ${gone.length} cleared since the lock was taken.` : '.'),
  );
  process.exit(0);
}

const excuse = new Map(EXPECTED_UNCONSUMED.map((e) => [e.kind + '\u0000' + e.id, e]));
const key = (x) => x.kind + '\u0000' + x.id;
const undocumented = findings.filter((x) => !excuse.has(key(x)));
const seen = new Set(findings.map(key));
const staleExemptions = [...excuse.values()].filter((e) => !seen.has(e.kind + '\u0000' + e.id));

const lines = [];
const say = (s = '') => lines.push(s);

say('# Wiring gate: declarations with no consumer');
say('');
say(
  `${goFiles.length} Go files (${goEmitters.size} SSE emitter functions, ${goDecls.length} declarations), ` +
    `${allTs.length} TypeScript files, ${dispatchSwitches.length} SSE dispatch switches, ` +
    `${producers.size} event producers, ${consumers.size} event consumers, ` +
    `${propDecls.length} prop interfaces, ${stateDeclCount} useState bindings.`,
);
say('');
const byKind = (k) => undocumented.filter((x) => x.kind === k);
const censusOf = (k) => census.filter((x) => x.kind === k);
say('**Enforced** — a finding here fails the build:');
say('');
say(`- **${byKind('sse-producer-no-consumer').length}** emitted SSE event with no consumer (RULE 1)`);
say(`- **${byKind('sse-consumer-no-producer').length}** consumed/declared SSE event with no producer (RULE 2)`);
say(`- **${byKind('sse-switch-no-default').length}** SSE dispatch switch that discards silently (RULE 3)`);
say(
  `- **${byKind('sse-arm-unreachable').length}** SSE case arm no router can reach (RULE 9)`,
);
say(
  `- **${byKind('ipc-field-never-read').length}** of ${ipcCrosserCount} IPC fields crossing the boundary with no renderer reader (RULE 8)`,
);
say(`- ${findings.length - undocumented.length} unconsumed on purpose`);
say('');
say('**REPORT — not a gate** (FINISH.md P0-235, decided 2026-09-13). Real findings,');
say('printed for a reader rather than enforced. "Measured, not enforced" read as a');
say('gate that had not got round to failing yet, which is how this reached 602 across');
say('two waves while gating nothing. The owed next step is a RATCHET — the census');
say('recorded as a set and a failure when it GROWS, naming the new entries — which');
say('reaches an enforceable floor at today\'s number instead of after a multi-wave');
say('deletion sweep. See the note above the terse summary at the foot of this script:');
say('');
say(`- **${censusOf('prop-never-passed').length}** declared prop no caller passes (RULE 4)`);
say(`- **${censusOf('state-set-never-read').length}** useState value set and never read (RULE 5)`);
say(`- **${censusOf('go-decl-no-reference').length}** Go declaration with zero references (RULE 6)`);
say(
  `- **${censusOf('go-decl-peel-only').length}** Go declaration referenced ONLY from declarations that are themselves dead (RULE 6b)`,
);
say('');
say('### What RULE 6 cannot count — FINISH.md P0-222');
say('');
say(
  `RULE 6 parsed **${goDecls.length}** declarations from ${goProd.length} non-test Go files, ` +
    `**${goGroupDecls}** of them inside **${goGroups}** grouped \`var (\` / \`const (\` / \`type (\` blocks` +
    (groupAnomalies ? `, and abandoned ${groupAnomalies} unbalanced block(s)` : '') +
    '. Before P0-222 the grouped blocks were not parsed at all, so the number below this ' +
    'line was a FLOOR printed as a total.',
);
say('');
// Not "for three reasons" — a hand-counted number in a sentence beside the
// bullets it counts is the same defect one scale down, and it drifts the first
// time somebody adds a bullet. It did, within this row.
say('It is still a floor. Each reason below is a property of the RULE, not of this run:');
say('');
say(
  '- **Matching is textual and package-blind.** Two packages that each declare `New` are one '
    + 'name here, so a dead one is kept alive by the live one. Conservative, and unbounded in that direction.',
);
say(
  '- **Reflection, struct tags, `go:generate` and `go:linkname` are invisible** to any rule that '
    + 'counts identifiers. They can make a LIVE declaration look dead, which is why neither number gates the build.',
);
say(
  '- **Implicit interface satisfaction across a package boundary is invisible to 6b.** A method '
    + 'that exists only to satisfy an interface declared in a DEPENDENCY is called by that '
    + 'dependency and named nowhere in this tree — `Installer.View`/`Update` (bubbletea\'s '
    + '`tea.Model`) is the measured example, and `cmd/installer` is 22 of 6b\'s findings for '
    + 'exactly that reason. Check the interface before believing a 6b method finding.',
);
say(
  '- **A TEST REFERENCE KEEPS A DECLARATION ALIVE IN BOTH RULES.** RULE 6 counts a `_test.go` '
    + 'mention as a reference and 6b makes it a ROOT, so "covered by a test and called by no '
    + 'product code" is invisible to both. Measured example: `internal/chat/cost.go`\'s '
    + '`CalculateCost` is named only by `internal/chat/service_test.go`, while the two other '
    + 'exports of that file (`GetModelPricing`, `IsFreeTier`) have no reference at all — a dead '
    + 'pricing module of which only the untested parts are visible here. Widening this would '
    + 'make every legitimately-test-only helper a finding, so it is stated rather than changed.',
);
say(
  '- **RULE 6 is one pass; RULE 6b is the fixpoint.** 6b peels from '
    + `${peelRoots} roots (runtime contracts, anything a \`_test.go\` names, anything in a file's `
    + 'pre-declaration preamble) until the live set stops growing. It is reported separately rather '
    + 'than folded in, so the one-pass number stays comparable across waves.',
);
say('');

const SECTION = {
  'sse-producer-no-consumer': 'RULE 1 — the server emits it and no client switch has a case',
  'sse-consumer-no-producer': 'RULE 2 — the client handles it and no server emits it',
  'sse-switch-no-default': 'RULE 3 — an SSE dispatch switch that discards unknown events silently',
  'sse-arm-unreachable':
    'RULE 9 — a case arm for an event no router forwards to the switch that holds it',
  'prop-never-passed': 'RULE 4 — declared as a prop, passed by no caller',
  'state-set-never-read': 'RULE 5 — useState value written and never read',
  'go-decl-no-reference': 'RULE 6 — Go declaration with zero references in the tree',
  'go-decl-peel-only':
    'RULE 6b — Go declaration whose only references are inside declarations that are themselves dead (iterative peel to fixpoint)',
  'ipc-field-never-read':
    'RULE 8 — declared on the preload bridge, returned across IPC, read by no renderer code',
};
const ENFORCED_KINDS = [
  'sse-producer-no-consumer',
  'sse-consumer-no-producer',
  'sse-switch-no-default',
  'sse-arm-unreachable',
  // P3-307 moved RULE 8 here, by the rule stated in the ENFORCED-versus-MEASURED
  // note above: a measured rule that reaches zero is enforced. It got there by
  // resolving all eight, five joined and three deleted, with no exemption list
  // -- which is the whole reason it can be enforced at all.
  'ipc-field-never-read',
];
for (const [kind, title] of Object.entries(SECTION)) {
  const enforced = ENFORCED_KINDS.includes(kind);
  const rows = enforced ? byKind(kind) : censusOf(kind);
  if (!rows.length) continue;
  // A census section is long and unenforced; printing it on every CI failure
  // buries the three lines that actually failed the build.
  if (!enforced && !WANT_REPORT) continue;
  say('## ' + title + (enforced ? '' : '  *(measured, not enforced)*'));
  say('');
  for (const r of rows) say(`- [ ] **${r.id}** — ${r.where}`);
  say('');
}

if (findings.length - undocumented.length > 0) {
  say('## Unconsumed on purpose');
  say('');
  for (const f of findings) {
    const e = excuse.get(key(f));
    if (e) say(`- **${f.id}** (${f.kind}) — ${e.why}`);
  }
  say('');
}

if (staleExemptions.length) {
  say('## Stale exemptions (the reason stopped being true)');
  say('');
  for (const e of staleExemptions) say(`- **${e.id}** (${e.kind}) — delete this entry`);
  say('');
}

if (WANT_REPORT) {
  // THE SWEEP RULE 9 IS BUILT ON, printed in full rather than summarised.
  //
  // The census is 54 server events; the ROOT READER — the one switch that sees
  // the wire — has an arm for a subset, and each callback below narrows that
  // subset again. Both narrowings are places an event can die with every other
  // gate green, so both are written down.
  say('## RULE 9 — the routing map');
  say('');
  say('**Readers** (discriminant comes off the wire; nothing forwards to them):');
  say('');
  for (const r of routing.readers) say(`- \`${r.where}\` — ${r.why}`);
  say('');
  say('**Downstream switches** (an event reaches them only if a router forwards it):');
  say('');
  for (const d of routing.downstream) {
    say(
      `- \`${d.where}\` — \`${d.handler}()\` arg ${d.paramIndex}; routers: ` +
        `${d.routers.join(', ') || 'NONE RESOLVED — abstained'}; forwards: ` +
        (d.forwards === 'ANY' || d.forwards === 'UNRESOLVED'
          ? d.forwards
          : `[${d.forwards.join(', ')}]`),
    );
  }
  say('');
  // AN ENTRY POINT is a switch nothing narrows: a reader, or a downstream
  // switch with at least one unconstrained caller (`handleSSEEvent` is the
  // second kind -- it takes the event as a parameter, and the only thing that
  // calls it is the stream loop, which hands it whatever arrived). An event
  // with no arm at any entry point never enters the client at all; it reaches a
  // `default:` and is counted by reportUnhandledSSEEvent, nothing more.
  const entryWheres = new Set([
    ...routing.readers.map((r) => r.where),
    ...routing.downstream.filter((d) => d.forwards === 'ANY').map((d) => d.where),
  ]);
  const entryLabels = new Set();
  for (const s2 of dispatchSwitches) {
    if (!entryWheres.has(`${s2.file}:${s2.line}`)) continue;
    for (const l of s2.labels) entryLabels.add(l);
  }
  const noEntry = [...producers.keys()].filter((n) => !entryLabels.has(n)).sort();
  say(
    `**${noEntry.length} of ${producers.size} server-emitted events reach no entry point** ` +
      `(${entryWheres.size} entry switch(es): ${[...entryWheres].join(', ')}). Each one lands on ` +
      'a `default:` and goes no further. This list should equal the RULE 1 findings plus the ' +
      'RULE 1 exemptions: an event with no entry arm and no exemption is unrouted, and an ' +
      'exemption for an event that DOES have an entry arm is stale. RULE 9 is the other half — ' +
      'an event that enters and then dies at the callback boundary:',
  );
  say('');
  for (const n of noEntry) say(`- \`${n}\``);
  say('');
}

if (unresolvedEmits.length) {
  say('## SSE emits whose event name this gate cannot resolve');
  say('');
  for (const u of unresolvedEmits) say(`- ${u.file} ${u.emitter}(${u.args})`);
  say('');
}

const report = lines.join('\n');
if (WANT_REPORT) console.log(report);

let failed = false;

if (unresolvedEmits.length) {
  failed = true;
  if (!WANT_REPORT) console.log(report);
  console.error('');
  console.error(
    `wiring-gate: ${unresolvedEmits.length} SSE emit(s) whose event name this gate cannot see.`,
  );
  console.error('');
  console.error('An emit with an unreadable name is a hole in RULE 1, not a pass: every event it');
  console.error('sends is unmeasured. Pass a literal, assign a local `name := "literal"`, or add');
  console.error('the mapping function to PHASE_MAPPERS with the field its input comes from.');
}

if (undocumented.length) {
  failed = true;
  if (!WANT_REPORT) console.log(report);
  console.error('');
  console.error(`wiring-gate: ${undocumented.length} declaration(s) with no consumer.`);
  console.error('');
  console.error('This is the defect this codebase produces most, one level below the module:');
  console.error('finished code, inside a live file, that nothing reaches. Three ways out:');
  console.error('  1. WIRE IT — the other half of the bridge is usually already built.');
  console.error('  2. DELETE IT — an unreachable control is a liability, and a dead SECURITY');
  console.error('     control is worse than an absent one because its name implies coverage.');
  console.error('  3. DOCUMENT IT — add it to EXPECTED_UNCONSUMED with a reason and what would');
  console.error('     make it deletable. Exemptions are checked: the run fails again the day');
  console.error('     the reason stops being true, so the list can only shrink.');
}

if (staleExemptions.length) {
  failed = true;
  console.error('');
  console.error('wiring-gate: EXPECTED_UNCONSUMED lists entries that are no longer findings.');
  console.error('A stale exemption is a lie in the codebase — remove the entry:');
  for (const e of staleExemptions) console.error(`  ${e.kind} ${e.id}`);
}

// P0-207. The sweep, printed on EVERY run, pass or fail, and printed FIRST.
// Every walked file is either read or in one of these named buckets, and RULE
// 4's two non-JSX exclusions are named rather than implied by the word
// "TypeScript" in the line below. A total with no denominator is a claim.
console.log(
  `wiring-gate: subject: ${allTs.length} script file(s) read of ${allFiles.length} walked ` +
    `(skipped ${
      skippedByExt.size
        ? [...skippedByExt].map(([k, v]) => `${v} ${k}`).join(', ')
        : 'nothing'
    }); RULE 4 read ${jsxUse.size} JSX tag name(s) from the ` +
    `${allTs.length - rule4NonJsx} JSX-capable file(s) and could not look inside ` +
    `${rule4NonJsx} non-JSX file(s); its prop declarations came from ` +
    `${propDecls.length} interface(s), skipping ${rule4DeclNonJsx} non-JSX and ` +
    `${rule4DeclTest} test file(s).`,
);

// RULE 9's coverage statement, printed on EVERY run, pass or fail, beside the
// subject sweep above. The general prescription this gate was reviewed against:
// a gate should print what it did NOT look at, next to its OK line. "All arms
// reachable" with no denominator is a claim; the numbers below are what the
// claim rests on, and every switch and event RULE 9 abstained on is NAMED
// rather than absorbed into the pass.
{
  const abstained = [];
  let armsChecked = 0;
  for (const [name, r] of routing.routes) {
    if (!knownEventNames.has(name)) continue;
    armsChecked += 1;
    if (r.unresolved.length > 0 && r.reachable.length === 0) abstained.push(name);
  }
  console.log(
    `wiring-gate: RULE 9 routing: ${routing.downstream.length} of ${dispatchSwitches.length} ` +
      `dispatch switch(es) take their event name from a caller and were checked against ` +
      `${routing.callSites} resolved router call site(s) over ${armsChecked} distinct event arm(s) ` +
      `(${routing.aliasSites} alias binding(s) followed); DID NOT CHECK ` +
      `${routing.readers.length} switch(es) that read the wire directly ` +
      // FINISH.md P3-3164. THIS ABSTENTION IS A STRUCTURAL LIMIT, NOT AN
      // UNFINISHED JOB, and the difference decides whether a reader goes
      // looking for work that does not exist. RULE 9 reasons about a
      // (event, switch) pair by narrowing the label set of a RESOLVED
      // CALLER; these switches have no caller to resolve, because they
      // read the event name off an SSE frame they parsed themselves.
      // Registering their vocabulary ([[P3-226]]) brought them inside
      // RULES 1 and 2, which is the part that WAS an unfinished job and is
      // now done. RULE 9 still cannot reach them and never will.
      `(no caller to narrow: these parse the event name off the wire, so RULE 9 is ` +
      `structurally inapplicable rather than owed -- see [[P3-3164]]) ` +
      `(${routing.readers.map((r) => r.where).join(', ') || 'none'})` +
      (routing.unresolvedHandlers.length
        ? `, and ${routing.unresolvedHandlers.length} switch(es) whose caller it could not resolve ` +
          `(${routing.unresolvedHandlers.map((h) => `${h.handler}() at ${h.where}`).join(', ')})`
        : ', and abstained on no switch for want of a caller') +
      (abstained.length ? `; ABSTAINED on ${abstained.length} event(s): ${abstained.join(', ')}` : '') +
      '.',
  );
}

if (!failed) {
  console.log(
    `wiring-gate: clean — ${producers.size} server events all consumed, ` +
      `${consumers.size} client events all produced, ${dispatchSwitches.length} dispatch ` +
      `switches all loud, every case arm reachable, ${ipcCrosserCount} IPC fields all read ` +
      `(${findings.length - undocumented.length} unconsumed on purpose).`,
  );
  // FINISH.md P0-235 — DECIDED 2026-09-13: RULES 4, 5, 6 and 6b ARE A REPORT.
  //
  // "Measured, not enforced" read as a gate that had not got round to failing
  // yet, and that reading is what let the number grow to 602 across two waves
  // (21 + 2 + 397 + 182) while gating nothing. WAVES.md names the outcome
  // exactly: *a number so large nobody reads it*. So the word is now REPORT, and
  // the line says who it is for and what would change it.
  //
  // The row offered two outcomes — land the deletions, or demote — and forbade
  // drifting into neither. This is the demotion, and it is argued rather than
  // conceded: 397 Go declarations is a multi-wave mechanical sweep across every
  // Go package, which is not a gate lane's work, and this wave alone has live
  // edits in internal/detect, internal/security, internal/cli, internal/files,
  // internal/llm, internal/research and six more. A census snapshot taken
  // against that tree records peers' half-finished state as fact.
  //
  // THE RATCHET IS THE OWED NEXT STEP, and it is what turns a report back into
  // something with teeth WITHOUT deleting 397 things first: record the census as
  // a committed set of identifiers and fail when it GROWS, naming the new
  // entries. That reaches an enforceable floor at today's number instead of
  // after a multi-wave sweep, and it is not the exemption list this gate's
  // header rejects — a ceiling excuses nothing and names nothing; it only
  // forbids adding. It must be generated on a tree with no Go edits in flight,
  // which is why it is not in this commit.
  console.log(
    `wiring-gate: REPORT (not a gate; FINISH.md P0-235) — ${censusOf('prop-never-passed').length} props never passed, ` +
      `${censusOf('state-set-never-read').length} useState values never read, ` +
      `${censusOf('go-decl-no-reference').length} Go declarations with zero references ` +
      `(of ${goDecls.length} parsed, ${goGroupDecls} of them in ${goGroups} grouped blocks; ` +
      `textual matching and reflection make this a FLOOR), ` +
      `+${censusOf('go-decl-peel-only').length} reachable only from declarations that are themselves dead.`,
  );
  // FINISH.md P0-1013. This gate's RULE 9 already prints its own abstentions,
  // which is why it is one of the three the wave 56 review exempted. The bullet
  // below is the one it could not have known to print: the review corrected the
  // PREMISE in this file's header, not its rules.
  printCoverageNote('wiring-gate', [
    'THE SECOND IMPLEMENTATION. Every rule here asks whether a thing has a consumer,\n'
      + 'a producer, or a reachable arm. NONE asks whether it exists ONCE. A capability\n'
      + 'built twice satisfies every rule above, and satisfies them BETTER, because there\n'
      + 'are now two producers and two consumers where the gate wanted one of each.\n'
      + 'updates:check-from-tray (P0-1011) is live, orphaned, and green under this gate.\n'
      + 'See npm run front-door:gate, which asks the other question.',
    'ANYTHING THE RULE 4/5/6 CENSUS COUNTS, IN THIS INVOCATION. The numbers printed\n'
      + 'above fail nothing here. The ratchet exists now (P0-235) and is a SEPARATE\n'
      + 'invocation: `--census-ratchet` fails when that set grows and names what was\n'
      + 'added. It exits 2 until `--update-census` has been run on a quiet tree, so\n'
      + 'until then this remains a report in every invocation -- which is a fact about\n'
      + 'the lock file, not about the rules.',
  ]);
}

process.exit(failed ? 1 : 0);
