// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1680 — the production CSP's cleartext `connect-src`, and the
 * test that stood in for it.
 *
 * THE ROW HAS TWO HALVES AND ONLY ONE OF THEM IS A JUDGEMENT CALL.
 *
 * **The vacuous test is wrong either way.** `shell-security-controls.test.ts`
 * asserted `expect(prod).not.toContain('localhost')` and
 * `expect(prod).not.toContain('ws://')` against `policy(false)`, whose
 * `backendOrigins` argument defaults to `[]`. The product's own call is
 * `buildCspPolicy(isDev, readBackendOriginsFromPrefs())`, and that resolver
 * NEVER returns `[]` — it always contributes at least the loopback pair for
 * the backend port and the rolling-memory alias. So both assertions were true
 * of an input nobody constructs and FALSE of the policy that ships. A test
 * written against an argument the product never passes is not a weak test; it
 * is a test of something else.
 *
 * ref-absent: audit/V2_ELECTRON.md — named for PROVENANCE, never offered to a
 * reader. 66A extracted the acceptance to the tracked
 * `docs/adr/0003-csp-risk-acceptances.md` and repointed every citation. 66B
 * (FINISH.md P0-2360) closed the rest: this file no longer reads the corpus.
 * The document is read out of `window.ts`'s own citation and proven to resolve
 * AND to be publishable, and the case that graded the corpus's `HIGH-03`
 * section is re-aimed — the acceptance must name the finding it answers and the
 * fix it refuses, which is the half of that property that survives publication.
 *
 * **Whether the cleartext itself is wrong is the judgement**, and it is
 * adjudicated in `audit/V2_ELECTRON.md` under the anchor `p0-1680` with the
 * measurement attached. The short version, because a reader of this file
 * should not have to go and find it: loopback cleartext matches the Go
 * server's own adjudicated TLS posture (`go-server/internal/server/tls.go`,
 * P0-5), `upgrade-insecure-requests` was MEASURED to be a no-op for loopback
 * and an outage for Shared mode, and the live residual is cleartext to a
 * NON-loopback origin, which is a configuration question rather than a CSP one.
 *
 * WHAT THIS FILE GATES
 * --------------------
 *  1. The policy under test is the one the product builds — asserted by
 *     REFUSING a vacuous input rather than by hoping nobody passes one.
 *  2. The invariant that is actually true and actually load-bearing: every
 *     cleartext origin in `connect-src` is LOOPBACK. That fails the moment
 *     someone adds a plaintext non-loopback default, which is the thing the
 *     deleted assertions were reaching for and could not express.
 *  3. `upgrade-insecure-requests` stays out, with the reason on disk. A future
 *     reader who finds the audit's "at minimum, add upgrade-insecure-requests"
 *     recommendation and acts on it breaks Shared mode; this is what stops it
 *     being a silent regression.
 *  4. The acceptance exists, is anchored, and carries the measurement — the
 *     P0-269 shape, because an acceptance nobody can find is the defect P0-269
 *     was filed for.
 *
 * The electron mock below is the same shape as `shell-security-controls`'s,
 * for the same reason: `window.ts` cannot be imported without it.
 */

import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

vi.mock('electron', () => ({
  BrowserWindow: class {},
  ipcMain: { on: vi.fn(), handle: vi.fn(), removeAllListeners: vi.fn() },
  session: { defaultSession: { webRequest: { onHeadersReceived: vi.fn() } } },
  shell: { openExternal: vi.fn() },
  app: {
    isPackaged: false,
    getAppPath: () => '/app',
    getPath: () => '/tmp',
    whenReady: () => Promise.resolve(),
  },
  screen: {
    getPrimaryDisplay: () => ({ workAreaSize: { width: 1920, height: 1080 } }),
    getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }],
  },
  nativeTheme: { shouldUseDarkColors: false, on: vi.fn() },
}));

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('electron-store', () => {
  class MockStore {
    private m = new Map<string, unknown>();
    get(k: string, d?: unknown) {
      return this.m.has(k) ? this.m.get(k) : d;
    }
    set(k: string, v: unknown) {
      this.m.set(k, v);
    }
    delete(k: string) {
      this.m.delete(k);
    }
  }
  return { default: MockStore };
});

// No preference written: the state a fresh install is in, which is exactly the
// case the deleted assertions claimed produced no `localhost` and no `ws://`.
vi.mock('../ipc/preferences', () => ({
  readPreferenceSafe: () => null,
  readPreferenceOutcome: () => ({ status: 'absent' }),
}));

vi.mock('../context-menu', () => ({ attachContextMenu: vi.fn() }));

const DESKTOP_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
);
const ROOT = DESKTOP_ROOT;
const WINDOW_TS_PATH = path.join(ROOT, 'electron', 'main', 'window.ts');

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
 * The comment in `window.ts` that adjudicates the cleartext `connect-src`, and
 * the document it offers. Lazy, and called from inside each case -- the version
 * that read its input at module scope threw during COLLECTION when the input
 * was absent, and vitest then reported `no tests` for the whole file.
 */
function cleartextCspComment(): string {
  const src = fs.readFileSync(WINDOW_TS_PATH, 'utf8');
  const start = src.indexOf('  // AND THAT ALLOWLIST IS CLEARTEXT, DELIBERATELY.');
  expect(
    start,
    'window.ts no longer carries the comment that adjudicates the cleartext connect-src',
  ).toBeGreaterThan(-1);
  const end = src.indexOf('  return (', start);
  return src.slice(start, end > start ? end : undefined);
}

let acceptancesCache: CitedDoc | null = null;
function acceptances(): CitedDoc {
  if (acceptancesCache === null) {
    acceptancesCache = citedDocument(
      cleartextCspComment(),
      "window.ts's cleartext connect-src comment",
      'p0-1680',
    );
  }
  return acceptancesCache;
}

/**
 * The production policy, built the way `createMainWindow` builds it, and
 * REFUSING the vacuous input that caused this row.
 *
 * The refusal is the fix generalised: it is not enough for this file to pass
 * the real origins, because the next test written here would default to `[]`
 * again. An empty origin list can only come from a resolver that has stopped
 * resolving, so it is an error rather than an argument.
 */
async function productionPolicy(): Promise<{ policy: string; origins: string[] }> {
  const { buildCspPolicy, readBackendOriginsFromPrefs } = await import('../window');
  const origins = readBackendOriginsFromPrefs();
  expect(
    origins.length,
    'readBackendOriginsFromPrefs() returned nothing. Either the resolver is broken or this ' +
      'test is measuring a policy the product never builds — which is P0-1680 itself.',
  ).toBeGreaterThan(0);
  return { policy: buildCspPolicy(false, origins), origins };
}

/** Pull one directive's value out of a CSP string, throwing when it is absent. */
function directive(csp: string, name: string): string {
  const found = csp
    .split(';')
    .map((d) => d.trim())
    .find((d) => d === name || d.startsWith(name + ' '));
  if (found === undefined) {
    throw new Error(`CSP has no ${name} directive; it would fall back to default-src.\nCSP: ${csp}`);
  }
  return found.slice(name.length).trim();
}

/** Hosts a plaintext origin is allowed to name. */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

describe('P0-1680 — the policy under test is the policy the product builds', () => {
  it('the real resolver produces cleartext loopback origins, which the old test denied', async () => {
    // The premise, re-derived here rather than quoted from the row. The two
    // deleted assertions said a packaged build's policy contains neither
    // `localhost` nor `ws://`. Both of those strings are in it, on a machine
    // with no preferences written at all.
    const { policy, origins } = await productionPolicy();
    expect(origins.some((o) => o.startsWith('ws://'))).toBe(true);
    expect(policy).toContain('localhost');
    expect(policy).toContain('ws://');
  });

  it('names the backend port and the rolling-memory alias, both loopback spellings', async () => {
    // Why the resolver can never return `[]`: it unconditionally adds a
    // loopback pair for the backend port and one for the alias port, in both
    // spellings, because CSP treats `localhost` and `127.0.0.1` as different
    // origins. Eight origins before any preference exists.
    const { origins } = await productionPolicy();
    for (const host of ['localhost', '127.0.0.1']) {
      for (const scheme of ['http', 'ws']) {
        expect(
          origins.some((o) => o.startsWith(`${scheme}://${host}:`)),
          `${scheme}://${host} is missing from the resolver's output`,
        ).toBe(true);
      }
    }
  });
});

describe('P0-1680 — the invariant that is true, and load-bearing', () => {
  it('every cleartext origin in connect-src is LOOPBACK', async () => {
    // This is what the deleted assertions were reaching for. `no ws://` is
    // false of the product; `no cleartext to anywhere but this machine` is
    // true, is what the acceptance actually rests on, and goes red the moment
    // a plaintext non-loopback default appears.
    const { policy } = await productionPolicy();
    const offenders: string[] = [];
    for (const src of directive(policy, 'connect-src').split(/\s+/)) {
      if (!/^(http|ws):\/\//.test(src)) continue;
      let host: string;
      try {
        host = new URL(src).hostname;
      } catch {
        offenders.push(`${src} (unparseable)`);
        continue;
      }
      if (!LOOPBACK.has(host)) offenders.push(src);
    }
    expect(
      offenders,
      'the production CSP permits cleartext to a host that is not this machine',
    ).toEqual([]);
  });

  it('the cleartext stays in connect-src and spreads to nothing else', async () => {
    // A backend origin that could also serve scripts, styles or images is an
    // entirely different trust decision, and it is the one the residual-risk
    // paragraph of the acceptance depends on not having been made.
    const { policy } = await productionPolicy();
    for (const d of ['script-src', 'style-src', 'img-src', 'default-src', 'font-src']) {
      expect(directive(policy, d), `${d} must carry no http/ws origin`).not.toMatch(
        /\b(http|ws):\/\//,
      );
    }
  });

  it('the dev server is not reachable from a packaged build', async () => {
    // The honest form of the assertion the `not.toContain('localhost')` line
    // was trying to make. What must be absent is the DEV SERVER PORT, not the
    // word localhost.
    const { DEV_SERVER_PORT } = await import('../constants');
    const { policy } = await productionPolicy();
    expect(policy).not.toContain(`:${DEV_SERVER_PORT}`);
    expect(directive(policy, 'script-src')).not.toContain("'unsafe-eval'");
  });
});

describe('P0-1680 — upgrade-insecure-requests is REFUSED, with the reason on disk', () => {
  it('is not in the production policy', async () => {
    const { policy } = await productionPolicy();
    expect(policy).not.toContain('upgrade-insecure-requests');
  });

  it('and the acceptance records the measurement that refused it', () => {
    // `audit/V2_ELECTRON.md` HIGH-03 says "At minimum, add
    // upgrade-insecure-requests". Measured in real Chromium, that directive is
    // a no-op for http://127.0.0.1 and http://localhost (both are already
    // potentially-trustworthy, so they are not upgraded) and it BREAKS a
    // LAN-configured backend, which it rewrites to https:// and the same
    // connect-src then blocks. Adding it would trade zero security for a mode
    // the product supports. The numbers have to be in the document or the
    // refusal is an opinion.
    const section = anchoredSection(acceptances(), 'p0-1680');

    expect(section).toMatch(/upgrade-insecure-requests/);
    expect(section, 'the measurement is not recorded').toMatch(/potentially[- ]trustworthy/i);
    expect(section, 'the LAN outage is not recorded').toMatch(/Shared|LAN/);
    expect(section, 'the probe that reproduces it is not named').toMatch(/csp-uir-probe\.mjs/);
    expect(section, 'the Go server posture it agrees with is not cited').toMatch(
      /internal\/server\/tls\.go|P0-5/,
    );
    // BOTH decisions, separately, and each by name.
    //
    // This assertion used to be `toMatch(/Decision:/)`. The section
    // adjudicates two questions that are not the same question -- whether
    // the loopback cleartext stands, and whether the audit's fallback fix
    // is adopted -- and the loose form was satisfied by a section that had
    // silently dropped one of them. MEASURED: a planted edit deleting the
    // `upgrade-insecure-requests` decision passed every case in this file.
    // Same shape as P0-269's "adjudicates both directives separately".
    expect(
      section,
      'the acceptance no longer REFUSES upgrade-insecure-requests by name',
    ).toMatch(/\*\*Decision: `upgrade-insecure-requests` is REFUSED\*\*/);
    expect(
      section,
      'the acceptance no longer states that the loopback cleartext STANDS',
    ).toMatch(/\*\*Decision: the loopback cleartext STANDS\*\*/);
    expect(section, 'the residual is not named').toMatch(/residual|Residual/);
    expect(section, 'an acceptance with no expiry condition is permanent').toMatch(
      /What would invalidate it/i,
    );
    expect(section).toMatch(/[Ss]elf-assessed/);
  });

  it('the probe the acceptance tells you to re-run is ON DISK', () => {
    // P0-269 in one line, applied to this lane's own work: a cited artefact is
    // one that exists. The acceptance's expiry condition is "re-run
    // scripts/csp-uir-probe.mjs when Chromium's upgrade rules change" -- an
    // instruction that is worthless if the script has been deleted, and
    // nothing else would notice, because the audit corpus is untracked.
    const probe = path.join(ROOT, 'scripts', 'csp-uir-probe.mjs');
    expect(
      fs.existsSync(probe),
      'audit/V2_ELECTRON.md names scripts/csp-uir-probe.mjs as the way to re-check the ' +
        'upgrade-insecure-requests decision, and the file is not there.',
    ).toBe(true);
    const src = fs.readFileSync(probe, 'utf8');
    // It must still measure both arms. A probe that lost its --with-uir branch
    // cannot reproduce the comparison the decision rests on.
    expect(src, 'the probe no longer takes --with-uir').toContain('--with-uir');
    expect(src, 'the probe no longer addresses a non-loopback host').toMatch(/lanAddress|internal/);
  });

  it('the acceptance names the finding it answers, and the fix it refuses', () => {
    // RE-AIMED, FINISH.md P0-2360. This used to read the `### HIGH-03` section
    // out of the audit corpus and require it to back-reference this
    // adjudication. That corpus is KEEP-PRIVATE manifest entry 3 (P0-279) and
    // is in no clone, so the assertion could only run on one machine — and
    // running it is what made a published test a reader of unpublishable
    // material.
    //
    // The property worth keeping travels the other way and survives
    // publication: a finding is cited BY ITS IDENTIFIER, never by a path, and
    // the acceptance has to say which finding it answers and that the fix that
    // finding recommended was measured and refused. An acceptance that refuses
    // a recommendation without naming it is P0-269's "cited acceptance that
    // does not exist" with the arrow reversed.
    //
    // WHAT IS NO LONGER GATED: that the corpus's own HIGH-03 section carries a
    // pointer back here. That is P0-279's to dispose of with the corpus.
    const section = anchoredSection(acceptances(), 'p0-1680');
    expect(
      section,
      'the acceptance no longer names the finding whose recommended fix it refuses',
    ).toMatch(/\bHIGH-03\b/);
    expect(
      section,
      'the acceptance no longer names the fix that was measured and refused',
    ).toMatch(/upgrade-insecure-requests/);
  });
});
