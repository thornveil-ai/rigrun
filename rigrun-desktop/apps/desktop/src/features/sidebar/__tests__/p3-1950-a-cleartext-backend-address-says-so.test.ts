// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1950 — the CSP admitted cleartext to a non-loopback backend
 * because the WRITER never checked the scheme.
 *
 * `readBackendOriginsFromPrefs` calls `addOrigin(readPreferenceSafe('backend_url'))`,
 * which accepts any `http:` URL, and `settings-backend-tab.tsx handleSave` wrote
 * it with no validation at all. Remote or Shared configured as
 * `http://<lan-host>:8787` therefore produced a production `connect-src`
 * permitting cleartext to ANOTHER MACHINE — a case the Go server's loopback TLS
 * posture (P0-5) explicitly does not cover.
 *
 * WHY THE FIX IS NOT IN THE CSP, which the row is emphatic about: the policy is
 * DERIVED from the user's own configuration, so refusing there is a console-only
 * block and an app that silently will not talk to a backend its own Settings
 * accepted. The refusal belongs where it can say why.
 *
 * WHY A WARNING AND NOT A REFUSAL. `http://` to a LAN box is a legitimate thing
 * to want on an air-gapped network, which this product is built for. Refusing it
 * would send the user to a config file, which is the homework rule. So it says
 * plainly what it costs and lets them proceed.
 *
 * THE NEGATIVE CASES ARE THE POINT. A predicate that warns about everything is
 * a predicate nobody reads after the second time, so loopback, https and an
 * empty field must all be silent — and an UNPARSEABLE value must be silent too,
 * because "this is not a URL" is a different complaint and warning about the
 * wrong thing is how a control gets ignored.
 */

import { describe, it, expect } from 'vitest';

import { isCleartextRemoteUrl } from '../settings-backend-tab';

describe('P3-1950 a cleartext non-loopback backend address is not saved silently', () => {
  it('warns about http:// to another machine', () => {
    for (const url of [
      'http://192.168.1.50:8787',
      'http://box.tailnet.ts.net:8787',
      'http://rigrun.local',
      'http://10.0.0.4:8787/',
    ]) {
      expect(isCleartextRemoteUrl(url), `${url} should warn`).toBe(true);
    }
  });

  it('says nothing about loopback, which never leaves the machine', () => {
    for (const url of [
      'http://localhost:8787',
      'http://127.0.0.1:8787',
      'http://[::1]:8787',
      'http://localhost',
    ]) {
      expect(isCleartextRemoteUrl(url), `${url} must not warn`).toBe(false);
    }
  });

  it('says nothing about https, which is the thing it is asking for', () => {
    expect(isCleartextRemoteUrl('https://box.tailnet.ts.net:8787')).toBe(false);
    expect(isCleartextRemoteUrl('https://192.168.1.50')).toBe(false);
  });

  it('says nothing about an empty or unparseable field', () => {
    expect(isCleartextRemoteUrl('')).toBe(false);
    expect(isCleartextRemoteUrl('   ')).toBe(false);
    expect(isCleartextRemoteUrl('not a url')).toBe(false);
    expect(isCleartextRemoteUrl('box.tailnet.ts.net:8787')).toBe(false);
  });

  it('leading and trailing whitespace does not hide a cleartext address', () => {
    expect(isCleartextRemoteUrl('  http://192.168.1.50:8787  ')).toBe(true);
  });
});
