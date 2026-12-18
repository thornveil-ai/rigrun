// @vitest-environment node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1760 -- the credential's own parse error must not quote the
 * credential.
 *
 * FOUND WHILE LANDING P0-1760, and only findable then: that row routes
 * `describeLocalCredentialFailure()` across the IPC bridge and onto a screen
 * for the first time. Reading what it would carry showed that V8 puts up to
 * about thirty characters of the PARSED INPUT inside the error message:
 *
 *	JSON.parse('SUPERSECRET-aA1!')
 *	  -> Unexpected token 'S', "SUPERSECRET-aA1!" is not valid JSON
 *
 * and the parsed input here is `local-credential.json`, whose password is the
 * admin credential for the server on this machine. It was already going to
 * `main.log` and to a startup dialog. P0-17's load-bearing design is that the
 * password never enters the RENDERER, and P0-1760 would have carried it there.
 *
 * These are adversarial by construction: each case is a file whose first bytes
 * ARE the secret, which is the only shape where the echo can leak it.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DATA_DIR_ENV_VAR } from '../data-dir';
import {
  describeLocalCredentialFailure,
  loadLocalCredential,
  redactParserEcho,
} from '../local-credential';

const SECRET = 'SUPERSECRET-32-BYTE-PASSWORD-aA1!';
/**
 * THE CANARY IS A PREFIX, AND THE FIRST DRAFT OF THIS FILE GOT IT WRONG.
 *
 * Asserting the WHOLE secret was absent passed against the unredacted
 * message, because V8 truncates its echo at about ten characters and
 * appends `...`:
 *
 *	Unexpected token 'S', "SUPERSECRE"... is not valid JSON
 *
 * A 33-character password therefore never appears in full, and a test
 * looking for it in full reads clean while ten bytes of the admin password
 * sit in the log. Ten bytes is still a leak, and a fixture that cannot see
 * it is a vacuous pass. The calibration case below is what caught this.
 */
const CANARY = SECRET.slice(0, 10);

let savedDataDir: string | undefined;
let savedProfile: string | undefined;
let savedHome: string | undefined;
let scratch = '';
let fakeHome = '';

beforeEach(() => {
  savedDataDir = process.env[DATA_DIR_ENV_VAR];
  savedProfile = process.env.USERPROFILE;
  savedHome = process.env.HOME;
  scratch = mkdtempSync(join(tmpdir(), 'rigrun-64a-echo-'));
  fakeHome = mkdtempSync(join(tmpdir(), 'rigrun-64a-echo-home-'));
  process.env[DATA_DIR_ENV_VAR] = scratch;
  process.env.USERPROFILE = fakeHome;
  process.env.HOME = fakeHome;
});

afterEach(() => {
  if (savedDataDir === undefined) delete process.env[DATA_DIR_ENV_VAR];
  else process.env[DATA_DIR_ENV_VAR] = savedDataDir;
  if (savedProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = savedProfile;
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  rmSync(scratch, { recursive: true, force: true });
  rmSync(fakeHome, { recursive: true, force: true });
});

function credentialFileContaining(raw: string) {
  writeFileSync(join(scratch, 'local-credential.json'), raw, 'utf8');
  const result = loadLocalCredential();
  if (result.ok) throw new Error('the fixture parsed; it was meant to be malformed');
  return result;
}

describe('a parse failure never repeats the credential (P0-1760)', () => {
  it('THE FIXTURE IS VALID: the raw engine message really does echo the input', () => {
    // Calibrate the instrument before believing what it says about the fix.
    // If this ever stops leaking, the redaction may be unnecessary -- but it
    // must be checked, not assumed, because that is an engine detail.
    let raw = '';
    try {
      JSON.parse(SECRET);
    } catch (err) {
      raw = err instanceof Error ? err.message : String(err);
    }
    expect(
      raw,
      'this engine no longer echoes the parsed input, so these cases cannot ' +
        'distinguish a working redaction from a broken one. Re-derive them.',
    ).toContain(CANARY);
  });

  it('the detail the module produces does not contain the secret', () => {
    const result = credentialFileContaining(SECRET);
    expect(result.reason).toBe('malformed');
    expect(
      result.detail,
      'the credential file was quoted back inside its own parse error, and that ' +
        'detail goes to main.log, to a dialog, and now to the renderer.',
    ).not.toContain(CANARY);
  });

  it('nor does the sentence a human is shown', () => {
    const result = credentialFileContaining(SECRET);
    const sentence = describeLocalCredentialFailure(result);
    expect(sentence).not.toContain(CANARY);
    // It still says what is wrong and where.
    expect(sentence).toContain('is not valid JSON');
    expect(sentence).toContain(result.path);
  });

  it('a truncated credential does not leak whatever the truncation exposed', () => {
    const result = credentialFileContaining(`${SECRET}\n{"username":"local-owner"`);
    expect(describeLocalCredentialFailure(result)).not.toContain(CANARY);
  });

  it('a file of leading NULs followed by the secret does not leak it either', () => {
    // The wrong-bytes family in this repo has produced literal NUL bytes in
    // source twice; a credential file written by a half-failed process is the
    // same shape, and the echo picks up whatever follows them.
    const result = credentialFileContaining(String.fromCharCode(0, 0) + SECRET);
    expect(describeLocalCredentialFailure(result)).not.toContain(CANARY);
  });

  it('keeps the position clause, which is the part that is actually useful', () => {
    // V8's other message form has no echo and a position; that one is kept
    // whole, so the redaction is not paid for by every malformed file.
    const result = credentialFileContaining('{"username":"local-owner" "password"}');
    expect(result.detail).toMatch(/position/i);
  });

  it('the redactor itself fails closed on anything quoted', () => {
    expect(redactParserEcho('no quotes here')).toBe('no quotes here');
    expect(redactParserEcho(`Unexpected token 'S', "${SECRET}" is not valid JSON`)).not.toContain(
      CANARY,
    );
    // A message that is nothing BUT an echo still produces a sentence rather
    // than an empty string, and still carries no content.
    const only = redactParserEcho(`"${SECRET}"`);
    expect(only).not.toContain(CANARY);
    expect(only.length).toBeGreaterThan(0);
  });
});
