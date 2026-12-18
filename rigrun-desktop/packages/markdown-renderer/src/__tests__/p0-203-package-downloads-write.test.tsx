// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-203 — the download sweep missed an entire package directory.
//
// WHAT WAS MEASURED
// -----------------
// In the packaged app, twice: the code block's "Save" button was clicked and
// produced ZERO `showSaveDialog` calls, ZERO bytes written, and a transient
// `.tmp` that vanished. The damning detail is that the converted content-panel
// download sat next to it in the same conversation, over the same code — one
// wrote a file and one did not.
//
// The mechanism was `URL.createObjectURL` + a synthetic `<a download>` +
// `click()`: exactly what P0-160 and P0-167 removed everywhere else. On the
// packaged renderer's `app://` origin the blob URL is minted as
// `blob:app://localhost/…`, the click throws nothing, `will-download` never
// fires, and nothing is written.
//
// WHY IT SURVIVED TWO SWEEPS
// --------------------------
// P0-167 enumerated every caller it could see, and its scope was
// `apps/desktop/src`, `src` and `electron/main`. `packages/` was not one of
// them — not in the audit, and not in the source gate the audit left behind.
// Three live download buttons in `packages/markdown-renderer` were outside the
// sweep's world: this file's subjects, plus the mermaid SVG and PNG exports.
// The gate's roots are now derived from package.json's `workspaces` field
// (tools/source-roots.mjs) and asserted to cover every package.
//
// WHAT THIS TEST ASSERTS
// ----------------------
// The same property P0-167 settled on, because it is the only one that means
// anything: THE BYTES REACH THE SHELL'S WRITER. Spying on `createElement('a')`
// and asserting a click is the test the repo already had, and it passed for the
// entire life of the bug — building an anchor and clicking it is precisely what
// the broken code did. So each test installs `rigrun.file.saveFile` (the real
// bridge key, pinned against the preload by
// apps/desktop/src/lib/__tests__/bridge-keys-are-real.test.ts) and asserts it
// was called with the right name and the right bytes. Reverting any call site
// to the anchor leaves that recorder empty.
//
// Second property: CANCEL IS ITS OWN ANSWER and reaches the screen as text. A
// call site that renders nothing on cancel is indistinguishable, to the person
// looking at it, from the no-op being fixed.
//
// Third, for the PNG path only: every way it can fail SAYS SO. That handler had
// five bare `return`s out of callbacks — no `<svg>`, no 2D context, a null from
// `toBlob`, an `Image` that would not decode — i.e. five ways to press the
// button and get nothing, indistinguishable from the silent no-op.
//
// SAFETY: `fetch` is replaced with a recorder that THROWS. A live backend may
// be listening on :8787 and nothing here may touch it. A stub returning a fake
// success would also hide a call site still reaching the network, so throwing
// is both the safe choice and the strict one.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

// --- the network, disarmed ---------------------------------------------------

const wire: string[] = [];

/** Records the URL and refuses. Never a fake success. */
function recordAndThrow(input: RequestInfo | URL): never {
  wire.push(String(input instanceof Request ? input.url : input));
  throw new Error('NETWORK BLOCKED IN TEST');
}

// --- mermaid, stubbed --------------------------------------------------------
//
// The real package is a megabyte of layout engine and is not the subject. What
// matters is that MermaidBlock reaches its success branch so the export buttons
// exist to be pressed.
vi.mock('mermaid', () => ({
  default: {
    initialize: vi.fn(),
    render: vi.fn(async (id: string) => ({
      svg: `<svg id="${id}" width="100" height="50"><rect width="10" height="10"/></svg>`,
    })),
  },
}));

// --- the syntax highlighter, stubbed ----------------------------------------
//
// CodeBlock awaits it before first paint; the highlighting is not the subject
// and loading real grammars in jsdom is slow and network-shaped.
vi.mock('@rigrun/syntax-highlighter', () => ({
  highlight: vi.fn(async ({ code }: { code: string }) => ({
    html: `<pre><code>${code}</code></pre>`,
    grammarLoaded: true,
  })),
}));

import { CodeBlock } from '../components/CodeBlock';
import { MermaidBlock } from '../components/MermaidBlock';
import { SAVE_CANCELLED_NOTICE } from '@rigrun/shared/save-outcome';

// --- the shell's writer, recorded --------------------------------------------

type BridgeCall = { filename: string; bytes: Uint8Array };
let bridgeCalls: BridgeCall[] = [];

/** Install `rigrun.file.saveFile` and choose what it answers. */
function installWriter(answer: 'written' | 'cancelled' | 'failed') {
  (globalThis as { rigrun?: unknown }).rigrun = {
    file: {
      saveFile: (filename: string, bytes: Uint8Array) => {
        bridgeCalls.push({ filename, bytes });
        if (answer === 'written') {
          return Promise.resolve({ status: 'written', path: `C:\\Users\\alice\\Desktop\\${filename}` });
        }
        if (answer === 'cancelled') return Promise.resolve({ status: 'cancelled' });
        return Promise.resolve({ status: 'failed', reason: 'disk is full' });
      },
    },
  };
}

/** The packaged renderer's origin. Where `<a download>` writes nothing. */
function onCustomScheme() {
  Object.defineProperty(globalThis, 'location', {
    value: { protocol: 'app:', href: 'app://localhost/' },
    configurable: true,
    writable: true,
  });
}

let realLocation: PropertyDescriptor | undefined;
let anchorClicks: string[] = [];

beforeEach(() => {
  wire.length = 0;
  bridgeCalls = [];
  anchorClicks = [];
  realLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  vi.stubGlobal('fetch', vi.fn(recordAndThrow));

  // Record any anchor click, so a call site that quietly went back to the old
  // mechanism is visible rather than merely failing the bridge assertion.
  const origCreate = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
    const el = origCreate(tag);
    if (tag === 'a') {
      (el as HTMLAnchorElement).click = () => {
        anchorClicks.push((el as HTMLAnchorElement).download);
      };
    }
    return el;
  }) as typeof document.createElement);

  if (!URL.createObjectURL) {
    Object.defineProperty(URL, 'createObjectURL', { value: () => 'blob:stub', writable: true });
  }
  if (!URL.revokeObjectURL) {
    Object.defineProperty(URL, 'revokeObjectURL', { value: () => {}, writable: true });
  }
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (globalThis as { rigrun?: unknown }).rigrun;
  if (realLocation) Object.defineProperty(globalThis, 'location', realLocation);
});

// ---------------------------------------------------------------------------
// (1) CodeBlock — the button that was measured writing nothing
// ---------------------------------------------------------------------------

describe('P0-203: the code block Save hands the bytes to the shell, not to an anchor', () => {
  const PY = 'print("hello")\n';

  it('the code arrives at rigrun.file.saveFile', async () => {
    installWriter('written');
    render(<CodeBlock code={PY} language="python" />);

    fireEvent.click(screen.getByRole('button', { name: 'Save as file' }));

    await waitFor(() => expect(bridgeCalls).toHaveLength(1));
    expect(new TextDecoder().decode(bridgeCalls[0].bytes)).toBe(PY);

    // FALSIFICATION: restore the `<a download>` and this stays empty while the
    // anchor recorder fills up.
    expect(anchorClicks).toEqual([]);
    // Nothing here may touch a live :8787.
    expect(wire).toEqual([]);
  });

  it('names the file by EXTENSION, not by language — `code.py`, never `code.python`', async () => {
    installWriter('written');
    render(<CodeBlock code={PY} language="python" />);
    fireEvent.click(screen.getByRole('button', { name: 'Save as file' }));

    await waitFor(() => expect(bridgeCalls).toHaveLength(1));
    // P3-316(4). content-panel-code.tsx interpolated the language itself and
    // offered `code.python`, which no OS opens with the editor the user means.
    expect(bridgeCalls[0].filename).toBe('code.py');
  });

  it('an unknown language falls back to .txt rather than inventing an extension', async () => {
    installWriter('written');
    render(<CodeBlock code="???" language="brainfuck" />);
    fireEvent.click(screen.getByRole('button', { name: 'Save as file' }));

    await waitFor(() => expect(bridgeCalls).toHaveLength(1));
    expect(bridgeCalls[0].filename).toBe('code.txt');
  });

  it('a dismissed save dialog is rendered as a cancellation, not as silence', async () => {
    installWriter('cancelled');
    render(<CodeBlock code={PY} language="python" />);
    fireEvent.click(screen.getByRole('button', { name: 'Save as file' }));

    const status = await screen.findByRole('status');
    expect(status.textContent).toBe(SAVE_CANCELLED_NOTICE);
    // Cancel is not an error and must not be announced as one.
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('a successful save names the path the shell wrote', async () => {
    installWriter('written');
    render(<CodeBlock code={PY} language="python" />);
    fireEvent.click(screen.getByRole('button', { name: 'Save as file' }));

    const status = await screen.findByRole('status');
    expect(status.textContent).toContain('code.py');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('a write that failed is an alert carrying the writer’s reason', async () => {
    installWriter('failed');
    render(<CodeBlock code={PY} language="python" />);
    fireEvent.click(screen.getByRole('button', { name: 'Save as file' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('disk is full');
  });

  it('on app:// with no bridge it REFUSES on screen instead of doing nothing', async () => {
    onCustomScheme();
    delete (globalThis as { rigrun?: unknown }).rigrun;

    render(<CodeBlock code={PY} language="python" />);
    fireEvent.click(screen.getByRole('button', { name: 'Save as file' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/cannot write files/i);
    // The configuration that produced the bug: no anchor was clicked.
    expect(anchorClicks).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// (1b) The other silent-success path the same sweep turned up
// ---------------------------------------------------------------------------

describe('P0-203: a copy that did not happen is not announced as one', () => {
  /** Clipboard API absent/refused, so the legacy fallback is what runs. */
  function noClipboardApi() {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: () => Promise.reject(new Error('not allowed')) },
    });
  }

  /** jsdom implements no `execCommand`, so it is installed rather than spied. */
  function legacyCopyAnswers(result: boolean) {
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: () => result,
    });
  }

  it('reports a refusal instead of showing "Copied!"', async () => {
    noClipboardApi();
    // The legacy command answers FALSE — unsupported, or refused without a user
    // gesture, which is precisely the situation the fallback exists for.
    legacyCopyAnswers(false);

    render(<CodeBlock code="x = 1" language="python" />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy code' }));

    // FALSIFICATION: ignore execCommand's return and call setCopied(true)
    // unconditionally, and this alert never appears while the button claims
    // success over a clipboard that still holds something else.
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/could not be copied/i);
    expect(screen.queryByRole('button', { name: 'Copied!' })).not.toBeInTheDocument();
  });

  it('still announces a copy that DID happen', async () => {
    noClipboardApi();
    legacyCopyAnswers(true);

    render(<CodeBlock code="x = 1" language="python" />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy code' }));

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Copied!' })).toBeInTheDocument(),
    );
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// (2) MermaidBlock — the other two the sweep never saw
// ---------------------------------------------------------------------------

/** Give jsdom just enough canvas + Image for the PNG path to complete. */
function installRasteriser(opts: { blob: Blob | null; decodes?: boolean } = { blob: new Blob(['png']) }) {
  const decodes = opts.decodes ?? true;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    (() => ({ scale: vi.fn(), drawImage: vi.fn() })) as never,
  );
  Object.defineProperty(HTMLCanvasElement.prototype, 'toBlob', {
    configurable: true,
    writable: true,
    value: (cb: (b: Blob | null) => void) => cb(opts.blob),
  });
  class FakeImage {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    width = 100;
    height = 50;
    set src(_value: string) {
      queueMicrotask(() => {
        if (decodes) this.onload?.();
        else this.onerror?.();
      });
    }
  }
  vi.stubGlobal('Image', FakeImage);
}

const DIAGRAM = 'graph TD; A-->B;';

async function renderedMermaid() {
  render(<MermaidBlock code={DIAGRAM} />);
  // RENDER_DEBOUNCE_MS is 400ms and the mermaid stub resolves after it.
  return screen.findByRole('button', { name: 'Export SVG' }, { timeout: 5000 });
}

describe('P0-203: the mermaid exports write through the shell', () => {
  it('the SVG export sends the diagram to rigrun.file.saveFile', async () => {
    installWriter('written');
    const btn = await renderedMermaid();
    fireEvent.click(btn);

    await waitFor(() => expect(bridgeCalls).toHaveLength(1));
    expect(bridgeCalls[0].filename).toBe('diagram.svg');
    expect(new TextDecoder().decode(bridgeCalls[0].bytes)).toContain('<svg');
    expect(anchorClicks).toEqual([]);
    expect(wire).toEqual([]);
  });

  it('a dismissed SVG save is rendered as a cancellation', async () => {
    installWriter('cancelled');
    const btn = await renderedMermaid();
    fireEvent.click(btn);

    const status = await screen.findByRole('status');
    expect(status.textContent).toBe(SAVE_CANCELLED_NOTICE);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('the PNG export sends the rasterised bytes to rigrun.file.saveFile', async () => {
    installWriter('written');
    installRasteriser({ blob: new Blob(['PNGDATA']) });
    await renderedMermaid();
    fireEvent.click(screen.getByRole('button', { name: 'Export PNG' }));

    await waitFor(() => expect(bridgeCalls).toHaveLength(1));
    expect(bridgeCalls[0].filename).toBe('diagram.png');
    expect(new TextDecoder().decode(bridgeCalls[0].bytes)).toBe('PNGDATA');
    expect(anchorClicks).toEqual([]);
  });

  it('a PNG that cannot be rasterised SAYS SO instead of returning quietly', async () => {
    installWriter('written');
    // `toBlob` handing back null was one of five bare `return`s in this handler.
    installRasteriser({ blob: null });
    await renderedMermaid();
    fireEvent.click(screen.getByRole('button', { name: 'Export PNG' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/could not be rasterised/i);
    expect(bridgeCalls).toEqual([]);
  });

  it('an image that will not decode SAYS SO instead of hanging silently', async () => {
    installWriter('written');
    installRasteriser({ blob: new Blob(['x']), decodes: false });
    await renderedMermaid();
    fireEvent.click(screen.getByRole('button', { name: 'Export PNG' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/could not be rasterised/i);
    expect(bridgeCalls).toEqual([]);
  });
});
