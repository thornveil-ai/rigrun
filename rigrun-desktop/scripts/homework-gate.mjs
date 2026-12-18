// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-440 / P0-354 / P0-194 — THE HOMEWORK GATE.
 *
 * THE OWNER'S RULE, in his own words (2026-09-11):
 *
 *   "i dont like forcing the user to do more things in other applications, it
 *    should all be handled by rigrun after they install and set up the needed
 *    app like ollama"
 *
 * WHY A GATE AND NOT A SEVENTH FIX
 * --------------------------------
 * The same class has now been corrected at P0-194 (four sentences in
 * model-readiness.ts), P0-243 (discovery copy handing out `rigrun doctor`),
 * P0-303 (a raw HTTP verb on the ONBOARDING screen), P0-353 (Docker's own
 * stderr and `Run 'docker run --help'` in a 500 body), P3-73 (the voice
 * refusal) and P0-354 (this row). Six waves. Each one closed its own strings
 * and each one found more, because nothing in the build objects to a helpful
 * sentence. Two sweeps run for this row enumerated roughly fifty live
 * instances across the Go server, the renderer and the locale files -- more
 * than every previous wave closed put together.
 *
 * A class that regrows after six corrections is not six accidents. It is a
 * sentence that is pleasant to write, that reads as helpfulness in review, and
 * that nothing measures. That is the definition of a gate's subject.
 *
 * ===========================================================================
 * THE ONE JUDGEMENT THIS SCRIPT EXISTS TO MAKE
 * ===========================================================================
 *
 * "Go and type this in a terminal" is homework. "Click here in this app" is
 * the fix for homework. A gate that cannot tell them apart is worse than no
 * gate, because it punishes the correction.
 *
 * THIS IS NOT HYPOTHETICAL. The predecessor instrument --
 * `TestTheRefusalNeverHandsOutHomework` in
 * go-server/internal/server/p3_73_voice_can_be_enabled_test.go -- banned the
 * two-character sequence `"> "` as a shell-prompt marker, and it fired on
 * EVERY message it checked, because the in-app destination those same messages
 * are REQUIRED to name is spelled `Settings -> Voice`. The gate failed the
 * thing it existed to require. Its author caught it and wrote the reason down;
 * this script is built on that lesson.
 *
 * THE LESSON: MATCH A VOCABULARY, NEVER A GLYPH.
 *
 *   A glyph (`> `, `$ `, `#`) belongs to a terminal AND to an in-app
 *   breadcrumb AND to ordinary prose, so matching one cannot separate them.
 *
 *   A VOCABULARY separates them cleanly, because the two registers share no
 *   words. A terminal errand has to name a binary (`ollama`, `docker`, `npm`),
 *   a terminal (`command prompt`, `PowerShell`), a file on disk
 *   (`~/.rigrun/config.toml`), a website, or a raw HTTP route. An in-app
 *   destination names a SCREEN -- `Settings`, `Settings -> Backend`, "this
 *   panel", "the model picker" -- and no rule below contains any of those
 *   words. So `Settings -> Voice` is not exempted here; it simply never
 *   matches, which is a stronger property than an exemption: it cannot be
 *   eroded by someone adding a rule later, because adding a rule that matches
 *   a screen name is the mistake, and this paragraph is where a reviewer is
 *   told so.
 *
 * ===========================================================================
 * RULE 0 -- THE DEPENDENCY LEDGER, WHICH IS A PRODUCT DECISION, NOT A REGEX
 * ===========================================================================
 *
 * "Install Ollama" and "Install ComfyUI" are the same six characters of
 * imperative and they are NOT the same defect, and no amount of cleverness in
 * a regex can tell you which is which. The difference is a decision somebody
 * made about the product:
 *
 *   - RigRun CAN install and start Ollama. `setup:install-ollama` fetches a
 *     pinned installer, verifies its Authenticode signer, runs it, and
 *     `setup:start-ollama` starts the daemon; P0-301 added the confirmation,
 *     the size, the progress and the cancel. So "Install Ollama" in this
 *     product is a BUTTON LABEL. It is the cure, not the disease.
 *
 *   - RigRun CANNOT install Docker, ComfyUI, a LaTeX distribution, pandoc, a C
 *     toolchain or a Python runtime, and for several of them it should not
 *     try. So an imperative aimed at one of those is an errand.
 *
 * DEPENDENCIES is therefore a declared ledger, one line per third-party thing
 * this product can be missing, carrying the decision and the reason. Adding to
 * it is an edit to this file, which is the point: the decision shows up in a
 * diff as a decision. The reasoning behind each verdict is at the constant.
 *
 * ===========================================================================
 * THE RULES
 * ===========================================================================
 *
 * Each match is attributed to exactly one named rule, so the failure output
 * says WHICH kind of errand was found rather than "homework detected":
 *
 *   command     a named CLI binary in an imperative, or a bare invocation
 *               (`ollama serve`, `npm install`, `go env -w CGO_ENABLED=1`)
 *   terminal    the terminal itself, by name
 *   configfile  a configuration file the reader is expected to open
 *   errand      an imperative aimed at a dependency RigRun cannot operate
 *   operate     a clause-initial imperative telling the READER to operate a
 *               dependency — including one RigRun operates itself, which is
 *               the case RULE 0's exemption was blind to (P0-1644)
 *   website     a real external host inside a sentence
 *   route       a raw HTTP verb and path shown to a reader
 *   envvar      an environment variable the reader is told to set
 *
 * ===========================================================================
 * WHAT IT DOES NOT SEE -- stated, not left to be discovered
 * ===========================================================================
 *
 *  1. LOG LINES ARE NOT HOMEWORK, and this gate says so rather than pretending
 *     it cannot tell. `internal/sandbox/manager.go:79` names
 *     `~/.rigrun/config.toml` inside a `log.Printf`, and that is CORRECT: an
 *     operator reading a server log is exactly who should be told the file.
 *     Go literals that sit inside a `log.*` call are bucketed as `log` and
 *     counted separately. The discrimination is lexical, so a sentence built
 *     into a variable and then logged is NOT recognised as a log line and will
 *     be reported as a message. That direction is deliberate: over-reporting a
 *     log line costs a baseline entry, under-reporting a user-facing string
 *     costs the row.
 *
 *  2. IT IS LEXICAL, NOT A PARSE. A sentence assembled from fragments each
 *     below the word floor, or built by `.join()`, is invisible. So is a
 *     sentence that arrives from a third party at runtime -- which is the
 *     P0-353 shape (Docker's own stderr rendered into a 500) and the exact
 *     defect this gate is structurally unable to catch. Only a human reading
 *     the code can see that one.
 *
 *  3. EXCLUDED SUBJECTS ARE NAMED AND PRINTED on every run, pass or fail --
 *     P0-207's rule, which caught an extension allowlist quietly describing
 *     the files a gate had chosen to open as a description of the tree. The
 *     sharpest exclusion is `internal/cli/`: in a COMMAND-LINE tool a shell
 *     command is the product, not an errand, and `rigrun doctor` printing
 *     `Run: ollama serve` is correct behaviour. That exclusion is load-bearing
 *     and it is also a risk, because `internal/server` imports `internal/cli`
 *     -- so a handler that ever renders a `doctor.Check.Fix` over HTTP would
 *     ship every one of those sentences to the desktop, invisibly to this
 *     gate. RULE X below is the tripwire for precisely that.
 *
 *  4. WHETHER THE REPLACEMENT IS ANY GOOD. This gate can prove a sentence
 *     stopped issuing an errand. It cannot prove the control that replaced it
 *     exists, is reachable, or works. `wiring-gate.mjs` is the instrument for
 *     that half and it is a different question.
 *
 * Usage:
 *   node scripts/homework-gate.mjs            # gate
 *   node scripts/homework-gate.mjs --report   # every hit, grouped by rule
 *   node scripts/homework-gate.mjs --update   # rewrite homework-baseline.json
 *
 * Exit codes: 0 clean · 1 a new errand, or a baseline that no longer matches ·
 * 2 could not check (subject empty, accounting did not close).
 */

import { printCoverageNote } from './lib/coverage-note.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { stripGoComments, callSitesTo, goLiterals } from './lib/go-source.mjs';
import { pruneReason, readTextBounded, MAX_READ_BYTES, humanBytes } from './lib/file-census.mjs';
// P3-1826. The string extractor below is a PARSE, not a quote-pairing regex.
// See tsStrings for what the regex could not see and why nothing said so.
import { stringLiteralsIn, jsxTextsIn } from './lib/source-syntax.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(HERE, '..');
const REPO = path.resolve(DESKTOP, '..');
const BASELINE = path.join(DESKTOP, 'homework-baseline.json');

const rel = (abs) => path.relative(REPO, abs).split(path.sep).join('/');

const MODE_REPORT = process.argv.includes('--report');
const MODE_UPDATE = process.argv.includes('--update');

// ---------------------------------------------------------------------------
// RULE 0 — the dependency ledger.
//
// `operable: true` means RigRun already installs, starts or configures this
// thing from inside its own window, so an imperative naming it is an OFFER.
// `operable: false` means it does not, and an imperative naming it is an
// ERRAND — which is a defect until either the capability is built or the
// sentence is rewritten to state the limit and name what still works.
//
// The `why` field is not decoration. It is the argument for the verdict, and
// it is here rather than in a wave report so that the next person to change a
// verdict has to read the reasoning they are overturning.
// ---------------------------------------------------------------------------

export const DEPENDENCIES = [
  {
    name: 'Ollama',
    match: /\bollama\b/i,
    operable: true,
    why:
      'setup:install-ollama downloads a pinned OllamaSetup.exe, verifies its Authenticode signer, ' +
      'refuses and deletes on a mismatch (proven both directions by 49A), and runs it; ' +
      'setup:start-ollama starts the daemon; setup:pull-model fetches a model. P0-301 added ' +
      'confirmation, size, progress and cancel. ' +
      'ONE CLAIM WAS OVERSTATED AND IS CORRECTED HERE (P0-1644): this entry used to say the ' +
      'packaged app "already does it automatically". It does not by default -- ' +
      'electron/main/index.ts:212 reads `component_ollama_enabled` and auto-starts ONLY on the ' +
      'literal string "true", which nothing writes except the onboarding wizard ' +
      '(src/app/onboarding.tsx:4856). So on a machine whose wizard was skipped, the daemon is ' +
      'not started for you, and a sentence that assumed otherwise was describing a setup step ' +
      'nobody had run. ' +
      'THE VERDICT STILL STANDS, and operable is about CAPABILITY, not about what happens by ' +
      'default: RigRun can do every one of these from its own window, so an imperative naming ' +
      'Ollama is a button label rather than an errand. What this exemption does NOT license is ' +
      'a sentence that tells the READER to operate Ollama -- see RULE 0b.',
  },
  {
    name: 'Docker',
    match: /\bdocker\b/i,
    operable: false,
    why:
      'DELIBERATELY NOT AUTO-INSTALLED, and this is the strongest refusal in the ledger. ' +
      'Docker Desktop is ~700 MB, requires WSL2 or Hyper-V, requires a reboot, presents its own ' +
      'EULA that a user must accept in ITS window (so RigRun cannot complete the install ' +
      'unattended and would be lying about "RigRun does this for you"), and its licence is not ' +
      'free for large organisations — the exact population this product targets. Installing a ' +
      'container runtime also changes the machine\'s network stack and virtualisation posture, ' +
      'which is not a decision a chat application gets to make on an operator\'s behalf. ' +
      'The correct answer is the third one: state the limit and name what still works. ' +
      'internal/server/sandboxapi/service.go already does exactly that and does NOT name Docker ' +
      'as a thing to go and install.',
  },
  {
    name: 'ComfyUI',
    match: /\b(comfyui|automatic ?1111|sd ?webui|stable diffusion web ?ui)\b/i,
    operable: false,
    why:
      'Accepted as a CONFIGURATION limit at P0-306 and that disposition stands: RigRun cannot ' +
      'bundle a diffusion model, the payload is multi-GB, and pointing RigRun at something the ' +
      'user already runs is configuration rather than homework — the same category as ' +
      'Settings -> Backend. What is NOT acceptable is the unconfigured route answering a bare ' +
      '404, which is P0-442 and is fixed: an absent capability now says so with a URN.',
  },
  {
    name: 'pandoc',
    match: /\bpandoc\b/i,
    operable: false,
    why:
      'A MUCH WEAKER CASE FOR THE EXEMPTION THAN ComfyUI, and the honest answer is still no. ' +
      'pandoc is a single ~150 MB binary with a clean redistributable licence, so "we cannot ' +
      'ship this" is not true of it the way it is true of a diffusion model. The reason RigRun ' +
      'still does not fetch it is that it would not close the gap: pandoc alone cannot make a ' +
      'PDF. It shells out to a TeX engine, and a TeX distribution is 2-6 GB. Installing pandoc ' +
      'and then failing anyway is worse than not installing it, because it spends a user\'s ' +
      'bandwidth to arrive at the same refusal. So PDF export states its limit and hands over ' +
      'the HTML that DOES work (P0-441), which is a complete report rather than a consolation.',
  },
  {
    name: 'wkhtmltopdf',
    match: /\bwkhtmltopdf\b/i,
    operable: false,
    why:
      'Upstream ARCHIVED the project in 2023 and its own README recommends against new use. ' +
      'Shipping an installer for an unmaintained binary that renders untrusted HTML would be a ' +
      'security decision taken for convenience. Same answer as pandoc: state the limit, hand ' +
      'over the HTML.',
  },
  {
    name: 'a TeX distribution',
    match: /\b(pdflatex|xelatex|lualatex|texlive|miktex|latex distribution)\b/i,
    operable: false,
    why: '2-6 GB. See pandoc: fetching it would not be a download, it would be a second product.',
  },
  {
    name: 'a C toolchain',
    match: /\b(mingw|mingw-w64|msvc|gcc|clang|c compiler|cgo)\b/i,
    operable: false,
    why:
      'A compiler is a development prerequisite, not a runtime dependency of a chat app. The ' +
      'capability it gates (CGO builds in the orchestrator workbench) degrades to "this machine ' +
      'cannot build that target", which is a statable limit.',
  },
  {
    name: 'Python',
    match: /\bpython3?\b/i,
    operable: false,
    why:
      'The sandbox is the supported way to run Python and it is containerised. A host Python is ' +
      'a fallback the operator authorises (sandbox.host_execution), not something RigRun installs ' +
      'behind their back onto PATH.',
  },
  {
    name: 'Node.js',
    match: /\bnode\.?js\b/i,
    operable: false,
    why: 'Same as Python: a toolchain the workbench can use if present, never a silent install.',
  },
  {
    name: 'the Go toolchain',
    match: /\bgo toolchain\b|\binstall go\b/i,
    operable: false,
    why: 'Same as Python and Node: a build prerequisite, and its absence is a statable limit.',
  },
  {
    name: 'a cloud planning provider (the architect)',
    match: /\bopenrouter\b/i,
    operable: false,
    why:
      'HALF OF THIS MOVED IN-APP AT P0-407 AND HALF CANNOT, AND THE SPLIT IS THE WHOLE ENTRY. ' +
      'CONFIGURATION NOW BELONGS TO RIGRUN: Settings -> Agentic -> Architect writes base URL, model ' +
      'and API key through POST /v1/orchestrator/stack, which persists them and applies them ' +
      'without a restart. That setter had existed, fully written, the entire time while the ' +
      'panel told the user to export RIGRUN_ARCHITECT_MODEL, RIGRUN_ARCHITECT_KEY and ' +
      'RIGRUN_ARCHITECT_URL — three environment variables, in a desktop application, on the one ' +
      'dependency that gates four headline capabilities. Those three sentences are GONE and the ' +
      'form replaces them. ' +
      'OBTAINING THE CREDENTIAL IS NOT AND CANNOT BE: signing up with a third party, agreeing to ' +
      'its terms and funding an account are acts only the account holder can perform, and an ' +
      'application that offered to do them would either be lying or be asking for a password it ' +
      'must never hold. So this stays operable:false deliberately — an imperative naming ' +
      'openrouter.ai is still an errand and must still be baselined as one. ' +
      'The remaining honest sentence is a LINK to a provider the user chooses, next to a field ' +
      'that accepts the result; that is the Settings -> Backend category (P0-306 (a)), ' +
      'configuration rather than homework, and it is stated here rather than left to be argued ' +
      'again. RigRun also does NOT pick the model: there is no default because which model ' +
      'architects is a cost decision measured in real money.',
  },
  {
    name: 'GPU vendor tooling',
    match: /\b(rocm|hip sdk|cuda toolkit|amdgpu-install|nvidia-smi)\b/i,
    operable: false,
    why:
      'Driver-level software. Installing vendor drivers from inside an application is the single ' +
      'most destructive thing on this list — it can leave a machine without a display. RigRun ' +
      'reports what it can and cannot see and stops.',
  },
];

/** Products RigRun operates itself — an imperative naming one of these is an offer. */
const OPERABLE = DEPENDENCIES.filter((d) => d.operable);
/** Products it does not — an imperative naming one of these is an errand. */
const EXTERNAL = DEPENDENCIES.filter((d) => !d.operable);

// ---------------------------------------------------------------------------
// The vocabulary.
// ---------------------------------------------------------------------------

/**
 * Programs a reader would have to open a terminal to type.
 *
 * THREE NAMES ARE DELIBERATELY ABSENT and each absence was earned by a false
 * positive on the first run of this gate against the real tree:
 *
 *   `go`, `py`   two letters, and both are ordinary English. Reached instead
 *                through SUBCOMMAND, which requires a shell-only successor.
 *
 *   `rigrun`     THE SHARPEST ONE, and the same defect as the `"> "` glyph
 *                this gate's header is about. `rigrun` is the BINARY and it is
 *                also THE PRODUCT'S NAME, so a bare-word rule fired on
 *                `Settings -> Voice can point RigRun at one you already have`
 *                -- an exemplary in-app sentence, reported as a shell command,
 *                by the gate written to protect it. It is reached through
 *                RIGRUN_SUBCOMMAND, which requires one of its actual verbs.
 */
const BINARIES = [
  'ollama',
  'docker',
  'docker-compose',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'pip',
  'pip3',
  'curl',
  'wget',
  'sudo',
  'apt',
  'apt-get',
  'brew',
  'choco',
  'winget',
  'setx',
  'chmod',
  'chown',
  'cargo',
  'rustup',
  'amdgpu-install',
  'systemctl',
  'pandoc',
  'wkhtmltopdf',
  'pdflatex',
  'xelatex',
  'ffmpeg',
];

const BINARY_ALT = BINARIES.map((b) => b.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');

/**
 * A bare invocation: a binary followed by something only a shell would accept.
 *
 * The successor must be a FLAG or one of the verbs below. The first draft of
 * this rule accepted any lowercase word, and it reported `Ollama client not
 * available` (four separate handlers), `failed to create .rigrun directory`
 * and every `Settings -> Voice ... RigRun at ...` sentence in whisper_engine.go
 * as commands to type. A binary name adjacent to an English noun is not an
 * invocation; a binary name adjacent to its own verb is.
 */
const SHELL_VERB =
  'install|uninstall|reinstall|serve|pull|push|run|start|stop|restart|list|ps|show|' +
  'exec|build|publish|init|rotate|sanitize|doctor|env|add|remove|update|upgrade|' +
  'config|login|logout|clone|commit|fetch|--?[a-zA-Z]';

const INVOCATION = new RegExp(
  '\\b(?:' + BINARY_ALT + ')\\s+(?:' + SHELL_VERB + ')\\b',
  'i'
);

/**
 * `rigrun` only when followed by one of its own subcommands. Derived from the
 * verbs `internal/cli` actually registers, so the rule cannot drift into
 * matching the product name in prose.
 */
const RIGRUN_SUBCOMMAND =
  /\brigrun\s+(?:doctor|encrypt|data|sanitize|maintenance|serve|sectest|help|lockout|vulnscan|consent|audit|memory|models)\b/i;

/** `go env -w`, `py -m`, `node scripts/x.mjs` — the two-letter names, made safe by context. */
const SUBCOMMAND =
  /\b(?:go|py|node|python3?|sh|bash|powershell)\s+(?:-{1,2}[a-zA-Z]|env\b|run\b|install\b|pull\b|serve\b|scripts\/)/;

/** An imperative pointed at a binary: "run ollama serve", "Run: npm install". */
const IMPERATIVE_BINARY = new RegExp(
  // `try` and `use` were missing, and the gap was invisible: a sentence that
  // ALSO said "npm install" was caught by that half, so
  //   "If npm install failed, try `npm cache clean --force` first."
  // passed as detected while
  //   "Try `npm cache clean --force`."
  // went straight through. A detector that only works when the sentence
  // repeats itself is not a detector. Found by the narration fixture.
  '\\b(?:run|execute|type|invoke|enter|try|use)\\b[^.]{0,40}?\\b(?:' + BINARY_ALT + ')\\b',
  'i'
);

const TERMINAL = /\b(?:a |the |your |any )?(?:terminal|command prompt|command[- ]line|powershell|shell prompt)\b/i;

const CONFIGFILE =
  /(?:config\.toml|~\/\.rigrun|%APPDATA%|%PROGRAMDATA%|%LOCALAPPDATA%|\/etc\/rigrun|\.rigrun[\\/]config)/i;

/** An imperative aimed at a dependency, used with the ledger to decide errand-vs-offer. */
const IMPERATIVE = /\b(install|reinstall|download|start|launch|ensure|make sure|set up|obtain|get)\b/i;

// ---------------------------------------------------------------------------
// RULE 0b — THE READER IS TOLD TO OPERATE A DEPENDENCY.
//
// FINISH.md P0-1644. RULE 0 above asks ONE question of an imperative: can
// RigRun operate this thing? If yes the sentence is an OFFER and is exempt. On
// the Ollama row that exemption is total, and it made the gate blind to
//
//     "No local models found — check Ollama connection"   (model-selector.tsx)
//     "Ollama not connected. Start Ollama to manage local models."
//                                                   (settings-models-tab.tsx)
//
// — two sentences that name a dependency RigRun operates itself and then ask
// the READER to go and operate it, with no control beside either one.
//
// THE MEASUREMENT THAT SETTLED THE DESIGN, and it refuted both obvious fixes:
//
//   1. `check` was missing from IMPERATIVE_BINARY's verb list, so the first
//      instinct was to add it next to P0-1625's `try` and `use`. Measured over
//      the real subject that yields THREE hits, and two of them are wrong:
//        go-server/internal/imagegen/service.go   "failed to check Ollama running models: %w"
//        en/onboarding.json engine.checkFailed    "Could not check whether Ollama is installed."
//      Both are narration. Worse, the one true hit is filed as `command`, "a
//      command to type" — and "check Ollama connection" is not a command to
//      type. A rule that catches the right string under the wrong name teaches
//      the next reader the wrong lesson.
//
//   2. Flipping Ollama to `operable:false` — "gate the pairing, not the word"
//      taken at its most literal — yields TWENTY hits, of which roughly
//      eighteen are narration the exemption had been quietly absorbing:
//      "Failed to start Ollama:", "RigRun could not install Ollama.",
//      "Setup: REFUSING to launch Ollama installer". So the operable:true
//      verdict is load-bearing, but NOT for the reason RULE 0 gives. It is not
//      protecting the button label "Install Ollama": that is two words and
//      never reaches a rule, because isSentence() requires four. It is
//      protecting NARRATION, which P0-1624's guard cannot see when the report
//      verb comes FIRST ("Failed to start X" rather than "X failed to start").
//
// So the discriminator is not the ledger verdict and it is not the verb. It is
// WHOSE SENTENCE IT IS, which is the same discriminator `rigrunActs` and
// P0-1624's narration guard already use, applied one step further: an errand
// puts its verb at the START OF A CLAUSE with the reader as the implied
// subject. Narration never does — the verb arrives after `to`, `not`, `could
// not`, `failed to`, or as a participle.
//
// Measured on the same subject: FOUR hits, zero narration.
//
// WHAT THIS DELIBERATELY DOES NOT DO, because it cannot be done honestly:
// it does not check that a control is BESIDE the sentence. See the
// NOT-CHECKED note at the foot of this file for the evidence that a pairing
// check is unsound as a PASS.
// ---------------------------------------------------------------------------

const READER_VERB =
  'check|verify|confirm|make sure|ensure|start|restart|relaunch|reopen|launch|' +
  'install|reinstall|enable|turn on|open';

/**
 * The start of a clause.
 *
 * Not a glyph rule in the sense the header forbids: the header's objection is
 * to matching a character that belongs to two registers at once (`> ` is a
 * shell prompt AND a breadcrumb). Clause position is not a character, it is a
 * grammatical slot, and it is the slot an imperative occupies in English. The
 * vocabulary still does the work — this only says where the vocabulary has to
 * sit before it counts as an instruction.
 */
const CLAUSE_LEAD =
  '(?:^|[.;:!?]\\s+|[\\u2013\\u2014]\\s*|\\s-\\s+|,\\s+|\\(\\s*'
  + '|\\bplease\\s+|\\bthen\\s+|\\bor\\s+|\\band\\s+|\\bso\\s+)';

const READER_OPERATES = new RegExp(
  CLAUSE_LEAD + '(?:' + READER_VERB + ')\\b([^.]{0,48})',
  'gi'
);

/**
 * The dependency this sentence tells the reader to operate, or null.
 *
 * The dependency must be inside the CLAUSE, not merely somewhere in the
 * string: "Ollama is not running. RigRun will start it." names Ollama and
 * contains `start`, and they belong to different sentences.
 */
function readerOperates(t) {
  READER_OPERATES.lastIndex = 0;
  let m;
  while ((m = READER_OPERATES.exec(t))) {
    const hit = DEPENDENCIES.find((d) => d.match.test(m[0]));
    if (hit) return hit;
  }
  return null;
}

const ROUTE = /\b(?:GET|POST|PUT|PATCH|DELETE)\s+\/(?:v1|api)\//;

// THE VERB IS CASE-INSENSITIVE; THE VARIABLE NAME IS NOT.
//
// 54G, FINISH.md P3-780. This read `(?:set|setx|export|...)` with no `i` flag,
// so a sentence-initial imperative -- "Set RIGRUN_ARCHITECT_MODEL", which is
// how an English sentence is actually written -- did not match. The instance
// that proved it is the one this gate exists for: OrchestratorPanel.tsx told
// every user to set RIGRUN_ARCHITECT_MODEL, RIGRUN_ARCHITECT_KEY and
// RIGRUN_OPENROUTER_KEY, on the dependency that gates four headline
// capabilities (P0-407), and the envvar rule reported clean for as long as it
// stood. A gate that misses the capitalised form misses the normal form.
//
// The `i` flag is NOT applied to the whole pattern, deliberately: the variable
// half is `[A-Z][A-Z0-9]*_[A-Z0-9_]{2,}`, and making THAT case-insensitive
// matches every snake_case identifier in the tree. SCREAMING_SNAKE is the
// signal that a token is an environment variable; the verb's capitalisation is
// only a sentence position.
const ENVVAR = /\b(?:[Ss]et|[Ss]etx|[Ee]xport)\b[^.]{0,40}?\b[A-Z][A-Z0-9]*_[A-Z0-9_]{2,}\b/;

const URL_LITERAL = /https?:\/\/[^\s"'`<>)]+/i;
const BARE_DOMAIN = /\b[a-z0-9][a-z0-9-]{1,40}\.(?:com|org|net|dev|ai|io|sh|co|gov)\b(?:\/[^\s"'`<>)]*)?/i;

/**
 * Hosts that are NOT "go and visit a website".
 *
 * The RFC 5737 / RFC 2606 reservations plus loopback plus the placeholder this
 * product uses in its own input fields. A URL the user is being asked to TYPE
 * INTO RigRun is configuration; a URL they are being asked to GO TO is
 * homework, and the reserved ranges are how a placeholder announces itself.
 */
const HOST_ALLOWED =
  /(?:example\.(?:com|org|net)|localhost|127\.0\.0\.1|\b192\.0\.2\.|\b198\.51\.100\.|\b203\.0\.113\.|\{\{|\$\{|%s|%v|%q|%d|w3\.org|data:image\/)/i;

// ---------------------------------------------------------------------------
// Subject.
// ---------------------------------------------------------------------------

const GO_ROOTS = ['go-server/internal', 'go-server/cmd'];

const TS_ROOTS = [
  'rigrun-desktop/apps/desktop/src',
  // P0-440: the desktop i18n gate's SUBJECT_DIRS stop at `apps/desktop/src`
  // and the six `packages/*/src` trees, so `electron/` — the main process,
  // which owns the menu, the installer IPC and every native dialog — has never
  // been scanned by any gate in this repo. It is in this one's subject from
  // the first run.
  'rigrun-desktop/electron',
  'rigrun-desktop/src',
  'rigrun-desktop/packages/shared/src',
  'rigrun-desktop/packages/network/src',
  'rigrun-desktop/packages/chat-engine/src',
  'rigrun-desktop/packages/auth/src',
  'rigrun-desktop/packages/markdown-renderer/src',
  'rigrun-desktop/packages/syntax-highlighter/src',
];

/**
 * Named exclusions. Every one is a bucket, every bucket prints on every run.
 *
 * `cli-surface` is the load-bearing one and the riskiest: in a command-line
 * tool a shell command IS the product. `rigrun doctor` exists to print
 * `Run: ollama serve` and that is correct. RULE X below is the tripwire that
 * keeps this exclusion honest.
 */
const EXCLUDED = [
  [/^go-server\/internal\/cli\//, 'cli-surface'],
  [/^go-server\/cmd\/installer\//, 'cli-surface'],
  [/^go-server\/cmd\/rigrun\//, 'cli-surface'],
  [/^go-server\/internal\/tools\/(?:bash|security|blocklist)/, 'denylist-pattern'],
  [/\/demo-data\.ts$/, 'demo-fixture'],
  [/\/demo-fetch-interceptor\.ts$/, 'demo-fixture'],
  [/_test\.go$/, 'test-or-story'],
  [/\.(?:test|spec)\.[jt]sx?$/, 'test-or-story'],
  [/\/__tests__\//, 'test-or-story'],
  [/\/__mocks__\//, 'test-or-story'],
  [/\.stories\.[jt]sx?$/, 'test-or-story'],
  [/\.d\.ts$/, 'declaration'],
];

/**
 * RULE X — THE TRIPWIRE ON THE `cli-surface` EXCLUSION.
 *
 * `internal/server` imports `internal/cli` today (admin_handlers.go,
 * discovery_handlers.go). No handler renders a `doctor.Check.Fix` over HTTP
 * yet — checked, not assumed. The day one does, roughly forty shell commands
 * reach the desktop in a single commit and this gate prints a tick, because it
 * excluded the file they live in.
 *
 * So the exclusion carries a condition rather than a promise: the symbols that
 * would carry that text out of the CLI package must have no server-side
 * reader. If one appears, the exclusion is void and this gate fails saying so.
 */
const CLI_LEAK_SYMBOLS = [/\.Fix\b/, /\bdoctor\.Check\b/, /\bRunDoctor\b/, /\bDoctorChecks\b/];
const CLI_LEAK_SUBJECT = 'go-server/internal/server';

const SCRIPT_EXT = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/;

// ---------------------------------------------------------------------------
// Walking.
// ---------------------------------------------------------------------------

/** @returns {{files: string[], skipped: Map<string, number>, oversized: Array<{rel:string,bytes:number}>, total: number}} */
function walk(rootAbs, accept) {
  const files = [];
  const skipped = new Map();
  const oversized = [];
  let total = 0;
  if (!fs.existsSync(rootAbs)) return { files, skipped, oversized, total };

  const stack = [rootAbs];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = path.join(cur, e.name);
      if (e.isDirectory()) {
        if (!pruneReason(e.name)) stack.push(p);
        continue;
      }
      if (!e.isFile()) continue;
      const r = rel(p);
      if (!accept(r)) continue;
      total += 1;
      const bucket = EXCLUDED.find(([re]) => re.test(r));
      if (bucket) {
        skipped.set(bucket[1], (skipped.get(bucket[1]) ?? 0) + 1);
        continue;
      }
      let bytes = 0;
      try {
        bytes = fs.statSync(p).size;
      } catch {
        bytes = 0;
      }
      if (bytes > MAX_READ_BYTES) {
        oversized.push({ rel: r, bytes });
        skipped.set('oversize', (skipped.get('oversize') ?? 0) + 1);
        continue;
      }
      files.push(r);
    }
  }
  return { files, skipped, oversized, total };
}

// ---------------------------------------------------------------------------
// Extraction.
// ---------------------------------------------------------------------------

const BS = String.fromCharCode(92);
const TICK = String.fromCharCode(96);


/** Offsets covered by a `log.*` / `logger.*` call — operator surface, not user surface. */
function logRanges(src) {
  const ranges = [];
  for (const pattern of ['log' + BS + '.[A-Z][A-Za-z]*', 'logger' + BS + '.[A-Z][A-Za-z]*', 'slog' + BS + '.[A-Z][A-Za-z]*']) {
    for (const site of callSitesTo(src, pattern, 'func')) ranges.push([site.start, site.end]);
  }
  return ranges;
}

/**
 * Offsets covered by an ARRAY OF LINES JOINED INTO A MODEL PROMPT.
 *
 * `isModelFacing` already rules that a string over 400 characters is text for
 * a model, not a sentence shown to a person. That rule is right and it was
 * being applied at the WRONG GRANULARITY. A built-in skill in skillsStore.ts
 * is written as
 *
 *     body: [
 *       '# PHASE 3 -- TESTING',
 *       '- Use MCP Inspector (`npx @modelcontextprotocol/inspector`) to test',
 *       ...
 *     ].join('\n'),
 *
 * so the prompt that reaches the model is four thousand characters and every
 * FRAGMENT the scanner sees is forty. The 400-char rule never fires, and the
 * gate reported a line of a code-generation prompt as an errand pointed at the
 * user -- advice to a model about publishing an MCP server, read as RigRun
 * telling its own user to open a terminal.
 *
 * So: find the joined array, measure the prompt it ASSEMBLES, and apply the
 * threshold that already exists to the thing it was always about.
 *
 * Bracket depth is tracked through a quote-aware scan, not a backwards search
 * for `[`. A backwards search counts brackets inside string literals, and this
 * corpus is full of them -- `getByRole("button", { name: "Submit" })` and
 * `'2. `getByRole(...)` -- semantic'` both sit inside these very arrays.
 *
 * FAILS CLOSED. An array under the threshold is not excluded, an unterminated
 * array yields no range, and a `.join` on anything but a literal array is not
 * matched. Every one of those outcomes leaves the strings CHECKED.
 */
function promptRanges(src) {
  const ranges = [];
  const stack = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '"' || c === "'" || c === TICK) {
      const q = c;
      i += 1;
      while (i < src.length && src[i] !== q) {
        if (src[i] === BS) i += 1;
        i += 1;
      }
      i += 1;
      continue;
    }
    if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      i = src.indexOf('*/', i + 2);
      if (i < 0) break;
      i += 2;
      continue;
    }
    if (c === '[') {
      stack.push(i);
      i += 1;
      continue;
    }
    if (c === ']') {
      const open = stack.pop();
      if (open !== undefined && /^\]\s*\.join\(\s*(['"])\\n\1\s*\)/.test(src.slice(i, i + 24))) {
        const span = src.slice(open, i);
        let assembled = 0;
        const q = new RegExp('"((?:[^"' + BS + BS + ']|' + BS + BS + '.)*)"' +
          "|'((?:[^'" + BS + BS + ']|' + BS + BS + ".)*)'", 'g');
        let m;
        while ((m = q.exec(span))) assembled += (m[1] ?? m[2] ?? '').length;
        if (assembled > 400) ranges.push([open, i]);
      }
      i += 1;
      continue;
    }
    i += 1;
  }
  return ranges;
}

const inAny = (ranges, at) => ranges.some(([a, b]) => at >= a && at <= b);

/**
 * A SENTENCE. Four or more whitespace-separated tokens containing letters.
 *
 * Four rather than the Go i18n detector's two, because that detector already
 * knows the literal is a message from its CALL POSITION and this one does not:
 * every literal in the file is a candidate here, so the floor is doing the
 * work position does there. Below four words the detector cannot separate a
 * message from an identifier, a struct tag or a SQL fragment.
 */
function isSentence(raw) {
  const t = (raw || '').trim();
  if (!t) return false;
  if (/^urn:/.test(t)) return false;
  if (/^(?:SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|PRAGMA)\b/i.test(t)) return false;
  if (isModelFacing(t)) return false;
  if (looksLikeSource(t)) return false;
  return t.split(/\s+/).filter((w) => /[A-Za-z]{2,}/.test(w)).length >= 4;
}

/**
 * A MIS-LEXED SPAN, not a message.
 *
 * This gate reads strings with a regex rather than a JS parser, and a REGEX
 * LITERAL containing a quote defeats that:
 *
 *     .replace(/'/g, '&#039;')
 *
 * The scanner sees the apostrophe inside `/'/` as an opening quote and runs to
 * the next one, producing a "string" that is really twenty lines of code --
 * measured: packages/syntax-highlighter/src/index.ts reported its own
 * `export { CORE_LANGUAGES, ... }` block as a user-facing sentence with an
 * environment variable in it.
 *
 * A full parser is the correct fix and it is not worth it here, because
 * i18n-gate already runs a real TypeScript AST over the same tree and this
 * gate's subject is wider than any parser it could afford (Go, JSON and the
 * electron main process all in one pass). So the span is filtered by SHAPE
 * instead, and the limitation is stated rather than hidden: a genuine
 * user-facing sentence that happens to contain `=>` or `export ` is invisible
 * to this gate.
 */
function looksLikeSource(t) {
  return /(?:^|\s)(?:export|import|function|const|return)\s|=>|\);|\{\s*$/.test(t);
}

/**
 * TEXT HANDED TO A MODEL OR WRITTEN INTO A GENERATED FILE, not shown to a
 * person. A system prompt, a tool description, a generated Python training
 * script, a Modelfile template.
 *
 * This is the one exclusion that is a judgement rather than a fact, so it is
 * stated rather than buried: `internal/tools/definitions.go` tells a MODEL
 * "Run a shell command DIRECTLY ON THIS MACHINE", and `internal/training`
 * emits `#!/usr/bin/env python3` scripts. Both are commands and neither is
 * homework, because no human is being asked to type them.
 *
 * i18n-gate reaches the same conclusion through a PROPERTY NAME
 * (`prompt`/`instructions`/`template`/`body`/`content`). That does not
 * transfer to Go, where these are bare literals, so the test here is SHAPE:
 * the second-person instruction a prompt opens with, a shebang, an XML-ish
 * scaffolding tag, or sheer length. 400 characters is above every user-facing
 * sentence measured in this tree and below every prompt.
 *
 * THE COST IS REAL AND IS NOT HIDDEN: a genuinely user-facing paragraph longer
 * than 400 characters is invisible to this gate. The longest user-facing
 * string found in either sweep was 331.
 */
function isModelFacing(t) {
  if (t.length > 400) return true;
  if (/^#!/.test(t)) return true;
  // A PROMPT SCAFFOLDING TAG, not any tag. This rule read `/^<[a-z_]+>/` for
  // one draft and the gate's own falsification caught it: a planted
  //
  //     out.WriteString("<p>Install pandoc from pandoc.org, then run pandoc
  //                      --version in a terminal.</p>")
  //
  // was reported CLEAN, because `<p>` matched and the whole sentence was
  // classified as text for a model. An exclusion one character wide swallowed
  // every HTML paragraph in the product -- and the PDF banner this row exists
  // to fix is built entirely out of HTML paragraphs, so the gate would have
  // certified the exact string it was written to catch.
  //
  // The real scaffolding tags are `<system>`, `<rules>` and
  // `<codegen_instructions>`: named, or carrying an underscore, which no HTML
  // element does.
  if (/^<(?:system|rules|codegen[a-z_]*|[a-z]+_[a-z_]+)>/i.test(t)) return true;
  if (/^You are\b/i.test(t)) return true;
  if (/^(?:USE THIS TOOL|Use this tool|ONLY use|Call this)\b/.test(t)) return true;
  return false;
}

/**
 * Strings a TS/TSX source puts in front of a reader, plus JSX text.
 *
 * FINISH.md P3-1826 — THIS FUNCTION USED TO FAIL OPEN, AND SILENTLY.
 *
 * It paired quotes with one global regex alternation over `"`, `'` and a
 * backtick, run over a copy of the file with its comments blanked by two more
 * regexes. Every part of that is position-blind, and three ordinary constructs
 * in this tree put the pairing permanently out of step. Once out of step it
 * NEVER RESYNCHRONISES: from the offending byte to the end of the file, the
 * gaps are read as strings and the strings as gaps.
 *
 *   `'    // Arrange',`        the LINE-comment blanker erased the closing
 *                              quote of a string that contains `//`.
 *                              (skillsStore.ts:890 — 33 literals then
 *                              unreachable, including every string after the
 *                              built-in skills array.)
 *   a comment mentioning a     the BLOCK-comment blanker matched that opener
 *   block-comment opener       and ran to the next closer 66 lines later,
 *                              blanking `ALLOWED_IMAGE_TYPES` and
 *                              `ALLOWED_DOCUMENT_TYPES` wholesale.
 *                              (file-validation.ts:32 — 85 literals erased.)
 *   `.replace(/"/g, '&quot;')` the quote inside a REGEX LITERAL opened a span.
 *                              (sanitize.ts:54, syntax-highlighter/index.ts:165,
 *                              useSendMessage.ts:212, artifacts/page.tsx:104.)
 *
 * Measured over the gate's own TS subject before the fix: 11 files desynced,
 * 639 literals extracted with the wrong boundaries, and 166 whose text reached
 * `classify` in NO form at all. A real errand in any of those 166 read CLEAN.
 * That is the worst direction for a gate to be wrong in.
 *
 * The answer is the one `scripts/lib/source-syntax.mjs` was built for at
 * P0-284: a string literal is a TOKEN, and only something that has read the
 * file's grammar knows where one begins. `i18n-gate.mjs` — the sibling gate
 * over the same corpus, asking almost the same question — has parsed since it
 * was written. This one had a second, regex implementation of the same
 * capability, which is this repository's most-filed defect wearing a gate's
 * clothes.
 *
 * Comments are still excluded, for the reason they always were:
 * model-readiness.ts:292-295 keeps the four deleted P0-194 sentences as a
 * comment ledger, and a raw-text scanner reports the CORRECTION as the
 * offence. The parser excludes them by construction rather than by erasure.
 *
 * FAILS CLOSED. A file the parser reports diagnostics for yields `null`, and
 * the caller turns that into exit 2 — "could not check" — rather than an empty
 * list, which would read as "checked, clean".
 *
 * @returns {Array<{offset:number, text:string}> | null} null when unparseable.
 */
function tsStrings(src, file) {
  const out = [];
  const { literals, parseErrors } = stringLiteralsIn(file, src);
  if (parseErrors > 0) return null;

  // RAW text, with the one transformation the regex applied: a literal
  // backslash-n becomes a space, so a multi-line message reads as one
  // sentence. NOT the parser's cooked `.text` — the rules below were written
  // against raw escapes, and cooking would change verdicts this fix has no
  // business changing.
  for (const lit of literals) {
    out.push({ offset: lit.offset, text: lit.raw.split(BS + 'n').join(' ') });
  }

  // JSX text children. Twelve characters is the floor the previous `> ... <`
  // regex used, and it is kept: it drops `{' '}` separators and single-word
  // labels, and the sentence test downstream does the real filtering.
  //
  // The `.tsx`-only restriction is now structural rather than a flag: a plain
  // `.ts` is parsed as a script and HAS no JSX text, so the failure the old
  // comment records — packages/syntax-highlighter/src/index.ts reporting its
  // own `export { ... } from` block as a user-facing sentence — cannot recur.
  for (const j of jsxTextsIn(file, src)) {
    if (j.text.length >= 12) out.push({ offset: j.offset, text: j.text });
  }
  return out;
}

/** Every string VALUE in a locale JSON, keyed by its dotted path. */
function jsonStrings(text) {
  const out = [];
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null; // the caller turns this into exit 2
  }
  const visit = (node, keyPath) => {
    if (typeof node === 'string') {
      out.push({ offset: 0, text: node, key: keyPath });
      return;
    }
    if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) visit(v, keyPath ? keyPath + '.' + k : k);
    }
  };
  visit(parsed, '');
  return out;
}

// ---------------------------------------------------------------------------
// The rules.
// ---------------------------------------------------------------------------

/**
 * @returns {{rule: string, note: string} | null} the ONE rule this sentence
 * breaks, in severity order — a sentence that breaks three is still one
 * finding, and reporting the worst is more useful than reporting all three.
 */
export function classify(text) {
  const t = text || '';
  if (!isSentence(t)) return null;

  // THE SUBJECT GUARD, and it is the precision case that matters most.
  //
  // "RigRun will download and run the Ollama installer - 1.6 GB." is the
  // CURE for this whole class -- it is P0-301's confirmation copy, the
  // sentence that replaced "install Ollama from ollama.com". The first run of
  // this gate reported it as a command to type, because it contains `run` and
  // `Ollama` within forty characters of each other. A gate that fires on the
  // fix is the `"> "` defect wearing different clothes.
  //
  // The discriminator is GRAMMATICAL SUBJECT. "RigRun will/can/does X" is a
  // statement about what the product does. An errand has the READER as its
  // subject, stated or implied. So a sentence that names RigRun as the actor
  // is not an instruction to anybody, and it is exempt from the imperative
  // rules -- but NOT from `configfile`, `website` or `route`, because "RigRun
  // will read ~/.rigrun/config.toml" still puts a path on a user's screen.
  const rigrunActs = /\bRigRun\s+(?:will|can|does|is|has|already|now|then|checks|deletes|starts|writes)\b/i.test(t);

  // THE SECOND NARRATION CASE: the COMMAND is the subject, and the verb is a
  // report of something that already happened.
  //
  // `rigrunActs` above catches "RigRun will run the Ollama installer". It does
  // not catch "docker run failed: %w" or "docker exec produced no output and no
  // exit status within %v", which are the server telling a user what it
  // OBSERVED. Those are diagnostics, and P0-1500 made them more precise on
  // purpose -- an engine that never answered must not be reported as the user's
  // code timing out. This gate flagged all three as commands to type, which
  // would have forced good diagnostics to be blurred to pass a rule about
  // errands. A gate that fires on the fix is the `"> "` defect again.
  //
  // The discriminator is the same one as above, one step further: an errand has
  // the READER as its subject and an imperative verb. A report has the COMMAND
  // as its subject and a PAST-TENSE verb. "docker run failed" is not an
  // instruction to run anything, any more than "the disk filled up" is an
  // instruction to fill a disk.
  //
  // It does NOT exempt the sentence. The first draft did, and an adversarial
  // fixture broke it in one line:
  //
  //   "ollama serve exited before it answered, so run `ollama serve` again."
  //
  // -- narration and an errand in one sentence, and a whole-sentence exemption
  // swallows both. So the narrated PHRASE is removed and the ordinary rules
  // judge the RESIDUE. A sentence that only reports has nothing left to fire
  // on; a sentence that reports and then instructs still has the instruction.
  //
  // Two constraints keep it from becoming a hole, and the fixture exercises
  // both -- it caught each of them failing before it caught them passing:
  //   - the report verb must follow within ~24 characters, so a sentence that
  //     instructs and mentions an unrelated failure later is untouched;
  //   - the binary must NOT be preceded by an imperative verb, or
  //     "Run docker info; it failed for me" would strip its own errand.
  //
  // BINARY_ALT, not a second hand-written list. The first draft spelled out its
  // own binaries and included `git`, `node` and `python`, none of which are in
  // BINARIES -- claiming coverage the gate does not have. One list, or the two
  // drift, and the drift is silent.
  const REPORT_VERB =
    '(?:failed|produced|returned|exited|answered|reported|refused|stopped'
    + '|timed out|did not|could not|was not|is not)';
  const NARRATED_PHRASE = new RegExp(
    '(?<!\\b(?:run|execute|type|invoke|enter|install|open|launch)[\\s`\'"]{1,3})'
      + '\\b(?:' + BINARY_ALT + ')\\b(?:[ \\t]+[\\w.-]+)?'
      + '(?=[\\w .:\'"-]{0,24}?\\b' + REPORT_VERB + '\\b)',
    'gi'
  );
  const residue = t.replace(NARRATED_PHRASE, ' ');

  if (TERMINAL.test(t)) return { rule: 'terminal', note: 'names the terminal' };

  if (
    !rigrunActs &&
    (IMPERATIVE_BINARY.test(residue) ||
      INVOCATION.test(residue) ||
      SUBCOMMAND.test(residue) ||
      RIGRUN_SUBCOMMAND.test(residue))
  ) {
    return { rule: 'command', note: 'a command to type' };
  }

  if (CONFIGFILE.test(t)) return { rule: 'configfile', note: 'a configuration file to open' };

  if (IMPERATIVE.test(t) && !rigrunActs) {
    const hit = EXTERNAL.find((d) => d.match.test(t));
    if (hit) {
      // An OPERABLE dependency in the same sentence makes this an offer with
      // context ("RigRun can install Ollama, or point it at a server you run"),
      // not an errand. The ledger, not the regex, is what decides.
      if (!OPERABLE.some((d) => d.match.test(t))) {
        return { rule: 'errand', note: 'an imperative aimed at ' + hit.name };
      }
    }
  }

  // RULE 0b. Judged on the RESIDUE, so P0-1624's narration guard has already
  // removed "`docker exec` produced no output" before this asks whose sentence
  // it is. Exempt when RigRun is the actor, for the same reason every rule
  // above is.
  if (!rigrunActs) {
    const op = readerOperates(residue);
    if (op) {
      return {
        rule: 'operate',
        note: op.operable
          ? 'the reader is told to operate ' + op.name + ', which RigRun operates itself'
          : 'the reader is told to operate ' + op.name,
      };
    }
  }

  if (ROUTE.test(t)) return { rule: 'route', note: 'a raw HTTP verb and path' };

  for (const re of [URL_LITERAL, BARE_DOMAIN]) {
    const m = re.exec(t);
    if (m && !HOST_ALLOWED.test(m[0]) && !HOST_ALLOWED.test(t)) {
      return { rule: 'website', note: 'a site to visit (' + m[0].slice(0, 48) + ')' };
    }
  }

  if (ENVVAR.test(t)) return { rule: 'envvar', note: 'an environment variable to set' };

  return null;
}

// ---------------------------------------------------------------------------
// Collection.
// ---------------------------------------------------------------------------

function collect() {
  /** @type {Array<{file:string, rule:string, note:string, text:string, line:number}>} */
  const hits = [];
  const skipped = new Map();
  const oversized = [];
  let logLiterals = 0;
  let promptLiterals = 0;
  let total = 0;
  const unreadable = [];

  const mergeSkips = (m) => {
    for (const [k, v] of m) skipped.set(k, (skipped.get(k) ?? 0) + v);
  };

  const lineOf = (src, offset) => src.slice(0, offset).split('\n').length;

  for (const root of GO_ROOTS) {
    const w = walk(path.join(REPO, root), (r) => r.endsWith('.go'));
    mergeSkips(w.skipped);
    oversized.push(...w.oversized);
    total += w.total;
    for (const f of w.files) {
      const read = readTextBounded(path.join(REPO, f));
      if (read.text === null) {
        unreadable.push(f);
        continue;
      }
      const src = stripGoComments(read.text);
      const logs = logRanges(src);
      for (const { offset, text } of goLiterals(src)) {
        if (!isSentence(text)) continue;
        if (inAny(logs, offset)) {
          logLiterals += 1;
          continue;
        }
        const verdict = classify(text);
        if (verdict) hits.push({ file: f, line: lineOf(src, offset), text, ...verdict });
      }
    }
  }

  for (const root of TS_ROOTS) {
    const w = walk(
      path.join(REPO, root),
      (r) => SCRIPT_EXT.test(r) || (r.includes('/locales/') && r.endsWith('.json'))
    );
    mergeSkips(w.skipped);
    oversized.push(...w.oversized);
    total += w.total;
    for (const f of w.files) {
      const read = readTextBounded(path.join(REPO, f));
      if (read.text === null) {
        unreadable.push(f);
        continue;
      }
      if (f.endsWith('.json')) {
        const vals = jsonStrings(read.text);
        if (vals === null) {
          unreadable.push(f);
          continue;
        }
        for (const { text, key } of vals) {
          const verdict = classify(text);
          if (verdict) hits.push({ file: f, line: 0, text, ...verdict, note: verdict.note + ' [' + key + ']' });
        }
        continue;
      }
      const prompts = promptRanges(read.text);
      const lits = tsStrings(read.text, f);
      if (lits === null) {
        // P3-1826. An unparseable file is NOT a clean file. Before this, the
        // extractor could not fail at all: it returned whatever its regex
        // happened to pair, and a file it had lost track of scored zero hits
        // and read as green.
        unreadable.push(f);
        continue;
      }
      for (const { offset, text } of lits) {
        if (inAny(prompts, offset)) {
          promptLiterals += 1;
          continue;
        }
        const verdict = classify(text);
        if (verdict) hits.push({ file: f, line: lineOf(read.text, offset), text, ...verdict });
      }
    }
  }

  return { hits, skipped, oversized, total, logLiterals, promptLiterals, unreadable };
}

/** RULE X: has the `cli-surface` exclusion sprung a leak into an HTTP handler? */
function cliLeak() {
  const w = walk(path.join(REPO, CLI_LEAK_SUBJECT), (r) => r.endsWith('.go'));
  const leaks = [];
  for (const f of w.files) {
    const read = readTextBounded(path.join(REPO, f));
    if (read.text === null) continue;
    const src = stripGoComments(read.text);
    if (!/internal\/cli"/.test(src)) continue;
    for (const sym of CLI_LEAK_SYMBOLS) {
      if (sym.test(src)) leaks.push(f + ' reads ' + String(sym));
    }
  }
  return leaks;
}

// ---------------------------------------------------------------------------
// Main.
//
// P3-1852 / P3-2887. THIS RAN AT MODULE SCOPE AND ENDED IN `process.exit`, so
// `DEPENDENCIES` and `classify` above were exports nothing could import: an
// `import` walked the whole tree and then KILLED THE CALLER. Two lanes built
// the same workaround independently -- P3-1826's test parses this file as
// text, and P0-1644's fixture cuts it at the `// Main.` banner and loads the
// remainder in a child process -- which is this repository's dominant shape
// (a built half with no joint) occurring inside the gate that polices it.
//
// The guard is a BLOCK rather than a function so the body below is unchanged,
// byte for byte, apart from its brace: re-indenting 180 lines of a gate five
// lanes run would be a large diff for a two-line defect. The consequence is
// that everything declared below is block-scoped, which is correct -- nothing
// outside main referenced any of it, and nothing now can.
//
// Proven by running the gate before and after and diffing stdout+stderr and
// the exit code, and by importing this module in a process that then survived.
// ---------------------------------------------------------------------------

const HOMEWORK_GATE_IS_MAIN =
  !!process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (HOMEWORK_GATE_IS_MAIN) {

const say = (s) => process.stdout.write('homework-gate: ' + s + '\n');

const { hits, skipped, oversized, total, logLiterals, promptLiterals, unreadable } = collect();

const read = total - [...skipped.values()].reduce((a, b) => a + b, 0);

say(
  'subject: ' +
    total +
    ' files, ' +
    read +
    ' read, ' +
    (total - read) +
    ' excluded (' +
    ([...skipped.entries()].map(([k, v]) => k + ' ' + v).join(', ') || 'none') +
    ')'
);
say(logLiterals + ' Go sentence(s) inside a log call, counted as operator surface, not checked');
say(promptLiterals + ' TS line(s) inside an assembled model prompt (>400 chars), not checked');

if (oversized.length) {
  for (const o of oversized) say('OVERSIZE ' + o.rel + ' (' + humanBytes(o.bytes) + ')');
}

if (read === 0) {
  say('EXIT 2 — the subject is empty. Nothing was checked, so nothing is proven.');
  process.exit(2);
}
if (unreadable.length) {
  say('EXIT 2 — could not read ' + unreadable.length + ' file(s): ' + unreadable.slice(0, 5).join(', '));
  process.exit(2);
}

const leaks = cliLeak();
if (leaks.length) {
  say('EXIT 1 — RULE X: the cli-surface exclusion has leaked into an HTTP handler.');
  for (const l of leaks) say('  ' + l);
  say('  Every command in internal/cli is now one render away from the desktop.');
  process.exit(1);
}

/** @type {Record<string, number>} */
const counts = {};
for (const h of hits) counts[h.file] = (counts[h.file] ?? 0) + 1;

if (MODE_REPORT) {
  const byRule = new Map();
  for (const h of hits) byRule.set(h.rule, [...(byRule.get(h.rule) ?? []), h]);
  for (const [ruleName, rows] of [...byRule.entries()].sort((a, b) => b[1].length - a[1].length)) {
    say('');
    say(ruleName.toUpperCase() + ' — ' + rows.length);
    for (const r of rows) {
      say('  ' + r.file + ':' + r.line + '  ' + r.note);
      say('      ' + r.text.slice(0, 150));
    }
  }
  say('');
  say('total ' + hits.length);
  process.exit(0);
}

if (MODE_UPDATE) {
  const body = {
    _comment:
      'Generated by scripts/homework-gate.mjs --update. User-facing strings that send a reader ' +
      'to a terminal, a file, a website or another application, by file. Files in HOMEWORK_ZERO ' +
      'are held at zero and never appear here. New strings fail CI; removing strings without ' +
      'regenerating this file also fails CI, so these numbers can only go down. Do not hand-edit: ' +
      'regenerate.',
    total: hits.length,
    files: Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b))),
  };
  fs.writeFileSync(BASELINE, JSON.stringify(body, null, 2) + '\n');
  say('baseline rewritten: ' + hits.length + ' across ' + Object.keys(counts).length + ' file(s)');
  process.exit(0);
}

let baseline;
try {
  baseline = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
} catch {
  say('EXIT 2 — no readable homework-baseline.json. Run --update once, review the diff, commit it.');
  process.exit(2);
}

let failed = false;
const recorded = baseline.files ?? {};

/**
 * Files this wave cleaned. They are held at ZERO with no baseline path, for the
 * reason every gate in this tree gives: a baseline that can absorb a new string
 * into a file that was fixed absorbs the revert of the fix too.
 */
const HOMEWORK_ZERO = [
  // P0-440 — the CUI 403's file path, in the frame the earlier fix missed.
  'go-server/internal/sandbox/hostexec_gate.go',
  // P0-441 — "Install ... Docker, pandoc, or wkhtmltopdf", written into a
  // document the user keeps.
  'go-server/internal/research/pdf_compiler.go',
  // P0-444 — six strings on one endpoint: go.dev/dl, python.org, nodejs.org,
  // `go env -w CGO_ENABLED=1`, `npm install` twice.
  'go-server/internal/orchestrator/readiness.go',
  // P0-445 — "start it with: ollama serve", streamed into the chat SSE, which
  // makes it one of the most-read sentences in the product.
  'go-server/internal/llm/client.go',
  // P0-446 — a field literally called `Remedies` carrying `ollama serve`,
  // `ollama pull` and `rigrun doctor --tailscale` over HTTP.
  'go-server/internal/discovery/report.go',
  'go-server/internal/memory/embedding_service.go',
  // P0-448 — GPU warnings in the GET /v1/system/hardware body.
  'go-server/internal/detect/detect.go',
  // P0-447 — "Install ComfyUI ... start it", the P0-306 sentence, kept as a
  // fact and stripped of its imperative.
  'rigrun-desktop/apps/desktop/src/features/chat/components/imagegen-prompt-panel.tsx',
];

for (const f of HOMEWORK_ZERO) {
  if ((counts[f] ?? 0) > 0) {
    failed = true;
    say('REGRESSION ' + f + ' is held at zero and has ' + counts[f] + ':');
    for (const h of hits.filter((x) => x.file === f)) say('  :' + h.line + '  ' + h.note + '  ' + h.text.slice(0, 120));
  }
  if (recorded[f] !== undefined) {
    failed = true;
    say('BASELINE ' + f + ' is in HOMEWORK_ZERO and must not have a baseline entry.');
  }
}

for (const [f, n] of Object.entries(counts)) {
  if (HOMEWORK_ZERO.includes(f)) continue;
  const was = recorded[f] ?? 0;
  if (n > was) {
    failed = true;
    say('NEW ' + f + ': ' + n + ' vs ' + was + ' recorded');
    for (const h of hits.filter((x) => x.file === f)) say('  :' + h.line + '  ' + h.note + '  ' + h.text.slice(0, 120));
  }
}

for (const [f, was] of Object.entries(recorded)) {
  const n = counts[f] ?? 0;
  if (n < was) {
    failed = true;
    say('IMPROVED ' + f + ': ' + n + ' vs ' + was + ' recorded — run --update and commit the drop.');
  }
}

if (failed) {
  say('');
  say('An unavailable capability says so IN THE PRODUCT and offers a control — never a command,');
  say('a path, or a URL. If RigRun genuinely cannot do the thing, state the limit and name what');
  say('still works. See the DEPENDENCIES ledger at the top of this file.');
  process.exit(1);
}

say('clean — ' + hits.length + ' baselined, 0 new, ' + HOMEWORK_ZERO.length + ' file(s) held at zero');
printCoverageNote('homework-gate', [
  'EVERY STRING ALREADY BASELINED. \'Clean\' means no NEW homework; the recorded sentences still\n'
    + 'send a reader to a terminal.',
  'GO LOG LINES. Excluded lexically and counted as operator surface, not checked.',
  'LINES OF AN ASSEMBLED MODEL PROMPT. An array of lines joined into a prompt over 400\n'
    + 'characters is treated as text for a model. A real errand written INSIDE a built-in\n'
    + 'skill prompt is therefore not checked.',
  'A SENTENCE ASSEMBLED FROM FRAGMENTS, or third-party stderr rendered at run time. The detector\n'
    + 'is lexical, not a parse.',
  'WHETHER THE REPLACEMENT CONTROL EXISTS. Removing the homework string satisfies this gate even\n'
    + 'if nothing in the product now does the job.',
  'WHETHER A CONTROL IS BESIDE THE SENTENCE. P0-1644 asked for the PAIRING to be gated --\n'
    + 'an imperative naming an operable dependency is an offer only if a control sits next to it.\n'
    + 'Measured and rejected as a PASS condition, because the row\'s own two instances fall on\n'
    + 'opposite sides of every threshold: model-selector.tsx names Ollama once and has no control\n'
    + 'anywhere in the file, while settings-models-tab.tsx put "start it, then retry" inside the\n'
    + 'SAME <div> as a Retry button that calls fetchLocalModels() and starts nothing. Any\n'
    + 'proximity test green-lights the second. "A control is present" is therefore not evidence,\n'
    + 'and a gate that treated it as evidence would manufacture a vacuous pass. What IS sound is\n'
    + 'the one-way form: no control anywhere in the file is a reason to FAIL. That is a caller\n'
    + 'question about a specific capability, and it belongs in wiring-gate.mjs, not here.',
]);
process.exit(0);
}
