// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-269 — a cited risk acceptance is one that exists.
 *
 * ref-absent: audit/V2_ELECTRON.md — named for PROVENANCE and in one positive
 * control, never offered to a reader. 66A repointed every citation of that path
 * at `docs/adr/0003-csp-risk-acceptances.md`, which carries the acceptance in
 * tracked form. 66B (FINISH.md P0-2360) then closed the half 66A left open:
 * this file no longer READS the corpus at all. It does not name the acceptance
 * document either — it reads the path out of `window.ts`'s own citation and
 * requires every document that citation offers to resolve AND to be
 * publishable, so a citation into `audit/` fails here on the machine where the
 * file exists, not only on the clone where it does not. The one assertion that
 * graded the corpus's own PASSED-CHECKS table is re-aimed at the published
 * acceptance; what the corpus's table says is P0-279's to dispose of.
 *
 * WHAT WAS WRONG
 * --------------
 * `audit/V2_ELECTRON.md` recorded `Prod CSP has no 'unsafe-inline' /
 * 'unsafe-eval' | PASS` while the production policy carried `'unsafe-inline'`
 * on BOTH `script-src` and `style-src`. Wave 47 split that row. **The worse
 * half was the justification**: `buildCspPolicy`'s comment called the allowance
 * "a known risk acceptance (ELEC-CSP01, ELEC-MED03)", and
 *
 *   - `ELEC-CSP01` appeared NOWHERE in the repository, and
 *   - `ELEC-MED03` is `V2_TRIAGE.md:208` — window state restore lacking display
 *     bounds validation, an unrelated finding.
 *
 * A control counted as satisfied by the presence of a citation is P3-358's
 * defect in an audit document.
 *
 * WHAT THIS FILE GATES, AND WHY IT IS NOT A GREP FOR TWO STRINGS
 * --------------------------------------------------------------
 * Deleting the two identifiers would pass a gate that looks for them and would
 * fix nothing: the next comment can invent `ELEC-CSP02`. So the rule asserted
 * here is the general one — **every identifier-shaped citation in the CSP
 * comment must RESOLVE somewhere in the repository** — and it carries its own
 * positive control, which runs the original two through the same resolver and
 * requires it to reject one of them. A gate that passes on the defect it was
 * written for is decoration.
 *
 * It also asserts the acceptance ADJUDICATES rather than asserts: the two
 * directives are different findings with different costs and different exits,
 * and a document that says "'unsafe-inline' is accepted" without separating
 * them has re-collapsed the row Wave 47 split.
 *
 * The policy itself is CALLED, not read, for the reason 47E gave: the claim
 * under test is about what the function returns.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// electron/main/__tests__ -> rigrun-desktop
const DESKTOP_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
);
const ROOT = DESKTOP_ROOT;
const WINDOW_TS = path.join(ROOT, 'electron', 'main', 'window.ts');

const windowSrc = fs.readFileSync(WINDOW_TS, 'utf8');

// ---------------------------------------------------------------------------
// THE DOCUMENT IS DERIVED FROM THE CITATION -- FINISH.md P0-2360.
//
// This file used to name `audit/V2_ELECTRON.md` and read it. That path is entry
// 3 of check-private-material.mjs's KEEP-PRIVATE manifest, held there by
// P0-279, and `rigrun-desktop/.gitignore:98` keeps it out of every clone. So
// two of this repository's own gates contradicted each other and NO COMMIT
// COULD SATISFY BOTH: release.yml:264 runs check-fresh-clone --tier=full as a
// hard step that `desktop: needs:`, that gate runs the desktop unit suite in a
// materialised tree, and this file failed there -- while the other gate exists
// to guarantee the file it wanted is never in that tree.
//
// Neither obvious move was available. Publishing the corpus is P0-279, an owner
// decision. Deleting these cases throws away measurements the production CSP
// string depends on.
//
// THE THIRD OPTION: the acceptances were never audit findings. P0-249, P0-269
// and P0-1680 are first-party adjudications this project wrote later, into the
// audit document only because that is where the finding they answer sat. Wave
// 66A moved them to a tracked document beside the control
// (docs/adr/0003-csp-risk-acceptances.md); the audit's own 176 findings did not
// move with them and stay unpublished.
//
// AND THIS FILE STILL DOES NOT NAME IT. Hard-coding the new path would fix
// today's collision and leave the mechanism intact: the next citation to move
// breaks these cases again, and the next one to point at private material
// passes them on a maintainer's desk. So the document is READ OUT OF THE
// CITATION, and every document the citation offers must satisfy both halves of
// what makes a citation worth anything to a reader:
//
//   1. it is PUBLISHABLE -- the path falls under no entry of
//      check-private-material.mjs's KEEP-PRIVATE manifest;
//   2. it RESOLVES -- the path is really in this repository.
//
// (1) IS ASKED FIRST AND IT IS A PATH TEST, NOT A DISK TEST, which is what
// closes the collision for good. A citation into `audit/` is rejected in every
// tree by the same rule and for the same stated reason -- on the maintainer's
// machine where that file exists, and in the clone where it does not -- so
// there is no tree in which this passes and another in which it fails. A gate
// whose verdict depends on whose disk it runs on is the class this wave has
// spent itself removing, and the first cut of this rule asked
// `git check-ignore`, which reintroduced it twice over: the answer differed
// between trees, and importing `node:child_process` put three documentation
// tests into the serialised `system` lane that exists for things which bind
// ports (P0-141, caught by vitest-lanes.test.ts).
//
// Reading the manifest rather than keeping a second copy of it is the whole
// point: it is the same list that gate enforces, so an entry added there
// tightens this rule on the same commit, and a manifest that stops parsing
// fails the control below rather than silently exempting everything.
// ---------------------------------------------------------------------------

/**
 * Paths with a directory in them, so the ledger's own `FINISH.md P0-269` -- a
 * ROW reference, not a document offer -- is not mistaken for one. A bare
 * filename at the repository root is how this project writes ledger rows and
 * only how it writes them.
 */
const CITED_MD_PATH = /(?:^|[\s`(\[])([A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)+\.md)/g;

/**
 * Every markdown document a comment OFFERS, which is not every one it names.
 *
 * `ref-absent:` is this repository's existing marker (check-dangling-refs.mjs)
 * for a path written down deliberately and not offered -- provenance, or the
 * subject of a finding. Scoped to the occurrence's OWN line, never a paragraph:
 * the identifier rule in p0-269 was defeated exactly once by a wide exemption,
 * where a correcting paragraph exempted a live citation eight lines away.
 */
function offeredDocuments(comment: string): string[] {
  const out: string[] = [];
  for (const line of comment.split(/\r?\n/)) {
    if (line.includes('ref-absent:')) continue;
    for (const m of line.matchAll(CITED_MD_PATH)) out.push(m[1]);
  }
  return [...new Set(out)];
}

const PRIVATE_MATERIAL_GATE = path.join(
  DESKTOP_ROOT,
  '..',
  '.github',
  'scripts',
  'check-private-material.mjs',
);

/**
 * The repository's KEEP-PRIVATE manifest, read from the gate that owns it.
 *
 * Parsed rather than copied. A copy goes stale on the commit that adds the
 * eighth entry, and nothing would say so.
 */
function keepPrivatePaths(): string[] {
  const src = fs.readFileSync(PRIVATE_MATERIAL_GATE, 'utf8');
  const start = src.indexOf('const MANIFEST = [');
  expect(
    start,
    `COULD NOT CHECK (exit-2 class, not a code defect): no MANIFEST array in ` +
      `${PRIVATE_MATERIAL_GATE}. The gate that owns the KEEP-PRIVATE list changed shape, ` +
      'so this rule has gone blind and says so rather than exempting everything.',
  ).toBeGreaterThan(-1);
  const end = src.indexOf('\n];', start);
  const block = src.slice(start, end > start ? end : undefined);
  const out = [...block.matchAll(/path:\s*'([^']+)'/g)].map((m) => m[1]);
  expect(
    out.length,
    'the KEEP-PRIVATE manifest parsed to zero entries -- a rule that forbids nothing is ' +
      'not a rule',
  ).toBeGreaterThan(0);
  return out;
}

/** Does repository-relative `rel` sit on, or under, a KEEP-PRIVATE entry? */
function fallsUnderKeepPrivate(rel: string, manifest: string[]): string | null {
  const norm = rel.replace(/\\/g, '/').replace(/^\.\//, '');
  for (const entry of manifest) {
    if (norm === entry || norm.startsWith(`${entry}/`)) return entry;
  }
  return null;
}

interface CitedDoc {
  rel: string;
  abs: string;
  text: string;
}

/**
 * The document `comment` offers that carries `anchor`, after proving that every
 * document it offers resolves and is publishable.
 *
 * `where` names the citation site, so a failure says which comment to fix
 * rather than which test to delete.
 */
function citedDocument(comment: string, where: string, anchor: string): CitedDoc {
  const offered = offeredDocuments(comment);
  expect(
    offered,
    `${where} offers no document. The reasoning behind a security control a reader is ` +
      'about to change has to be somewhere a reader can reach.',
  ).not.toEqual([]);

  const manifest = keepPrivatePaths();
  const docs: CitedDoc[] = [];
  for (const rel of offered) {
    // A citation inside rigrun-desktop/ can mean either spelling, so BOTH are
    // tested against the manifest and either hit rejects it. Resolving only one
    // is FINISH.md P3-2369's defect -- a gate that reached a defensible verdict
    // by a route that would have said the same about a file one directory over.
    const asRepoRel = [`rigrun-desktop/${rel}`, rel];
    for (const candidate of asRepoRel) {
      const entry = fallsUnderKeepPrivate(candidate, manifest);
      expect(
        entry,
        `${where} offers \`${rel}\`, which falls under KEEP-PRIVATE manifest entry ` +
          `\`${String(entry)}\` in check-private-material.mjs -- material this repository ` +
          'has decided must never be published. It is therefore in no clone and no reader ' +
          'outside this machine can obtain it. That is the FINISH.md P0-2360 collision: a ' +
          'tracked, published file pointing at unpublishable material, which is also what ' +
          'made this test unrunnable on the fresh-clone gate release.yml:264 blocks every ' +
          'installer on. Offer a published document, or mark the path `ref-absent:` if it ' +
          'is named for provenance rather than offered.',
      ).toBeNull();
    }

    // Desktop-relative first, which is how a reader of a file inside
    // rigrun-desktop/ resolves it.
    const candidates = [path.join(DESKTOP_ROOT, rel), path.join(DESKTOP_ROOT, '..', rel)];
    const abs = candidates.find((c) => fs.existsSync(c));
    expect(
      abs,
      `COULD NOT CHECK (exit-2 class, not a code defect): ${where} offers \`${rel}\` and no ` +
        `such file is in this repository. Looked in: ${candidates.join(', ')}. Nothing was ` +
        'verified. If the citation is right the document is missing; if the document is ' +
        'right the citation is stale.',
    ).toBeDefined();
    docs.push({ rel, abs: abs as string, text: fs.readFileSync(abs as string, 'utf8') });
  }

  const needle = `<a id="${anchor}"></a>`;
  const hit = docs.find((d) => d.text.includes(needle));
  expect(
    hit,
    `${where} names the anchor \`${anchor}\` and none of the documents it offers ` +
      `(${docs.map((d) => d.rel).join(', ')}) contains ${needle}. A link to a section that ` +
      'is not there is the P0-269 defect one indirection later.',
  ).toBeDefined();
  return hit as CitedDoc;
}

/** The `<a id="...">` section of `doc`, up to the next anchor or the end. */
function anchoredSection(doc: CitedDoc, anchor: string): string {
  const needle = `<a id="${anchor}"></a>`;
  const start = doc.text.indexOf(needle);
  expect(start, `${doc.rel} has no ${needle}`).toBeGreaterThan(-1);
  const end = doc.text.indexOf('<a id=', start + needle.length);
  return doc.text.slice(start, end > start ? end : undefined);
}

/**
 * The acceptance document, as the production CSP comment offers it.
 *
 * Lazy, and called from inside each case. The version of this file that read
 * its input at module scope threw during COLLECTION when the input was absent,
 * and vitest then reported `no tests` for the whole file -- so it contributed a
 * failed FILE and ZERO failed tests, which is why a count of failing tests
 * understated FINISH.md P0-2360.
 */
let acceptancesCache: CitedDoc | null = null;
function acceptances(): CitedDoc {
  if (acceptancesCache === null) {
    acceptancesCache = citedDocument(
      productionCspComment(),
      "window.ts's production CSP comment",
      'p0-269',
    );
  }
  return acceptancesCache;
}

/** The comment block immediately above the production policy's return. */
function productionCspComment(): string {
  const start = windowSrc.indexOf('  // Production CSP.');
  expect(start, 'the production CSP comment is gone — nothing was checked').toBeGreaterThan(-1);
  const end = windowSrc.indexOf('  return (', start);
  expect(end, 'could not find the end of the production CSP comment').toBeGreaterThan(start);
  return windowSrc.slice(start, end);
}

/**
 * Does an audit identifier resolve to anything in the repository?
 *
 * Searched across every audit document plus the Electron main source, which is
 * everywhere this project's `ELEC-*` / `HIGH-*` / `MED-*` identifiers are
 * defined. An identifier that only appears at its own citation site resolves to
 * nothing, which is exactly the defect.
 */
function definesIdentifier(haystacks: string[], id: string): boolean {
  // A definition is a table row that NAMES the identifier and says something
  // about it — not the citation itself. Every identifier this project defines
  // is written into a `|`-delimited triage row.
  const rowDef = new RegExp(`\\|\\s*${id}\\s*\\|`);
  return haystacks.some((h) => rowDef.test(h));
}

/**
 * THE HAYSTACK IS THE PUBLISHED TREE, AND THAT IS THE POINT — FINISH.md P0-2360.
 *
 * This used to read every `.md` in `audit/`. That directory is in no clone, so
 * the resolver answered a different question on the maintainer's machine than
 * it answered anywhere else — and the question worth asking is the one a READER
 * of this repository can answer: following this citation, do I arrive at
 * anything? The corpus is unpublishable pending P0-279, so an identifier
 * defined only there resolves to nothing for every reader, which is P0-269's
 * own complaint arriving one indirection later.
 *
 * Consequence, stated rather than left to be discovered: `ELEC-MED03` — a real
 * row in `V2_TRIAGE.md` — no longer resolves here. The production CSP comment
 * may name it only under the disclaimer that it is NOT the acceptance, which is
 * what it does today and what the per-line exemption below exists for.
 */
function publishedHaystacks(): string[] {
  const out = [acceptances().text];
  const adrDir = path.join(ROOT, 'docs', 'adr');
  if (fs.existsSync(adrDir)) {
    for (const f of fs.readdirSync(adrDir)) {
      if (f.endsWith('.md')) out.push(fs.readFileSync(path.join(adrDir, f), 'utf8'));
    }
  }
  return out;
}

function resolvesInRepo(id: string): boolean {
  return definesIdentifier(publishedHaystacks(), id);
}

describe('the CSP allowance cites something that exists (P0-269)', () => {
  it('names no identifier that resolves to nothing', () => {
    const comment = productionCspComment();
    // Identifier shape as this project writes them: ELEC-CSP01, ELEC-MED03,
    // HIGH-01, MED-04, LOW-02.
    // PER OCCURRENCE, not per identifier, and scoped to the LINE.
    //
    // The first version of this check exempted an identifier if the disclaimer
    // appeared anywhere within 400 characters of it. That version PASSED when a
    // fresh live citation of `ELEC-CSP01` was inserted eight lines above the
    // paragraph explaining that ELEC-CSP01 does not exist — the paragraph
    // exempted the citation. A gate that a correction can be used to defeat is
    // worse than none, so the exemption is now anchored to the occurrence's own
    // line (or the one above it, for prose that wraps).
    const DISCLAIMER = /(previously cited|appears nowhere|resolves to nothing)/;
    const lines = comment.split(/\r?\n/);
    const citedAsAuthority: string[] = [];
    lines.forEach((line, i) => {
      for (const m of line.matchAll(/\b([A-Z]{3,6}-[A-Z]{0,4}\d{2,3})\b/g)) {
        const id = m[1];
        if (resolvesInRepo(id)) continue;
        const context = (lines[i - 1] ?? '') + '\n' + line;
        if (DISCLAIMER.test(context)) continue;
        citedAsAuthority.push(`line ${i + 1}: ${id}`);
      }
    });
    expect(
      citedAsAuthority,
      'the CSP comment cites a risk-acceptance identifier that is defined nowhere',
    ).toEqual([]);
  });

  it('THE POSITIVE CONTROL: the resolver rejects the identifier that started this', () => {
    // If this ever passes for ELEC-CSP01, the resolver has been loosened into
    // something that would have certified the original comment.
    expect(resolvesInRepo('ELEC-CSP01')).toBe(false);

    // AND IT MUST STILL BE ABLE TO SAY YES, or it rejects everything and proves
    // nothing. This half used to be `resolvesInRepo('ELEC-MED03')` — a real row
    // in `V2_TRIAGE.md`, which is KEEP-PRIVATE material present in no clone, so
    // the control could only pass on one machine (FINISH.md P0-2360). Asked of
    // fixtures instead, which makes it a STRONGER control rather than a weaker
    // one: what actually caught the original defect was the DISCRIMINATION
    // between a row that defines an identifier and a sentence that merely
    // mentions it, and only a fixture can put both in front of the resolver in
    // the same run.
    const definition = '| 3 | ELEC-MED03 | MED | 4.5 | Window state restore lacks bounds |';
    const mention = 'ELEC-MED03 is V2_TRIAGE.md:208, an unrelated finding.';
    expect(
      definesIdentifier([definition], 'ELEC-MED03'),
      'the resolver cannot recognise a definition, so its "no" above means nothing',
    ).toBe(true);
    expect(
      definesIdentifier([mention], 'ELEC-MED03'),
      'the resolver counts a passing mention as a definition — which is exactly what ' +
        'certifying "a known risk acceptance (ELEC-CSP01, ELEC-MED03)" would have taken',
    ).toBe(false);
  });

  it('THE POSITIVE CONTROL: a citation into the private corpus cannot pass, on any machine', () => {
    // The rule added for FINISH.md P0-2360 is new, and a rule nobody has seen
    // fire is a rule that proves nothing. Run against the citation this file
    // CARRIED until this wave.
    //
    // It must be rejected in BOTH trees and the reasons differ, which is the
    // whole point: on a clone the corpus is simply not there, and on the
    // maintainer's machine it IS there and git ignores it.
    // A gate that only fires in one of the two is a gate whose verdict depends
    // on whose disk it runs on — which is what made P0-2360 invisible for
    // months.
    const fixture =
      '  // the risk acceptance for it is `audit/V2_ELECTRON.md`, anchor p0-269.';
    let message = '';
    try {
      citedDocument(fixture, 'a fixture citation', 'p0-269');
    } catch (err) {
      message = String((err as Error).message ?? err);
    }
    expect(
      message,
      'a citation into the KEEP-PRIVATE audit corpus was ACCEPTED — the rule that closes ' +
        'the P0-2360 collision is not firing, and this file is a build input for material ' +
        'that must never be in a clone',
    ).toMatch(/KEEP-PRIVATE manifest entry/);
    // The reason has to be the manifest, not the absence. The first cut of this
    // control accepted either, and on a clone it took the "no such file"
    // branch — so it was passing for a reason that would evaporate the moment
    // somebody put the corpus on the disk, which is precisely the machine that
    // needs the rule most. Measured: it failed in the materialised tree of the
    // `--tier=full` run and passed here, in a control written to prove that no
    // such gap exists.
    expect(message).toContain('rigrun-desktop/audit');
  });

  it('THE POSITIVE CONTROL: a ledger row reference is not mistaken for a document offer', () => {
    // `FINISH.md P0-269` is how this repository writes a ROW citation, it
    // appears in the comment under test, and FINISH.md is itself KEEP-PRIVATE
    // (manifest entry 5). If the path rule counted it, every comment in this
    // repository would fail — so the rule would have been loosened until it
    // stopped meaning anything, which is how a gate dies.
    expect(offeredDocuments('  // FINISH.md P0-269. The acceptance is elsewhere.')).toEqual([]);
    expect(offeredDocuments('  // see WAVES.md for the doctrine')).toEqual([]);
    // And it must still see a real offer, backticked or not — the panel in
    // content-panel-file.tsx writes its citation without backticks.
    expect(offeredDocuments('  // in `docs/adr/0003-csp-risk-acceptances.md`, anchor p0-269')).toEqual(
      ['docs/adr/0003-csp-risk-acceptances.md'],
    );
    expect(offeredDocuments('            docs/adr/0003-csp-risk-acceptances.md (anchor p0-249),')).toEqual(
      ['docs/adr/0003-csp-risk-acceptances.md'],
    );
    // ...and must honour the repository's own "named, not offered" marker.
    expect(
      offeredDocuments('  // ref-absent: audit/V2_ELECTRON.md -- provenance, not an offer'),
    ).toEqual([]);
  });

  it('points at a reference that is in the repository, publishable, and anchored', () => {
    // No document is named HERE any more. `citedDocument()` reads the paths out
    // of the comment and proves each resolves AND that git does not ignore it —
    // so a citation into the KEEP-PRIVATE audit corpus fails on the machine
    // where that file exists, and not only in the clone where it does not.
    const doc = acceptances();
    expect(productionCspComment(), 'the comment no longer names the anchor').toContain('p0-269');
    expect(doc.text, `the acceptance anchor is missing from ${doc.rel}`).toContain(
      '<a id="p0-269"></a>',
    );
  });
});

describe('the acceptance adjudicates both directives separately (P0-269)', () => {
  // Computed per case rather than once at describe scope. The old version ran
  // at COLLECTION time, so when its input was absent vitest reported `no tests`
  // for this file and the failure arrived as a missing suite rather than as a
  // failing assertion (FINISH.md P0-2360).
  const section = () => anchoredSection(acceptances(), 'p0-269');

  it('reaches a stated decision for script-src AND for style-src', () => {
    // Wave 47 split one row into two because the two directives have different
    // costs and different exits. A single blanket "'unsafe-inline' is accepted"
    // re-merges them, and the style half — which is closeable with no
    // build-system work — disappears back into the script half's excuse.
    const s = section();
    expect(s).toMatch(/Decision: the `script-src 'unsafe-inline'` allowance STANDS\./);
    expect(s).toMatch(/Decision: the `style-src 'unsafe-inline'` allowance STANDS FOR NOW/);
    expect(s).toMatch(/CLOSEABLE/);
  });

  it('carries the measurement rather than an assertion', () => {
    // The row's whole complaint was a claim with no evidence behind it. The
    // replacement has to show its working: the three runs, the counts, and the
    // one fact that makes the style half closeable (CSSOM writes are not
    // governed by CSP, so the 2,357 runtime style props are not the obstacle).
    const s = section();
    expect(s).toMatch(/\bCSSOM\b/);
    expect(s).toMatch(/2,357/);
    expect(s).toMatch(/43/);
    expect(s).toMatch(/unsafe-hashes/);
    // And it says what would invalidate it, which is the half of a risk
    // acceptance that makes it reviewable rather than permanent.
    expect(s).toMatch(/What would invalidate it/i);
    expect(s).toMatch(/[Ss]elf-assessed/);
  });

  it('the acceptance quotes the PASS it corrects and states the FAIL', () => {
    // RE-AIMED, FINISH.md P0-2360. This used to read two rows out of the audit
    // corpus's own PASSED-CHECKS table and require each to say FAIL. That is an
    // assertion about a KEEP-PRIVATE document (manifest entry 3, held by
    // P0-279): it could only ever run on one machine, and running it is what
    // made this file a build input for material that must never be in a clone.
    //
    // The claim it protected — that the corrected verdict is recorded where a
    // reader of the control will find it — is asked of the PUBLISHED acceptance
    // instead, and that is not weaker: the corpus's table is a document nobody
    // outside this machine can read, and this one ships.
    //
    // The other half of the original row is not documentation at all, and is
    // asserted below by CALLING buildCspPolicy: the policy really does carry
    // 'unsafe-inline' on both directives and no 'unsafe-eval'.
    //
    // WHAT IS NO LONGER GATED, stated rather than left to be discovered: that
    // the private corpus's own table was back-annotated. That belongs to
    // P0-279's disposition of the corpus, not to a suite a stranger runs.
    const doc = acceptances();
    expect(
      doc.text,
      `${doc.rel} no longer quotes the collapsed PASS it replaced, so a reader cannot tell ` +
        'what was corrected',
    ).toContain("Prod CSP has no 'unsafe-inline'");
    expect(doc.text, 'the acceptance no longer records that unsafe-inline is a FAIL').toMatch(
      /FAIL\s+for\s+`unsafe-inline`/,
    );
    // The collapsed claim must not come back as a live verdict.
    expect(doc.text).not.toMatch(/\| Prod CSP has no `unsafe-inline` \|\s*PASS/);
  });
});

describe('the policy the acceptance is about is the policy that ships (P0-269)', () => {
  it('the production policy really does carry unsafe-inline on both, and no unsafe-eval', async () => {
    // CALLED, not read. 47E found the original defect precisely by calling
    // this rather than reading the table, and an acceptance written against a
    // policy nobody evaluated would be the same mistake with better prose.
    const { buildCspPolicy } = await import('../window');
    const prod = buildCspPolicy(false, []);

    expect(prod).toContain("script-src 'self' app: 'unsafe-inline'");
    expect(prod).toContain("style-src 'self' app: 'unsafe-inline'");
    // The half that genuinely is a PASS, and the reason the row had to be split
    // rather than simply flipped.
    expect(prod).not.toContain("'unsafe-eval'");
    // Named in the acceptance's residual-risk paragraph as what bounds the
    // damage. If any of these is relaxed, the acceptance is no longer about
    // this policy.
    expect(prod).toContain("object-src 'none'");
    expect(prod).toContain("frame-src 'none'");
  });
});
