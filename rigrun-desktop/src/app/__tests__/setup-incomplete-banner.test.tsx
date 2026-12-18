// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P3-39 (an incomplete setup has to be visible) and P0-184 (what it
// actually said was the truth of the other case).
//
// WHAT P3-39 BUILT
// ----------------
// The wizard's "Skip -- finish setup later" used to drop the user into a chat
// view indistinguishable from a working install: a greeting, five suggestion
// chips, an Auto model selector. The only signal was a 6px amber dot in the
// sidebar footer. P3-39 added this banner, reading a reason the wizard recorded
// in localStorage.
//
// WHAT P0-184 FOUND, IN THE PACKAGED APP
// --------------------------------------
//   three local models installed -> "No chat model was installed during setup."
//   no models installed at all   -> "A chat model is installed but did not
//                                    answer a test message."
//
// Exactly inverted, which is why a full packaged smoke test walked past it.
// Two causes, not one sign flip:
//
//   1. the wizard derived "a chat model is installed" from GET /v1/models,
//      which the Go handler answers with the CONFIGURED default model name
//      whether or not that model exists. Installation inferred from
//      configuration.
//   2. when that same call failed for its own reasons (401, timeout) the wizard
//      recorded `no-chat-model` -- on a machine with three models on disk.
//
// ...and under both, the reason was written ONCE and read forever. Install a
// model afterwards and the complaint persisted; stop Ollama afterwards and the
// reassurance persisted.
//
// SO THIS FILE ASSERTS THE SENTENCE, AGAINST A DESCRIBED MACHINE. Each case
// says what is true of the machine (via the preload bridge the banner probes)
// and asserts the words on screen. The two 39D configurations are cases of
// their own, asserting the claim each one must NOT make.
//
// SAFETY: the banner issues no requests -- every probe crosses the stubbed
// bridge. `fetch` is stubbed to RECORD and THROW anyway, so a regression that
// adds one fails here rather than reaching :8787, which on this workstation may
// be a live backend.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { SetupIncompleteBanner } from '../setup-incomplete-banner';
import { SETUP_INCOMPLETE_KEY } from '../setup-status';

/** URLs that reached the global `fetch`. Must stay empty. */
let escaped: string[] = [];

beforeEach(() => {
  localStorage.clear();
  delete (window as unknown as Record<string, unknown>).rigrun;
  escaped = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      escaped.push(String(input));
      throw new Error('network blocked in tests: ' + String(input));
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  delete (window as unknown as Record<string, unknown>).rigrun;
});

interface Machine {
  /** GET /health as the IPC sanitiser projects it. `null` = bridge throws. */
  health: Record<string, unknown> | null;
  ollamaInstalled?: boolean;
  ollamaRunning?: boolean;
  models?: Array<{ name: string; size: number }>;
}

const del = vi.fn(async () => true);
const reset = vi.fn(async () => true);

function installBridge(m: Machine) {
  (window as unknown as Record<string, unknown>).rigrun = {
    backend: {
      getHealth: vi.fn(async () => {
        if (m.health === null) throw new Error('bridge unavailable');
        return m.health;
      }),
    },
    setup: {
      checkOllama: vi.fn(async () => ({ installed: m.ollamaInstalled ?? false, path: null })),
      ollamaStatus: vi.fn(async () => ({ running: m.ollamaRunning ?? false })),
      listModels: vi.fn(async () => ({ models: m.models ?? [] })),
      reset,
    },
    preferences: { delete: del, get: vi.fn(async () => null), set: vi.fn() },
  };
}

/** Backend up, nothing anywhere serving a model. */
function nothingListening(extra: Partial<Machine> = {}): Machine {
  return {
    health: {
      status: 'ok',
      chatBackend: {
        state: 'none',
        baseUrl: 'http://127.0.0.1:11434',
        elapsedMs: 41_000,
        detail: 'no model server answered; still checking every 30s',
      },
    },
    ...extra,
  };
}

/**
 * The banner text once it has measured.
 *
 * `findByRole` and not `queryByRole`: every caller below asserts what the
 * sentence does NOT say as well as what it does, and a helper that returned ''
 * when no banner appeared would make every one of those assertions pass
 * vacuously. If the banner says nothing here, this THROWS.
 *
 * The wait is not incidental. The probe is async by construction, because a
 * first paint that asserts something nobody has measured is the defect.
 */
async function bannerText(): Promise<string> {
  render(<SetupIncompleteBanner />);
  const alert = await screen.findByRole('alert');
  return (alert.textContent ?? '').replace(/\s+/g, ' ');
}

describe('what the setup banner says is true of the machine now (P0-184)', () => {
  it('39D case A: three models installed and served -- says nothing at all', async () => {
    // A working install. This is the case where the old banner, reading a
    // marker written at some past setup, said "No chat model was installed".
    installBridge({
      health: {
        status: 'ok',
        chatBackend: { state: 'adopted', baseUrl: 'http://127.0.0.1:11434', model: 'gemma3:4b' },
      },
      ollamaInstalled: true,
      ollamaRunning: true,
      models: [
        { name: 'gemma3:4b', size: 1 },
        { name: 'qwen3:8b', size: 2 },
        { name: 'nomic-embed-text', size: 3 },
      ],
    });
    // The stale marker is present and must lose to the live answer.
    localStorage.setItem(SETUP_INCOMPLETE_KEY, 'no-chat-model');

    render(<SetupIncompleteBanner />);
    await waitFor(() => {
      // ...and is cleared, so the next launch does not say it again.
      expect(localStorage.getItem(SETUP_INCOMPLETE_KEY)).toBeNull();
    });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('39D case A′: three models installed but nothing serving them -- does NOT say none are installed', async () => {
    installBridge(
      nothingListening({
        ollamaInstalled: true,
        ollamaRunning: true,
        models: [
          { name: 'gemma3:4b', size: 1 },
          { name: 'qwen3:8b', size: 2 },
          { name: 'llama3.2:3b', size: 3 },
        ],
      }),
    );
    // The marker the shipped wizard wrote for this machine -- /v1/models failed
    // for its own reasons (401, timeout), `caps.hasChat` went false, and the
    // reason recorded was "no chat model". Set here so a build that reads the
    // marker renders 39D's exact sentence and this case catches it, rather than
    // rendering nothing and passing for the wrong reason.
    localStorage.setItem(SETUP_INCOMPLETE_KEY, 'no-chat-model');
    const text = await bannerText();

    // The sentence that shipped, on a machine with three of them.
    expect(text).not.toMatch(/No chat model is installed/i);
    expect(text).toMatch(/Models are installed, but nothing is serving them/i);
  });

  it('39D case B: nothing installed -- does NOT claim a model is installed', async () => {
    installBridge(nothingListening({ ollamaInstalled: false, ollamaRunning: false }));
    // The marker the shipped wizard wrote for this machine: /v1/models named the
    // CONFIGURED default model, `caps.hasChat` was therefore true, the one-token
    // ping failed, and it recorded "model not responding" -- about a model that
    // does not exist. Same reason as the case above for setting it explicitly.
    localStorage.setItem(SETUP_INCOMPLETE_KEY, 'model-not-responding');
    const text = await bannerText();

    // The sentence that shipped, on a machine with none.
    expect(text).not.toMatch(/Models are installed/i);
    expect(text).toMatch(/No chat model is installed/i);
  });

  it('claims nothing about what is installed when nothing established it', async () => {
    // Ollama unreachable and its binary's presence unknown: `listModels()`
    // returns [] for a dead Ollama exactly as it does for an empty one, so a
    // count of zero licenses nothing. This is P0-184's conflation, refused.
    installBridge(nothingListening({ ollamaInstalled: true, ollamaRunning: false }));
    const text = await bannerText();

    expect(text).toMatch(/No model server is answering/i);
    expect(text).not.toMatch(/No chat model is installed/i);
    expect(text).not.toMatch(/Models are installed/i);
  });

  it('says the backend is unreachable when the backend is unreachable', async () => {
    installBridge({ health: { status: 'unreachable' } });
    expect(await bannerText()).toMatch(/cannot reach its own server/i);
  });

  it('stays silent while the server is still sweeping -- but does not erase the record', async () => {
    // `searching` resolves itself within 30s. A complaint that stops being true
    // on its own is worse than no complaint.
    installBridge({
      health: { status: 'ok', chatBackend: { state: 'searching', elapsedMs: 4000 } },
    });
    localStorage.setItem(SETUP_INCOMPLETE_KEY, 'no-chat-model');
    render(<SetupIncompleteBanner />);
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole('alert')).toBeNull();
    // A sweep in progress is not evidence the install works. Clearing here
    // would delete a true complaint every time the backend restarted.
    expect(localStorage.getItem(SETUP_INCOMPLETE_KEY)).toBe('no-chat-model');
  });

  it('falls back to the wizard’s record ONLY when nothing could be measured', async () => {
    // A backend too old to report `chat_backend`. What the wizard saw is then
    // the only evidence that exists.
    installBridge({ health: { status: 'ok', version: '0.1.0' } });
    localStorage.setItem(SETUP_INCOMPLETE_KEY, 'setup-crashed');
    expect(await bannerText()).toMatch(/stopped with an error/i);
  });

  it('renders nothing when there is no live answer AND no record', async () => {
    installBridge({ health: { status: 'ok', version: '0.1.0' } });
    render(<SetupIncompleteBanner />);
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('ignores a marker this build does not understand rather than inventing a cause', async () => {
    installBridge({ health: { status: 'ok', version: '0.1.0' } });
    localStorage.setItem(SETUP_INCOMPLETE_KEY, 'something-a-later-version-wrote');
    render(<SetupIncompleteBanner />);
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('re-arms the wizard when the user chooses to finish setup', async () => {
    installBridge(nothingListening({ ollamaInstalled: false }));
    localStorage.setItem('rigrun_onboarding_completed', 'true');

    render(<SetupIncompleteBanner />);
    const finish = await screen.findByRole('button', { name: /Finish setup/i });
    fireEvent.click(finish);

    await waitFor(() => expect(del).toHaveBeenCalledWith('onboarding_completed'));
    // `setup.reset` has been on the preload bridge since the wizard was written
    // and had no caller anywhere in the app. This is its first one.
    expect(reset).toHaveBeenCalled();
    expect(localStorage.getItem('rigrun_onboarding_completed')).toBeNull();
  });

  it('hides for this session on dismiss, and does not pretend the install is fixed', async () => {
    installBridge(nothingListening({ ollamaInstalled: false }));
    localStorage.setItem(SETUP_INCOMPLETE_KEY, 'backend-unreachable');

    render(<SetupIncompleteBanner />);
    const notNow = await screen.findByRole('button', { name: /Not now/i });
    fireEvent.click(notNow);
    expect(screen.queryByRole('alert')).toBeNull();

    // Still recorded, so the next launch measures again from a known-bad start.
    // A notice that erases itself on one click is how the 6px amber dot
    // happened.
    expect(localStorage.getItem(SETUP_INCOMPLETE_KEY)).toBe('backend-unreachable');
  });

  it('opened no socket of its own', async () => {
    installBridge(nothingListening({ ollamaInstalled: false }));
    await bannerText();
    expect(escaped, `a request escaped: ${escaped.join(', ')}`).toEqual([]);
  });
});
