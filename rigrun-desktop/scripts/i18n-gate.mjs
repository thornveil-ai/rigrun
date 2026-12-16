// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-5 — make the i18n scaffold real, and keep it real.
 *
 * WHAT WAS WRONG
 * --------------
 * `locales/` held 325 keys in two complete languages, `lib/i18n.ts` initialised
 * i18next, and the root layout rendered I18nProvider. Not one component called
 * `useTranslation`, and no control anywhere could change the language — so the
 * Arabic half of that directory could not be made to render by any sequence of
 * clicks. The signature defect of this repository: built, plausible, joined to
 * nothing.
 *
 * It had also already started to rot, which is the part that decides the
 * argument. Measured before any of this was written: 51 of the 325 values no
 * longer matched any string in the source. `settings.json` still translated a
 * four-tab "coming soon" dialog that had been deleted; `sidebar.json` said
 * "Paranoid mode" where the footer had said "Air-gapped mode" for some time,
 * and "Local model runner not running" where the code said "engine". An
 * unwired translation file does not sit still. It decays at the rate the UI
 * changes, silently, because nothing compares the two.
 *
 * WHY A GATE AND NOT A CONVENTION
 * -------------------------------
 * The sidebar is converted; the other ~1,300 user-facing strings are not. That
 * is only an honest position if the untranslated remainder cannot grow, and a
 * promise in a CONTRIBUTING file is not a mechanism. This is the mechanism, and
 * it has the same two halves as lint-gate.mjs and orphan-check.mjs, for the
 * same reason:
 *
 *   1. CONVERTED FILES MUST STAY AT ZERO. Adding a hardcoded label to a file in
 *      I18N_CONVERTED fails the run. There is no baseline path for them.
 *
 *   2. EVERYTHING ELSE IS BASELINED AND CAN ONLY SHRINK. A new hardcoded string
 *      in an unconverted file fails, because the count exceeds its record. A
 *      brand new file with hardcoded strings fails, because its record is zero.
 *      Removing strings and NOT regenerating the baseline also fails — a
 *      baseline that absorbs improvements silently absorbs their revert too.
 *
 * Plus three integrity checks that cost nothing and catch the failure modes
 * that look like working software:
 *
 *   3. A `t('key')` with no such key in `en` fails. i18next renders the key
 *      itself when it cannot resolve one, so the symptom is a button labelled
 *      `sidebar:item.unread` — which typechecks, renders, and passes tests.
 *
 *   4. `en` and `ar` must declare the same keys. Otherwise a language silently
 *      falls back to English for the strings someone forgot, which reads as a
 *      translation quality problem rather than a missing key.
 *
 *   5. Keys that no `t()` call references are counted per namespace and
 *      recorded. They may not grow. That is the rot described above, made into
 *      a number: nobody may add a key that nothing renders.
 *
 * WHAT THE DETECTOR SEES, AND WHAT IT DOES NOT
 * --------------------------------------------
 * TWO passes over two file types, because a `.tsx` file says a string is a
 * message by WHERE it sits and a `.ts` file cannot.
 *
 * `.tsx` — POSITION. Only shapes where a literal is almost certainly a message:
 *
 *   - JSX text children:            <span>Sign out</span>
 *   - JSX expression children:      {loading ? 'Checking…' : 'Refresh'}
 *   - a11y / visible attributes:    aria-label, title, placeholder, alt,
 *                                   aria-roledescription, aria-valuetext,
 *                                   aria-placeholder
 *
 *   It skips call arguments (`t('x')`, `formatDate(d, 'MMM D')`) and equality
 *   operands (`status === 'yellow'`), both of which produced false positives in
 *   the first draft.
 *
 * `.ts` — SHAPE (FINISH.md P3-287). A string of four or more whitespace tokens
 *   containing letters, i.e. a SENTENCE. Skipped: `t()` and `console`/`log`
 *   arguments, module specifiers, equality operands, and strings under a
 *   `prompt` / `instructions` / `template` / `body` / `content` property, which
 *   are handed to a model or carried as document data rather than rendered.
 *
 *   This half exists because the previous sentence of this comment used to read
 *   "It is an AST pass over `.tsx`", and that is exactly the kind of scope limit
 *   that reads as coverage. 40B's chat-failure sentences — the ones a stranger
 *   reads at the moment the product stops working — live in
 *   features/chat/model-readiness.ts; "Request failed. Please try again." lives
 *   in packages/network/src/client.ts; every HTTP status sentence lives in
 *   lib/api.ts; every validation message lives in packages/shared/src/sanitize.ts.
 *   The sidebar was translated and the entire failure surface was not, and no
 *   gate said so.
 *
 * WHAT IT STILL CANNOT SEE — stated, not left to be discovered:
 *
 *   - A SHORT user-facing string in a `.ts` file. "Save", "Try again",
 *     "Untitled" are under the four-word floor and always will be: below it the
 *     detector cannot tell a label from an identifier, and a `.ts` pass that
 *     reported every three-word literal would drown the signal it just found.
 *   - A SENTENCE ASSEMBLED AT RUNTIME from fragments each under the floor, or
 *     built by `.join()` / `.concat()` from an array of words.
 *   - A STRING ASSIGNED TO A VARIABLE BEFORE RENDER in `.tsx`
 *     (`const label = 'Backend unreachable'` — the sidebar footer had four) and
 *     a string in a `.tsx` OBJECT LITERAL (`{ label: 'Rename' }` — the context
 *     menu had seven). The `.ts` pass would catch these shapes; the `.tsx` pass
 *     still does not, because in a `.tsx` file they are position-blind too.
 *   - ANYTHING FROM THE SERVER — no longer true, and this is the sentence that
 *     changed. FINISH.md P3-309. Every sentence the Go backend sends is still
 *     rendered verbatim in English at any locale; what is new is that the size
 *     of that is now a number this script prints. 1,275 sentence sites, 840
 *     distinct, across 109 of 519 non-test .go files, against 1,547 in the two
 *     halves above — the same order of magnitude as the entire renderer. The
 *     detector, its keyed positions, what it deliberately excludes, and why the
 *     ceiling is one number rather than 109 are documented above I18N_GO_KNOWN.
 *     What is measured is the COUNT; a Go sentence is still untranslated, and
 *     the architectural answer to that is in the same block.
 *
 *     THAT ANSWER IS NOW PARTLY BUILT, and the ceiling below is what proves it
 *     is not merely described. FINISH.md P3-320: the renderer reads 30
 *     `urn:rigrun:error:*` types — the 21 canonical constructors in
 *     internal/httputil/problems.go plus everything server.go and the routing
 *     path can write — and turns each into an in-app action, with the server's
 *     English as the fallback. The vocabulary and the argument for its
 *     prioritisation are in
 *     apps/desktop/src/features/chat/model-readiness.ts (REFUSAL_VOCABULARY);
 *     both directions are gated in
 *     features/chat/__tests__/p0-197-problem-type-reaches-the-screen.test.tsx,
 *     which also carries a ceiling on `Type: "about:blank"` problems — the ones
 *     that carry an English sentence and no machine-readable reason AT ALL,
 *     which is a worse state than an untranslated one and is why it has its own
 *     number. This gate's count does not move when a URN is added, and it
 *     should not: a sentence stays a sentence. What changes is whether anything
 *     but an English reader can act on it.
 *   - ANYTHING IN `.js`, `.mjs`, `.d.ts`, a test, a story, or rigrun_mobile --
 *     NO LONGER TRUE OF THE SCRIPT HALF, and this is the sentence FINISH.md
 *     P0-207 changed. The subject was an extension ALLOWLIST (`.tsx`/`.ts`)
 *     applied with a bare `continue` BEFORE the counter, so a user-facing
 *     string in `.jsx`, `.js`, `.mjs` or `.cjs` was not merely unchecked: it
 *     reached no counter, and the report's file totals described the files
 *     this script had chosen to open while reading as a description of the
 *     tree. It is a DENYLIST now (scripts/lib/file-census.mjs) -- every script
 *     file is read unless a NAMED bucket claims it, `.tsx`/`.jsx` go to the
 *     position detector and every other script extension to the shape
 *     detector, and both probes verified it: a planted `.jsx` failed the
 *     converted-file rule and a planted `.mjs` sentence was counted.
 *
 *     WHAT IS STILL EXCLUDED IS NOW A NUMBER ON SCREEN, printed on every run,
 *     pass or fail, as `i18n-gate: subject: ...`. The buckets are `binary`,
 *     `lockfile`, `declaration` (`.d.ts` renders nothing), `stylesheet`,
 *     `markup`, `data`, `prose`, `other-language`, `no-extension`, `dotfile`,
 *     plus this gate's own `test-or-story`, `locale-resource` and `generated`.
 *     THE SHARPEST OF THOSE IS `data`: a user-facing sentence living in a JSON
 *     or YAML fixture is invisible to both detectors and always has been.
 *     `node_modules` and the build trees are PRUNED rather than bucketed --
 *     never enumerated, so never in the arithmetic -- and their names print
 *     too. If the arithmetic does not close, the gate exits 2 instead of
 *     printing a total.
 *   - WHETHER A TRANSLATION IS CORRECT. Key parity is checked; meaning is not.
 *
 * Usage:
 *   node scripts/i18n-gate.mjs            # gate
 *   node scripts/i18n-gate.mjs --report   # print coverage and the worst files
 *   node scripts/i18n-gate.mjs --ts-list  # print the .ts sentence counts
 *   node scripts/i18n-gate.mjs --go-list  # print the Go sentence counts (P3-309)
 *   node scripts/i18n-gate.mjs --update   # rewrite i18n-baseline.json
 */

import { printCoverageNote } from './lib/coverage-note.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { goCallMessages, goIsSentence, goLiteralsOn } from './lib/go-messages.mjs';
import { stripGoComments } from './lib/go-source.mjs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import {
  census,
  isJsxSource,
  describeSkips,
  accountingError,
  oversizeError,
  emptyCensus,
  mergeCensus,
} from './lib/file-census.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const BASELINE = path.join(ROOT, 'i18n-baseline.json');
const LOCALES = path.join(ROOT, 'apps/desktop/src/locales');

const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');

// ---------------------------------------------------------------------------
// Subject.
// ---------------------------------------------------------------------------

const SUBJECT_DIRS = [
  'apps/desktop/src',
  'src',
  'packages/markdown-renderer/src',
  'packages/syntax-highlighter/src',
  'packages/auth/src',
  'packages/chat-engine/src',
  'packages/network/src',
  'packages/shared/src',
];

// P0-207. `SKIP_DIRS` and `DECL_FILE` are gone: directory pruning is now
// scripts/lib/file-census.mjs's PRUNE_DIR (which counts what it prunes) and
// `.d.ts` is its `declaration` bucket (which counts what it excludes). The one
// rule left here is the file-NAME test, and it feeds a counted bucket below
// rather than a bare `continue`.
//
// The extension widened with them: `.tsx?` no longer bounds the subject, so a
// `.test.jsx` or a `.spec.mjs` is recognised as a test instead of being read as
// product source.
const SKIP_FILE = /\.(test|spec|stories)\.[cm]?[jt]sx?$/;

/**
 * Files whose user-facing strings all come from `t()`. Zero tolerance.
 *
 * This is the sidebar chrome — the whole left rail a person sees on launch —
 * plus the control that lets them change language. One coherent surface rather
 * than a scattering of easy files, because the point of converting a surface
 * end to end is that switching to Arabic visibly does something.
 *
 * Growing this list is the intended way this ledger item gets finished. Add a
 * file here in the same change that converts it; the gate then holds it at
 * zero forever after.
 */
const I18N_CONVERTED = [
  // 52V (FINISH.md P3-73). New in Wave 52, written through t() from the first
  // line: it is the surface that tells a user whether voice input can run on
  // their machine and why not, and half of its job is that the "why not"
  // never becomes a shell command. It has never held a hardcoded string and
  // is not given a budget for its first one.
  'apps/desktop/src/features/settings/voice-settings.tsx',
  'apps/desktop/src/features/settings/tool-approval-settings.tsx',
  'apps/desktop/src/features/chat/components/composer-tool-approval-chip.tsx',
  'apps/desktop/src/components/feature-tier-tag.tsx',

  'apps/desktop/src/features/sidebar/sidebar.tsx',
  'apps/desktop/src/features/sidebar/sidebar-header.tsx',
  'apps/desktop/src/features/sidebar/sidebar-footer.tsx',
  'apps/desktop/src/features/sidebar/sidebar-nav.tsx',
  'apps/desktop/src/features/sidebar/conversation-item.tsx',
  'apps/desktop/src/features/sidebar/conversation-list.tsx',
  'apps/desktop/src/features/sidebar/conversation-context-menu.tsx',
  'apps/desktop/src/features/sidebar/system-status-card.tsx',
  'apps/desktop/src/features/sidebar/pinned-section.tsx',
  'apps/desktop/src/features/sidebar/resize-handle.tsx',
  'apps/desktop/src/features/sidebar/preview-note.tsx',
  'apps/desktop/src/features/sidebar/language-selector.tsx',

  // FINISH.md P3-169. The gate was RED at HEAD because Waves 30-32 added
  // English to security-critical surfaces while nothing read it, and the
  // worst of them was this one: the tool-approval dialog went from 6
  // hardcoded strings to 12 -- it DOUBLED -- on the single screen where a
  // person decides whether to let a shell command run on their machine. A
  // baseline entry would let it happen again one string at a time, so it is
  // held at zero instead.
  'apps/desktop/src/features/chat/components/tool-approval-dialog.tsx',

  // P3-121 / P3-149. Both are new in Wave 33 and were written through t()
  // from the first line. A file that has never had a hardcoded string in it
  // should not be given a budget for its first one.
  'apps/desktop/src/features/sidebar/import-dialog.tsx',
  'apps/desktop/src/features/sidebar/bulk-export-dialog.tsx',

  // 35.5E. New in Wave 35.5 and written through t() from the first line. It is
  // the surface that tells a user WHY agentic build is not offered and what
  // would fix it, so an untranslated sentence here is a dead end rather than a
  // cosmetic gap — the entire card is one explanation.
  'apps/desktop/src/features/orchestrator/AgenticGateCard.tsx',
];

/**
 * FINISH.md P3-287. Every `.ts` file that holds user-facing sentences TODAY.
 *
 * WHAT THIS LIST IS. A closed set. A `.ts` file that holds a sentence and is
 * not named here FAILS the run, and an entry here that no longer holds one
 * FAILS too, so the list can only shrink and cannot silently rot -- the same
 * discipline scripts/wiring-gate.mjs applies to EXPECTED_UNCONSUMED and
 * scripts/orphan-check.mjs to its exemptions.
 *
 * WHAT THIS LIST IS NOT, AND WHY. It carries NO COUNTS, so it does not stop an
 * existing file's sentences from growing -- only a NEW file from appearing.
 * That is weaker than the `.tsx` half above and it is a deliberate, dated
 * choice: P0-194 is rewriting the chat failure copy in
 * features/chat/model-readiness.ts, hooks/useSendMessage.ts and
 * features/chat/useStreamingChat.ts DURING this wave, and a per-file count
 * recorded against a file mid-rewrite turns correct work into a red build for
 * the person doing it. Counts are the follow-on row, taken the day that copy
 * settles; `node scripts/i18n-gate.mjs --ts-list` prints the current numbers.
 *
 * Converting a file is the intended way an entry leaves: render its sentences
 * through t(), move it into I18N_CONVERTED, delete the line here.
 */
const I18N_TS_KNOWN = [
  'apps/desktop/src/features/chat/components/style-presets.ts', // 5
  'apps/desktop/src/features/chat/model-readiness.ts', // 23
  'apps/desktop/src/features/chat/services/file-upload-service.ts', // 3
  'apps/desktop/src/features/chat/services/file-validation.ts', // 7
  'apps/desktop/src/features/chat/stores/attachmentStore.ts', // 1
  'apps/desktop/src/features/chat/useStreamingChat.ts', // 16
  'apps/desktop/src/features/orchestrator/api.ts', // 2
  'apps/desktop/src/features/sidebar/export-pdf.ts', // 5
  'apps/desktop/src/features/sidebar/export-utils.ts', // 35
  'apps/desktop/src/features/sidebar/folderStore.ts', // 3
  'apps/desktop/src/hooks/useAuth.ts', // 8
  'apps/desktop/src/hooks/useSendMessage.ts', // 7
  'apps/desktop/src/lib/api.ts', // 22
  'apps/desktop/src/lib/chat-width.ts', // 1
  'apps/desktop/src/lib/classification-guard.ts', // 5
  'apps/desktop/src/lib/demo-data.ts', // 20
  'apps/desktop/src/lib/demo-fetch-interceptor.ts', // 1
  'apps/desktop/src/lib/demo-webllm.ts', // 4
  'apps/desktop/src/lib/effort-prefs.ts', // 8
  'apps/desktop/src/lib/preference-store.ts', // 3
  'apps/desktop/src/lib/routing-reasons.ts', // 4
  'apps/desktop/src/lib/secure-storage.ts', // 6
  'apps/desktop/src/stores/artifactStore.ts', // 4
  'apps/desktop/src/stores/buildRunStore.ts', // 1
  'apps/desktop/src/stores/codeModeStore.ts', // 1
  'apps/desktop/src/stores/connectorsStore.ts', // 8
  'apps/desktop/src/stores/conversationStore.ts', // 1
  'apps/desktop/src/stores/eliteStore.ts', // 1
  // 50V. P3-75/P3-98. Three sentences, and they exist because the three states
  // they describe used to be silent: a providers fetch that swallowed its own
  // failure, and a generation stream that ended mid-flight and resolved as
  // success. The store is where the outcome is known, so it is where the
  // sentence belongs until this panel is converted to t().
  'apps/desktop/src/stores/imagegenStore.ts', // 3
  'apps/desktop/src/stores/memoryProfileStore.ts', // 6
  'apps/desktop/src/stores/modelStore.ts', // 4
  'apps/desktop/src/stores/skillsStore.ts', // 11
  'packages/auth/src/password-validator.ts', // 5
  // 68D. `packages/auth/src/token-storage-electron.ts` was here, carrying one
  // recorded sentence. FINISH.md P0-1700 DELETED the file: the class documented
  // a preload bridge nobody ever built, so `isAvailable()` was permanently
  // false and it had no consumers outside its own barrel re-export. Its debt
  // did not move somewhere else — it went with the file, which is the one way
  // a closed-set list is allowed to shrink. Removed rather than left to rot,
  // because this gate is right that a list describing code that is gone is a
  // lie, and a stale entry here also makes the NEXT stale entry unremarkable.
  'packages/chat-engine/src/types.ts', // 5
  // Moved out of apps/desktop/src/lib/ into the shared package mid-wave. The
  // sentences are unchanged (7 and 1); only the path is. An entry that names a
  // file which no longer holds a sentence FAILS the run, which is what caught
  // the move — the list working, not list churn.
  'packages/shared/src/save-blob.ts', // 7
  'packages/shared/src/save-outcome.ts', // 1
  // [[P3-1893]] removed packages/network/src/client.ts -- the whole file, by
  // owner decision: an HTTP client with zero instantiations. Its 7 sentences
  // went with it, which is the one way a closed-set list is allowed to shrink.
  // The 'Request failed. Please try again.' the header below cites as living
  // there is gone with it; lib/api.ts is the real client and owns that surface.
  'packages/network/src/offline.ts', // 1
  'packages/network/src/sse-client.ts', // 7
  'packages/network/src/stream-multiplexer.ts', // 1
  'packages/shared/src/sanitize.ts', // 10
  // 68 lead. P3-181. THIS ONE IS NOT DEFERRED WORK, AND THE DISTINCTION IS
  // the reason it is annotated rather than added quietly.
  //
  // `markdown-renderer` is a package whose job is turning markdown into DOM.
  // P3-169 reached for `react-i18next` inside it, which made it unable to
  // render at all unless the consuming app had initialised i18next first -- a
  // CLI renderer, an export path or a test mounting the package alone crashed
  // on a hook. P3-181 removed that requirement with a fallback table.
  //
  // So these two sentences CANNOT be rendered through t(): they are what the
  // package says when t() is not available, and routing them through it would
  // be circular. Nor may the package import the app locale to avoid the
  // duplication -- that re-couples exactly what P3-181 decoupled.
  //
  // What is recorded here is therefore a true and bounded product fact: a
  // consumer WITHOUT the app is served English. With the app -- every shipping
  // path today -- `en/chat.json` wins and all five languages work.
  //
  // The duplication is the real hazard, and it is now held by a mechanism
  // rather than by the comment that used to claim it: see
  // `p3-181-the-fallback-english-matches-the-shipped-english.test.ts`, which
  // compares the table against en/chat.json byte for byte and carries a
  // control that fails if the fixture stops loading. A planted drift kills
  // exactly that one case and no other.
  'packages/markdown-renderer/src/citation-strings.ts', // 2
  'packages/syntax-highlighter/src/diff-mode.ts', // 2
  'packages/syntax-highlighter/src/line-highlight.ts', // 3
];

// ---------------------------------------------------------------------------
// THE GO HALF (FINISH.md P3-309)
// ---------------------------------------------------------------------------
//
// The blind-spot list above used to end a bullet with "That is the single
// largest untranslated surface in the product and NOTHING in this repository
// measures it." This is that measurement, and the sentence is now the first
// two clauses only.
//
// WHAT IT FOUND, the first time it ran:
//
//     1,275 user-facing sentence SITES
//       840 distinct sentences
//       109 of 519 non-test .go files
//       719 of the 1,275 in the response-writing layer
//         (internal/server/** and internal/httputil/**)
//
// For comparison, the two halves above total 1,547 (1,271 recorded .tsx + 276
// .ts). The backend is not a rounding error on the renderer's untranslated
// surface; it is the same order of magnitude, and until this ran nobody knew
// which order of magnitude it was.
//
// WHAT COUNTS AS A SENTENCE HERE, AND WHY THE RULE IS DIFFERENT FROM .ts
// ---------------------------------------------------------------------
// The `.ts` pass needs a four-word floor because a `.ts` file cannot say
// whether a literal is a message. Go CAN say: these strings are assigned to
// NAMED FIELDS whose entire job is to be read by a person, or passed as the
// message argument of a response writer. So the floor is two words, not four,
// and "Token Expired" — an RFC 7807 `Title` — counts, as it should.
//
// The keyed positions, all of which serialise into a response body:
//
//   Title:/Detail:   httputil.ProblemDetails, the RFC 7807 shape. 21 canonical
//                    constructors in internal/httputil/problems.go and ~293
//                    hand-written literals elsewhere, each with its own prose.
//   Message:         the OpenAI-compatible error envelope httputil.WriteError
//                    emits, and the typed errors in internal/llm and
//                    internal/config that get wrapped into it.
//   Reason:          rolling_alias.reason, tool refusals in internal/tools,
//                    the wipe manifest, confidence signals, stream aborts.
//   Ask:             orchestrator.Event.Ask — the agentic build narration.
//   "message"/"detail"/"reason"/"title"   the ad-hoc map[string]string bodies.
//   http.Error(w, ...)      raw plaintext bodies.
//   writeError(w, ...)      (*Server).writeError and httputil.WriteError.
//   writeProblemResponse(...)  the auth/middleware helper taking title+detail.
//
// WHAT IT DELIBERATELY DOES NOT COUNT — stated, not left to be discovered:
//
//   * `Description:` — tool and skill schemas, written FOR A MODEL. The `.ts`
//     half excludes `prompt`/`instructions`/`template` for the same reason.
//     Some of these do surface in a tool picker; that is a known undercount.
//   * `Status:` — research.ProgressEvent.Status is prose, and `Status:` is an
//     enum or an HTTP code everywhere else. Counting it would need a type the
//     regex does not have.
//   * PROSE THAT ARRIVES INDIRECTLY. `Detail: err.Error()` is one site here and
//     the sentence lives in whatever returned the error — internal/sandbox's
//     classification refusals, internal/chat's export gate, a cloud provider's
//     own English relayed through internal/cloud/client.go. The COUNT is right;
//     the FILE attribution points at the writer, not the author.
//   * A SENTENCE ASSEMBLED FROM fmt.Sprintf FRAGMENTS across lines.
//   * ANYTHING IN _test.go, testdata, or the CLI-only paths.
//
// WHAT IS GATED, AND WHAT IS NOT
// ------------------------------
//   1. A .go FILE THAT GAINS ITS FIRST USER-FACING SENTENCE FAILS, unless it is
//      named in I18N_GO_KNOWN. Same closed-set discipline as I18N_TS_KNOWN.
//   2. AN ENTRY THAT STOPS HOLDING ONE FAILS, so the list can only shrink.
//   3. THE TOTAL MAY NOT EXCEED GO_SENTENCE_CEILING. One number, not 109.
//
// The ceiling is ONE number on purpose, and it is the same reasoning that keeps
// I18N_TS_KNOWN countless: `internal/server` is edited by more than one person
// at a time, and a per-file count recorded against a file mid-rewrite turns
// correct work into a red build for whoever is doing it. A global ceiling is
// robust to text MOVING between files and fails only on NET GROWTH, which is
// the thing the row asks for.
//
// WHY A CEILING AND NOT A TRANSLATION REQUIREMENT — the architectural answer.
// The backend already emits a stable machine-readable reason beside every one
// of these sentences: `urn:rigrun:error:...` in ProblemDetails.Type, 21
// canonical ones plus ~100 ad hoc. THAT is what a renderer should render, with
// the server's English kept as the fallback for a URN this build does not know.
// 40C built exactly that shape for
// `urn:rigrun:error:routing:no_provider_available`; 41A found no renderer reads
// it (P0-197). Translating 840 English sentences into the desktop's locale
// files would be translating the FALLBACK. So this gate holds the number still
// while that work happens, and it does not pretend to be the fix.
// ---------------------------------------------------------------------------

/** The Go tree, relative to this script's ROOT (rigrun-desktop/). */
const GO_ROOT = path.resolve(ROOT, '../go-server');
const GO_DIRS = ['internal', 'cmd'];

/**
 * Total user-facing sentence sites the Go server emits. MAY NOT GROW.
 *
 * Taken 2026-09-12, the run that first measured this surface. Lowering it is
 * the intended direction and needs no ceremony; raising it is a decision about
 * how much English the product ships untranslatably, and should be one.
 *
 * RAISED 1275 -> 1276 at Wave 43 close, deliberately, with the reason:
 * P0-210's reply-reserve work (internal/server/reply_reserve.go) added the two
 * sentences a user sees when a reasoning model spends its whole budget without
 * answering -- "Answer cut short... Narrow the question, or lower the thinking
 * depth" and the explicit refusal. That is NEW HONEST PRODUCT TEXT replacing a
 * clean empty stream, so the surface genuinely grew rather than rotted.
 *
 * Two things this move owes, both filed rather than absorbed:
 *   1. Those sentences INSTRUCT the user to change a setting that lives in this
 *      app, which is P0-194's shape -- they should carry a URN the renderer
 *      turns into a button, not English the user has to act on themselves.
 *      Doing that would take this back below 1275.
 *   2. reply_reserve.go does not appear in the 109-file census at all, while
 *      server.go absorbed the +1. A new file carrying user-facing text that the
 *      census cannot see is P0-207's class inside this very gate. Filed.
 *
 * RAISED 1276 -> 1278 at Wave 48A, deliberately, with the reason:
 * P0-260 removed every crypto/rand fallback in the Go tree. Twenty-five id
 * minters that used to answer an entropy failure with a clock (or, in three
 * cases, with a zeroed buffer) now REFUSE, and seven of those refusals reach a
 * user: a sign-in, a token refresh, an agentic build, a streamed completion, a
 * research answer, a conversation import, a chunked upload. Before this change
 * those paths did not fail at all -- they succeeded quietly with a guessable
 * or colliding identifier -- so the English is new because the honest failure
 * is new, which is the same shape as Wave 43's raise above.
 *
 * The +2 is deliberately the smallest it can be. The seven sites do not each
 * carry a sentence: they all call ONE constructor,
 * httputil.ProblemEntropyUnavailable, which is this gate's own preferred answer
 * ("EMIT A REASON, NOT A SENTENCE") applied before the count was taken. It
 * carries the stable URN urn:rigrun:error:server:entropy, and the two sites
 * counted here are that constructor's Title and Detail -- the fallback for a
 * build whose renderer does not know the URN. Seven hand-written sentences
 * would have been +7 with no machine-readable reason at all.
 *
 * Two things this move owes, both named rather than absorbed:
 *   1. DISCHARGED at Wave 49 (P0-290). This gate's Go detector only saw a
 *      literal on the SAME LINE as the writeError / http.Error call, so the
 *      multi-line s.writeError refusals -- and every other long message Go's
 *      formatter wraps -- were invisible. The three call rules are call-scoped
 *      now, one message per ARGUMENT so a `+`-concatenated sentence counts
 *      once. Measured total 1245 -> 1266: +21 sentences in 9 files, FOUR of
 *      which had never appeared in the census at all. Nothing was lost -- no
 *      file's count went down -- and all seven sentences in the four new files
 *      were read and confirmed genuine before being recorded. THE CEILING WAS
 *      NOT RAISED: it did not need to be, which is the number to notice.
 *
 *      RE-READING THE CEILING, which is what P0-290 actually asks for:
 *      1278 was set against a measured 1275 with ZERO headroom, and a ceiling
 *      with slack is a ceiling that is not gating. The headroom is therefore
 *      no longer transcribed into this comment -- the RUN prints it, on every
 *      path, pass or fail (FINISH.md P0-297: a hardcoded number inside the
 *      instrument whose whole subject is hardcoded numbers is [[P3-215]] in
 *      the gate itself, and every figure written here has gone stale within
 *      two waves). Read the number from the output, not from this sentence.
 *
 *      THE COST OF THE SLACK, MEASURED AT WAVE 70 AND THE REASON THE CEILING
 *      IS NOW SET TO THE MEASUREMENT. Wave 69 recorded 1247 with headroom 31
 *      and deferred the lowering for the third time, on the same "do it
 *      between waves" reasoning as the paragraph this replaces. Re-measured
 *      one wave later: 1258. ELEVEN untranslatable English sentences entered
 *      the Go tree in a single wave and the gate said nothing, because they
 *      fit inside the slack. That is not a hypothetical about what a slack
 *      ceiling permits; it is the count of what it did permit, and the third
 *      deferral is what bought it.
 *   2. A renderer that keys on urn:rigrun:error:server:entropy takes these two
 *      back off the count. Wave 48E landed the first half of that in
 *      model-readiness.ts (retry: true, offers: []); once every surface reads
 *      the URN, lower this to 1276 again.
 */
// WAVE 70D, FINISH.md [[P0-297]]. 1278 -> 1258, set to the measurement with
// ZERO headroom. Deferred three times (49H, 69D, and the paragraph above) on
// the reasoning that tightening a shared budget mid-wave is unkind to a peer;
// what that bought, measured, is eleven untranslatable English sentences
// entering the tree in one wave with the gate green. If this is red and the
// sentence is yours, remedy 1 or 2 below it; if it is deliberate, raise this
// line and say why, which is the act the deferrals were avoiding.
// RAISED 1258 -> 1259 at wave 71E, by exactly ONE, for [[P3-2710]].
//
// The sentence added is the model-not-installed refusal:
//   "%q is not on this machine. The %s tier answered, and it does not have
//    that model. Settings -> Models installs it for you."
//
// It is WAY 1 above, not way 3 dressed up: the change's whole point is a new
// stable `urn:rigrun:error:inference:model_not_installed`, and the client's
// `REFUSAL_VOCABULARY` in model-readiness.ts renders localisable copy and a
// `download-model` control from that URN. The English here is the fallback
// for a client that does not recognise it, which is exactly what way 1 asks
// for -- and way 1 therefore ALWAYS costs one sentence. That is worth saying
// out loud, because it means this ceiling can never be held by a change that
// follows the gate's own first preference.
//
// RAISED BY ONE AND NOT BY FIVE, DELIBERATELY. The count at this close is
// 1263. Four of those are other lanes' and attributing them is their work;
// absorbing them here would record somebody else's growth as permission,
// which is [[P0-2800]]'s rule about a detector change and a baseline rewrite
// being one atomic act. The gate stays RED after this raise, on purpose.
const GO_SENTENCE_CEILING = 1260;

/**
 * P3-2844 / P0-3046. The const-into-JSX ceiling.
 *
 * MEASURED, NOT CHOSEN: 25 strings across 13 files at wave 70, read one by one,
 * every one user-facing. It is set to the measurement with ZERO slack, which is
 * the correct birth state for a ceiling -- [[P0-297]] is the row about a
 * ceiling that shipped with slack (1278 against a measured 1247, headroom 31)
 * and has been gating nothing for four waves as a result.
 *
 * MOVING IT. Downward is free and wants no owner: convert a string to `t()`,
 * lower the number, and nothing shared moves -- which is the answer
 * [[P3-2901]] asks for, since the i18n BASELINE has no such direction and a
 * legitimate removal therefore cannot land in any wave. Upward needs a reason
 * written beside it, the way scripts/ratchet-ceilings.json's `_raises` works.
 *
 * IF THIS IS RED AND YOU DID NOT WRITE A CONST-RENDERED STRING: say which lane
 * did, do not raise the number. The failure prints the file and the literal.
 */
const CONST_RENDER_CEILING = 25;

/**
 * Every .go file that holds a user-facing sentence TODAY. A closed set, no
 * counts — see the note above for why the counts are deliberately absent.
 */
const I18N_GO_KNOWN = [
  'cmd/installer/installer.go',
  'cmd/installer/welcome.go',
  'cmd/serve/port.go',
  'internal/backend/errors.go',
  'internal/backend/llamacpp_client.go',
  'internal/backend/llamacpp_models.go',
  'internal/backend/mock_backend.go',
  'internal/chat/template.go',
  'internal/chat/validate.go',
  'internal/cli/audit_cmd.go',
  'internal/cli/auth_cmd.go',
  'internal/cli/conmon_cmd.go',
  'internal/cli/consent.go',
  'internal/cli/encrypt_cmd.go',
  'internal/cli/mfa_cmd.go',
  'internal/cli/sectest_cmd.go',
  'internal/cli/session_cmd.go',
  'internal/cloud/client.go',
  'internal/config/config.go',
  'internal/discovery/probe.go',
  'internal/discovery/report.go',
  'internal/discovery/sweep.go',
  'internal/discovery/tailscale.go',
  'internal/files/store.go',
  'internal/httputil/middleware.go',
  'internal/httputil/problems.go',
  // P0-442, 53E. One sentence: the RFC 7807 Title of the answer an
  // unregistered route namespace gives. The machine-readable half is the URN
  // (urn:rigrun:error:capability:not_configured); the English is the fallback.
  'internal/httputil/problems_capability.go',
  'internal/llm/client.go',
  'internal/llm/start_unix.go',
  'internal/llm/start_windows.go',
  'internal/orchestrator/acceptance.go',
  'internal/orchestrator/candidates.go',
  'internal/orchestrator/confirm.go',
  'internal/orchestrator/prompts.go',
  'internal/orchestrator/run.go',
  'internal/orchestrator/suite.go',
  'internal/orchestrator/uiadvocate.go',
  'internal/plan/codemode.go',
  'internal/research/prompts.go',
  'internal/router/router.go',
  // FINISH.md P0-1631. One sentence, in CapabilityReading.Reason, for the
  // state where the last observed container run is too old to describe the
  // present. It is the same untranslated-English debt hostpolicy.go above
  // already carries, in the same subsystem, and it is recorded here rather
  // than left as an un-adjudicated "first sentence in a new file" line that
  // the next reader has to re-decide.
  //
  // THE ARCHITECTURAL ANSWER APPLIES AND IS NOT TAKEN HERE. /health's
  // sandbox.code_execution block already carries a machine-readable `status`
  // beside this sentence, which is the thing a renderer should render (the
  // REFUSAL_VOCABULARY argument above). The renderer reads the status for the
  // TONE and quotes the sentence verbatim for the DETAIL, which is P0-541's
  // established pattern for this block — so the tone is localised and the
  // detail is not.
  'internal/sandbox/capability.go',
  'internal/sandbox/hostpolicy.go',
  'internal/security/auditreview.go',
  'internal/security/classification.go',
  'internal/security/conmon.go',
  'internal/security/incident.go',
  'internal/security/lockout.go',
  'internal/security/remoteaccess.go',
  'internal/security/wipe_manifest.go',
  'internal/server/admin_handlers.go',
  'internal/server/agentic_handlers.go',
  // FOUR FILES ADDED BY WAVE 49 THAT GAINED NOTHING -- FINISH.md P0-290.
  // The DETECTOR gained sight. Its three call rules were line-scoped, so a
  // `s.writeError(w, status,` whose message sits on the next line was invisible,
  // and Go's formatter puts exactly the LONGEST messages there. These four files
  // have held user-facing English the whole time; all seven sentences were read
  // and confirmed genuine before being recorded, because a newly un-blinded gate's
  // first output is a claim about the gate. None is new product text.
  'internal/server/audio_handlers.go',
  'internal/server/artifact_handlers.go',
  'internal/server/auth_middleware.go',
  'internal/server/authapi/apikey_mfa_gate.go',
  'internal/server/authapi/mfa_enroll_gate.go',
  'internal/server/authapi/service.go',
  'internal/server/codebase_handlers.go',
  'internal/server/codegen_handler.go',
  'internal/server/codegen_policy.go',
  'internal/server/confidence_handlers.go',
  'internal/server/connectors/service.go',
  'internal/server/consent_handlers.go',
  'internal/server/conversation_handlers.go',
  'internal/server/discovery_handlers.go',
  'internal/server/elite/service.go',
  'internal/server/export_gate.go',
  'internal/server/export_handler.go',
  'internal/server/export_handlers.go',
  'internal/server/fileapi/service.go',
  'internal/server/fileapi/uploadpolicy.go',
  'internal/server/folders/service.go',
  'internal/server/import_handler.go',
  'internal/server/imagegenapi/service.go',
  'internal/server/memoryprofile/service.go',
  'internal/server/message_handlers.go',
  'internal/server/middleware.go',
  'internal/server/orchestrator_api.go',
  'internal/server/orchestrator_runs.go',
  'internal/server/pdf_handlers.go',
  'internal/server/project_handlers.go',
  'internal/server/projects/service.go',
  'internal/server/qa_runs.go',
  'internal/server/research_handlers.go',
  'internal/server/research_verify_handler.go',
  'internal/server/routingapi/service.go',
  'internal/server/sandboxapi/service.go',
  'internal/server/server.go',
  'internal/server/session_timeout.go',
  'internal/server/share_handlers.go',
  'internal/server/skillsapi/service.go',
  'internal/server/stream_registration.go',
  'internal/server/template_handlers.go',
  'internal/server/template_handlers_v1.go',
  'internal/server/token_handlers.go',
  'internal/server/tool_approval.go',
  'internal/server/tool_handlers.go',
  'internal/storage/connectors.go',
  'internal/storage/conversations.go',
  'internal/storage/folders.go',
  'internal/storage/memory_profile.go',
  'internal/storage/project_documents.go',
  'internal/storage/projects.go',
  'internal/storage/shares.go',
  'internal/storage/skills.go',
  'internal/storage/template_starters.go',
  'internal/storage/templates.go',
  'internal/tools/bash.go',
  'internal/tools/edit.go',
  'internal/tools/executor.go',
  'internal/tools/read.go',
  'internal/tools/search.go',
  'internal/tools/security.go',
  'internal/tools/write.go',
  'internal/training/assertions.go',
];

const LANGUAGES = ['en', 'ar'];
const DEFAULT_NS = 'common';
/** Suffixes i18next appends for plural categories, stripped before comparing. */
const PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/;

// ---------------------------------------------------------------------------
// Detector.
// ---------------------------------------------------------------------------

const ATTRS = new Set([
  'aria-label',
  'title',
  'placeholder',
  'alt',
  'aria-roledescription',
  'aria-valuetext',
  'aria-placeholder',
]);

/** At least two consecutive letters — filters out em dashes, dots, '0.625rem'. */
const WORDY = /[A-Za-z]{2,}/;

const EQ = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);

/** A string being COMPARED is a value, not a message: `buildState === 'running'`. */
function isComparand(node) {
  const p = node.parent;
  if (!p) return false;
  if (ts.isBinaryExpression(p) && EQ.has(p.operatorToken.kind)) return true;
  if (ts.isCaseClause(p)) return true;
  return false;
}

/** A `t(...)` call — its first argument is a key, never a message. */
function isTranslationCall(node, src) {
  if (!ts.isCallExpression(node)) return false;
  const callee = node.expression.getText(src);
  return callee === 't' || callee.endsWith('.t');
}

// ---------------------------------------------------------------------------
// SUBJECT SELECTION — FINISH.md P0-207.
//
// This used to be an extension ALLOWLIST with a bare `continue`:
//
//     } else if ((e.name.endsWith('.tsx') || e.name.endsWith('.ts')) && ...) {
//       acc.push(p);
//     }
//
// A `.jsx`, `.js`, `.mjs` or `.cjs` file holding a user-facing string was not
// merely unchecked — it never reached a counter, so the report's "N .tsx and M
// .ts files" described the files this script had chosen to open and read as a
// description of the tree. The same sentence about the `.ts` half is already in
// the header ("the previous sentence used to read 'It is an AST pass over
// .tsx', and that is exactly the kind of scope limit that reads as coverage").
// This is that lesson applied to the selection rule itself rather than to one
// extension.
//
// It is a DENYLIST now (scripts/lib/file-census.mjs): a file is subject unless
// a NAMED bucket claims it, every bucket is counted, and every count prints.
// So `.mjs` joins the sweep by existing, and the buckets that do not — data,
// prose, markup — are a number on screen instead of a discovery.
// ---------------------------------------------------------------------------

/** Path-shaped exclusions this gate owns, counted rather than pruned invisibly. */
const SUBJECT_SKIPS = [
  {
    name: 'test-or-story',
    why: 'a test, spec or story renders its own fixtures; its strings are not product copy',
    test: (p) => /(^|\/)__tests__\//.test(p) || SKIP_FILE.test(path.basename(p)),
  },
  {
    name: 'locale-resource',
    why: 'the translation files themselves — comparing them to themselves proves nothing',
    test: (p) => /(^|\/)locales\//.test(p),
  },
  {
    name: 'generated',
    why: 'emitted from a schema; a hardcoded string here is its generator\'s to fix',
    test: (p) => /(^|\/)generated\//.test(p),
  },
];

/**
 * Every file under `dir`, bucketed. Nothing is dropped silently.
 * @returns {{script: string[], skipped: Map<string, number>, pruned: Map<string, number>, total: number}}
 */
function walk(dir) {
  const c = census(dir, (p) => p);
  const kept = [];
  for (const p of c.script) {
    const r = p.split(path.sep).join('/');
    const hit = SUBJECT_SKIPS.find((s) => s.test(r));
    if (hit) {
      c.skipped.set(hit.name, (c.skipped.get(hit.name) ?? 0) + 1);
      continue;
    }
    kept.push(p);
  }
  c.script = kept;
  return c;
}

/**
 * Every `t('...')` key literal in the file, and the namespace(s) it declared.
 *
 * FINISH.md [[P3-3141]] also returns `unreadable`: the `t()` call sites whose
 * first argument is not a string literal, so no static reader can name the key.
 * They are NOT resolved and NOT counted as used -- a key assembled at runtime
 * is a key nothing can prove is rendered, which is [[P0-1656]]'s rule that
 * existence is a STRUCTURE and never a mention. They are REPORTED, because the
 * alternative is what cost a lane an afternoon: writing
 * `t(n === 1 ? 'a.one' : 'a.other')` turned FOUR keys into apparent orphans,
 * two of which had been rendering for months, under a message that said
 * 'no t() call references' them. That is the three-exit-code distinction
 * inside one gate's output: *your code is wrong* versus *I could not check
 * this call site*.
 */
function translationUse(src) {
  const keys = [];
  const unreadable = [];
  const namespaces = [];
  // FINISH.md: the relative modules this file imports. A component whose `t`
  // comes from a helper declares no namespace of its own, and before this the
  // gate silently gave it DEFAULT_NS -- which can resolve a key against the
  // wrong set in EITHER direction, so a genuinely missing key could pass.
  const imports = [];
  for (const st of src.statements) {
    if (!ts.isImportDeclaration(st)) continue;
    const spec = st.moduleSpecifier;
    if (ts.isStringLiteral(spec) && spec.text.startsWith(".")) imports.push(spec.text);
  }
  const visit = (n) => {
    if (ts.isCallExpression(n)) {
      const callee = n.expression.getText(src);
      if (callee === 'useTranslation') {
        const a = n.arguments[0];
        namespaces.push(a && ts.isStringLiteral(a) ? a.text : DEFAULT_NS);
      } else if (isTranslationCall(n, src)) {
        const a = n.arguments[0];
        if (a && ts.isStringLiteral(a)) {
          keys.push(a.text);
        } else if (a) {
          // [[P3-3141]]. One call, an unknown number of keys, none of them
          // readable from here. Record WHERE, so the report can say so.
          const { line } = src.getLineAndCharacterOfPosition(a.getStart(src));
          unreadable.push({ line: line + 1, text: n.getText(src).replace(/\s+/g, ' ').slice(0, 120) });
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(src);
  return { keys, unreadable, namespaces, imports };
}

// ---------------------------------------------------------------------------
// THE CONST-INTO-JSX RULE -- FINISH.md P3-2844 (owner decision) and P0-3046.
//
// P3-2844's finding: a three-way notice written as a const-assigned ternary and
// rendered `{headline}` is invisible BY CONSTRUCTION to the position rule, so
// `content-panel-report.tsx`'s recorded 36 understates its real debt and every
// wave that adds an arm widens the gap silently. **A recorded debt number that
// cannot see new debt is not a baseline.** Owner decision, 2026-09-21: WIDEN
// THE DETECTOR.
//
// P0-3046 measured a DIFFERENT widening -- "object literals + variable
// initialisers", the shape [[P4-21]]/[[P4-22]]/[[P4-24]] ask for -- at 297
// newly-visible strings across 68 files, about 90% false positives, and
// concluded the discriminator IS the work. Both are true and they are not the
// same change, which is the half of P0-3046 this refutes: the owner asked for a
// DATA-FLOW rule (a string that reaches JSX), not a SHAPE rule (a string that
// looks like a message). A data-flow rule needs almost no discriminator,
// because a CSS value, a Tailwind variant map and an API key are never rendered
// as JSX children.
//
// MEASURED BEFORE IT WAS WRITTEN, read-only, over all 148 subject .tsx files:
//
//   naive shape rule (P0-3046's)                     297 strings / 68 files
//   const-reaching-JSX, no discriminator               39 strings / 23 files
//   ... minus `<style>{css}` / `<script>{js}`          25 strings / 13 files
//
// ONE discriminator, and it is structural rather than a vocabulary list: a
// const rendered as the child of a `<style>` or `<script>` element is a
// stylesheet, not a message. It accounted for every one of the 14 excluded --
// `shimmerCSS`, `PHASE_STYLES`, `markdownStyles`, `tiptapStyles` and ten more.
// The residue was then read one by one and all 25 are user-facing: "Building",
// "Server did not answer", "Start voice recording", "The report could not be
// written" -- P3-2844's own headline string among them.
//
// WHY THIS DOES NOT TOUCH i18n-baseline.json, WHICH IS THE POINT.
//
// [[P0-2800]] and [[P3-2901]]: a detector change and a baseline rewrite are one
// atomic act no LANE can land, the baseline ratchet fails on growth, and no
// wave before 68 named a `baseline_owner` at all. So these findings are counted
// on their OWN ceiling, in this file, exactly as the Go half's
// GO_SENTENCE_CEILING is -- one number, in the gate's source, moved
// deliberately with a reason. Nothing in i18n-baseline.json moves, so this
// widening is landable by a lane while five peers are editing the same tree.
const STYLE_HOST = /^(style|script)$/i;

/** Literals reachable from a const initialiser: a literal, or a ternary of them. */
function constLiteralStrings(init) {
  const out = [];
  const dig = (x) => {
    if (!x) return;
    if (ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x)) {
      out.push(x.text);
      return;
    }
    if (ts.isConditionalExpression(x)) { dig(x.whenTrue); dig(x.whenFalse); return; }
    if (ts.isParenthesizedExpression(x)) { dig(x.expression); }
  };
  dig(init);
  return out;
}

function scan(file) {
  const src = ts.createSourceFile(
    file,
    fs.readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const out = [];
  const at = (n) => src.getLineAndCharacterOfPosition(n.getStart(src)).line + 1;

  // P3-2844 pass 1: every `const NAME = <literal | ternary of literals>`.
  const constStrings = new Map();
  const collectConsts = (n) => {
    if (
      ts.isVariableDeclaration(n) &&
      n.name && ts.isIdentifier(n.name) &&
      n.initializer
    ) {
      const strs = constLiteralStrings(n.initializer).filter((s) => WORDY.test(s));
      if (strs.length) constStrings.set(n.name.text, { strs, line: at(n) });
    }
    ts.forEachChild(n, collectConsts);
  };
  collectConsts(src);
  /** Identifier names this file renders into JSX. */
  const renderedIdents = new Set();

  const visit = (n) => {
    if (ts.isJsxText(n)) {
      const text = n.text.replace(/\s+/g, ' ').trim();
      if (text && WORDY.test(text)) {
        out.push({ kind: 'text', text, line: src.getLineAndCharacterOfPosition(n.pos).line + 1 });
      }
    } else if (ts.isJsxAttribute(n) && n.name && ATTRS.has(n.name.getText(src))) {
      const name = n.name.getText(src);
      const init = n.initializer;
      // P3-2844: `aria-label={ariaLabel}` where ariaLabel is a const literal.
      if (init && ts.isJsxExpression(init) && init.expression
          && ts.isIdentifier(init.expression)) {
        renderedIdents.add(init.expression.text);
      }
      if (init && ts.isStringLiteral(init) && WORDY.test(init.text)) {
        out.push({ kind: name, text: init.text, line: at(n) });
      } else if (init && ts.isJsxExpression(init) && init.expression) {
        const dig = (x) => {
          if (isTranslationCall(x, src)) return;
          if (ts.isStringLiteral(x)) {
            if (WORDY.test(x.text) && !isComparand(x)) {
              out.push({ kind: name, text: x.text, line: at(n) });
            }
            return;
          }
          if (ts.isNoSubstitutionTemplateLiteral(x)) {
            if (WORDY.test(x.text)) out.push({ kind: name, text: x.text, line: at(n) });
            return;
          }
          if (ts.isTemplateExpression(x)) {
            const joined = x.head.text + x.templateSpans.map((s) => s.literal.text).join(' ');
            if (WORDY.test(joined)) out.push({ kind: name, text: joined, line: at(n) });
            x.templateSpans.forEach((s) => dig(s.expression));
            return;
          }
          ts.forEachChild(x, dig);
        };
        dig(init.expression);
      }
    } else if (
      ts.isJsxExpression(n) &&
      n.expression &&
      n.parent &&
      (ts.isJsxElement(n.parent) || ts.isJsxFragment(n.parent))
    ) {
      // P3-2844: `{headline}` as a JSX child. The ONE discriminator is the
      // host tag -- a const rendered inside <style> or <script> is a
      // stylesheet, and that accounted for all 14 of the rule's false
      // positives on this tree.
      if (ts.isIdentifier(n.expression)) {
        const tag = ts.isJsxElement(n.parent)
          ? n.parent.openingElement.tagName.getText(src)
          : '';
        if (!STYLE_HOST.test(tag)) renderedIdents.add(n.expression.text);
      }
      const dig = (x) => {
        if (
          ts.isCallExpression(x) ||
          ts.isJsxElement(x) ||
          ts.isJsxSelfClosingElement(x) ||
          ts.isJsxFragment(x)
        ) {
          return;
        }
        if (ts.isStringLiteral(x)) {
          if (WORDY.test(x.text) && !isComparand(x)) {
            out.push({ kind: 'child', text: x.text, line: at(n) });
          }
          return;
        }
        if (ts.isNoSubstitutionTemplateLiteral(x)) {
          if (WORDY.test(x.text)) out.push({ kind: 'child', text: x.text, line: at(n) });
          return;
        }
        ts.forEachChild(x, dig);
      };
      dig(n.expression);
    }
    ts.forEachChild(n, visit);
  };
  visit(src);

  // P3-2844: the intersection. A literal is counted only when a const holds it
  // AND that const reaches JSX -- neither half alone is evidence of a message.
  const constFindings = [];
  for (const name of renderedIdents) {
    const c = constStrings.get(name);
    if (!c) continue;
    for (const s of c.strs) {
      constFindings.push({ kind: 'const', name, text: s, line: c.line });
    }
  }
  return { findings: out, constFindings, use: translationUse(src) };
}

// ---------------------------------------------------------------------------
// FINISH.md P3-287 -- THE DETECTOR COULD NOT SEE `.ts` FILES.
//
// Everything above this line is a JSX pass. A `.ts` file has no JSX, so until
// now the detector walked straight past every sentence in one -- and the
// sentences a stranger reads AT THE MOMENT THE PRODUCT FAILS THEM live in
// `.ts` files: features/chat/model-readiness.ts composes the chat error
// surface, packages/network/src/client.ts owns "Request failed. Please try
// again.", lib/api.ts owns the HTTP status sentences, packages/shared's
// sanitize.ts owns the validation messages. The sidebar was translated and the
// failure surface was not, and no gate reported the asymmetry, because "the
// detector only looks at .tsx" reads as coverage.
//
// THE RULE. In JSX the position of a literal says it is a message. In a `.ts`
// file there is no position to read, so the SHAPE has to carry it: a string is
// reported when it is at least MIN_SENTENCE_WORDS whitespace-separated tokens
// containing letters. That is deliberately conservative -- it is a SENTENCE
// detector, not a string detector -- and the exclusions below are each there
// because they produced a false positive on this tree.
// ---------------------------------------------------------------------------

/** Four whitespace tokens with letters in them. "Ollama did not answer." is four. */
const MIN_SENTENCE_WORDS = 4;

/**
 * Strings handed to a MODEL or carried as document data, not shown as chrome.
 * A skill's `body` is a system prompt; a message's `content` is the
 * conversation itself. Translating either would be a defect, not a fix.
 */
// `why` joined this list with FINISH.md P3-320, and it is the same kind of
// member as the rest rather than a carve-out. A `why:` field in this repository
// is a MAINTAINER'S REASON carried as data, not text any user sees: it is the
// established shape in wiring-gate.mjs's EXPECTED_UNCONSUMED, orphan-check.mjs's
// exemptions, check-nist-counts.mjs's NOT_PUBLISHED, check-dangling-refs.mjs's
// KNOWN_ABSENT, and now model-readiness.ts's REFUSAL_VOCABULARY — every table in
// the tree whose entries must defend themselves. Counting those as untranslated
// user-facing sentences INFLATES the exact number this gate exists to shrink,
// which makes the measurement argue against writing the reasons down.
//
// THE COST, STATED, because that is the rule this gate is written under: a
// genuinely user-facing sentence stored under a `why` key is now invisible to
// the `.ts` detector. Nothing in the tree does that today (the only `why:`
// string literals in the subject are REFUSAL_VOCABULARY's), and if something
// ever does, the fix is to rename the field rather than to widen this back.
const DATA_PROPERTY =
  /^(systemPrompt|prompt|prompts|instructions|template|templates|body|content|why)$/;

/** Diagnostics for a developer, not a sentence for a user. */
const DIAGNOSTIC_CALLEE = /^(console|log|logger|debug)$/;

function sentenceWords(text) {
  return text.split(/\s+/).filter((w) => /[A-Za-z][A-Za-z'’]/.test(w)).length;
}

/** `import 'x'` / `export * from 'x'` -- a path, not prose. */
function isModuleSpecifier(node) {
  const p = node.parent;
  return (
    !!p &&
    (ts.isImportDeclaration(p) ||
      ts.isExportDeclaration(p) ||
      ts.isImportTypeNode(p) ||
      ts.isExternalModuleReference(p))
  );
}

function isDataProperty(node) {
  let p = node.parent;
  while (p) {
    if (ts.isPropertyAssignment(p) && p.name && DATA_PROPERTY.test(p.name.getText())) return true;
    if (ts.isVariableDeclaration(p) && p.name && DATA_PROPERTY.test(p.name.getText())) return true;
    if (ts.isSourceFile(p)) return false;
    p = p.parent;
  }
  return false;
}

/** Innermost enclosing call, so `console.warn(...)` and `t(...)` can be skipped. */
function inSkippedCall(node, src) {
  let p = node.parent;
  while (p && !ts.isCallExpression(p)) {
    if (ts.isSourceFile(p) || ts.isBlock(p)) return false;
    p = p.parent;
  }
  if (!p) return false;
  const callee = p.expression.getText(src);
  if (isTranslationCall(p, src)) return true;
  return DIAGNOSTIC_CALLEE.test(callee.split('.')[0]);
}

/**
 * Sentence-shaped literals in a `.ts` file.
 *
 * Returns the same `{ findings, use }` shape as `scan`, so both halves feed one
 * ledger and a `.ts` file can be declared converted exactly like a `.tsx` one.
 */
function scanTs(file) {
  const src = ts.createSourceFile(
    file,
    fs.readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const out = [];
  const at = (n) => src.getLineAndCharacterOfPosition(n.getStart(src)).line + 1;

  const consider = (text, node, kind) => {
    if (sentenceWords(text) < MIN_SENTENCE_WORDS) return;
    if (isComparand(node) || isModuleSpecifier(node)) return;
    if (isDataProperty(node) || inSkippedCall(node, src)) return;
    out.push({ kind, text: text.replace(/\s+/g, ' ').trim(), line: at(node) });
  };

  const visit = (n) => {
    if (ts.isStringLiteral(n)) {
      consider(n.text, n, 'sentence');
    } else if (ts.isNoSubstitutionTemplateLiteral(n)) {
      consider(n.text, n, 'sentence');
    } else if (ts.isTemplateExpression(n)) {
      // The literal chunks around the holes. `${n} models installed` is a
      // sentence with a number in it, and it is the shape i18next's
      // interpolation exists for.
      consider(n.head.text + n.templateSpans.map((sp) => sp.literal.text).join(' '), n, 'sentence');
    }
    ts.forEachChild(n, visit);
  };
  visit(src);
  return { findings: out, use: translationUse(src) };
}

// ---------------------------------------------------------------------------
// Locale resources.
// ---------------------------------------------------------------------------

/**
 * { lng: { ns: Set<key> } } — plural suffixes stripped so `_one`/`_few` compare equal.
 *
 * Stripping is RIGHT for parity: English needs two cardinal forms and Arabic
 * needs six, so a key-for-key comparison between them would be wrong in both
 * directions. It is also why nothing in this repository could see a MISSING
 * form — FINISH.md [[P3-3122]]. `pluralForms` below is the other half: it
 * keeps what the stripping throws away, so completeness can be measured
 * per language instead of assumed covered by parity.
 */
function loadLocales() {
  const out = {};
  for (const lng of LANGUAGES) {
    const dir = path.join(LOCALES, lng);
    if (!fs.existsSync(dir)) throw new Error(`i18n-gate: no locale directory for '${lng}'`);
    out[lng] = {};
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      const keys = new Set();
      const flatten = (obj, prefix) => {
        for (const [k, v] of Object.entries(obj)) {
          if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, prefix + k + '.');
          else keys.add((prefix + k).replace(PLURAL_SUFFIX, ''));
        }
      };
      flatten(parsed, '');
      out[lng][f.replace(/\.json$/, '')] = keys;
    }
  }
  return out;
}

const locales = loadLocales();

// ---------------------------------------------------------------------------
// PLURAL COMPLETENESS — FINISH.md [[P3-3122]]
// ---------------------------------------------------------------------------
//
// A missing Arabic plural form was invisible to every instrument in this
// repository, and the row was written because a test CLAIMED to catch one and
// did not: deleting `allLoaded_two` from `ar/sidebar.json` left all six of its
// cases green. i18next falls back to `_other`, which RENDERS PERFECTLY and is
// grammatically wrong — so the failure is not a missing-key error a reader
// would see, it is bad Arabic that ships.
//
// Parity cannot see it (suffixes are stripped, deliberately — see above),
// `unusedByNs` cannot see it (it counts base keys), and a render test cannot
// see it (the fallback renders).
//
// The required set is COMPUTED, never transcribed: `Intl.PluralRules` is the
// same CLDR data i18next resolves against at runtime, so this rule cannot
// drift from the library it is gating the way a hand-written list would.
// `_zero` is treated as ALLOWED-NOT-REQUIRED everywhere: i18next honours it
// for count === 0 in languages whose CLDR set does not contain it, and
// English `sidebar.json` does not use it while Arabic does.
// ---------------------------------------------------------------------------

const CLDR_PLURAL_ORDER = ['zero', 'one', 'two', 'few', 'many', 'other'];

/**
 * The cardinal categories a language must supply, from ICU rather than a list.
 * Sorted into CLDR canonical order so the printed set is identical across ICU
 * versions (Node 20 / ICU 74 iterates ['few','many','one','two','zero','other']
 * while Node 25 / ICU 76 iterates ['zero','one','two','few','many','other']).
 */
function requiredPluralForms(lng) {
  const rank = (cat) => {
    const idx = CLDR_PLURAL_ORDER.indexOf(cat);
    return idx === -1 ? CLDR_PLURAL_ORDER.length : idx;
  };
  const cats = [...new Intl.PluralRules(lng).resolvedOptions().pluralCategories].sort(
    (a, b) => rank(a) - rank(b) || a.localeCompare(b),
  );
  return new Set(cats);
}

/** { lng: { `ns:base`: Set<form> } } — what the stripping throws away. */
function loadPluralForms() {
  const out = {};
  for (const lng of LANGUAGES) {
    const dir = path.join(LOCALES, lng);
    out[lng] = new Map();
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      const ns = f.replace(/\.json$/, '');
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      const walk = (obj, prefix) => {
        for (const [k, v] of Object.entries(obj)) {
          if (v && typeof v === 'object' && !Array.isArray(v)) {
            walk(v, prefix + k + '.');
            continue;
          }
          const full = prefix + k;
          const m = PLURAL_SUFFIX.exec(full);
          if (!m) continue;
          const id = `${ns}:${full.replace(PLURAL_SUFFIX, '')}`;
          if (!out[lng].has(id)) out[lng].set(id, new Set());
          out[lng].get(id).add(m[1]);
        }
      };
      walk(parsed, '');
    }
  }
  return out;
}

const pluralForms = loadPluralForms();

/** { lng, id, have, missing } for every family short of its language's CLDR set. */
const pluralGaps = [];
/** How many families were examined, so the clean line has a denominator. */
let pluralFamilyCount = 0;
for (const lng of LANGUAGES) {
  const required = requiredPluralForms(lng);
  for (const [id, have] of pluralForms[lng]) {
    pluralFamilyCount += 1;
    const missing = [...required].filter((form) => !have.has(form));
    if (missing.length) pluralGaps.push({ lng, id, have: [...have].sort(), missing });
  }
}

// ---------------------------------------------------------------------------
// Run.
// ---------------------------------------------------------------------------

// P0-207. One census over every SUBJECT_DIR, with every enumerated file either
// READ or in a named, counted, printed bucket.
const subjectCensus = emptyCensus();
for (const d of SUBJECT_DIRS) mergeCensus(subjectCensus, walk(path.join(ROOT, d)));
const allFiles = subjectCensus.script.sort();

// THE COUNT MUST EQUAL THE WORK. A file reaching neither `allFiles` nor a
// bucket is the exact defect P0-207 names, and the gate must say COULD NOT
// CHECK rather than print a total.
{
  const err = accountingError(
    'i18n-gate',
    subjectCensus.total,
    allFiles.length,
    subjectCensus.skipped,
  );
  if (err) {
    console.error(err);
    process.exit(2);
  }
}

// P3-362 — a file too large to read is a NAMED bucket and an exit 2, never a
// bare `RangeError: Invalid string length` with no filename in it. When a peer
// left a source file at 1.37 GB mid-wave, this gate and five others died that
// way and every one of them read as broken.
{
  // `walk()` keeps ABSOLUTE paths because it opens them directly; the message
  // a person reads should be repo-relative like every other gate's.
  const err = oversizeError(
    'i18n-gate',
    subjectCensus.oversized.map((o) => ({
      rel: path.relative(ROOT, o.rel).split(path.sep).join('/'),
      bytes: o.bytes,
    })),
  );
  if (err) {
    console.error(err);
    process.exit(2);
  }
}

// The two detectors, split by whether the file can carry JSX. `.tsx`/`.jsx` are
// read for POSITION; every other script file is read for SHAPE. Both halves are
// a denylist of one rule rather than an allowlist of two extensions, so `.mjs`,
// `.cjs`, `.mts` and `.cts` all land in the shape pass without an edit here.
const files = allFiles.filter((f) => isJsxSource(f));
const tsFiles = allFiles.filter((f) => !isJsxSource(f));
const converted = new Set(I18N_CONVERTED);

// RULE 0, as scripts/wiring-gate.mjs states it: a gate that cannot perceive its
// own subject prints a confident pass. P3-287 widened the subject to `.ts`, and
// a widening that silently reads nothing is worse than not widening at all --
// it adds a section to the report that says "clean" about files it never
// opened.
if (files.length === 0 || tsFiles.length === 0) {
  console.error(
    `i18n-gate: BLIND — subject is ${files.length} JSX and ${tsFiles.length} non-JSX script files.`,
  );
  console.error('Both halves must be non-empty. SUBJECT_DIRS or walk() stopped seeing a tree.');
  process.exit(2);
}

/** The sweep, stated on every run, pass or fail. A total with no denominator is a claim. */
const SWEEP_LINE =
  `subject: ${allFiles.length} script file(s) read `
  + `(${files.length} JSX, ${tsFiles.length} non-JSX) of ${subjectCensus.total} enumerated `
  + `— skipped ${describeSkips(subjectCensus.skipped)}`
  + (subjectCensus.pruned.size
    ? `; pruned unread: ${[...subjectCensus.pruned.keys()].sort().join(', ')}`
    : '');

/** { file: count } for every file with at least one finding. */
const counts = {};
/** Findings, kept so a failure can print the offending lines. */
const detail = new Map();
/** P3-287. The `.ts` half, kept separate: a different detector, a different ledger. */
const tsCounts = {};
const tsDetail = new Map();
/**
 * P3-2844 / P0-3046. The const-into-JSX half, on its OWN ledger for the reason
 * stated above `constLiteralStrings`: folding it into `counts` would force a
 * rewrite of i18n-baseline.json, and a detector change plus a baseline rewrite
 * is one atomic act no lane may land ([[P0-2800]]).
 */
const constCounts = {};
const constDetail = new Map();
/** Every `ns:key` any file references. */
const usedKeys = new Set();
/**
 * [[P3-3141]]. `t()` call sites whose key this gate could not read.
 * `{ file, line, text }`. A NOTICE, never a failure on its own -- the same
 * posture `check-ledger-citations` takes with its own ceiling: a number on
 * screen that says what the green did not look at.
 */
const unreadableCalls = [];
/** Referenced keys that `en` does not define. */
const unresolved = [];
/** Declared converted but calls no `t()`. */
const convertedWithoutT = [];

function recordUse(f, use, resolvedNs) {
  const fileNs = resolvedNs ?? use.namespaces[0] ?? DEFAULT_NS;
  for (const u of use.unreadable ?? []) unreadableCalls.push({ file: f, ...u });
  for (const raw of use.keys) {
    const colon = raw.indexOf(':');
    const ns = colon === -1 ? fileNs : raw.slice(0, colon);
    const key = colon === -1 ? raw : raw.slice(colon + 1);
    usedKeys.add(`${ns}:${key}`);
    if (!locales.en[ns]?.has(key.replace(PLURAL_SUFFIX, ''))) unresolved.push({ file: f, ns, key });
  }
}

// FINISH.md: collected, not recorded, because a namespace may be declared in a
// helper module that is scanned AFTER the component importing it. Resolution
// runs once both loops have finished.
const pendingUse = [];

for (const abs of files) {
  const f = rel(abs);
  const { findings, constFindings, use } = scan(abs);
  if (findings.length) {
    counts[f] = findings.length;
    detail.set(f, findings);
  }
  if (constFindings.length) {
    constCounts[f] = constFindings.length;
    constDetail.set(f, constFindings);
  }
  if (converted.has(f) && use.keys.length === 0) convertedWithoutT.push(f);
  pendingUse.push({ f, abs, use });
}

// P3-287. The `.ts` half.
for (const abs of tsFiles) {
  const f = rel(abs);
  const { findings, use } = scanTs(abs);
  if (findings.length) {
    tsCounts[f] = findings.length;
    tsDetail.set(f, findings);
  }
  if (converted.has(f) && use.keys.length === 0) convertedWithoutT.push(f);
  pendingUse.push({ f, abs, use });
}

// FINISH.md: THE NAMESPACE A FILE IS CHECKED AGAINST, RESOLVED THROUGH IMPORTS.
//
// Before this the gate read `useTranslation` only in the file holding the
// `t()` calls, so a component whose `t` comes from a helper declared nothing
// and silently fell to DEFAULT_NS. Wave 68 caught it as a contradiction:
// CitationChip/CitationLink were reported as referencing five UNDEFINED keys
// in `common`, while the very same three keys were counted as ORPHANS in
// `chat` -- one wrong guess, two complaints that cannot both be true.
//
// The false positive was the harmless half. The same guess can also resolve a
// key that does NOT exist at runtime: a file bound by its helper to `chat`,
// referencing a key defined only in `common`, was checked against `common`,
// passed, and would ship a raw key string on screen -- the exact failure this
// check exists to prevent, delivered by the check.
const nsByAbs = new Map();
for (const e of pendingUse) {
  if (e.use.namespaces[0]) nsByAbs.set(path.resolve(e.abs), e.use.namespaces[0]);
}

/** The namespace a file declares, or the one the helper it imports declares. */
function resolvedNamespace(e) {
  if (e.use.namespaces[0]) return e.use.namespaces[0];
  for (const spec of e.use.imports ?? []) {
    const base = path.resolve(path.dirname(e.abs), spec);
    const candidates = [
      base + ".ts",
      base + ".tsx",
      path.join(base, "index.ts"),
      path.join(base, "index.tsx"),
    ];
    for (const c of candidates) {
      const ns = nsByAbs.get(path.resolve(c));
      if (ns) return ns;
    }
  }
  return undefined;
}

for (const e of pendingUse) recordUse(e.f, e.use, resolvedNamespace(e));

/** en/other-language parity, per namespace. */
const parity = [];
for (const ns of Object.keys(locales.en)) {
  for (const lng of LANGUAGES.filter((l) => l !== 'en')) {
    const other = locales[lng][ns];
    if (!other) {
      parity.push({ ns, lng, missing: [...locales.en[ns]], extra: [] });
      continue;
    }
    const missing = [...locales.en[ns]].filter((k) => !other.has(k));
    const extra = [...other].filter((k) => !locales.en[ns].has(k));
    if (missing.length || extra.length) parity.push({ ns, lng, missing, extra });
  }
}

/** Keys defined in `en` that no `t()` call references, per namespace. */
const unusedByNs = {};
for (const [ns, keys] of Object.entries(locales.en)) {
  const n = [...keys].filter((k) => !usedKeys.has(`${ns}:${k}`)).length;
  if (n) unusedByNs[ns] = n;
}

const totalFindings = Object.values(counts).reduce((a, b) => a + b, 0);
const wantReport = process.argv.includes('--report');

if (process.argv.includes('--update')) {
  const unconverted = Object.fromEntries(
    Object.entries(counts)
      .filter(([f]) => !converted.has(f))
      .sort(([a], [b]) => a.localeCompare(b)),
  );
  const total = Object.values(unconverted).reduce((a, b) => a + b, 0);
  fs.writeFileSync(
    BASELINE,
    JSON.stringify(
      {
        _comment:
          'Generated by scripts/i18n-gate.mjs --update. Hardcoded user-facing strings in files ' +
          'that have NOT been converted to t(), by file. Files in I18N_CONVERTED are held at ' +
          'zero and never appear here. New strings fail CI; removing strings without ' +
          'regenerating this file also fails CI, so these numbers can only go down. Do not ' +
          'hand-edit: regenerate.',
        totalStrings: total,
        convertedFiles: I18N_CONVERTED.length,
        unusedKeysByNamespace: unusedByNs,
        files: unconverted,
      },
      null,
      2,
    ) + '\n',
  );
  console.log(
    `i18n-gate: baseline written — ${total} hardcoded strings across ` +
      `${Object.keys(unconverted).length} unconverted files.`,
  );
  process.exit(0);
}

if (!fs.existsSync(BASELINE)) {
  console.error(`i18n-gate: ${rel(BASELINE)} is missing. Run: npm run i18n:baseline`);
  process.exit(2);
}

const baseline = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
const recorded = baseline.files ?? {};
const recordedUnused = baseline.unusedKeysByNamespace ?? {};

// FINISH.md P3-203 (grouped). `convertedFiles` was written by --update and read
// by NOTHING, so it recorded 15 while I18N_CONVERTED held 16. Harmless in
// itself -- and that is the problem: it is drift in the file whose entire job
// is being the reference, in a number a reader would take at face value. An
// unchecked field in a gate is a claim nobody is standing behind, so it is
// checked. It fails LOUD rather than being quietly recomputed, because a
// number that heals itself is the same as a number nobody reads.
const baselineConvertedCount = baseline.convertedFiles;
const convertedCountDrifted =
  typeof baselineConvertedCount === 'number' &&
  baselineConvertedCount !== I18N_CONVERTED.length;

const convertedDirty = [];
const missingConverted = [];
for (const f of I18N_CONVERTED) {
  if (!fs.existsSync(path.join(ROOT, f))) missingConverted.push(f);
  // P3-287: `.ts` findings count against a converted file exactly as `.tsx`
  // ones do. "Converted" means the whole file, not the half this gate used to
  // be able to see.
  else if (counts[f] || tsCounts[f]) {
    convertedDirty.push({ file: f, count: (counts[f] ?? 0) + (tsCounts[f] ?? 0) });
  }
}

// P3-287. The `.ts` half's two failures.
const tsKnown = new Set(I18N_TS_KNOWN);
const tsUnrecorded = Object.keys(tsCounts).filter((f) => !tsKnown.has(f) && !converted.has(f));
const tsMissing = I18N_TS_KNOWN.filter((f) => !fs.existsSync(path.join(ROOT, f)));
const tsStale = I18N_TS_KNOWN.filter(
  (f) => fs.existsSync(path.join(ROOT, f)) && !tsCounts[f],
);
const tsTotal = Object.values(tsCounts).reduce((a, b) => a + b, 0);

const grew = [];
const shrank = [];
for (const [f, n] of Object.entries(counts)) {
  if (converted.has(f)) continue;
  const was = recorded[f] ?? 0;
  if (n > was) grew.push({ file: f, was, now: n });
}
for (const [f, was] of Object.entries(recorded)) {
  const now = converted.has(f) ? 0 : (counts[f] ?? 0);
  if (now < was) shrank.push({ file: f, was, now });
}

const unusedGrew = [];
const unusedShrank = [];
for (const ns of new Set([...Object.keys(unusedByNs), ...Object.keys(recordedUnused)])) {
  const now = unusedByNs[ns] ?? 0;
  const was = recordedUnused[ns] ?? 0;
  if (now > was) unusedGrew.push({ ns, was, now });
  if (now < was) unusedShrank.push({ ns, was, now });
}

// ---------------------------------------------------------------------------
// Go detector (P3-309). Lexical, not AST: there is no Go parser here, and a
// regex over comment-stripped source is honest about what it is.
// ---------------------------------------------------------------------------

// The Go string and comment helpers live in lib/go-messages.mjs and
// lib/go-source.mjs now (FINISH.md P0-290). This file carried its OWN copy of
// the comment stripper, byte-identical in output to the shared one across all
// 534 .go files -- two implementations of one function inside the gate suite
// whose sibling exists to find exactly that.

const GO_FIELD = /\b(Title|Detail|Message|Reason|Ask)\s*:\s*(.+)$/;
const GO_JSON_KEY = /"(message|detail|reason|title)"\s*:\s*(.+)$/;

function goWalk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== 'testdata' && e.name !== 'vendor' && e.name !== 'node_modules') goWalk(p, out);
    } else if (e.name.endsWith('.go') && !e.name.endsWith('_test.go')) {
      out.push(p);
    }
  }
  return out;
}

/** @type {Record<string, number>} */
const goCounts = {};
/** @type {Map<string, Array<{line: number, kind: string, text: string}>>} */
const goDetail = new Map();
let goFileCount = 0;
let goTotal = 0;
/**
 * True when the Go tree is not on disk at all. A desktop-only checkout is a
 * real thing; a SILENT skip is not acceptable, so this drives an exit code of
 * 2 ("could not check") rather than a pass.
 */
const goTreeMissing = !fs.existsSync(GO_ROOT) || !fs.existsSync(path.join(GO_ROOT, 'internal'));

if (!goTreeMissing) {
  const goFiles = GO_DIRS.filter((d) => fs.existsSync(path.join(GO_ROOT, d))).flatMap((d) =>
    goWalk(path.join(GO_ROOT, d)),
  );
  goFileCount = goFiles.length;
  for (const f of goFiles) {
    // CRLF, NOT optional. Half this tree is CRLF and half is LF, `(.+)$` does
    // not match across a trailing \r, and the first run of this detector
    // therefore reported 421 sites instead of 1,275 — a confident, plausible,
    // 67%-wrong number. P0-130's lesson, found the hard way.
    const src = stripGoComments(fs.readFileSync(f, 'utf8').split('\r\n').join('\n'));
    const relPath = path.relative(GO_ROOT, f).split(path.sep).join('/');
    const lines = src.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const hit = (kind, text) => {
        if (!goIsSentence(text)) return;
        goCounts[relPath] = (goCounts[relPath] ?? 0) + 1;
        goTotal++;
        if (!goDetail.has(relPath)) goDetail.set(relPath, []);
        goDetail.get(relPath).push({ line: i + 1, kind, text });
      };
      const fm = GO_FIELD.exec(line);
      if (fm) for (const lit of goLiteralsOn(fm[2])) hit(`field:${fm[1]}`, lit);
      const jm = GO_JSON_KEY.exec(line);
      if (jm) for (const lit of goLiteralsOn(jm[2])) hit(`json:${jm[1]}`, lit);
    }

    // The call detectors, call-scoped. Run over the whole file rather than
    // per line, because the message often is not on the call's line at all.
    const lineStarts = [0];
    for (let k = 0; k < src.length; k++) if (src[k] === '\n') lineStarts.push(k + 1);
    const lineAt = (off) => {
      let lo = 0;
      let hi = lineStarts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (lineStarts[mid] <= off) lo = mid;
        else hi = mid - 1;
      }
      return lo + 1;
    };
    // P0-290. The call rules live in lib/go-messages.mjs so they can be given
    // an input built to fool them without running this whole gate.
    for (const site of goCallMessages(src)) {
      goCounts[relPath] = (goCounts[relPath] ?? 0) + 1;
      goTotal++;
      if (!goDetail.has(relPath)) goDetail.set(relPath, []);
      goDetail.get(relPath).push({ line: lineAt(site.offset), kind: site.kind, text: site.text });
    }
  }
}

const goKnown = new Set(I18N_GO_KNOWN);
const goUnrecorded = Object.keys(goCounts).filter((f) => !goKnown.has(f));
const goMissing = goTreeMissing ? [] : I18N_GO_KNOWN.filter((f) => !fs.existsSync(path.join(GO_ROOT, f)));
const goStale = goTreeMissing
  ? []
  : I18N_GO_KNOWN.filter((f) => fs.existsSync(path.join(GO_ROOT, f)) && !goCounts[f]);
const goOverCeiling = !goTreeMissing && goTotal > GO_SENTENCE_CEILING;
/**
 * The detector perceiving nothing at all. Every discovery in this repo's gates
 * asserts a non-empty result for the reason P0-130 records: a gate that cannot
 * see its own subject prints a confident pass.
 */
const goBlind = !goTreeMissing && (goFileCount === 0 || goTotal === 0);

if (process.argv.includes('--go-list')) {
  for (const [f, n] of Object.entries(goCounts).sort(([x], [y]) => x.localeCompare(y))) {
    console.log(`  '${f}', // ${n}`);
  }
  console.log(`  // total ${goTotal} across ${Object.keys(goCounts).length} of ${goFileCount} files`);
  process.exit(0);
}

if (process.argv.includes('--ts-list')) {
  for (const [f, n] of Object.entries(tsCounts).sort(([x], [y]) => x.localeCompare(y))) {
    console.log(`  '${f}', // ${n}`);
  }
  process.exit(0);
}

// P3-2844. Every const-rendered string, so the number above is auditable
// rather than merely printed.
if (process.argv.includes('--const-list')) {
  let n = 0;
  for (const [f, c] of Object.entries(constCounts).sort(([x], [y]) => x.localeCompare(y))) {
    console.log(`${String(c).padStart(3)}  ${f}`);
    for (const d of constDetail.get(f) ?? []) {
      console.log(`       :${d.line}  ${d.name} = ${JSON.stringify(d.text.slice(0, 90))}`);
    }
    n += c;
  }
  console.log(`  // total ${n} across ${Object.keys(constCounts).length} of ${files.length} .tsx files`);
  process.exit(0);
}

if (wantReport) {
  console.log('# i18n gate');
  console.log('');
  console.log(
    `${files.length} .tsx files in subject, ${I18N_CONVERTED.length} converted, ` +
      `${Object.keys(counts).length} still holding ${totalFindings} hardcoded string(s).`,
  );
  console.log('');
  console.log('## Unused keys by namespace (defined in en, referenced by no t() call)');
  console.log('');
  for (const [ns, n] of Object.entries(unusedByNs)) console.log(`- ${ns}: ${n}`);
  console.log('');
  console.log('## User-facing sentences in .ts files (P3-287), worst first');
  console.log('');
  console.log(
    `${tsFiles.length} .ts files in subject, ${Object.keys(tsCounts).length} holding ` +
      `${tsTotal} sentence(s). New FILES fail; counts are printed, not gated -- see the note ` +
      'above I18N_TS_KNOWN.',
  );
  console.log('');
  for (const [f, n] of Object.entries(tsCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 40)) {
    console.log(`${String(n).padStart(4)}  ${f}`);
  }
  console.log('');
  console.log('## Hardcoded strings, worst first');
  console.log('');
  for (const [f, n] of Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 40)) {
    console.log(`${String(n).padStart(4)}  ${f}`);
  }
  console.log('');
}

let failed = false;

if (missingConverted.length) {
  failed = true;
  console.error('');
  console.error('i18n-gate: I18N_CONVERTED names files that do not exist.');
  console.error('A list that describes code that is gone is a lie. Remove the entries:');
  for (const f of missingConverted) console.error(`  ${f}`);
}

if (convertedWithoutT.length) {
  failed = true;
  console.error('');
  console.error('i18n-gate: these are declared converted but call t() zero times.');
  console.error('"Converted" has to mean the strings come from the locale files, not that the');
  console.error('detector happened to find nothing. Wire them up or drop them from the list:');
  for (const f of convertedWithoutT) console.error(`  ${f}`);
}

if (convertedCountDrifted) {
  failed = true;
  console.error('');
  console.error('i18n-gate: i18n-baseline.json disagrees with I18N_CONVERTED.');
  console.error(
    `  baseline records convertedFiles: ${baselineConvertedCount}, the gate has ${I18N_CONVERTED.length}`,
  );
  console.error('Edit that ONE field in i18n-baseline.json. Do not run --update to fix it —');
  console.error('that would also absorb every per-file count, which is the one thing the');
  console.error('baseline exists to refuse.');
}

if (convertedDirty.length) {
  failed = true;
  console.error('');
  console.error('i18n-gate: a HARDCODED USER-FACING STRING was added to a converted file.');
  console.error('These files have no baseline path — that is what being on the list means.');
  console.error('Put the string in apps/desktop/src/locales/*/ and render it through t().');
  for (const d of convertedDirty) {
    console.error(`  ${d.file}: ${d.count} string(s)`);
    for (const x of detail.get(d.file) ?? []) {
      console.error(`      L${x.line} [${x.kind}] ${JSON.stringify(x.text)}`);
    }
  }
}

if (tsUnrecorded.length) {
  failed = true;
  console.error('');
  console.error('i18n-gate: a NEW .ts file carries user-facing sentences (P3-287).');
  console.error('These are the sentences a stranger reads at the moment the product fails them,');
  console.error('and until P3-287 the detector could not see a .ts file at all. Render them');
  console.error('through t(), or add the file to I18N_TS_KNOWN in this script with the rest of');
  console.error('the recorded debt:');
  for (const f of tsUnrecorded) {
    console.error(`  ${f}: ${tsCounts[f]} sentence(s)`);
    for (const x of tsDetail.get(f) ?? []) {
      console.error(`      L${x.line} [${x.kind}] ${JSON.stringify(x.text)}`);
    }
  }
}

if (tsMissing.length) {
  failed = true;
  console.error('');
  console.error('i18n-gate: I18N_TS_KNOWN names .ts files that do not exist.');
  console.error('A list that describes code that is gone is a lie. Remove the entries:');
  for (const f of tsMissing) console.error(`  ${f}`);
}

if (tsStale.length) {
  failed = true;
  console.error('');
  console.error('i18n-gate: I18N_TS_KNOWN names .ts files that no longer hold a sentence.');
  console.error('Good news the gate cannot accept silently -- an entry nobody removes is how a');
  console.error('list stops meaning anything. Delete these lines from I18N_TS_KNOWN:');
  for (const f of tsStale) console.error(`  ${f}`);
}

if (grew.length) {
  failed = true;
  console.error('');
  console.error('i18n-gate: NEW hardcoded user-facing strings in unconverted files.');
  console.error('The remaining strings are recorded debt, and the point of recording them is');
  console.error('that the number does not grow. Use t(), or convert the file and add it to');
  console.error('I18N_CONVERTED.');
  for (const g of grew) {
    console.error(`  ${g.file}: baseline allows ${g.was}, found ${g.now}`);
    for (const x of detail.get(g.file) ?? []) {
      console.error(`      L${x.line} [${x.kind}] ${JSON.stringify(x.text)}`);
    }
  }
}

if (shrank.length) {
  failed = true;
  console.error('');
  console.error('i18n-gate: strings were translated and the baseline still records them.');
  console.error('Good news the gate cannot accept silently — a baseline that absorbs progress');
  console.error('on its own absorbs a revert on its own too. Lock it in with:');
  console.error('    npm run i18n:baseline');
  for (const s of shrank) console.error(`  ${s.file}: baseline records ${s.was}, found ${s.now}`);
}

if (unresolved.length) {
  failed = true;
  console.error('');
  console.error('i18n-gate: t() references keys that en does not define.');
  console.error('i18next renders the KEY when it cannot resolve one, so this ships as a button');
  console.error('labelled "sidebar:item.unread" and passes every other gate in this repo.');
  for (const u of unresolved) console.error(`  ${u.file}: ${u.ns}:${u.key}`);
}

if (parity.length) {
  failed = true;
  console.error('');
  console.error('i18n-gate: locale key sets disagree between languages.');
  console.error('A key present in en and absent elsewhere falls back to English at runtime,');
  console.error('which reads as a bad translation rather than a missing one.');
  for (const p of parity) {
    if (p.missing.length) {
      console.error(`  ${p.lng}/${p.ns}.json missing: ${p.missing.join(', ')}`);
    }
    if (p.extra.length) {
      console.error(`  ${p.lng}/${p.ns}.json has no en counterpart: ${p.extra.join(', ')}`);
    }
  }
}

// FINISH.md [[P3-3122]]. This is a FAILURE and not a notice, and the reason is
// what makes the class dangerous: the consequence of a missing form is not a
// missing-key marker on screen, it is i18next silently rendering `_other` in
// its place. The output is fluent and wrong, so nobody reports it.
if (pluralGaps.length) {
  failed = true;
  console.error('');
  console.error('i18n-gate: a plural family is missing a form its language requires.');
  console.error('i18next does not error on this \u2014 it falls back to _other, which renders');
  console.error('perfectly and is grammatically wrong. Add the form; do not delete the family.');
  for (const g of pluralGaps) {
    console.error(
      `  ${g.lng}/${g.id}  has ${g.have.join(',') || '(none)'} \u2014 missing ${g.missing.join(',')}`,
    );
  }
}

if (unusedGrew.length) {
  failed = true;
  console.error('');
  console.error('i18n-gate: new locale keys that no t() call references.');
  console.error('This is exactly how the scaffold rotted the first time: 51 of 325 keys had');
  console.error('stopped matching any string in the source. Add a key in the same change that');
  console.error('renders it.');
  for (const u of unusedGrew) console.error(`  ${u.ns}: baseline allows ${u.was}, found ${u.now}`);
  // FINISH.md [[P3-3141]]. THE SECOND READING OF THIS NUMBER, and it is the
  // one that cost an afternoon: a key can be counted here because nothing
  // renders it, OR because a `t()` call exists and this gate cannot read its
  // argument. The message above states only the first. Where the second is
  // possible, say so, with the call sites, so a lane can tell the two apart
  // instead of hunting a renderer that is right there.
  if (unreadableCalls.length) {
    console.error('');
    console.error(
      `  BEFORE YOU RAISE THE BASELINE: ${unreadableCalls.length} t() call(s) in this tree pass an`,
    );
    console.error(
      '  expression this gate cannot read (a ternary, a variable, a template), so every key',
    );
    console.error(
      '  they reach is counted as unused whether or not it renders. That is I COULD NOT',
    );
    console.error('  CHECK, not your code is wrong. Split the call into literal t() sites and');
    console.error('  re-run before touching i18n-baseline.json:');
    for (const u of unreadableCalls) console.error(`    ${u.file}:${u.line}  ${u.text}`);
  }
}

if (unusedShrank.length) {
  failed = true;
  console.error('');
  console.error('i18n-gate: unused-key counts went down and the baseline still records the old');
  console.error('numbers. Lock the progress in with:  npm run i18n:baseline');
  for (const u of unusedShrank) console.error(`  ${u.ns}: baseline records ${u.was}, found ${u.now}`);
}

// P3-309. The Go half.
if (goTreeMissing) {
  console.error('');
  console.error('i18n-gate: the Go tree is not on disk, so the largest untranslated surface');
  console.error(`in the product went unmeasured. Expected: ${rel(GO_ROOT)}`);
  console.error('');
  console.error('This is exit 2, NOT a pass. A desktop-only checkout is a real thing and this');
  console.error('is how it says so, rather than printing a clean line over an unread tree.');
  process.exit(2);
}

if (goBlind) {
  console.error('');
  console.error('i18n-gate: the Go detector found nothing — 0 files or 0 sentences.');
  console.error(`  files scanned: ${goFileCount}   sentences: ${goTotal}`);
  console.error('');
  console.error('It found 1,275 across 109 files the day it was written, so nothing is not an');
  console.error('answer, it is a broken detector. The last time this half went quiet it was a');
  console.error('CRLF tree and `(.+)$`, and the wrong number it printed looked entirely');
  console.error('plausible. Exit 2: could not check.');
  process.exit(2);
}

if (goUnrecorded.length) {
  failed = true;
  console.error('');
  console.error('i18n-gate: a .go file gained its FIRST user-facing sentence (P3-309).');
  console.error('Every sentence the Go backend sends is rendered verbatim in English at any');
  console.error('locale. Prefer a machine-readable reason the renderer can render — the');
  console.error('`urn:rigrun:error:...` in ProblemDetails.Type is already that, and');
  console.error('features/chat/model-readiness.ts already renders seven of them that way.');
  console.error('Keep the English as the fallback. If the sentence has to exist, add the file to');
  console.error('I18N_GO_KNOWN in this script with the rest of the recorded debt:');
  for (const f of goUnrecorded) {
    console.error(`  ${f}: ${goCounts[f]} sentence(s)`);
    for (const x of goDetail.get(f) ?? []) {
      console.error(`      L${x.line} [${x.kind}] ${JSON.stringify(x.text)}`);
    }
  }
}

if (goMissing.length) {
  failed = true;
  console.error('');
  console.error('i18n-gate: I18N_GO_KNOWN names .go files that do not exist.');
  console.error('A list that describes code that is gone is a lie. Remove the entries:');
  for (const f of goMissing) console.error(`  ${f}`);
}

if (goStale.length) {
  failed = true;
  console.error('');
  console.error('i18n-gate: I18N_GO_KNOWN names .go files that no longer hold a sentence.');
  console.error('Good news the gate cannot accept silently. Delete these lines:');
  for (const f of goStale) console.error(`  ${f}`);
}

if (goOverCeiling) {
  failed = true;
  console.error('');
  console.error('i18n-gate: the Go backend now emits MORE user-facing English than recorded.');
  console.error(`  ceiling ${GO_SENTENCE_CEILING}, found ${goTotal} (+${goTotal - GO_SENTENCE_CEILING})`);
  console.error('');
  console.error('This is the one surface in the product that no locale file can reach, so');
  console.error('every sentence added here is untranslatable for every user who is not reading');
  console.error('English. `node scripts/i18n-gate.mjs --go-list` prints the per-file numbers.');
  console.error('');
  console.error('Three ways out, in order of preference:');
  console.error('  1. EMIT A REASON, NOT A SENTENCE. ProblemDetails.Type already carries a');
  console.error('     stable urn:rigrun:error:... for this; render THAT and keep the English');
  console.error('     as the fallback for a URN the client does not recognise.');
  console.error('  2. REUSE AN EXISTING SENTENCE. 840 distinct strings over 1,275 sites says');
  console.error('     a third of them already repeat.');
  console.error('  3. RAISE THE CEILING, deliberately, in the same change, with a reason.');
}

// P3-2844 / P0-3046. The const-into-JSX half.
const constTotal = Object.values(constCounts).reduce((a, b) => a + b, 0);
if (constTotal > CONST_RENDER_CEILING) {
  failed = true;
  console.error('');
  console.error('i18n-gate: a string assigned to a const and RENDERED INTO JSX is a message,');
  console.error('and there are now more of them than recorded.');
  console.error(`  ceiling ${CONST_RENDER_CEILING}, found ${constTotal} (+${constTotal - CONST_RENDER_CEILING})`);
  console.error('');
  console.error('This shape is invisible to the position rule by construction — the literal');
  console.error('is nowhere near the JSX — which is why `content-panel-report.tsx` recorded 36');
  console.error('while shipping a three-way English notice nothing counted (FINISH.md P3-2844).');
  console.error('');
  for (const [f, n] of Object.entries(constCounts).sort((a, b) => b[1] - a[1])) {
    console.error(`  ${String(n).padStart(3)}  ${f}`);
    for (const d of constDetail.get(f) ?? []) {
      console.error(`       :${d.line}  ${d.name} = ${JSON.stringify(d.text.slice(0, 72))}`);
    }
  }
  console.error('');
  console.error('If this is YOUR string: route it through t() with matching keys in every');
  console.error('locale, then LOWER CONST_RENDER_CEILING — downward needs no baseline owner,');
  console.error('which is the whole reason this count does not live in i18n-baseline.json.');
  console.error('If it is a peer lane\'s: say whose, and do not raise the number for them.');
}

// P0-207. Printed on EVERY run, pass or fail, and printed FIRST: a gate that
// states a total without stating its denominator is the defect this line
// exists to close.
console.log(`i18n-gate: ${SWEEP_LINE}`);

// FINISH.md [[P0-297]], third of the three edits that row asks for. The three
// budget lines below used to sit INSIDE `if (!failed)`, so the only run that
// printed them was the run where nobody needed them: a failure from stale
// I18N_GO_KNOWN entries, key parity or locale drift printed no budget at all --
// exactly when somebody is debugging one. The sole failure-path Go number fires
// only when the ceiling is breached, which is the one case the reader already
// knows about. So the totals print on EVERY path, above the verdict, the same
// rule P0-207 applies to SWEEP_LINE one line up.
console.log(
  `i18n-gate: Go half — ${goTotal} user-facing sentence(s) across ` +
    `${Object.keys(goCounts).length} of ${goFileCount} .go files, ceiling ` +
    `${GO_SENTENCE_CEILING} (headroom ${GO_SENTENCE_CEILING - goTotal}). Every one is ` +
    'rendered verbatim in English at any locale (`--go-list` prints them).',
);
console.log(
  `i18n-gate: .ts half — ${tsTotal} user-facing sentence(s) across ` +
    `${Object.keys(tsCounts).length} of ${tsFiles.length} non-JSX script files. ` +
    'New files fail; per-file counts are measured, not gated (`--ts-list` prints them).',
);
// FINISH.md [[P3-3122]]. Printed on every run, pass or fail: before this rule
// existed the gate said nothing at all about plural forms, so a reader had no
// way to tell a language whose forms were complete from one nobody had looked
// at. The required sets come from `Intl.PluralRules`, which is the CLDR data
// i18next itself resolves against.
console.log(
  `i18n-gate: plural forms \u2014 ${pluralFamilyCount} famil(ies) across `
    + LANGUAGES.map((l) => `${l}:${[...requiredPluralForms(l)].join('/')}`).join(' ')
    + (pluralGaps.length ? `, ${pluralGaps.length} incomplete.` : ', all complete.'), 
);

// FINISH.md [[P3-3141]]. The key extractor reads the string literal after
// `t(` and nothing else, which is correct -- a runtime-assembled key is a key
// no static reader can prove is rendered. What was missing is that the gate
// never said how much it could not read, so 'N keys no t() call references'
// was indistinguishable from 'N keys I could not resolve'. This is a NOTICE
// and never a failure: the count being zero is the normal state, and a lane
// that sees a non-zero one has been handed the reason before it goes looking.
console.log(
  unreadableCalls.length === 0
    ? 'i18n-gate: key extractor — every t() call in the subject passes a string literal, '
      + 'so the unused-key counts below are about rendering and not about reach.'
    : `i18n-gate: key extractor — ${unreadableCalls.length} t() call(s) pass a non-literal `
      + 'argument; the keys they reach cannot be resolved and are counted as unused. '
      + 'This is a NOTICE, never a failure (`--unreadable-list` prints them).',
);
if (process.argv.includes('--unreadable-list')) {
  for (const u of unreadableCalls) console.log(`  ${u.file}:${u.line}  ${u.text}`);
}

console.log(
  `i18n-gate: const-into-JSX half — ${constTotal} string(s) across ` +
    `${Object.keys(constCounts).length} of ${files.length} .tsx files reach JSX through a ` +
    `const, ceiling ${CONST_RENDER_CEILING} (headroom ${CONST_RENDER_CEILING - constTotal}). ` +
    'These are NOT in i18n-baseline.json and never were (`--const-list` prints them).',
);

if (!failed) {
  console.log(
    `i18n-gate: clean — ${I18N_CONVERTED.length} converted files at zero hardcoded strings, ` +
      `${baseline.totalStrings} recorded across ${Object.keys(recorded).length} unconverted ` +
      `files, every t() key resolves, ${LANGUAGES.join('/')} in sync.`,
  );
  // P3-287 / P3-309 / P3-2844: the three budget totals used to print here and
  // now print unconditionally ABOVE the verdict (P0-297). What stays on the
  // pass path is the one fact only a pass establishes -- that every file the
  // .ts half found is recorded in I18N_TS_KNOWN.
  console.log(
    `i18n-gate: .ts half — all ${Object.keys(tsCounts).length} file(s) holding a sentence ` +
      'are recorded in I18N_TS_KNOWN.',
  );
  // P0-290. A ceiling with slack is a ceiling that is not gating, and headroom
  // is exactly the thing nobody goes looking for -- so it prints above, on a
  // PASS. This line states what the number is NOT, for the same reason.
  console.log(
    'i18n-gate: Go half — the detector is LEXICAL and this total is a FLOOR. It sees a ' +
      'sentence in an argument of http.Error / writeError / writeProblemResponse (the ' +
      'whole call, not just its first line — P0-290), or after a ' +
      'Title/Detail/Message/Reason/Ask field. A message reached through a helper, or ' +
      'text a handler returns as data, is not counted.',
  );
  printCoverageNote('i18n-gate', [
    'TRANSLATION CORRECTNESS. Key parity and resolution only -- every value could be wrong, or\n'
      + 'English, and this gate is green.',
    'SHORT STRINGS UNDER THE FOUR-WORD FLOOR, and sentences assembled at run time.',
    'VARIABLES AND OBJECT LITERALS IN .tsx. The scan sees JSX text and attributes.',
    'THE NAMED EXCLUSION BUCKETS -- sharpest is `data`: a user-facing sentence living in a JSON or\n'
      + 'YAML fixture is unread in both directions.',
  ]);
}

process.exit(failed ? 1 : 0);
