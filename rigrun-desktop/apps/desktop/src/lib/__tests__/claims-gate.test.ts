// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * P0-49 — the accreditation gate's own tests.
 *
 * WHY THESE EXIST. The gate's job is to fail on a defect that has, as of this
 * wave, been removed from every file in the repository. So `npm run check`
 * passing proves nothing about whether the gate still works: a scanner that
 * silently matched NOTHING would look identical to a clean tree, which is the
 * exact failure the P0-48 pinning lint's CRLF bug turned out to be (its
 * exemption regex matched no real file for its whole life while every inline
 * fixture passed). These drive the detector with fixtures so the demonstration
 * that it catches the defect lives in the suite instead of in a transcript.
 *
 * They also pin the two false positives a previous sweep correctly declined to
 * flag: the `Not "IL5-compliant"` comment explaining why a claim was removed,
 * and the hallucination-check fixtures about who invented the telephone.
 */

import { describe, expect, it } from 'vitest';

import {
  blankComments,
  findClaims,
  findUnreproducibleLiveClaims,
  jsonStringValues,
  tableCells,
  EXPECTED_EXEMPTIONS,
  LOCALE_EXEMPT_KEYS,
  scanRepo,
  scannedFiles,
} from '../../../../../scripts/claims-gate.mjs';

describe('P0-49 the gate catches the claim class', () => {
  it('flags "IL5-compliant"', () => {
    const found = findClaims('src/fake/login.tsx', `
      export const Tagline = () => <p>RigRun is IL5-compliant.</p>;
    `);
    expect(found).toHaveLength(1);
    expect(found[0].rule).toContain('IL5');
    expect(found[0].exemptReason).toBeNull();
  });

  it('flags "FIPS 140-2 validated"', () => {
    const found = findClaims('src/fake/dash.tsx', `
      const s = 'Data at rest uses FIPS 140-2 validated modules.';
    `);
    expect(found).toHaveLength(1);
    expect(found[0].rule).toBe('FIPS 140-2 + validated');
  });

  it('flags an authority named with no claim word at all', () => {
    // The exact P0-49 string. It contains no word from the claim list -- a
    // proximity-only rule sails straight past it while it still asserts that
    // RigRun HAS IL5 deployments.
    const found = findClaims('src/fake/privacy.tsx', `
      const c = 'In IL5 deployments, telemetry is disabled by default.';
    `);
    expect(found).toHaveLength(1);
    expect(found[0].rule).toBe('names IL5');
  });

  it('flags a bare "Compliant" badge', () => {
    const found = findClaims('src/fake/badge.tsx', `
      export const Badge = () => <span className="pill">Compliant</span>;
    `);
    expect(found).toHaveLength(1);
    expect(found[0].rule).toBe('bare-claim');
  });

  it('reports the real line and the real text', () => {
    // A report that points at the wrong line is a report nobody checks twice.
    const found = findClaims('src/fake/multi.tsx', [
      'const a = 1;',
      'const b = 2;',
      "const c = 'RigRun is FedRAMP authorized.';",
    ].join('\n'));
    expect(found).toHaveLength(1);
    expect(found[0].line).toBe(3);
    expect(found[0].text).toBe("const c = 'RigRun is FedRAMP authorized.';");
  });
});

describe('P0-49 the gate does not cry wolf', () => {
  it('does not flag the comment that explains why a claim was removed', () => {
    // settings-dialog.tsx carries this note. A scanner matching raw text would
    // report the correction as the offence.
    const found = findClaims('src/fake/settings.tsx', `
      {/* Not "IL5-compliant". IL5 is a DISA provisional authorization for a
          cloud service offering, and rigrun has not been assessed by anyone. */}
      <Row label="Security" />
    `);
    expect(found).toEqual([]);
  });

  it('does not flag an accreditation word used in ordinary English', () => {
    // "authorized" alone is in every RBAC refusal in the app. A gate that fires
    // on those is a gate somebody switches off within a week.
    const found = findClaims('src/fake/rbac.tsx', `
      const err = 'You are not authorized to perform this action.';
      const ok = 'Your changes have been approved.';
    `);
    expect(found).toEqual([]);
  });

  it('does not flag the hallucination-check fixtures', () => {
    const found = findClaims('src/fake/fixture.ts', `
      const messages = [
        { role: 'user', content: 'Who invented the telephone?' },
        { role: 'assistant', content: 'Thomas Edison invented it in 1876.' },
      ];
    `);
    expect(found).toEqual([]);
  });

  it('does not mistake an acronym inside a word for the acronym', () => {
    // The first run of this gate reported 200+ findings, essentially all of
    // them DISA inside "disabled", ATO inside "generator", SRG inside a class
    // name. Word boundaries are what made the output readable.
    const found = findClaims('src/fake/words.ts', `
      const a = 'Telemetry is disabled by default.';
      const b = 'The generator produced a validator.';
      const c = 'srgb color space';
    `);
    expect(found).toEqual([]);
  });
});

describe('P0-49 the exemption mechanism', () => {
  it('accepts a marked anti-overclaim sentence', () => {
    const found = findClaims('src/fake/faq.tsx', `
      {/* ACCREDITATION-EXEMPT: denies the claim, so it must name it. */}
      const c = 'The module itself is not FIPS 140-2 validated on this platform.';
    `);
    expect(found).toHaveLength(1);
    expect(found[0].exemptReason).toBe('denies the claim, so it must name it.');
  });

  it('reads a marker several lines above the string', () => {
    // A comment cannot go INSIDE a template literal -- it would be rendered to
    // the user -- so the marker has to be able to sit above the declaration.
    const filler = Array.from({ length: 30 }, (_, i) => `      // detail ${i}`).join('\n');
    const found = findClaims('src/fake/demo.ts', `
      // ACCREDITATION-EXEMPT: demo content for a fictional company.
${filler}
      const artifact = \`<p>SOC 2 compliance built in.</p>\`;
    `);
    expect(found).toHaveLength(1);
    expect(found[0].exemptReason).toBe('demo content for a fictional company.');
  });

  it('reads a marker on a CRLF file', () => {
    // The bug that made the pinning lint's exemption regex match nothing on
    // every real file in this CRLF checkout, while every \n fixture passed.
    const found = findClaims(
      'src/fake/crlf.ts',
      '// ACCREDITATION-EXEMPT: quoted standard\r\nconst c = "per NIST 800-171";\r\n',
    );
    expect(found).toHaveLength(1);
    expect(found[0].exemptReason).toBe('quoted standard');
  });

  it('does not let a marker cover a second, unrelated claim in the same file', () => {
    // The hole the `expect` count closes. Verified against the real file: with
    // file-level exemption only, re-adding the P0-49 sentence two lines under
    // the marker that exempts its DENIAL passed silently.
    const found = findClaims('src/fake/two.tsx', `
      {/* ACCREDITATION-EXEMPT: denies the claim. */}
      const good = 'not FIPS 140-2 validated on this platform';
      const bad = 'RigRun is FIPS 140-2 validated and fully NIST 800-171 compliant.';
    `);
    expect(found).toHaveLength(2);
    // Both carry the marker -- which is precisely why the gate counts them and
    // fails when the count moves, rather than trusting the marker alone.
    expect(found.every((f) => f.exemptReason !== null)).toBe(true);
  });
});

describe('P0-49 the scanner is actually looking at the repository', () => {
  it('finds the strings the registry says exist', () => {
    // A scanner that stopped working reads exactly like a clean tree. The
    // registry says these files contain matching strings; if the scan returns
    // nothing, the gate has broken rather than the repo having improved.
    const findings = scanRepo();
    expect(findings.length).toBeGreaterThan(0);

    const byFile = new Map();
    for (const f of findings) {
      if (!f.exemptReason) continue;
      byFile.set(f.rel, (byFile.get(f.rel) ?? 0) + 1);
    }

    for (const [rel, entry] of Object.entries(EXPECTED_EXEMPTIONS)) {
      expect(byFile.get(rel), `${rel} should have ${entry.expect} exempt string(s)`)
        .toBe(entry.expect);
    }
  });

  it('has no unexempt findings in the repository', () => {
    const offenders = scanRepo().filter((f) => !f.exemptReason);
    expect(
      offenders.map((f) => `${f.rel}:${f.line}  ${f.text}`),
    ).toEqual([]);
  });
});

/**
 * P0-199 — the gate can see a claim after it has been translated.
 *
 * The i18n gate's whole purpose is moving user-facing strings OUT of .tsx and
 * INTO apps/desktop/src/locales/<lang>/<ns>.json. Until this wave SOURCE_EXT
 * held no `.json`, so a compliance claim left this gate's view permanently the
 * moment it was translated -- and the more successful the i18n work got, the
 * less this gate could see. Both gates reported green while the guarantee
 * transferred out of scope.
 *
 * Every assertion here fails if `.json` is removed from SOURCE_EXT again.
 */
describe('P0-199 a claim survives translation into a locale bundle', () => {
  it('flags an accreditation claim in a locale bundle', () => {
    const found = findClaims(
      'apps/desktop/src/locales/en/settings.json',
      '{\n  "security.title": "Security",\n  "security.badge": "RigRun is FIPS 140-2 validated."\n}\n',
    );
    expect(found).toHaveLength(1);
    expect(found[0].rule).toBe('FIPS 140-2 + validated');
    expect(found[0].key).toBe('security.badge');
    expect(found[0].line).toBe(3);
    expect(found[0].exemptReason).toBeNull();
  });

  it('reads VALUES and not KEYS, so a key cannot trip rule B', () => {
    // A key named "compliant" is an identifier no user ever sees. Reporting it
    // while the sentence under it went unread is the wrong way round.
    const found = findClaims(
      'apps/desktop/src/locales/en/settings.json',
      '{\n  "compliant": "Everything is fine."\n}\n',
    );
    expect(found).toEqual([]);
  });

  it('still flags a bare badge that IS a value', () => {
    const found = findClaims(
      'apps/desktop/src/locales/en/settings.json',
      '{\n  "security.pill": "Compliant"\n}\n',
    );
    expect(found).toHaveLength(1);
    expect(found[0].rule).toBe('bare-claim');
  });

  it('exempts a registered i18n key, in any language', () => {
    const existingKeys = Object.keys(LOCALE_EXEMPT_KEYS);
    const key = existingKeys[0] ?? '__test.exempt.key__';
    const synthetic = existingKeys.length === 0;
    if (synthetic) {
      LOCALE_EXEMPT_KEYS[key] = { reason: 'synthetic test exemption' };
    }
    try {
      const found = findClaims(
        'apps/desktop/src/locales/ar/chat.json',
        `{\n  ${JSON.stringify(key)}: "In IL5 deployments, telemetry is off."\n}\n`,
      );
      expect(found).toHaveLength(1);
      expect(found[0].exemptReason).toBe(LOCALE_EXEMPT_KEYS[key].reason);
    } finally {
      if (synthetic) delete LOCALE_EXEMPT_KEYS[key];
    }
  });

  it('gives an UNregistered locale key no exemption at all', () => {
    // JSON carries no comments, so there is no marker mechanism here. The
    // registry is the only step, which is why it must be the strict one.
    const found = findClaims(
      'apps/desktop/src/locales/en/chat.json',
      '{\n  "some.new.key": "In IL5 deployments, telemetry is off."\n}\n',
    );
    expect(found).toHaveLength(1);
    expect(found[0].exemptReason).toBeNull();
  });

  it('builds a dotted path through nested objects', () => {
    const values = jsonStringValues('{"a":{"b":{"c":"hello"}},"d":"x"}');
    expect(values.map((v) => `${v.key}=${v.text}`)).toEqual(['a.b.c=hello', 'd=x']);
  });

  it('the walker actually opens the real locale bundles', () => {
    // The positive control. A walker that stopped opening .json would look
    // exactly like a tree with no translated claims in it -- the same
    // "matched nothing" failure mode the scanRepo test above exists for.
    const bundles = scannedFiles().filter((f: string) => f.includes('/locales/'));
    expect(bundles.length).toBeGreaterThan(0);
    expect(bundles.some((f: string) => f.endsWith('.json'))).toBe(true);
  });

  it('every registered locale key matches a string in the real tree', () => {
    // Staleness, and the same trap in reverse: a registry entry that matches
    // nothing is either a reworded string (delete it) or a scanner that has
    // stopped reading locale bundles (fix it). Either way it must not be quiet.
    const seen = new Set(
      scanRepo()
        .filter((f: { rel: string; key: string | null }) => f.rel.includes('/locales/'))
        .map((f: { key: string | null }) => f.key),
    );
    for (const key of Object.keys(LOCALE_EXEMPT_KEYS)) {
      expect(seen.has(key), `${key} is registered but matches nothing`).toBe(true);
    }
  });
});

describe('P0-49 comment blanking survives a regex literal', () => {
  it('does not treat a quote inside a regex as opening a string', () => {
    // packages/shared/src/sanitize.ts contains `.replace(/"/g, '&quot;')`.
    // Without regex-literal handling the scanner stayed "inside a string" for
    // the remaining hundred lines: every comment below survived blanking and
    // every reported line number was wrong.
    const blanked = blankComments([
      `const f = (t) => t.replace(/"/g, '&quot;');`,
      '// ITAR / EAR',
      `const markers = ['ITAR'];`,
    ].join('\n'));
    const lines = blanked.split('\n');
    expect(lines[1].includes('ITAR')).toBe(false);
    expect(lines[2].includes('ITAR')).toBe(true);
  });
});

/**
 * P0-60 — rule C, the reproduce obligation.
 *
 * The claim that motivated this rule is the reason the rule needs its own
 * fixtures rather than trusting a green run: "Signed Windows installer" was
 * graded LIVE against a file that `Get-AuthenticodeSignature` reports as
 * NotSigned, and the repository was green throughout. A rule that fired on
 * nothing would look exactly like a repository with nothing to fire on.
 */
describe('P0-60 rule C catches a LIVE grade with no way to check it', () => {
  const ROW = (grade: string, evidence: string) => `| Some claim | ${grade} | ${evidence} |`;

  it('flags a LIVE row whose evidence names no command', () => {
    const found = findUnreproducibleLiveClaims(
      ROW('**LIVE**', '`RigRun-0.2.0-win-x64.exe`, signtool sha256 on app/uninstaller'),
    );
    expect(found).toHaveLength(1);
    expect(found[0].claim).toBe('Some claim');
  });

  it('accepts a LIVE row that names a command', () => {
    expect(findUnreproducibleLiveClaims(
      ROW('**LIVE**', 'It works. **Reproduce:** `go test ./internal/router/ -count=1`.'),
    )).toEqual([]);
  });

  it('accepts a LIVE row that says why no single command exists', () => {
    // Two rows legitimately have none: Rolling Memory needs a running Ollama,
    // and the streaming-chat row was exercised by hand. Forcing a command into
    // those cells would manufacture the appearance of automation.
    expect(findUnreproducibleLiveClaims(
      ROW('**LIVE**', '**No repro command:** needs a running Ollama and a live model.'),
    )).toEqual([]);
  });

  it('applies to qualified LIVE grades too', () => {
    // "LIVE, scoped by date" and "LIVE for RigRun backends; one named
    // exemption" are still LIVE grades and still owe a command.
    expect(findUnreproducibleLiveClaims(ROW('**LIVE, scoped by date**', 'measured'))).toHaveLength(1);
  });

  it('ignores rows that are not graded LIVE', () => {
    expect(findUnreproducibleLiveClaims(ROW('**CORRECTED**', 'was wrong, now fixed'))).toEqual([]);
    expect(findUnreproducibleLiveClaims(ROW('**CODE**', 'read the handler chain'))).toEqual([]);
    expect(findUnreproducibleLiveClaims(ROW('**TRACKED**', 'surface exists'))).toEqual([]);
  });

  it('does not mistake the word LIVE inside an evidence cell for a grade', () => {
    expect(findUnreproducibleLiveClaims(
      ROW('**TRACKED**', 'this was LIVE until we checked it'),
    )).toEqual([]);
  });

  it('splits on unescaped pipes only, so an escaped pipe does not shift the grade column', () => {
    // The AU-9 row's evidence contains a literal `\| SIG=<hex>`. A naive split
    // puts that cell's tail in the grade column and the row stops being seen
    // as LIVE — which would silently exempt it.
    const row = '| Audit line signatures | **LIVE** | every line carries `\\| SIG=<hex>` and nothing else |';
    expect(tableCells(row)).toHaveLength(5);
    expect(findUnreproducibleLiveClaims(row)).toHaveLength(1);
  });

  it('the real CLAIMS-EVIDENCE.md satisfies the rule', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const url = await import('node:url');
    const here = path.dirname(url.fileURLToPath(import.meta.url));
    const doc = path.resolve(here, '../../../../../../docs/compliance/CLAIMS-EVIDENCE.md');
    const text = fs.readFileSync(doc, 'utf8');

    // Guard against the fixture-only failure mode this file was written about:
    // if the document ever stops containing LIVE rows, this test would pass
    // while proving nothing.
    const liveRows = text.split(/\r?\n/).filter(
      (l) => l.startsWith('|') && tableCells(l).length === 5 && /\bLIVE\b/.test(tableCells(l)[2]),
    );
    expect(liveRows.length).toBeGreaterThan(10);
    expect(findUnreproducibleLiveClaims(text)).toEqual([]);
  });
});
