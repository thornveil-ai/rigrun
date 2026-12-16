// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1632 — an isolation variable the product reads as configuration
 * is not isolation.
 *
 * TWO HALVES, AND THE SECOND ONE IS THE REASON THE FIRST COULD LAND.
 *
 * 1. THE HARNESS MUST NOT SET RIGRUN_SERVER_URL.
 *    `scripts/p0-161-packaged-smoke.mjs` set it "for isolation". The product
 *    reads it as a SETTING: bootstrapPreferencesFromEnv() seeds `backend_url`
 *    from it and then writes `onboarding_completed=true`, so every packaged
 *    verification run in this project's history started as a returning user and
 *    the first-run wizard — the surface a stranger meets first — had never once
 *    been driven. Measured at HEAD on an empty profile before the removal:
 *    `chat UI shown` at 2,655 ms, `sawSignInForm: null`, no wizard at all.
 *
 * 2. THE PRODUCT MUST NOT FALL BACK ONTO 8787 WHEN A PORT WAS PINNED.
 *    That variable was covering a real hole, which is why deleting it alone
 *    would have traded a vacuous pass for a live hazard. `startBackend()`
 *    returns `port: null` for `binary-missing` and `port-unavailable`; on those
 *    paths index.ts never calls setBackendBaseUrl(), so the module-load default
 *    stood — `http://localhost:8787`, the address every isolation comment in
 *    this repository swears the harness never contacts, and the owner's own
 *    live server on this machine.
 *
 * The tests below are the pair. The first fails if anyone re-adds the variable
 * to a harness; the second fails if the startup URL stops honouring the port.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO = process.cwd();

const savedPort = process.env.RIGRUN_BACKEND_PORT;
const savedServer = process.env.RIGRUN_SERVER_URL;

beforeEach(() => {
  vi.resetModules();
  delete process.env.RIGRUN_BACKEND_PORT;
  delete process.env.RIGRUN_SERVER_URL;
});

afterEach(() => {
  if (savedPort === undefined) delete process.env.RIGRUN_BACKEND_PORT;
  else process.env.RIGRUN_BACKEND_PORT = savedPort;
  if (savedServer === undefined) delete process.env.RIGRUN_SERVER_URL;
  else process.env.RIGRUN_SERVER_URL = savedServer;
});

describe('the startup backend URL honours the pinned port, not just the default', () => {
  it('derives the origin from RIGRUN_BACKEND_PORT when no spawn has happened yet', async () => {
    process.env.RIGRUN_BACKEND_PORT = '52802';
    const { getBackendBaseUrl } = await import('../constants');
    expect(
      getBackendBaseUrl(),
      'a run that pinned a port has fallen back onto 8787 before the backend ' +
        'even started — the exact fallback the packaged harness set ' +
        'RIGRUN_SERVER_URL to avoid, and the address of the owner’s own server',
    ).toBe('http://localhost:52802');
  });

  it('still names the default when nothing is pinned', async () => {
    const { getBackendBaseUrl } = await import('../constants');
    expect(getBackendBaseUrl()).toBe('http://localhost:8787');
  });

  it('keeps the default for a value that is NOT a port, so the error names one bad value', async () => {
    // FINISH.md P3-279: `not-a-port` is the thing that went wrong and the
    // resolver reports it by name. Manufacturing `http://localhost:not-a-port`
    // here would put a second wrong address into the same error.
    process.env.RIGRUN_BACKEND_PORT = 'not-a-port';
    const { getBackendBaseUrl } = await import('../constants');
    expect(getBackendBaseUrl()).toBe('http://localhost:8787');
  });

  it('lets RIGRUN_SERVER_URL still win, because it names a whole origin', async () => {
    process.env.RIGRUN_SERVER_URL = 'https://server.example:4443';
    process.env.RIGRUN_BACKEND_PORT = '52802';
    const { getBackendBaseUrl } = await import('../constants');
    expect(getBackendBaseUrl()).toBe('https://server.example:4443');
  });

  it('resetBackendBaseUrl() goes back to the pinned port, not to 8787', async () => {
    // P0-365 captures the startup value at module load and returns to it when
    // the user clears `backend_url`. If that captured value were the default,
    // clearing the preference on a pinned-port run would silently retarget the
    // app at 8787 — the same fallback, arriving later.
    process.env.RIGRUN_BACKEND_PORT = '52802';
    const { getBackendBaseUrl, setBackendBaseUrl, resetBackendBaseUrl } = await import(
      '../constants'
    );
    setBackendBaseUrl('https://elsewhere.example:9000');
    resetBackendBaseUrl();
    expect(getBackendBaseUrl()).toBe('http://localhost:52802');
  });
});

describe('the packaged smoke harness does not hand the app a setting', () => {
  const HARNESS = join(REPO, 'scripts', 'p0-161-packaged-smoke.mjs');

  it('reads the harness from disk (a vacuous scan is worse than a failure)', () => {
    const src = readFileSync(HARNESS, 'utf8');
    expect(src.length, `${HARNESS} is empty or unreadable`).toBeGreaterThan(1000);
    expect(src).toContain('RIGRUN_BACKEND_PORT');
  });

  it('never assigns RIGRUN_SERVER_URL', () => {
    const src = readFileSync(HARNESS, 'utf8');
    // An ASSIGNMENT, not a mention: the header block explains at length why the
    // variable is absent, and a bare substring search would fail on the
    // explanation. `RIGRUN_SERVER_URL:` (object literal) or `= ` (statement).
    const assignments = src.match(/RIGRUN_SERVER_URL\s*[:=][^=]/g) ?? [];
    expect(
      assignments,
      'the harness is handing the packaged app a stored backend_url again, which ' +
        'makes bootstrapPreferencesFromEnv() write onboarding_completed=true and ' +
        'puts every packaged run back on the returning-user path',
    ).toEqual([]);
  });

  it('still pins the port, which is what the isolation actually rests on', () => {
    const src = readFileSync(HARNESS, 'utf8');
    expect(src).toMatch(/RIGRUN_BACKEND_PORT:\s*String\(port\)/);
  });
});
