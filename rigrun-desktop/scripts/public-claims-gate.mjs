// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-660 -- the overstated-capability gate.
 *
 * WHY THIS EXISTS, AND WHY IT IS NOT claims-gate.mjs
 * --------------------------------------------------
 * `claims-gate.mjs` is narrow on purpose: it catches a product claiming an
 * ACCREDITATION it does not hold (IL5, FIPS 140-2, an ATO). That class is
 * detectable from vocabulary alone, because the vocabulary is a term of art.
 *
 * The wider class is not. "Docker-sandboxed interpreter" is not a term of art
 * and no word in it is wrong; the defect is that the sentence is stated flatly
 * beside sentences describing capabilities that completed a round trip, when
 * this one has an open defect and needs a dependency RigRun deliberately does
 * not install. Nothing in the string says so. The only thing that can tell
 * those two sentences apart is the launch ledger, and the ledger is prose too.
 *
 * So this gate does the one thing that is actually tractable: it holds a
 * DECLARED MAPPING from a published sentence to the capability rows it rests
 * on, and enforces that a sentence resting on a row that is not PROVEN carries
 * the limit in the reader's line of sight. The mapping is declared rather than
 * inferred because inferring it is the part that cannot be done honestly -- a
 * regex cannot decide that "Multi-wave with PDF reports" is the Research
 * pipeline row. A human decided that, and the decision is recorded below with
 * the argument for it, next to the code that enforces it. That shape is
 * homework-gate.mjs's DEPENDENCIES ledger and it is the local idiom.
 *
 * WHAT IS DELIBERATELY NOT CHECKED
 * --------------------------------
 * Not every non-PROVEN row is a defect to disclose. The ledger's PARTIAL means
 * "not observed to completion in a packaged build", which covers both "we found
 * something wrong" and "nobody has driven it yet". Marking the second kind
 * "beta" in the README would be false precision pointing the other way, and the
 * standing rule is not to weaken a true claim to make a gate pass. So the
 * ledger below carries the rows whose verdict rests on a MEASURED defect or a
 * MISSING PRECONDITION, and says so per row. A row added here without that
 * argument is the gate being padded, not tightened.
 *
 * THREE EXIT CODES
 * ----------------
 *   0  checked, clean.
 *   1  checked, and a published sentence overstates what the ledger records.
 *   2  COULD NOT CHECK. A declared claim no longer appears in its document, a
 *      declared row no longer appears in the launch ledger, git would not
 *      answer, or nothing was read at all. Every one of those is a defect in
 *      THIS FILE or in its inputs, not in the documents, and saying "clean"
 *      about them is how the twelve vacuous gates on record got that way.
 *
 * THE BLINDNESS THIS GATE WAS BUILT KNOWING ABOUT
 * -----------------------------------------------
 * Seven instruments in this repository have been caught blind to their own
 * headline case. The specific trap here was found while writing it: the launch
 * ledger contains THREE table shapes that share pipe syntax --
 *
 *     | capability | verdict | evidence / blocker |     <- the real one
 *     | row | before | after | why |                    <- a wave-delta table
 *     | dependency | what needs it | ... |              <- the degradation table
 *
 * -- and a parser that reads "column 2 of any pipe row" reads a wave-delta
 * table's BEFORE column as a current verdict. Measured: that parser reports 180
 * rows with 12 BROKEN; the header-anchored parser below reports 158 rows with 9
 * BROKEN, and 10 of the difference are delta rows counted at their old verdict.
 * A gate can therefore fail on a capability that was fixed two waves ago. So
 * this parser accepts a table ONLY after seeing its `| capability | verdict |`
 * header, and `--selftest` asserts that it refuses a delta table. If that
 * assertion is ever deleted, the gate goes quietly back to being wrong.
 *
 * USAGE
 *   node scripts/public-claims-gate.mjs            # the gate
 *   node scripts/public-claims-gate.mjs --report   # what it mapped, and why
 *   node scripts/public-claims-gate.mjs --selftest # the adversarial fixture
 */

import { printCoverageNote } from './lib/coverage-note.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(HERE, '..');
const REPO = path.resolve(DESKTOP, '..');

/**
 * The launch ledger. Gitignored and private by design -- it is the owner's
 * working record, not a published document. The gate reads it WHEN PRESENT and
 * says so when it is not, rather than exiting 2 on every public clone: a gate
 * that is red for everyone who clones the repository is a gate people learn to
 * ignore, and rules A, B, D and the source pins are all still real without it.
 */
const LEDGER = path.join(REPO, '_private_docs', 'FEATURE-ROUNDTRIP.md');

/** Best to worst. Used to take the worst verdict across a claim's rows. */
const VERDICTS = ['PROVEN', 'PARTIAL', 'DEV-ONLY', 'UNMEASURED', 'BROKEN'];
const worst = (a, b) => (VERDICTS.indexOf(a) >= VERDICTS.indexOf(b) ? a : b);

/** How far after a claim its qualifier may sit and still be in the reader's eye. */
const QUALIFIER_WINDOW = 2600;

// ---------------------------------------------------------------------------
// THE LEDGER.
//
// `claim`      the published sentence, as a reader sees it, after normalisation
//              (see `normalise`). It must exist, or the mapping has expired and
//              the gate exits 2 rather than passing over a claim it cannot find.
// `rows`       capability rows in FEATURE-ROUNDTRIP.md this sentence rests on.
// `verdict`    the worst verdict across those rows, as recorded when this entry
//              was written. Pinned here so the gate can notice the ledger moving
//              underneath a published document -- in either direction.
// `qualifier`  the limit that must appear within QUALIFIER_WINDOW characters of
//              the claim. Required whenever `verdict` is not PROVEN.
// `why`        the argument for the mapping and for the verdict. Not decoration:
//              the next person to change a verdict has to read the reasoning
//              they are overturning.
// ---------------------------------------------------------------------------

export const CLAIMS = [
  {
    id: 'readme.agentic-build',
    doc: 'docs/README-REFERENCE.md',
    claim: '**Build (agentic)** plans and executes a multi-step build',
    rows: ['Build (agentic) from the composer', 'Review / edit-and-revise gate'],
    verdict: 'BROKEN',
    qualifier: 'needs a funded OpenRouter account to do anything at all',
    why:
      'The entry point opens, and the step behind it does not. Its planner is a cloud model, so a '
      + 'local-only install -- which is what this product tells you it is for -- gets 412 "no architect '
      + 'model configured" and nothing else. That is a PRECONDITION, not a bug, and the launch ledger '
      + 'records it as an explicit note beside the BROKEN: "this capability requires CLOUD, and nothing '
      + 'in the product says so." A README that lists it without the precondition reproduces that defect '
      + 'at the top of the funnel, where the reader has not installed anything yet and cannot discover it.',
  },
  {
    id: 'readme.code-mode',
    doc: 'docs/README-REFERENCE.md',
    claim: '**Code Mode** opens and accepts a task',
    rows: ['Code Mode'],
    verdict: 'PARTIAL',
    qualifier: 'backend returned an empty completion',
    why:
      'Measured defect, not an unobserved row: plan generation returns 400 with that body on a small '
      + 'local model, after ~102 s. The surface ships in the composer menu, so a reader will find it '
      + 'whether or not the README mentions it; the choice is between them meeting it described and '
      + 'meeting it undescribed.',
  },
  {
    id: 'readme.code-interpreter',
    doc: 'docs/README-REFERENCE.md',
    claim: '### Code Interpreter',
    rows: ['Sandbox execution', 'Code execution states where it ran'],
    verdict: 'DEV-ONLY',
    qualifier: 'it requires Docker, which RigRun deliberately does not install',
    why:
      'Two separate reasons, and both belong in front of the reader. (1) PRECONDITION: Docker is the '
      + 'one dependency homework-gate.mjs records as operable:false on purpose -- ~700 MB, WSL2 or '
      + 'Hyper-V, a reboot and a licence RigRun cannot accept on the user s behalf -- so this capability '
      + 'is simply absent on a machine that does not already have it. (2) MEASURED DEFECT: the isolation '
      + 'works on the wire in both branches, and the output block never states which branch ran, so a '
      + 'result does not tell you whether your code executed in a container or was refused. For a '
      + 'classification-aware sandbox that is the one fact the output most needs to carry.',
  },
  {
    id: 'readme.deep-research',
    doc: 'docs/README-REFERENCE.md',
    claim: '### Deep Research',
    rows: ['Research pipeline end to end'],
    verdict: 'PARTIAL',
    qualifier: 'loses its contents when the app is reloaded',
    why:
      'A full run has been driven live, so the pipeline is not vapour -- but the rendered report does '
      + 'not survive a reload, which for a feature whose output is a report is the difference between '
      + 'working and appearing to. It also needs SearxNG for search and Docker for the PDF, neither of '
      + 'which RigRun installs, and without the PDF path the toolbar reports a failure rather than '
      + 'producing the file the feature is named for.',
  },
  {
    id: 'readme.image-generation',
    doc: 'docs/README-REFERENCE.md',
    claim: '### Local Image Generation',
    rows: ['Image generation', 'content-panel-imagegen-gallery'],
    verdict: 'PARTIAL',
    qualifier: 'reconstructed defaults, not the ones that produced',
    why:
      'Generation itself is PROVEN packaged -- do not weaken that. The gallery is the PARTIAL, and its '
      + 'defect is a fabrication rather than an absence: parameters displayed beside an image restored '
      + 'from history are reconstructed defaults presented as a record of the generation. The product is '
      + 'positioned on not fabricating things, so this one is disclosed rather than left to be found. '
      + 'The provider (ComfyUI or SD WebUI) is also a user-supplied dependency.',
  },
  {
    id: 'readme.models-tab',
    doc: 'docs/README-REFERENCE.md',
    claim: '**Downloading a model later, from Settings → Models, does not work.**',
    rows: ['Models tab'],
    verdict: 'BROKEN',
    qualifier: 'ollama pull gemma4:12b',
    why:
      'THE INVERTED ONE, and it is the reason this entry is here rather than being quietly fixed. The '
      + 'owner s standing principle is that RigRun never sends a user to a terminal, and this README '
      + 'sends them to `ollama pull`. That reads as a violation and is not: the in-app route for a later '
      + 'download is the Models tab, and the Models tab abandons any download over ~30 s, so a '
      + 'multi-gigabyte model can never finish there. Telling a reader to use the in-app button would be '
      + 'documenting a BROKEN capability as the happy path. The terminal line is the honest instruction '
      + 'WHILE that row is BROKEN, and the qualifier is pinned to it so that fixing the tab turns this '
      + 'gate red and the sentence gets removed with the defect. First-run download is a different row '
      + 'and is PROVEN; the README says so separately.',
  },
  {
    id: 'capsheet.local-memory',
    doc: 'docs/compliance/CAPABILITY-SHEET.md',
    claim: '| **Local semantic memory** |',
    rows: ['Rolling memory'],
    verdict: 'PARTIAL',
    qualifier: 'has **not** been observed end to end in a packaged build',
    why:
      'The sharpest one found, because of where it sat. CAPABILITY-SHEET.md is the pitch document, its '
      + 'third column is literally headed "Proof", and the proof it offered was "Store a fact in one '
      + 'chat, recall it by question in another" -- which is the exact direction the launch ledger '
      + 'records as unverified. The DISABLED direction is proven packaged (an honest banner); the '
      + 'ENABLED direction, the one an evaluator would be invited to try, has never been observed end to '
      + 'end. A demo script that hands an evaluator an unproven step is the worst place in the '
      + 'repository for this defect class.',
  },
];

// ---------------------------------------------------------------------------
// SOURCE PINS -- claims whose evidence is the tree, not the launch ledger.
//
// The launch ledger covers capabilities that have a round trip. Some published
// statements are about what the product does NOT do, and those have no row --
// their evidence is a fact about the source that must keep being true. Pinning
// them is the P3-361 idiom: a cross-module assertion, enforced by reading the
// other module, so the gate goes red when the assumption expires instead of the
// document going quietly false.
// ---------------------------------------------------------------------------

export const SOURCE_PINS = [
  {
    id: 'readme.mfa-not-wired',
    doc: 'docs/README-REFERENCE.md',
    claim: '| MFA / biometric lock | None | **Not on desktop.**',
    why:
      'The README contained both halves of a contradiction. Its comparison table sold "TOTP + '
      + 'fingerprint" as a RigRun feature; its own compliance table said IA-2(1) is not enforced because '
      + '"no MFA service is wired behind" the routes. The compliance table is right. `NewMFAService` has '
      + 'exactly one occurrence in non-test Go source -- its own definition -- so nothing constructs it, '
      + '`svc.mfaService` is nil for the life of the process, and enrollment answers 503 "MFA service is '
      + 'not configured on this server". This is the repository s dominant defect shape: a fully built '
      + 'subsystem whose halves were never joined, sold in a comparison table as done. The pin fires in '
      + 'BOTH directions -- if someone wires it, this gate goes red and the README gets its feature back.',
    check() {
      // Walks the working tree rather than `git ls-files`, deliberately. The
      // question is "does anything construct this service", and an UNCOMMITTED
      // wiring is still a wiring -- a pin that only sees tracked files reports
      // clean for the entire life of the branch that breaks it.
      const files = goFilesUnder('go-server').filter((f) => !f.endsWith('_test.go'));
      let hits = 0;
      const where = [];
      for (const f of files) {
        const t = readIfExists(path.join(REPO, f));
        if (t === null) continue;
        const n = (t.match(/NewMFAService\(/g) || []).length;
        if (n) {
          hits += n;
          where.push(f);
        }
      }
      if (hits === 0) {
        return { ok: false, fatal: true, note: 'NewMFAService no longer exists anywhere in non-test Go source; this pin cannot measure what it was written to measure.' };
      }
      if (hits === 1) return { ok: true, note: 'NewMFAService: 1 occurrence (' + where[0] + '), the definition. Nothing constructs it.' };
      return {
        ok: false,
        note: 'NewMFAService now has ' + hits + ' occurrences across ' + where.join(', ')
          + ' -- something constructs the MFA service. The README says desktop has no MFA; check whether that is still true and update the row.',
      };
    },
  },
  {
    id: 'readme.mobile-elsewhere',
    doc: 'docs/README-REFERENCE.md',
    claim: '| Native mobile app | No | **Coming-soon beta**',
    why:
      'The comparison table answered "Yes" to a native mobile app. The Flutter tree left this repository '
      + 'in the mobile split, the app is not in any store, and the README says both of those things '
      + 'several hundred lines further down -- so the table was the one place a skimming reader would '
      + 'take the wrong answer from. The pin is the split itself: if `rigrun_mobile/` ever returns to '
      + 'this repository the premise changes and this row should be re-argued rather than inherited.',
    check() {
      const back = tracked().filter((f) => f.startsWith('rigrun_mobile/'));
      if (back.length === 0) return { ok: true, note: 'no rigrun_mobile/ paths tracked here; the split holds.' };
      return { ok: false, note: back.length + ' rigrun_mobile/ path(s) are tracked again; the mobile row s premise has changed.' };
    },
  },
];

/**
 * Public documents whose relative links must resolve AND be published.
 *
 * A link to a file git does not track is worse than a broken link, because it
 * resolves for everyone who has the repository and 404s only for the strangers
 * it was written for -- and nobody on this side can tell. `go-server/docs/
 * ARCHITECTURE.md` is the live instance: it exists, it is ignored by a
 * .gitignore line filed under "Legacy release artifacts", and a previous wave
 * edited it not knowing that its corrections could never be published.
 */
const LINKED_DOCS = ['README.md', 'CONTRIBUTING.md', 'SECURITY.md', 'CLA.md', 'docs/compliance/CAPABILITY-SHEET.md'];

/** Fixtures are excluded: their "links" are XSS payloads and are meant to be malformed. */
const LINK_EXEMPT = /^shared-test-fixtures\//;

// ---------------------------------------------------------------------------
// Reading.
// ---------------------------------------------------------------------------

function readIfExists(abs) {
  try {
    return fs.readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
}

let _tracked = null;
function tracked() {
  if (_tracked) return _tracked;
  try {
    _tracked = execFileSync('git', ['ls-files'], { cwd: REPO, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
      .split('\n')
      .filter(Boolean);
  } catch (e) {
    _tracked = null;
    throw new Error('git ls-files failed: ' + (e && e.message));
  }
  return _tracked;
}
/** Every .go file under a repo-relative directory, vendor and testdata excluded. */
function goFilesUnder(relDir) {
  const out = [];
  const walk = (abs, rel) => {
    let entries;
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === 'vendor' || e.name === 'testdata' || e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const a = path.join(abs, e.name);
      const r = rel + '/' + e.name;
      if (e.isDirectory()) walk(a, r);
      else if (e.name.endsWith('.go')) out.push(r.replace(/^\//, ''));
    }
  };
  walk(path.join(REPO, relDir), relDir);
  return out;
}

/**
 * Normalise a document for substring matching.
 *
 * Blockquote markers and hard wrapping are layout, not content: a limit written
 * as a `>` callout across three lines is one sentence to a reader and three
 * fragments to `String.includes`. Collapsing both means a claim can be declared
 * above as the sentence a person would read aloud. Offsets shift, so the
 * QUALIFIER_WINDOW is measured in normalised characters -- which is the right
 * unit anyway, since it is a proxy for "still on screen".
 */
export function normalise(text) {
  return text
    .split('\n')
    .map((l) => l.replace(/^\s*>\s?/, ''))
    .join('\n')
    .replace(/\s+/g, ' ');
}

/**
 * Parse the launch ledger's capability tables.
 *
 * HEADER-ANCHORED ON PURPOSE. See the blindness note at the top of this file:
 * the ledger contains wave-delta tables (`| row | before | after | why |`) and a
 * degradation table sharing the same pipe syntax, and reading column 2 of every
 * pipe row takes a delta table's BEFORE column as a live verdict.
 */
export function parseLedger(text) {
  const rows = new Map();
  let inCapTable = false;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l.startsWith('|')) {
      inCapTable = false;
      continue;
    }
    const cells = l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
    if (cells.length >= 3 && cells[0].toLowerCase() === 'capability' && cells[1].toLowerCase() === 'verdict') {
      inCapTable = true;
      continue;
    }
    if (!inCapTable) continue;
    if (/^[-: ]+$/.test(cells.join(''))) continue;
    const name = cells[0].replace(/\*\*/g, '').replace(/`/g, '').trim();
    if (!name) continue;
    const m = /^\*\*(PROVEN|PARTIAL|BROKEN|DEV-ONLY|UNMEASURED)/.exec(cells[1] ?? '');
    const verdict = m ? m[1] : 'UNPARSED';
    // A name repeated across sections takes its worst verdict: the conservative
    // reading, and the only one that cannot let a published claim rest on the
    // kinder of two records.
    const prev = rows.get(name);
    rows.set(name, { name, verdict: prev ? worstParsed(prev.verdict, verdict) : verdict, line: i + 1 });
  }
  return rows;
}

function worstParsed(a, b) {
  if (a === 'UNPARSED') return b;
  if (b === 'UNPARSED') return a;
  return worst(a, b);
}

// ---------------------------------------------------------------------------
// The rules.
// ---------------------------------------------------------------------------

/**
 * @returns {{findings: string[], blockers: string[], notes: string[], checked: number, docsRead: number}}
 */
export function run({ claims, sourcePins, docs, ledgerText, trackedList, linkedDocs }) {
  const findings = [];
  const blockers = [];
  const notes = [];
  let checked = 0;

  const norm = new Map();
  for (const [name, text] of docs) norm.set(name, normalise(text));

  // --- Rule A: the claim still exists, and Rule B: its limit is beside it. ---
  for (const c of claims) {
    const text = norm.get(c.doc);
    if (text === undefined) {
      blockers.push(`${c.id}: ${c.doc} could not be read, so its claim was not checked.`);
      continue;
    }
    const at = text.indexOf(normalise(c.claim));
    if (at < 0) {
      blockers.push(
        `${c.id}: the claim it maps is no longer in ${c.doc}. Either the sentence was rewritten and this `
        + `entry needs re-pointing, or the capability was removed and the entry should go. The gate will not `
        + `report clean about a claim it cannot find. Expected: ${JSON.stringify(c.claim)}`,
      );
      continue;
    }
    checked++;
    if (c.verdict !== 'PROVEN') {
      if (!c.qualifier) {
        blockers.push(`${c.id}: verdict ${c.verdict} but no qualifier is declared; the entry is unenforceable as written.`);
        continue;
      }
      const q = normalise(c.qualifier);
      const window = text.slice(at, at + QUALIFIER_WINDOW);
      if (!window.includes(q)) {
        const anywhere = text.includes(q);
        findings.push(
          `${c.doc}: "${c.claim.slice(0, 64)}" rests on ${c.rows.join(' + ')}, recorded ${c.verdict}, and `
          + (anywhere
            ? `its limit is in the document but more than ${QUALIFIER_WINDOW} characters away from the claim. `
              + `A limit a reader meets three sections later is not a limit they meet.`
            : `the limit is not in the document at all.`)
          + ` Required near the claim: ${JSON.stringify(c.qualifier)}`,
        );
      }
    }
  }

  // --- Rule C: pin the declared verdicts to the launch ledger. ---
  if (ledgerText === null) {
    notes.push(
      'the launch ledger is not present in this checkout, so declared verdicts were not re-derived. '
      + 'Rules A, B, D and the source pins still ran.',
    );
  } else {
    const ledger = parseLedger(ledgerText);
    if (ledger.size === 0) {
      blockers.push('the launch ledger was read but no capability table was found in it. The parser and the ledger disagree about its shape.');
    } else {
      for (const c of claims) {
        let live = null;
        for (const rowName of c.rows) {
          const row = ledger.get(rowName);
          if (!row) {
            blockers.push(
              `${c.id}: row ${JSON.stringify(rowName)} is no longer in the launch ledger's capability tables. `
              + `The mapping expired; re-point it rather than letting it pass.`,
            );
            live = null;
            break;
          }
          if (row.verdict === 'UNPARSED') {
            blockers.push(`${c.id}: row ${JSON.stringify(rowName)} carries a verdict this parser cannot read (${row.line}).`);
            live = null;
            break;
          }
          live = live === null ? row.verdict : worst(live, row.verdict);
        }
        if (live === null) continue;
        if (live === c.verdict) continue;
        if (VERDICTS.indexOf(live) > VERDICTS.indexOf(c.verdict)) {
          findings.push(
            `${c.id}: declared ${c.verdict}, but the launch ledger now records ${live} for ${c.rows.join(' + ')}. `
            + `The document is describing something better than what was measured.`,
          );
        } else {
          notes.push(
            `${c.id}: declared ${c.verdict}, ledger now records ${live} -- the capability improved. The published `
            + `limit may now be understating it; re-read the row and consider removing the qualifier with the defect.`,
          );
        }
      }
    }
  }

  // --- Source pins. ---
  for (const p of sourcePins) {
    const text = norm.get(p.doc);
    if (text === undefined) {
      blockers.push(`${p.id}: ${p.doc} could not be read.`);
      continue;
    }
    if (!text.includes(normalise(p.claim))) {
      blockers.push(`${p.id}: its claim is no longer in ${p.doc}. Expected: ${JSON.stringify(p.claim)}`);
      continue;
    }
    checked++;
    let r;
    try {
      r = p.check();
    } catch (e) {
      blockers.push(`${p.id}: the pin could not run: ${e && e.message}`);
      continue;
    }
    if (r.ok) {
      notes.push(`${p.id}: ${r.note}`);
    } else if (r.fatal) {
      blockers.push(`${p.id}: ${r.note}`);
    } else {
      findings.push(`${p.doc}: ${r.note}`);
    }
  }

  // --- Rule D: a reader can open everything these documents point at. ---
  let linkTargets = 0;
  if (trackedList === null) {
    blockers.push('git would not list tracked files, so link publication could not be checked.');
  } else {
    const tset = new Set(trackedList);
    const isPublished = (p) => tset.has(p) || trackedList.some((x) => x.startsWith(p + '/'));
    for (const docName of linkedDocs) {
      const raw = docs.get(docName);
      if (raw === undefined) {
        blockers.push(`link check: ${docName} could not be read.`);
        continue;
      }
      for (const m of raw.matchAll(/\[([^\]]{0,120})\]\(([^)\s]+)\)/g)) {
        const target = m[2];
        if (/^(https?:|mailto:|#|<)/.test(target)) continue;
        const bare = target.split('#')[0];
        if (!bare) continue;
        // A link to a DIRECTORY keeps its trailing slash through normalize, and
        // `git ls-files` never emits one -- so `go-server/` missed both the set
        // lookup and the prefix test and was reported as unpublished. That was
        // this gate's first output and both of its findings were its own bug,
        // which is the documented shape of a newly un-blinded gate.
        const norm2 = path.posix.normalize(path.posix.join(path.posix.dirname(docName), bare)).replace(/\/+$/, '');
        if (!norm2 || LINK_EXEMPT.test(norm2)) continue;
        linkTargets++;
        const exists = fs.existsSync(path.join(REPO, norm2));
        const published = isPublished(norm2);
        if (!exists) {
          findings.push(`${docName}: link [${m[1].slice(0, 40)}] -> ${norm2} does not exist.`);
        } else if (!published) {
          findings.push(
            `${docName}: link [${m[1].slice(0, 40)}] -> ${norm2} exists here but git does not track it, so it `
            + `404s for every reader. A document nobody can see is worse than a wrong one, because nobody can tell.`,
          );
        }
      }
    }
    if (linkTargets === 0) {
      blockers.push('link check: zero relative link targets found across ' + linkedDocs.length + ' document(s). Either the documents changed shape or the matcher is broken.');
    }
  }

  return { findings, blockers, notes, checked, docsRead: docs.size, linkTargets };
}

// ---------------------------------------------------------------------------
// The adversarial fixture.
//
// Every assertion here is a way this gate could report clean while being blind.
// If one of them stops firing, the gate exits 2 -- a gate that cannot prove it
// still sees is not a gate that saw nothing.
// ---------------------------------------------------------------------------

function selftest() {
  const fails = [];
  let asserted = 0;
  const ok = (name, cond, detail) => {
    asserted++;
    if (!cond) fails.push(name + (detail ? ' -- ' + detail : ''));
  };

  const LEDGER_FIXTURE = [
    '## S1 - things',
    '',
    '| capability | verdict | evidence / blocker |',
    '|---|---|---|',
    '| Widget works | **PROVEN** | driven packaged |',
    '| Widget saves | **BROKEN** | P0-1 |',
    '',
    'Some prose.',
    '',
    '| row | before | after | why |',
    '|---|---|---|---|',
    '| Widget works | **BROKEN** | **PROVEN** | fixed two waves ago |',
    '',
    '| dependency | what needs it | verdict |',
    '|---|---|---|',
    '| Docker | the sandbox | **KNOWN-DEGRADED** |',
  ].join('\n');

  const parsed = parseLedger(LEDGER_FIXTURE);

  // THE HEADLINE CASE. A delta table must not be read as verdicts.
  ok('parser reads the capability table', parsed.get('Widget works')?.verdict === 'PROVEN',
    'got ' + JSON.stringify(parsed.get('Widget works')));
  ok('parser refuses the wave-delta table', parsed.size === 2,
    'parsed ' + parsed.size + ' rows: ' + [...parsed.keys()].join(', '));
  ok('parser refuses the degradation table', !parsed.has('Docker'));

  // The link target is a file that really exists and really is tracked, because
  // Rule D deliberately reads the filesystem: a fixture that invents a target
  // would make every other assertion here fail on a link finding it did not ask
  // about, which is exactly what happened the first time this fixture ran.
  const base = {
    sourcePins: [],
    ledgerText: LEDGER_FIXTURE,
    trackedList: ['DOC.md', 'README.md'],
    linkedDocs: ['DOC.md'],
  };
  const claim = {
    id: 'fx', doc: 'DOC.md', claim: '### Saving', rows: ['Widget saves'],
    verdict: 'BROKEN', qualifier: 'does not save yet', why: 'fixture',
  };
  const docBody = (tail) => '# Doc\n\n### Saving\n\nIt saves things. [t](README.md)\n\n' + tail + '\n';

  // Rule B fires when the limit is absent.
  let r = run({ ...base, claims: [claim], docs: new Map([['DOC.md', docBody('Nothing else.')]]) });
  ok('B fires on a missing qualifier', r.findings.length === 1 && r.blockers.length === 0,
    JSON.stringify(r.findings) + ' / ' + JSON.stringify(r.blockers));

  // Rule B passes when the limit is beside the claim.
  r = run({ ...base, claims: [claim], docs: new Map([['DOC.md', docBody('It does not save yet.')]]) });
  ok('B passes with the qualifier present', r.findings.length === 0, JSON.stringify(r.findings));

  // Rule B fires when the limit is real but far away.
  const far = docBody('x'.repeat(QUALIFIER_WINDOW + 400) + ' It does not save yet.');
  r = run({ ...base, claims: [claim], docs: new Map([['DOC.md', far]]) });
  ok('B fires on an out-of-window qualifier', r.findings.length === 1, JSON.stringify(r.findings));

  // Rule A exits 2 when the claim is gone.
  r = run({ ...base, claims: [{ ...claim, claim: '### Vanished' }], docs: new Map([['DOC.md', docBody('It does not save yet.')]]) });
  ok('A blocks on a vanished claim', r.blockers.length === 1, JSON.stringify(r.blockers));

  // Rule C fires when the document claims better than the ledger records.
  r = run({ ...base, claims: [{ ...claim, verdict: 'PROVEN', qualifier: undefined }], docs: new Map([['DOC.md', docBody('All good.')]]) });
  ok('C fires when a PROVEN declaration outruns the ledger', r.findings.length === 1, JSON.stringify(r.findings));

  // Rule C blocks when the row has vanished from the ledger.
  r = run({ ...base, claims: [{ ...claim, rows: ['No such row'] }], docs: new Map([['DOC.md', docBody('It does not save yet.')]]) });
  ok('C blocks on a vanished ledger row', r.blockers.length === 1, JSON.stringify(r.blockers));

  // Rule C notes, but does not fail, an improvement.
  r = run({ ...base, claims: [{ ...claim, rows: ['Widget works'] }], docs: new Map([['DOC.md', docBody('It does not save yet.')]]) });
  ok('C notes an improvement without failing', r.findings.length === 0 && r.notes.some((n) => n.includes('improved')),
    JSON.stringify(r.findings) + ' / ' + JSON.stringify(r.notes));

  // Rule D fires on a link that exists nowhere.
  r = run({
    ...base, claims: [claim],
    docs: new Map([['DOC.md', '### Saving\n\nIt does not save yet. [g](definitely-not-here-9f3a.md)\n']]),
  });
  ok('D fires on a missing link target', r.findings.some((f) => f.includes('does not exist')), JSON.stringify(r.findings));

  // Rule D blocks when it finds no links at all -- the vacuity guard.
  r = run({ ...base, claims: [claim], docs: new Map([['DOC.md', '### Saving\n\nIt does not save yet.\n']]) });
  ok('D blocks on zero link targets', r.blockers.some((b) => b.includes('zero relative link targets')), JSON.stringify(r.blockers));

  // The ledger being unreadable is a NOTE, not a pass and not a failure.
  r = run({ ...base, ledgerText: null, claims: [claim], docs: new Map([['DOC.md', docBody('It does not save yet.')]]) });
  ok('a missing ledger degrades to a note', r.findings.length === 0 && r.notes.some((n) => n.includes('not present')),
    JSON.stringify(r.notes));

  // A ledger that parses to nothing is a gate defect, not a clean.
  r = run({ ...base, ledgerText: '# nothing here\n', claims: [claim], docs: new Map([['DOC.md', docBody('It does not save yet.')]]) });
  ok('an unparseable ledger blocks', r.blockers.some((b) => b.includes('no capability table')), JSON.stringify(r.blockers));

  if (fails.length) {
    console.error('public-claims-gate: SELFTEST FAILED -- ' + fails.length + ' assertion(s):');
    for (const f of fails) console.error('  ' + f);
    console.error('The gate cannot demonstrate that it still sees its own cases. Exit 2.');
    process.exit(2);
  }
  console.log('public-claims-gate: selftest passed (' + asserted + ' assertions), including the wave-delta-table blindness case.');
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Main.
// ---------------------------------------------------------------------------

if (process.argv.includes('--selftest')) selftest();

const say = (s) => process.stdout.write('public-claims-gate: ' + s + '\n');

const docNames = [...new Set([...CLAIMS.map((c) => c.doc), ...SOURCE_PINS.map((p) => p.doc), ...LINKED_DOCS])];
const docs = new Map();
const unreadable = [];
for (const d of docNames) {
  const t = readIfExists(path.join(REPO, d));
  if (t === null) unreadable.push(d);
  else docs.set(d, t);
}

if (docs.size === 0) {
  say('EXIT 2 -- no public document could be read. Nothing was checked, so nothing is proven.');
  process.exit(2);
}
if (unreadable.length) {
  say('EXIT 2 -- could not read: ' + unreadable.join(', '));
  process.exit(2);
}
if (CLAIMS.length === 0 || SOURCE_PINS.length === 0) {
  say('EXIT 2 -- the ledger is empty. A scanner with nothing declared reports a clean it never measured.');
  process.exit(2);
}

let trackedList = null;
try {
  trackedList = tracked();
} catch (e) {
  say('EXIT 2 -- ' + e.message);
  process.exit(2);
}

const ledgerText = readIfExists(LEDGER);

let result;
try {
  result = run({ claims: CLAIMS, sourcePins: SOURCE_PINS, docs, ledgerText, trackedList, linkedDocs: LINKED_DOCS });
} catch (e) {
  say('EXIT 2 -- the gate itself threw: ' + (e && e.stack ? e.stack.split('\n')[0] : e));
  process.exit(2);
}

say(
  'subject: ' + result.docsRead + ' public document(s), ' + CLAIMS.length + ' mapped claim(s), '
  + SOURCE_PINS.length + ' source pin(s), ' + result.linkTargets + ' relative link target(s)'
  + (ledgerText === null ? ', launch ledger ABSENT' : ', launch ledger present'),
);

if (process.argv.includes('--report')) {
  for (const c of CLAIMS) {
    say('');
    say(c.id + '  [' + c.verdict + ']  ' + c.doc);
    say('  claim:     ' + c.claim);
    say('  rows:      ' + c.rows.join(' + '));
    if (c.qualifier) say('  qualifier: ' + c.qualifier);
    say('  why:       ' + c.why);
  }
  for (const p of SOURCE_PINS) {
    say('');
    say(p.id + '  [source pin]  ' + p.doc);
    say('  claim: ' + p.claim);
    say('  why:   ' + p.why);
  }
  say('');
}

for (const n of result.notes) say('note: ' + n);

if (result.blockers.length) {
  say('EXIT 2 -- the gate could not check ' + result.blockers.length + ' thing(s):');
  for (const b of result.blockers) say('  ' + b);
  process.exit(2);
}

if (result.checked === 0) {
  say('EXIT 2 -- zero claims were actually checked. That is a clean this gate did not measure.');
  process.exit(2);
}

if (result.findings.length) {
  say('EXIT 1 -- ' + result.findings.length + ' published claim(s) overstate what was measured:');
  for (const f of result.findings) say('  ' + f);
  say('');
  say('Fix the document, not this file. "Beta", "experimental" and "requires X" are all legitimate;');
  say('deleting the claim, or softening the gate, is not.');
  process.exit(1);
}

say('checked ' + result.checked + ' claim(s); every published capability claim carries the limit its row records.');
printCoverageNote('public-claims-gate', [
  'WHETHER A TRUE CLAIM IS COMPLETE. Only rows whose verdict rests on a measured defect or a\n'
    + 'missing precondition are mapped; a claim with no mapped row is not examined.',
  'THE WAVE DELTA TABLES. The ledger parser does not read them, so a verdict recorded only there\n'
    + 'is not re-derived.',
  'WHETHER THE QUALIFIER IS HONEST. It checks that a qualifier exists within QUALIFIER_WINDOW\n'
    + 'characters, not that it describes the actual limit.',
  'ANY DOCUMENT NOT IN THE DECLARED SET (README, CONTRIBUTING, SECURITY, CLA, CAPABILITY-SHEET).',
]);
process.exit(0);
