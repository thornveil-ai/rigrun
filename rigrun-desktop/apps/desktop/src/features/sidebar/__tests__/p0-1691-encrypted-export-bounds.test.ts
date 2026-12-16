// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1691 -- A REMEDIATION THAT OUTLIVED ITS TEST.
 *
 * The February disposition closes with "Tests added: 8 (crypto bounds), ...".
 * The crypto-bounds eight were `packages/crypto/src/__tests__/pbkdf2-bounds
 * .test.ts`, 68 lines, DELETED with their whole package in `2461d786` nine days
 * after they were written. The FIX survived -- it was re-implemented in
 * `export-utils.ts` -- and the GATE did not, so the TypeScript half could drift
 * while the suite stayed green.
 *
 * The asymmetry is the point. `export-utils.ts` states in its own header that
 * it is "identical to go-server/internal/chat/export_encrypted.go", and the Go
 * half IS gated: `TestImportEncrypted_RejectsAbsurdIterationCount` tampers with
 * the count on the wire and requires `ErrInvalidEncryptedFormat`. One
 * capability, built twice, protected once. This file is the missing half.
 *
 * WHY THE BOUND MATTERS AT ALL, since it reads like defensive noise: from v2
 * the PBKDF2 iteration count travels ON THE WIRE, so it is ATTACKER-SUPPLIED
 * by the time a reader sees it. A `1` turns a 210,000-round derivation into one
 * round -- the envelope still decrypts, and the passphrase is then brute-forced
 * at one hash per guess. A 4,000,000,000 is a denial of service in the other
 * direction. Neither is a parse error; both produce a well-formed file.
 *
 * WHAT THIS FILE DOES NOT COVER: `decryptRigRunEnvelope` had ZERO test callers
 * before it, and it still has no coverage of the v1 path's own failure modes
 * beyond the two asserted here, nor of the UI that calls it. The subject is the
 * bounds check the February work claimed and the deleted package used to hold.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { encryptToRigRunEnvelope, decryptRigRunEnvelope } from '../export-utils';

// apps/desktop/src/features/sidebar/__tests__ -> the REPOSITORY root (not
// rigrun-desktop): the Go source this pins against is a sibling of it.
const REPO_ROOT = join(
  dirname(fileURLToPath(import.meta.url)),
  '..', '..', '..', '..', '..', '..', '..',
);

const V2_ITERATIONS_OFFSET = 1; // version byte, then uint32 BE

function withIterationCount(envelope: Uint8Array, iterations: number): Uint8Array {
  const out = new Uint8Array(envelope);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(V2_ITERATIONS_OFFSET, iterations, false);
  return out;
}

describe('P0-1691: the encrypted-export envelope bounds the iteration count it is handed', () => {
  it('round-trips, so the arms below are measuring a rejection and not a broken fixture', async () => {
    const plaintext = JSON.stringify({ version: '1.0', title: 'pier sixteen' });
    const envelope = await encryptToRigRunEnvelope(plaintext, 'a passphrase');
    expect(envelope[0]).toBe(0x02);
    await expect(decryptRigRunEnvelope(envelope, 'a passphrase')).resolves.toBe(plaintext);
  });

  it.each([
    ['one round', 1],
    ['just below the floor', 99_999],
    ['just above the ceiling', 10_000_001],
    ['absurd', 4_000_000_000],
  ])('refuses an out-of-range iteration count: %s', async (_name, iterations) => {
    const envelope = await encryptToRigRunEnvelope('{"version":"1.0"}', 'a passphrase');
    const tampered = withIterationCount(envelope, iterations);
    await expect(decryptRigRunEnvelope(tampered, 'a passphrase')).rejects.toThrow(
      /iteration count .* outside the permitted range/,
    );
  });

  it.each([
    ['the floor', 100_000],
    ['the ceiling', 10_000_000],
  ])('does not refuse the boundary itself: %s', async (_name, iterations) => {
    // An off-by-one in the comparison would turn a legitimate envelope into an
    // unreadable one, which is the more expensive direction of this bug: a file
    // the product wrote would stop opening. These reach the GCM tag check and
    // fail THERE, with a different message, because the key derived from a
    // different iteration count is a different key.
    const envelope = await encryptToRigRunEnvelope('{"version":"1.0"}', 'a passphrase');
    const tampered = withIterationCount(envelope, iterations);
    await expect(decryptRigRunEnvelope(tampered, 'a passphrase')).rejects.not.toThrow(
      /outside the permitted range/,
    );
  }, 30_000);

  it('reports a wrong passphrase and a corrupted file as one error, by design', async () => {
    const envelope = await encryptToRigRunEnvelope('{"version":"1.0"}', 'a passphrase');
    await expect(decryptRigRunEnvelope(envelope, 'the wrong passphrase')).rejects.toThrow();

    const corrupted = new Uint8Array(envelope);
    corrupted[corrupted.length - 1] ^= 0xff;
    await expect(decryptRigRunEnvelope(corrupted, 'a passphrase')).rejects.toThrow();
  });

  it('refuses an unknown version byte rather than guessing a layout', async () => {
    const envelope = await encryptToRigRunEnvelope('{"version":"1.0"}', 'a passphrase');
    const alien = new Uint8Array(envelope);
    alien[0] = 0x09;
    await expect(decryptRigRunEnvelope(alien, 'a passphrase')).rejects.toThrow();
  });
});

/**
 * THE CROSS-MODULE PIN.
 *
 * `export-utils.ts` claims to be identical to `export_encrypted.go`, and that
 * claim is load-bearing: the Go test `TestImportEncrypted_DesktopClientEnvelope`
 * decrypts a fixture this code writes. A claim of identity that nothing checks
 * is how the two halves of a duplicated capability come to disagree -- this
 * repository's signature defect.
 *
 * This reads the Go source and compares the four constants. It proves NAMES and
 * NUMBERS, not behaviour; the behaviour is proven by the arms above on this
 * side and by the Go test on that side. It exits loudly rather than quietly if
 * it cannot find the file or the constants, because a pin that silently stops
 * matching is worse than no pin.
 */
describe('P0-1691: the TypeScript and Go envelope constants have not drifted', () => {
  it('agrees with go-server/internal/chat/export_encrypted.go', () => {
    const goPath = join(REPO_ROOT, 'go-server', 'internal', 'chat', 'export_encrypted.go');
    let goSrc: string;
    try {
      goSrc = readFileSync(goPath, 'utf8');
    } catch (err) {
      throw new Error(
        `COULD NOT CHECK: ${goPath} is unreadable (${String(err)}). This assertion ` +
          'measured nothing, which is not the same as the two sides agreeing.',
      );
    }

    const tsPath = join(
      REPO_ROOT, 'rigrun-desktop', 'apps', 'desktop', 'src', 'features', 'sidebar', 'export-utils.ts',
    );
    const tsSrc = readFileSync(tsPath, 'utf8');

    const num = (src: string, re: RegExp, what: string): number => {
      const m = re.exec(src);
      if (!m) throw new Error(`COULD NOT CHECK: ${what} not found -- the pin matched nothing`);
      return Number(m[1].replace(/[_,]/g, ''));
    };

    const pairs: [string, number, number][] = [
      [
        'PBKDF2 iterations (v2 writer)',
        num(tsSrc, /ENC_PBKDF2_ITERATIONS\s*=\s*([\d_]+)/, 'TS ENC_PBKDF2_ITERATIONS'),
        num(goSrc, /pbkdf2Iterations\s*=\s*([\d_]+)/, 'Go pbkdf2Iterations'),
      ],
      [
        'PBKDF2 iterations (v1 implied)',
        num(tsSrc, /ENC_PBKDF2_ITERATIONS_V1\s*=\s*([\d_]+)/, 'TS ENC_PBKDF2_ITERATIONS_V1'),
        num(goSrc, /pbkdf2IterationsV1\s*=\s*([\d_]+)/, 'Go pbkdf2IterationsV1'),
      ],
      [
        'minimum permitted iterations',
        num(tsSrc, /ENC_MIN_ITERATIONS\s*=\s*([\d_]+)/, 'TS ENC_MIN_ITERATIONS'),
        num(goSrc, /pbkdf2MinIterations\s*=\s*([\d_]+)/, 'Go pbkdf2MinIterations'),
      ],
      [
        'maximum permitted iterations',
        num(tsSrc, /ENC_MAX_ITERATIONS\s*=\s*([\d_]+)/, 'TS ENC_MAX_ITERATIONS'),
        num(goSrc, /pbkdf2MaxIterations\s*=\s*([\d_]+)/, 'Go pbkdf2MaxIterations'),
      ],
    ];

    for (const [what, ts, go] of pairs) {
      expect(
        ts,
        `${what} differs: export-utils.ts says ${ts}, export_encrypted.go says ${go}. ` +
          'export-utils.ts states it is "identical to export_encrypted.go"; one side moved.',
      ).toBe(go);
    }
  });
});
