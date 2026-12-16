// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-302 — a resume promise that is not kept.
//
// Every failure sentence on the Model Download step ended "RigRun kept what it
// had already downloaded — Retry picks up from there." 49A corrupted 33 bytes
// of a 97%-complete blob and read what the product said. On a 3.3 GB model
// that sentence is a false claim about roughly an hour of somebody's time.
//
// THE PREMISE WAS CHECKED, NOT TRUSTED — and it is true, in a sharper form
// than the row states. Read out of Ollama's own source at v0.34.0, the version
// installed on this workstation (`ollama --version` -> `ollama version is
// 0.34.0`):
//
//   server/download.go:325     os.Rename(file.Name(), b.Name)
//       The `-partial` file is renamed to the FINAL blob name before anything
//       hashes it. By the time verification runs there is no partial left.
//
//   server/images.go:1485      var errDigestMismatch = errors.New(
//                                "digest mismatch, file must be downloaded again")
//   server/images.go:1116-26   if errors.Is(err, errDigestMismatch) {
//                                fp, _ := manifest.BlobsPath(layer.Digest)
//                                os.Remove(fp)
//                              }
//
// So it is not "the partial is discarded" — the COMPLETED layer is deleted,
// and Ollama's own error says "file must be downloaded again". RigRun was
// printing the opposite over the top of it.
//
// The other branches were checked the same way and are TRUE, which is why they
// are asserted here too: `server/download.go:291-293` returns immediately on
// `syscall.ENOSPC` without renaming or removing anything, so a full disk
// really does leave a resumable partial.
//
// WHAT THIS FILE PINS
// -------------------
//   1. The verbatim wire string the classifier matches. This is a cross-module
//      text assumption (P3-361) and the day Ollama rewords it, this fails
//      loudly rather than the user quietly getting the old false promise back.
//   2. The checksum failure does NOT promise a resume.
//   3. The failures that CAN resume still say so — otherwise "no resume
//      promise" would pass for a build that had stopped making any.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup, act } from '@testing-library/react';
import { Onboarding } from '../onboarding';

/**
 * Ollama's message, VERBATIM off the wire.
 *
 * Composed by `fmt.Errorf("%w: want %s, got %s", errDigestMismatch, digest,
 * fileDigest)` in server/images.go and surfaced to `/api/pull` consumers as the
 * NDJSON `{"error": ...}` line, which `ollama-manager.pullModel` copies into
 * `reason` untouched.
 */
const OLLAMA_DIGEST_MISMATCH =
  'digest mismatch, file must be downloaded again: ' +
  'want sha256:8eeb52dfb3bb9aefdf9d1ef24b3bdbcfbe82238798c4b918278320b6fcef18fe, ' +
  'got sha256:4d6b0bc36e0cbde6f7d96c8a4b0d2f4e52ff0f5ebc2f7c9b0f5b8bd0e6bdbb61';

/** The Windows text a full disk produces, for the true-resume control case. */
const WINDOWS_DISK_FULL = 'write /root/.ollama/models/blobs/sha256-abc-partial: ' +
  'There is not enough space on the disk.';

type PullProgress = { status: string; completed: number; total: number; digest?: string };

interface Shell {
  finish: (result: { success: boolean; reason?: string }) => void;
  /** Push a progress event at the renderer, as the main process would. */
  emitProgress: (data: PullProgress) => void;
}

function installShell(): Shell {
  const prefs = new Map<string, string>();
  const shell: Shell = { finish: () => {}, emitProgress: () => {} };
  const listeners: Array<(d: PullProgress) => void> = [];
  shell.emitProgress = (data) => { act(() => { for (const l of listeners) l(data); }); };

  const setup: Record<string, unknown> = {
    checkOllama: async () => ({ installed: true, path: '/usr/bin/ollama' }),
    ollamaStatus: async () => ({ running: true }),
    startOllama: async () => ({ ready: true }),
    listModels: async () => ({ models: [] }),
    installOllama: async () => ({ success: true }),
    installPlan: async () => ({ source: 'download', sizeBytes: null, host: 'ollama.com', freeBytes: null }),
    cancelInstall: async () => ({ cancelled: false }),
    gpuInfo: async () => ({
      present: true, name: 'AMD Radeon RX 9070 XT', type: 'amd', vramGB: 16,
      vramKnown: true, vramSource: 'windows-registry-qwMemorySize',
      detectedAt: '2026-09-11T00:00:00Z', error: null,
    }),
    modelStore: async () => ({
      path: 'C:\\Users\\tester\\.ollama\\models', confirmed: true, source: 'home', freeBytes: 500e9,
    }),
    complete: async () => true,
    onInstallStatus: () => () => {},
    onPullProgress: (cb: (d: PullProgress) => void) => {
      listeners.push(cb);
      return () => {
        const i = listeners.indexOf(cb);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
    cancelPull: async () => ({ cancelled: true }),
    pullModel: () =>
      new Promise<{ success: boolean; reason?: string }>((resolve) => { shell.finish = resolve; }),
  };

  (window as unknown as Record<string, unknown>).rigrun = {
    preferences: {
      get: async (k: string) => prefs.get(k) ?? null,
      set: async (k: string, v: string) => { prefs.set(k, v); },
      delete: async (k: string) => { prefs.delete(k); },
    },
    setup,
  };
  return shell;
}

function installOfflineFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      throw new Error('network blocked in tests: ' + url);
    }),
  );
}

/** Welcome -> Configure -> Engine -> Model -> confirmation -> Download. */
async function walkToDownloadStep() {
  render(<Onboarding onComplete={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: /Get started|I acknowledge/i }));
  fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
  fireEvent.click(await screen.findByRole('button', { name: /Choose model/i }));
  await waitFor(() => expect(screen.queryAllByText(/Gemma 4 12B/).length).toBeGreaterThan(0));
  fireEvent.click(screen.getByRole('button', { name: /^Download\b.*\bcontinue$/i }));
  fireEvent.click(await screen.findByTestId('download-confirm-start'));
  await screen.findByTestId('download-retry').catch(() => undefined);
}

/** Drive one failure through the real path and return the sentence shown. */
async function messageFor(reason: string | undefined): Promise<string> {
  const shell = installShell();
  await walkToDownloadStep();
  shell.finish({ success: false, reason });
  const retry = await screen.findByTestId('download-retry', {}, { timeout: 10_000 });
  // The message sits in the card above the controls; read the whole step so
  // the assertion cannot be satisfied by a stray tooltip.
  void retry;
  return (document.body.textContent ?? '').replace(/\s+/g, ' ').trim();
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

describe('a resume promise is kept or not made (P0-302)', () => {
  it('does NOT promise a resume after a checksum failure', async () => {
    const text = await messageFor(OLLAMA_DIGEST_MISMATCH);

    expect(
      text,
      'the screen promised Retry would pick up from a partial Ollama had already deleted',
    ).not.toMatch(/picks up from there/i);
    expect(text).toMatch(/did not match its checksum/i);
    expect(text, 'the screen did not say the work has to start over').toMatch(
      /starts that part again from the beginning/i,
    );
  }, 40_000);

  it('does not print Ollama\'s raw digests into first-run copy', async () => {
    // The generic branch interpolates Ollama's message verbatim, which for this
    // failure is two 64-character hashes. Classifying it is also what keeps
    // them off the screen.
    const text = await messageFor(OLLAMA_DIGEST_MISMATCH);
    expect(text).not.toMatch(/sha256:[0-9a-f]{16}/);
  }, 40_000);

  it('STILL promises a resume for a full disk, where the partial really survives', async () => {
    // The control. Without it, "no resume promise" would pass for a build that
    // had simply stopped making the promise anywhere.
    const text = await messageFor(WINDOWS_DISK_FULL);
    expect(text).toMatch(/picks up from there/i);
  }, 40_000);

  it('STILL promises a resume when Ollama gave no reason at all', async () => {
    const text = await messageFor(undefined);
    expect(text).toMatch(/picks up from there/i);
  }, 40_000);

  it('offers Retry after a checksum failure — starting over is still the way forward', async () => {
    // P0-194: an honest message that leaves the user with nothing to press is
    // not done. Retry re-fetches the deleted layer; that is the remedy, and it
    // stays in-app.
    await messageFor(OLLAMA_DIGEST_MISMATCH);
    expect(screen.getByTestId('download-retry')).not.toBeNull();
  }, 40_000);
});

// ---------------------------------------------------------------------------
// The stall that reads as dead — the second measured truth in P0-302
// ---------------------------------------------------------------------------

describe('a download that has delivered nothing says so (P0-302)', () => {
  it('stays quiet while a download has only just started', async () => {
    // The control. Without it, "a notice appears" would pass for a build that
    // showed the notice permanently, which is its own kind of noise.
    installShell();
    await walkToDownloadStep();
    expect(screen.queryByTestId('download-stalled')).toBeNull();
  }, 40_000);

  it('says how long nothing has arrived for, once the wait is real', async () => {
    // 49A measured ~55 s at 0% on a full volume with nothing but a pulsing dot
    // and the word "Preparing...". Time is advanced rather than waited out.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      installShell();
      await walkToDownloadStep();
      expect(screen.queryByTestId('download-stalled')).toBeNull();

      await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });

      const note = screen.getByTestId('download-stalled');
      // A range, not a point: the wizard walk above burns a second or two of
      // real time before the fake clock is advanced, and pinning an exact
      // number would make this flaky rather than strict.
      expect(note.textContent).toMatch(/No new data has arrived for 1[0-9]s/);
      // It states elapsed time and does not diagnose a cause it cannot see.
      expect(note.textContent).toMatch(/has not given up/i);
      // And it is announced, not just drawn.
      expect(note.getAttribute('role')).toBe('status');
    } finally {
      vi.useRealTimers();
    }
  }, 40_000);

  it('does not call a download stalled while bytes are still arriving', async () => {
    // A status line that keeps changing is NOT movement — Ollama repeats
    // "pulling manifest" while a full disk delivers nothing. Only bytes count.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const shell = installShell();
      await walkToDownloadStep();

      for (let i = 1; i <= 4; i++) {
        await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
        shell.emitProgress({
          status: 'pulling 8eeb52dfb3bb',
          completed: i * 100_000_000,
          total: 3_338_801_804,
          digest: 'sha256:8eeb52dfb3bb',
        });
      }
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });

      expect(
        screen.queryByTestId('download-stalled'),
        'a download moving 100 MB every five seconds was called stalled',
      ).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  }, 40_000);
});
