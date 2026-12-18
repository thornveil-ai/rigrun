// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-175 — the one decision that can re-break P0-71.
//
// The local-mode gate replaces the sign-in form. So the classifier in front of
// it has exactly one dangerous failure: calling an OPERATOR's install local.
// That operator's account exists, their password is typeable, and their server
// being down is precisely when they need the form — which is the deployment
// P0-71 was filed to restore. Every unknown here therefore resolves to
// 'operator', and these cases pin that direction rather than the happy path.

import { describe, it, expect } from 'vitest';
import { resolveInstallMode, UNRESOLVED_INSTALL_MODE } from '../install-mode';

describe('install mode classification', () => {
  it('treats an absent backend_mode as local, exactly as the main process does', async () => {
    // index.ts: `const effectiveMode = backendMode || 'local'`.
    const facts = await resolveInstallMode({ get: async () => null });
    expect(facts.status).toBe('local-owner');
  });

  it("treats an explicit 'local' as local", async () => {
    const facts = await resolveInstallMode({ get: async (k) => (k === 'backend_mode' ? 'local' : null) });
    expect(facts.status).toBe('local-owner');
  });

  for (const mode of ['remote', 'shared']) {
    it(`treats '${mode}' as somebody else's server, so the sign-in form stays`, async () => {
      const facts = await resolveInstallMode({ get: async () => mode });
      expect(facts.status).toBe('operator');
    });
  }

  it('treats a mode it does not recognise as an operator install', async () => {
    // A value written by a future build, or a corrupted one. Guessing "local"
    // here would take the sign-in form away from an install this code does not
    // understand, which is the more expensive of the two wrong answers.
    const facts = await resolveInstallMode({ get: async () => 'federated-something' });
    expect(facts.status).toBe('operator');
  });

  it('treats an unreadable preference store as an operator install', async () => {
    const facts = await resolveInstallMode({
      get: async () => {
        throw new Error('safeStorage unavailable');
      },
    });
    expect(facts.status).toBe('operator');
  });

  it('treats a browser with no preference bridge as an operator install', async () => {
    // No bridge means this app started no server and holds no credential of its
    // own, so a form is genuinely the only way in.
    expect((await resolveInstallMode(undefined)).status).toBe('operator');
    expect(UNRESOLVED_INSTALL_MODE.status).toBe('operator');
  });

  it('reports a bundled server the user switched off, and only on the literal false', async () => {
    const prefs = (value: string | null) => ({
      get: async (k: string) => (k === 'component_server_enabled' ? value : null),
    });
    expect((await resolveInstallMode(prefs('false'))).bundledServerDisabled).toBe(true);
    // index.ts keeps the component enabled for anything that is not 'false'.
    expect((await resolveInstallMode(prefs('true'))).bundledServerDisabled).toBe(false);
    expect((await resolveInstallMode(prefs(null))).bundledServerDisabled).toBe(false);
  });
});
