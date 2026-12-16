// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-316(4) — the code panel saved `code.python`.
//
// `content-panel-code.tsx` built its filename as
//
//     data.filename ?? `code.${data.language ?? 'txt'}`
//
// which puts the LANGUAGE where an extension goes. A python block downloaded as
// `code.python`: a file Windows has no handler for, that no editor associates
// with a language, and that the user has to rename before the thing they just
// exported is usable.
//
// The mapping table existed the whole time — in
// packages/markdown-renderer/src/components/CodeBlock.tsx, which produced
// `code.py` correctly. This file could not import it: a workspace package was
// unreachable from the app (the same wall as P0-203). So the two code-download
// buttons in one product disagreed about what a file is called, and neither
// could have borrowed from the other.
//
// The table now lives in @rigrun/shared/lang-extensions and both call sites go
// through `codeFilename`.
//
// SAFETY: `fetch` records and throws; nothing here may reach a live :8787.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

const wire: string[] = [];

// FINISH.md P0-218. Spread the real module, then override only the network.
//
// This mock used to hand-list the exports it wanted. When P3-318 joined
// `rolling_alias`, the code under test began calling `setRollingAliasHealth` --
// absent from all 71 hand-lists -- and vitest raised an UNHANDLED REJECTION
// instead of a failure, so a file could throw five times and still report PASS.
// importOriginal makes that drift impossible rather than merely detectable:
// every export that is not deliberately replaced below is the real one.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn(async () => ({})),
    apiFetchRaw: vi.fn(async () => new Response(new Uint8Array([1]), { status: 200 })),
    getBackendUrl: () => 'http://localhost:8787',
    getBackendUrlAsync: async () => 'http://localhost:8787',
    getFileApiBase: () => 'http://localhost:8787/v1',
    API_BASE: 'http://localhost:8787/api/v1',
  };
});

import { ContentPanelCode } from '../content-panel-code';

let bridgeCalls: { filename: string; bytes: Uint8Array }[] = [];

function installWriter() {
  (globalThis as { rigrun?: unknown }).rigrun = {
    file: {
      saveFile: (filename: string, bytes: Uint8Array) => {
        bridgeCalls.push({ filename, bytes });
        return Promise.resolve({ status: 'written', path: `C:\\out\\${filename}` });
      },
    },
  };
}

beforeEach(() => {
  bridgeCalls = [];
  wire.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL): never => {
      wire.push(String(input instanceof Request ? input.url : input));
      throw new Error('NETWORK BLOCKED IN TEST');
    }),
  );
  installWriter();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (globalThis as { rigrun?: unknown }).rigrun;
});

async function downloadName(data: { code: string; language?: string; filename?: string }) {
  render(<ContentPanelCode data={data as never} />);
  fireEvent.click(screen.getByRole('button', { name: 'Download' }));
  await waitFor(() => expect(bridgeCalls).toHaveLength(1));
  return bridgeCalls[0].filename;
}

describe('P3-316: the code panel offers a filename an OS can open', () => {
  it('python saves as code.py, not code.python', async () => {
    // FALSIFICATION: restore `code.${data.language}` and this is 'code.python'.
    expect(await downloadName({ code: 'print(1)', language: 'python' })).toBe('code.py');
  });

  it('maps the other multi-letter language names too', async () => {
    expect(await downloadName({ code: 'x', language: 'typescript' })).toBe('code.ts');
    cleanup();
    bridgeCalls = [];
    expect(await downloadName({ code: 'x', language: 'powershell' })).toBe('code.ps1');
  });

  it('an unknown language is .txt, never the language name', async () => {
    expect(await downloadName({ code: 'x', language: 'brainfuck' })).toBe('code.txt');
  });

  it('an explicit filename from the panel still wins', async () => {
    // The generated file's real path already carries its own extension.
    expect(await downloadName({ code: 'x', language: 'go', filename: 'cmd/main.go' })).toBe(
      'cmd/main.go',
    );
  });

  it('nothing reached the network', async () => {
    await downloadName({ code: 'x', language: 'python' });
    expect(wire).toEqual([]);
  });
});
