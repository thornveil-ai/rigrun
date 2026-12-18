// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-213 — what a user SEES when the engine is on another machine.
//
// The main-process half is asserted in
// electron/main/__tests__/p0-213-engine-follows-the-router.test.ts: the
// resolver, the probe address, and the fact that nothing is spawned for an
// engine this app does not own. This file asserts the half that decides whether
// the defect is fixed for a person rather than for a supervisor.
//
// THE SCREEN THAT WAS WRONG. `OllamaSetupStep` asked `checkOllama()` FIRST —
// "is there an ollama binary on this disk" — and rendered "Ollama not found"
// with an Install button when there was not. On the owner's own setup, where
// the router has adopted the model server on an RTX PRO 6000 box over
// Tailscale, that is a wizard offering to install an engine on this computer
// while another one is already answering every message. Then `ollamaStatus()`
// returned a bare `{ running }` about 127.0.0.1 that no sentence named, so the
// alternative outcome was "Ollama installed but not running" — equally wrong,
// and about a machine the user was never told was being discussed.
//
// And the download confirmation had three sentences for where the bytes land,
// all three about this computer's filesystem, the most confident of which was a
// resolved `~/.ollama/models` path stated as a fact. A pull is issued against
// the ENGINE, so on a remote engine every one of them was false.
//
// SAFETY. `fetch` records and throws: :8787 may be a live backend on this
// workstation and 11434 is the owner's real Ollama. Nothing here can be
// satisfied by a real socket, and no case presses a download control.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import { Onboarding } from '../onboarding';

interface GpuFacts {
  present: boolean;
  name: string | null;
  type: string;
  vramGB: number | null;
  vramKnown: boolean;
  vramSource: string | null;
  detectedAt: string | null;
  error: string | null;
}

const BLACKWELL: GpuFacts = {
  present: true,
  name: 'NVIDIA RTX PRO 6000 Blackwell',
  type: 'nvidia',
  vramGB: 96,
  vramKnown: true,
  vramSource: 'nvidia-smi',
  detectedAt: '2026-09-12T00:00:00Z',
  error: null,
};

/** What `setup.ollamaStatus()` answers. `null` = an older shell with no facts. */
type EngineAnswer = {
  running: boolean;
  url: string;
  host: string;
  source: string;
  onThisMachine: boolean;
  supervised: boolean;
} | { running: boolean };

interface Shell {
  /** Non-empty means the wizard went looking for a local binary. */
  binaryChecks: number;
  /** Non-empty means the wizard tried to START something. */
  startAttempts: number;
  pulls: string[];
}

function installShell(
  engine: EngineAnswer,
  store: Record<string, unknown>,
  opts: { binaryInstalled?: boolean } = {},
): Shell {
  const prefs = new Map<string, string>();
  const shell: Shell = { binaryChecks: 0, startAttempts: 0, pulls: [] };

  (window as unknown as Record<string, unknown>).rigrun = {
    preferences: {
      get: async (k: string) => prefs.get(k) ?? null,
      set: async (k: string, v: string) => { prefs.set(k, v); },
      delete: async (k: string) => { prefs.delete(k); },
    },
    setup: {
      checkOllama: async () => {
        shell.binaryChecks += 1;
        return { installed: opts.binaryInstalled ?? false, path: null };
      },
      ollamaStatus: async () => engine,
      startOllama: async () => {
        shell.startAttempts += 1;
        return { ready: false };
      },
      listModels: async () => ({ models: [] }),
      installOllama: async () => ({ success: true }),
      gpuInfo: async () => BLACKWELL,
      onInstallStatus: () => () => {},
      onPullProgress: () => () => {},
      modelStore: async () => store,
      complete: async () => true,
      pullModel: (name: string) => {
        shell.pulls.push(name);
        return new Promise<{ success: boolean }>(() => {});
      },
      cancelPull: async () => ({ cancelled: false }),
    },
  };
  return shell;
}

/** A model server on the owner's tailnet rig, adopted by the router. */
const REMOTE_ENGINE = {
  running: true,
  url: 'http://192.0.2.64:11434',
  host: '192.0.2.64:11434',
  source: 'router-adopted',
  onThisMachine: false,
  supervised: false,
};

const LOCAL_STORE = {
  path: 'C:\\Users\\tester\\.ollama\\models',
  confirmed: true,
  source: 'home',
  freeBytes: 500e9,
};

const REMOTE_STORE = {
  path: '',
  confirmed: false,
  source: 'remote',
  freeBytes: null,
  engineHost: '192.0.2.64:11434',
};

function installOfflineFetch(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      throw new Error('network blocked in tests: ' + url);
    }),
  );
}

/** Screen one → Configure → Engine. Stops ON the engine step. */
async function walkToEngineStep() {
  render(<Onboarding onComplete={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: /Get started|I acknowledge/i }));
  fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
}

/** …and one step further, onto the Model step. */
async function walkToModelStep() {
  await walkToEngineStep();
  fireEvent.click(await screen.findByRole('button', { name: /Choose model/i }));
  await waitFor(() => expect(screen.queryAllByText(/Gemma 4 12B/).length).toBeGreaterThan(0));
}

beforeEach(() => {
  localStorage.clear();
  delete (window as unknown as Record<string, unknown>).rigrun;
  installOfflineFetch();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as unknown as Record<string, unknown>).rigrun;
  localStorage.clear();
});

// ---------------------------------------------------------------------------

describe('the engine step names the machine that is answering (P0-213)', () => {
  it('says which host is running the engine, not "Ollama is running"', async () => {
    installShell(REMOTE_ENGINE, REMOTE_STORE);
    await walkToEngineStep();

    const panel = await screen.findByTestId('engine-remote');
    const text = (panel.textContent ?? '').replace(/\s+/g, ' ');
    expect(text).toContain('192.0.2.64:11434');
    // The whole point: a user can tell WHICH machine answers their questions.
    expect(text).toMatch(/not by this computer/i);
    // And is told that RigRun is not supervising it, because it is not.
    expect(text).toMatch(/does not start or stop/i);
  }, 30_000);

  it('does not offer to install an engine on this computer', async () => {
    // There is no ollama binary on this disk — `binaryInstalled` is false — and
    // before P0-213 that alone produced "Ollama not found" and an Install
    // button, on a machine whose chat was working perfectly.
    const shell = installShell(REMOTE_ENGINE, REMOTE_STORE, { binaryInstalled: false });
    await walkToEngineStep();

    await screen.findByTestId('engine-remote');
    expect(screen.queryByText(/Ollama not found/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /^Install Ollama$/i })).toBeNull();
    // Nothing was supervised: no local binary hunt, no start attempt.
    expect(shell.binaryChecks).toBe(0);
    expect(shell.startAttempts).toBe(0);
  }, 30_000);

  it('says the remote engine is not answering rather than blaming this machine', async () => {
    installShell({ ...REMOTE_ENGINE, running: false }, REMOTE_STORE);
    await walkToEngineStep();

    const text = ((await screen.findByTestId('engine-remote')).textContent ?? '').replace(/\s+/g, ' ');
    expect(text).toContain('192.0.2.64:11434');
    expect(text).toMatch(/not answering/i);
    // Not "Ollama installed but not running", which names the wrong subject.
    expect(text).not.toMatch(/installed but not running/i);
  }, 30_000);

  it('still behaves as it always did when the engine really is on this machine', async () => {
    // The control. Refusing to supervise must be about LOCALITY, not a blanket
    // change that breaks the ordinary single-machine install.
    const shell = installShell(
      { running: true, url: 'http://127.0.0.1:11434', host: '127.0.0.1:11434', source: 'assumed-local', onThisMachine: true, supervised: true },
      LOCAL_STORE,
      { binaryInstalled: true },
    );
    await walkToEngineStep();

    await waitFor(() => expect(screen.queryByText(/Ollama is running/i)).not.toBeNull());
    expect(screen.queryByTestId('engine-remote')).toBeNull();
    expect(shell.binaryChecks).toBe(1);
  }, 30_000);

  it('falls back to the old rendering for a shell that cannot answer where the engine is', async () => {
    // An older preload has no `host` on the reply. That is "nobody told us",
    // which is a different state from "it is here" and must not be rendered as
    // a claim about locality that nothing made.
    const shell = installShell({ running: true }, LOCAL_STORE, { binaryInstalled: true });
    await walkToEngineStep();

    await waitFor(() => expect(screen.queryByText(/Ollama is running/i)).not.toBeNull());
    expect(screen.queryByTestId('engine-remote')).toBeNull();
    expect(shell.binaryChecks).toBe(1);
  }, 30_000);
});

describe('the download confirmation names the disk the bytes land on (P0-213)', () => {
  it('states the engine host instead of a path on this computer', async () => {
    installShell(REMOTE_ENGINE, REMOTE_STORE);
    await walkToModelStep();

    fireEvent.click(screen.getByRole('button', { name: /^Download\b.*\bcontinue$/i }));
    await screen.findByTestId('download-confirm');

    const dest = (screen.getByTestId('download-confirm-destination').textContent ?? '')
      .replace(/\s+/g, ' ')
      .trim();
    expect(dest).toContain('192.0.2.64:11434');
    expect(dest).toMatch(/not on this computer/i);
    // The three old sentences are all about a local filesystem. None of them.
    expect(dest).not.toContain('.ollama');
  }, 30_000);

  it('claims no free-space figure for a volume it cannot see', async () => {
    installShell(REMOTE_ENGINE, REMOTE_STORE);
    await walkToModelStep();

    fireEvent.click(screen.getByRole('button', { name: /^Download\b.*\bcontinue$/i }));
    const dialog = await screen.findByTestId('download-confirm');
    const text = (dialog.textContent ?? '').replace(/\s+/g, ' ');

    // `freeBytes: null`, so no number — a plausible figure read off THIS disk
    // for a transfer landing on another is worse than admitting ignorance.
    expect(screen.queryByTestId('download-confirm-space')).toBeNull();
    expect(text).not.toMatch(/\d+(\.\d+)? GB free/);
  }, 30_000);

  it('still states the real path when the engine is on this machine', async () => {
    installShell(
      { running: true, url: 'http://127.0.0.1:11434', host: '127.0.0.1:11434', source: 'assumed-local', onThisMachine: true, supervised: true },
      LOCAL_STORE,
      { binaryInstalled: true },
    );
    await walkToModelStep();

    fireEvent.click(screen.getByRole('button', { name: /^Download\b.*\bcontinue$/i }));
    await screen.findByTestId('download-confirm');

    const dest = (screen.getByTestId('download-confirm-destination').textContent ?? '');
    expect(dest).toContain('.ollama');
  }, 30_000);
});
