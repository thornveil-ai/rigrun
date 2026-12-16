// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-1693 — A CONTROL NAMED FOR REPLAY PREVENTION WAS A LENGTH CHECK
// ON A CONSTANT.
//
// `electron/main/ipc/auth.ts` carried the line "Validate challenge token to
// prevent replay attacks" above `challengeToken.length < 8`, and the sole
// caller — `apps/desktop/src/hooks/useAuth.ts:781` — passes the literal
// 'biometric-unlock' on every call. A constant is not a nonce. Nothing issued
// one and nothing retired one.
//
// P0-340's shape in miniature: not exploitable (the handler fail-closes on
// Windows and Linux, and the macOS branch's real authentication is the Touch ID
// prompt, which the token plays no part in) but FALSE. The row's acceptance is
// about the claim, not about building a nonce store for a parameter with one
// constant caller — so the fix is the correction, and this file is what stops
// the claim coming back.
//
// WHY A SOURCE ASSERTION AND NOT A BEHAVIOURAL ONE. The behaviour is correct
// and was never in question; what was wrong was a sentence. A test that drove
// the handler would pass on the defect and on the fix alike. The defect lives
// in the text, so the assertion is on the text — and the third case below pins
// the CALLER's constant, because the day that becomes a real minted value is
// the day the claim would stop being false and this file should be revisited
// rather than deleted.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '../../..');
const AUTH_IPC = path.join(ROOT, 'electron/main/ipc/auth.ts');
const USE_AUTH = path.join(ROOT, 'apps/desktop/src/hooks/useAuth.ts');

const authSrc = fs.readFileSync(AUTH_IPC, 'utf8');
const useAuthSrc = fs.readFileSync(USE_AUTH, 'utf8');

/** The `auth:verify-biometric` registration, from its handle() to the next one. */
function verifyBiometricBlock(): string {
  const start = authSrc.indexOf("ipcMain.handle('auth:verify-biometric'");
  expect(start, "auth:verify-biometric is no longer registered — if the handler was removed, remove this file with it").toBeGreaterThan(-1);
  const next = authSrc.indexOf('ipcMain.handle(', start + 1);
  return authSrc.slice(start, next === -1 ? authSrc.length : next);
}

describe('P0-1693: a control comment describes what it checks', () => {
  it('the scan reads the real handler, so the assertions below cannot pass vacuously', () => {
    const block = verifyBiometricBlock();
    expect(block).toContain('challengeToken.length < 8');
    expect(block).toContain('safeStorage.isEncryptionAvailable()');
  });

  it('the two sentences that asserted replay prevention are gone', () => {
    // NOT a regex over prose. The first draft of this test matched
    // /replay\s+prevent/ and failed on the CORRECTION, which says "there is no
    // replay prevention here" — a gate that cannot tell a claim from a
    // description of its absence, which is the same confusion the row is about.
    // So it names the two exact sentences that were wrong, and the case below
    // requires the correction to be present. Between them a silent deletion,
    // a revival, and a re-wording back toward the claim all fail.
    expect(
      authSrc,
      'the original claim is back: "The challenge token is validated to prevent replay attacks", ' +
        'above a check that is `challengeToken.length < 8` against a caller-supplied constant.',
    ).not.toContain('The challenge token is validated to prevent replay attacks');
    expect(
      authSrc,
      'the inline claim is back: "Validate challenge token to prevent replay attacks".',
    ).not.toContain('Validate challenge token to prevent replay attacks');
  });

  it('the correction is present and says what the check actually establishes', () => {
    const at = authSrc.indexOf("ipcMain.handle('auth:verify-biometric'");
    const around = authSrc.slice(Math.max(0, at - 3000), at + 3000);
    expect(
      around,
      'the claim was deleted and nothing put in its place. A reader then finds an unexplained ' +
        'length check and the next person to document it guesses — which is how the sentence ' +
        'got there. The comment must state that there is no replay prevention.',
    ).toContain('THERE IS NO REPLAY PREVENTION HERE');
    expect(around, 'the check is no longer described as the shape check it is').toMatch(/SHAPE CHECK/);
  });

  it('the claim is still false in the only way that matters: the caller passes a constant', () => {
    // If this ever stops matching, the argument above no longer holds and the
    // correction has to be re-derived rather than trusted.
    expect(
      useAuthSrc,
      'useAuth no longer passes the literal biometric-unlock. A minted value would change ' +
        'what this control could honestly claim; re-read P0-1693 before editing the comment.',
    ).toContain("verifyBiometric('biometric-unlock')");
  });

  it('the handler still fail-closes on the platforms this product ships', () => {
    // The reason the false claim was never an exposure. Recorded as an
    // assertion so that losing it is loud: if Windows ever starts answering
    // success here, the missing nonce stops being a wording defect.
    const block = verifyBiometricBlock();
    expect(block).toContain("process.platform === 'darwin'");
    expect(block).toMatch(/not available on this platform/i);
  });
});
