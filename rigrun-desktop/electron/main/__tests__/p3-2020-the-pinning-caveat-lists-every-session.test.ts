// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md [[P3-2020]] -- the coverage caveat in cert-pinning.ts is a SECURITY
// CLAIM, and it is a comment. Comments go stale silently.
//
// A `setCertificateVerifyProc` is scoped to one SESSION. The old caveat said
// coverage depended on the CALL STYLE ("go through pinnedFetch()"), which reads
// as though the only uncovered thing is a Node https call -- while the
// self-updater, which replaces the application binary, runs on a partition
// session of its own.
//
// This is the reader that keeps the list honest: every partition name
// `electron/main` opens must be named in cert-pinning.ts's census. It does NOT
// check node_modules (electron-updater's partition is named in the census by
// hand, with its file and line) and it does NOT check whether the claim about
// each session is TRUE -- it checks that no session was added without the
// security note learning about it.

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const MAIN = join(HERE, '..');
const CERT_PINNING = join(MAIN, 'cert-pinning.ts');

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === '__tests__' || name === 'node_modules') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

describe('the cert-pinning coverage census ([[P3-2020]])', () => {
  const sources = walk(MAIN);

  it('reads a non-trivial number of main-process sources', () => {
    // The positive control. A walk that found nothing would pass every
    // assertion below by vacuity, which is the failure this repo keeps
    // rediscovering.
    expect(sources.length).toBeGreaterThan(10);
  });

  it('names every partition electron/main opens', () => {
    const partitions = new Set<string>();
    for (const file of sources) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(/fromPartition\(\s*(['"`])([^'"`]+)\1/g)) {
        partitions.add(m[2]);
      }
      // A partition passed as a constant: capture the constant's literal value.
      for (const m of text.matchAll(/PARTITION\s*=\s*(['"`])([^'"`]+)\1/g)) {
        partitions.add(m[2]);
      }
    }

    expect(partitions.size, 'no partition found: the scanner has gone blind').toBeGreaterThan(0);

    const census = readFileSync(CERT_PINNING, 'utf8');
    const missing = [...partitions].filter((p) => !census.includes(p));
    expect(
      missing,
      `cert-pinning.ts's coverage census does not mention ${missing.join(', ')}. ` +
        'A verify proc is scoped to a session; adding one without saying whether it ' +
        'is covered makes the security note quietly false.',
    ).toEqual([]);
  });

  it("names electron-updater's session, which is the one that replaces the binary", () => {
    // Not derivable from our own tree -- it lives in node_modules -- so it is
    // asserted by name. If the updater is ever moved onto the default session
    // or onto pinnedFetch, this line is what makes someone revisit the text.
    const census = readFileSync(CERT_PINNING, 'utf8');
    expect(census).toContain('electron-updater');
  });
});
