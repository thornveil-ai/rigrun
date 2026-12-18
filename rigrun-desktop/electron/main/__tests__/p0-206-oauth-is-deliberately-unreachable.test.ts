// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-206 — the OAuth bridge: complete, correct, and reachable by
// nothing. THIS FILE IS THE REGISTRATION OF THAT ZERO-CALLER AS DELIBERATE.
//
// WHAT WAS FOUND
// --------------
// `startFlow`, `exchangeToken` and `cancelFlow` have no renderer caller and
// never have. 41E drove all three in the PACKAGED app: `cancelFlow` resolves,
// `exchangeToken` correctly refuses an `http:` endpoint. So this is not broken
// code — it is the third state this repository keeps producing, a subsystem
// whose only evidence of purpose is that it compiles.
//
// WHY "DELETE IT" IS THE WRONG ANSWER, EVEN THOUGH NOTHING CALLS IT
// -----------------------------------------------------------------
// These handlers ARE the AUTH-C03 / AUTH-M05 remediation. The code_verifier is
// generated and consumed in the main process and never crosses to the renderer;
// the state nonce is generated here and validated in deeplink.ts. That control
// is not theoretical — `oauth:start-flow` used to RETURN the authorization URL,
// which carries the `code_challenge` and the `state` nonce, i.e. exactly the two
// values AUTH-C03/M05 exist to withhold, and P3-307 closed that leak in this
// file. Deleting an unreachable security remediation because it looks dead is
// the failure mode this row exists to prevent, and it is the one thing a future
// agent must not do here.
//
// WHY "WIRE IT" IS ALSO THE WRONG ANSWER
// --------------------------------------
// OAuth is not a v1 feature. Nothing consumes connector data in the send path,
// there is no token store (`exchangeToken` returns a sanitised token object that
// nothing persists), and settings-connectors-tab.tsx says so in the product's
// own words. Wiring it would mean inventing a feature to justify a channel.
//
// THE DECISION: DO NOT OFFER IT, DO NOT DELETE IT, AND SAY SO IN CODE
// -------------------------------------------------------------------
//   1. The connectors tab reads "coming later" and its six built-ins expose NO
//      control that could start a flow — a user cannot begin something that
//      cannot finish. (Gated below, and by P3-115's file for the error surface
//      that remains live for the paths that can still fail.)
//   2. electron/main/ipc/oauth.ts keeps the handlers and carries a header
//      stating that it is complete, unreachable by design in v1, and exactly
//      what must be wired — in order — to enable it.
//   3. This file makes that deliberate zero-caller MACHINE-CHECKED, so the
//      gates stop reading it as an accident.
//
// WHAT THIS GATE ASSERTS, AND WHY IT FAILS IN BOTH DIRECTIONS
// -----------------------------------------------------------
//   A. THE REMEDIATION IS STILL HERE AND STILL WORKS. The three channels are
//      registered, `oauth:start-flow` resolves with NOTHING (never the
//      authorization URL), the browser is opened by the main process, an `http:`
//      endpoint is refused on both channels, and `cancelFlow` clears the pending
//      flow. Delete or weaken any of that and this fails.
//   B. IT IS STILL UNOFFERED. No renderer source names `rigrun.oauth`, and the
//      connectors tab offers no start control for a built-in. The day somebody
//      wires OAuth, this FAILS — deliberately. That is wiring-gate's RULE 7
//      discipline: an exemption that has stopped being true must fail the run,
//      so the person wiring it has to come here, read the decision, and rewrite
//      it rather than leave a stale note claiming the bridge is unused.
//   C. THE RECORD EXISTS. The header in ipc/oauth.ts is asserted to be present.
//      A future agent deleting the explanation fails the build with the reason
//      in the failure message.
//
// SAFETY NOTE FOR ANYONE EXTENDING THIS FILE: `pinnedFetch` and
// `shell.openExternal` are mocked. Nothing here may perform a real network
// request or open a real browser — the refusal cases below are chosen so that
// the handlers reject BEFORE either could be reached.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const openExternal = vi.fn(async (_url: string) => undefined);

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  shell: { openExternal: (url: string) => openExternal(url) },
}));

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../ipc/security', () => ({ assertTrustedSender: vi.fn() }));

// The token exchange must never leave the process in a test. A call to this is
// a test bug, not a pass.
const pinnedFetch = vi.fn(async () => {
  throw new Error('pinnedFetch must not be reached by this gate');
});
vi.mock('../net-fetch', () => ({ pinnedFetch: (...args: unknown[]) => pinnedFetch(...(args as [])) }));

const ROOT = path.resolve(__dirname, '../../..');
const OAUTH_FILE = path.join(ROOT, 'electron/main/ipc/oauth.ts');
const CONNECTORS_TAB = path.join(
  ROOT,
  'apps/desktop/src/features/sidebar/settings-connectors-tab.tsx',
);
const RENDERER_DIRS = ['apps/desktop/src', 'packages', 'src'];
const SOURCE = /\.(tsx?|jsx?)$/;
const SKIP_DIR = new Set([
  'node_modules', '.next', 'dist', 'dist-electron', 'out', 'storybook-static',
  'coverage', 'playwright-report', 'test-results', '.turbo',
]);

function walk(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIR.has(entry.name)) continue;
      walk(path.join(dir, entry.name), out);
    } else if (SOURCE.test(entry.name)) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

/** Comments stripped: this file and ipc/oauth.ts discuss the bridge by name. */
const code = (src: string): string =>
  src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ');

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;

async function registeredHandlers(): Promise<Map<string, Handler>> {
  const { ipcMain } = await import('electron');
  const { registerOAuthHandlers } = await import('../ipc/oauth');
  (ipcMain.handle as ReturnType<typeof vi.fn>).mockClear();
  registerOAuthHandlers();
  const out = new Map<string, Handler>();
  for (const call of (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls) {
    out.set(call[0] as string, call[1] as Handler);
  }
  return out;
}

beforeEach(() => {
  openExternal.mockClear();
  pinnedFetch.mockClear();
});

describe('P0-206 (A): the AUTH-C03/M05 remediation is still here and still works', () => {
  it('registers all three channels', async () => {
    const handlers = await registeredHandlers();
    expect([...handlers.keys()].sort()).toEqual([
      'oauth:cancel-flow',
      'oauth:exchange-token',
      'oauth:start-flow',
    ]);
  });

  it('start-flow opens the browser itself and returns NOTHING to the renderer', async () => {
    const handlers = await registeredHandlers();
    const result = await handlers.get('oauth:start-flow')!(
      {},
      'https://example.test/authorize',
      'client-abc',
      'rigrun://oauth/callback',
      'read',
    );

    // THE REMEDIATION. Anything returned here reaches the renderer, and the URL
    // is the one thing that must not: it carries the code_challenge and the
    // state nonce. P3-307 narrowed this to `undefined`; keep it there.
    expect(result).toBeUndefined();

    expect(openExternal).toHaveBeenCalledTimes(1);
    const opened = new URL(openExternal.mock.calls[0][0]);
    // The PKCE and CSRF parameters are on the URL the OS browser gets...
    expect(opened.searchParams.get('code_challenge')).toBeTruthy();
    expect(opened.searchParams.get('code_challenge_method')).toBe('S256');
    expect(opened.searchParams.get('state')).toBeTruthy();
    expect(opened.searchParams.get('client_id')).toBe('client-abc');
    expect(opened.searchParams.get('scope')).toBe('read');
    // ...and the code_verifier is on none of them, anywhere.
    expect(opened.searchParams.get('code_verifier')).toBeNull();

    await handlers.get('oauth:cancel-flow')!({});
  });

  it('refuses a non-https authorization endpoint before opening anything', async () => {
    const handlers = await registeredHandlers();
    await expect(
      handlers.get('oauth:start-flow')!(
        {},
        'http://example.test/authorize',
        'client-abc',
        'rigrun://oauth/callback',
      ),
    ).rejects.toThrow(/Unsafe authorization endpoint scheme/);
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('refuses a non-https token endpoint before any request leaves the process', async () => {
    const handlers = await registeredHandlers();
    await expect(
      handlers.get('oauth:exchange-token')!(
        {},
        'http://example.test/token',
        'the-code',
        'client-abc',
        'rigrun://oauth/callback',
      ),
    ).rejects.toThrow(/Unsafe token endpoint scheme/);
    // 41E measured this same refusal in the packaged app.
    expect(pinnedFetch).not.toHaveBeenCalled();
  });

  it('cancel-flow clears the pending flow, so a cancelled code cannot be exchanged', async () => {
    const handlers = await registeredHandlers();
    await handlers.get('oauth:start-flow')!(
      {},
      'https://example.test/authorize',
      'client-abc',
      'rigrun://oauth/callback',
    );
    await handlers.get('oauth:cancel-flow')!({});

    // No code_verifier survives the cancel, so the exchange cannot proceed —
    // and again nothing reaches the network.
    await expect(
      handlers.get('oauth:exchange-token')!(
        {},
        'https://example.test/token',
        'the-code',
        'client-abc',
        'rigrun://oauth/callback',
      ),
    ).rejects.toThrow(/No pending OAuth flow/);
    expect(pinnedFetch).not.toHaveBeenCalled();
  });

  it('is still registered by the main process, not orphaned at the call site', () => {
    const index = code(fs.readFileSync(path.join(ROOT, 'electron/main/ipc/index.ts'), 'utf8'));
    expect(index).toContain('registerOAuthHandlers()');
  });
});

describe('P0-206 (B): it is still not offered, and (C) the decision is still written down', () => {
  it('no renderer source calls the oauth bridge', () => {
    // Anchored on the GLOBAL — `window.rigrun…` / `globalThis.rigrun…` — because
    // an unanchored `rigrun.oauth` would also match prose and hostnames.
    const re =
      /\b(?:globalThis|window|self)\s*(?:\?\.|!\.|\.)\s*rigrun\s*(?:\?\.|!\.|\.)\s*oauth\b/;
    const files = RENDERER_DIRS.flatMap((d) => walk(path.join(ROOT, d)));
    // RULE 0: a broken walk would make this trivially true.
    expect(files.length).toBeGreaterThan(100);

    const callers = files
      .filter((f) => re.test(code(fs.readFileSync(f, 'utf8'))))
      .map((f) => path.relative(ROOT, f));

    expect(
      callers,
      'THIS IS NOT A BUG REPORT — it is a decision that has expired. ' +
        `${callers.join(', ')} now calls rigrun.oauth, so OAuth is being shipped, and the ` +
        'record saying it is deliberately unreachable in v1 (header of ' +
        'electron/main/ipc/oauth.ts, and this file) is now false. Rewrite both, move the ' +
        'assertions in section B to whatever the new invariant is, and close FINISH.md ' +
        'P0-206 properly. Do not just delete this test.',
    ).toEqual([]);
  });

  it('the connectors tab offers no control that would start a flow it cannot finish', () => {
    const src = fs.readFileSync(CONNECTORS_TAB, 'utf8');
    const body = code(src);

    // The badge exists, is used, and is not a control.
    expect(body).toContain('function ComingLaterBadge()');
    expect(body).toContain('<ComingLaterBadge />');
    expect(body).toContain("data-testid=\"connector-coming-later\"");

    // And the built-in rows are rendered with no connect handler at all — not a
    // disabled button, not a handler that refuses. A disabled button is still a
    // control for a feature that does not exist.
    expect(body).toMatch(
      /builtInConnectors\.map\(\(connector\) => \(\s*<ConnectorRow key=\{connector\.id\} connector=\{connector\} \/>\s*\)\)/,
    );
    expect(body).not.toMatch(/builtInConnectors[\s\S]{0,400}?onConnect=/);

    // The tab still says what it is, in the product's words.
    expect(src).toMatch(/coming later/i);
  });

  it('the record in ipc/oauth.ts is intact', () => {
    const header = fs.readFileSync(OAUTH_FILE, 'utf8');
    for (const phrase of [
      'THIS FILE IS COMPLETE, AND UNREACHABLE BY DESIGN IN v1',
      'DO NOT DELETE IT BECAUSE IT HAS NO CALLER',
      'WHAT MUST BE WIRED TO ENABLE IT',
      'AUTH-C03',
      'AUTH-M05',
    ]) {
      expect(
        header,
        `electron/main/ipc/oauth.ts no longer says "${phrase}". That header is the only ` +
          'thing standing between an unreachable security remediation and the next agent ' +
          'who deletes it for looking dead (FINISH.md P0-206).',
      ).toContain(phrase);
    }
  });
});
