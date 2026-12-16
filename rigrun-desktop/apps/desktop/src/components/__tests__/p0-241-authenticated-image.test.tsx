// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-241, closing P3-67 / P3-76(5) / P3-99(2).
//
// "An image the product renders is one the browser can fetch."
//
// The defect was NOT a wrong URL and NOT wrong auth. Measured in the packaged
// build: `/v1/files/{id}` with no header -> 401 "Include a Bearer token in the
// Authorization header"; the identical URL with the token -> 200 image/png,
// 7,858 bytes. The file was there and the credential was correct. The one
// consumer that could not comply was the one the product used: an `<img>` tag
// cannot send a header.
//
// THE PROPERTY THAT SEPARATES THE TWO IMPLEMENTATIONS, and therefore what these
// tests assert: the fixed one ISSUES A REQUEST. The broken one only ever set an
// attribute. So "a fetch happened, to the right path, and its bytes became the
// src" is exactly what fails when the fix is reverted -- which is the check a
// unit test CAN make. What it cannot make is the browser's own verdict, and
// that is deliberately not claimed here; the `naturalWidth > 0` round trip is
// the e2e instrument, and P0-241's whole lesson is that a passing unit test was
// never the missing evidence.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';

const requestedPaths: string[] = [];
let respondWith: () => Response | Promise<Response> = () =>
  new Response(new Uint8Array([137, 80, 78, 71]), {
    status: 200,
    headers: { 'Content-Type': 'image/png' },
  });

// P0-218: spread the real module, override only the network.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    // FINISH.md P0-218/P0-228. `...actual` makes every export this factory does
    // not name the LIVE one, and `apiFetch` is one of the two functions in
    // lib/api.ts that call fetch(). Inheriting it points this jsdom test at
    // whatever backend the developer happens to be running. It THROWS rather
    // than returning undefined: nothing under test should reach it, and a
    // silent undefined is how an unawaited call becomes an unhandled rejection
    // under a green summary, which is the defect P0-218 exists for.
    apiFetch: vi.fn(async () => {
      throw new Error(
        'p0-241-authenticated-image.test.tsx: apiFetch was called and this test stubs only ' +
          'apiFetchRaw. If the subject now uses apiFetch, give it a real double here.',
      );
    }),
    apiFetchRaw: vi.fn(async (path: string, opts?: { baseUrl?: string }) => {
      // Record the FULL request, base included. Recording only the path is how
      // the /api/v1 double-prefix survived this file's first draft.
      requestedPaths.push(`${opts?.baseUrl ?? '<default-base>'}${path}`);
      return respondWith();
    }),
    getBackendUrl: () => 'http://localhost:8787',
    getBackendUrlAsync: async () => 'http://localhost:8787',
  };
});

import {
  AuthenticatedImage,
  resolveImageSource,
} from '../authenticated-image';

const created: string[] = [];
const revoked: string[] = [];
let nextBlobId = 0;

beforeEach(() => {
  requestedPaths.length = 0;
  created.length = 0;
  revoked.length = 0;
  nextBlobId = 0;
  respondWith = () =>
    new Response(new Uint8Array([137, 80, 78, 71]), {
      status: 200,
      headers: { 'Content-Type': 'image/png' },
    });
  // jsdom implements neither.
  Object.defineProperty(URL, 'createObjectURL', {
    value: () => {
      const u = `blob:rigrun/${nextBlobId++}`;
      created.push(u);
      return u;
    },
    writable: true,
    configurable: true,
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    value: (u: string) => {
      revoked.push(u);
    },
    writable: true,
    configurable: true,
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// 1. The routing decision, without React.
// ---------------------------------------------------------------------------

describe('resolveImageSource', () => {
  const BACKEND = 'http://localhost:8787';

  it('sends an absolute backend URL through the credentialed path', () => {
    expect(resolveImageSource(`${BACKEND}/v1/files/file_abc`, BACKEND)).toEqual({
      kind: 'backend',
      url: `${BACKEND}/v1/files/file_abc`,
    });
  });

  it('keeps the /v1 prefix rather than handing apiFetchRaw a bare path', () => {
    // Found by driving the real thing, not by this test: apiFetchRaw's DEFAULT
    // base is `${backend}/api/v1`, so a bare "/v1/files/x" becomes
    // "/api/v1/v1/files/x" and 404s. The resolver therefore emits a complete
    // URL and the caller passes `baseUrl: ''`.
    expect(resolveImageSource('/v1/files/file_abc', BACKEND)).toEqual({
      kind: 'backend',
      url: `${BACKEND}/v1/files/file_abc`,
    });
  });

  it('leaves a relative path same-origin when no backend is configured', () => {
    // The browser/dev-proxy case: SAME_ORIGIN is '' and the Next rewrite routes
    // it. Prefixing anything here would break that path.
    expect(resolveImageSource('/v1/files/file_abc', '')).toEqual({
      kind: 'backend',
      url: '/v1/files/file_abc',
    });
  });

  it('passes blob: and data: through untouched — those already render', () => {
    // This is the asymmetry that made the bug so confusing to report: the
    // PRE-SEND preview is a blob: URL and always worked, so the image looked
    // fine right up until it was sent.
    expect(resolveImageSource('blob:abc', BACKEND)).toEqual({ kind: 'direct', url: 'blob:abc' });
    expect(resolveImageSource('data:image/png;base64,AA', BACKEND)).toEqual({
      kind: 'direct',
      url: 'data:image/png;base64,AA',
    });
  });

  it('REFUSES a foreign origin rather than sending credentials to it', () => {
    // Without this, the repair would be strictly worse than the defect: a
    // general-purpose credentialed fetcher aimed at whatever origin turned up
    // in a store field, i.e. the user's bearer token posted to a third party.
    expect(resolveImageSource('https://evil.example/x.png', BACKEND)).toEqual({
      kind: 'refused',
      reason: 'foreign-origin',
    });
  });

  it('reports an empty source as empty, not as an error', () => {
    expect(resolveImageSource('', BACKEND)).toEqual({ kind: 'empty' });
    expect(resolveImageSource(null, BACKEND)).toEqual({ kind: 'empty' });
  });
});

// ---------------------------------------------------------------------------
// 2. The component. A request happens; its bytes become the src.
// ---------------------------------------------------------------------------

describe('AuthenticatedImage', () => {
  it('fetches /v1/files/{id} through the credentialed client and renders the blob', async () => {
    render(
      <AuthenticatedImage
        src="http://localhost:8787/v1/files/file_00000000deadbeef"
        alt="a sent photo"
      />,
    );

    // THE assertion. The broken implementation set an attribute and issued no
    // request at all, so this array stayed empty.
    await waitFor(() => {
      expect(requestedPaths).toEqual([
        'http://localhost:8787/v1/files/file_00000000deadbeef',
      ]);
    });

    const img = await screen.findByTestId('authenticated-image');
    await waitFor(() => {
      expect(img.getAttribute('src')).toMatch(/^blob:/);
    });

    // And the src is NOT the bare backend URL — which is the whole defect.
    expect(img.getAttribute('src')).not.toContain('localhost:8787');
  });

  it('revokes the object URL on unmount', async () => {
    const { unmount } = render(
      <AuthenticatedImage src="/v1/files/file_00000000deadbeef" alt="x" />,
    );
    await waitFor(() => expect(created.length).toBe(1));
    unmount();
    expect(revoked).toEqual([created[0]]);
  });

  it('says why instead of falling back to the bare URL when the fetch fails', async () => {
    // "Fuck the fallbacks." A fallback here would re-emit the unauthenticated
    // <img src> this module exists to delete, and the user would be back to a
    // broken icon with nothing said anywhere they can see.
    respondWith = () => {
      throw new Error('Authentication failed');
    };

    render(
      <AuthenticatedImage
        src="http://localhost:8787/v1/files/file_00000000deadbeef"
        alt="a sent photo"
      />,
    );

    const alert = await screen.findByTestId('authenticated-image-error');
    expect(alert.textContent).toContain('Authentication failed');
    expect(screen.queryByTestId('authenticated-image')).toBeNull();
    expect(document.querySelector('img[src*="localhost:8787"]')).toBeNull();
  });

  it('never emits src="" while loading', async () => {
    // An empty src is a request for the current document in several browsers,
    // which turns a loading placeholder into a second page load.
    let release: ((r: Response) => void) | null = null;
    respondWith = () =>
      new Promise<Response>((resolve) => {
        release = resolve;
      });

    render(<AuthenticatedImage src="/v1/files/file_00000000deadbeef" alt="x" />);

    const img = await screen.findByTestId('authenticated-image');
    expect(img.hasAttribute('src')).toBe(false);
    expect(img.getAttribute('data-loading')).toBe('true');

    release!(new Response(new Uint8Array([1]), { status: 200 }));
    await waitFor(() => expect(img.getAttribute('src')).toMatch(/^blob:/));
  });
});

// ---------------------------------------------------------------------------
// 3. THE CLASS GATE.
//
// P3-364's lesson, landed three times now: the instance you notice is rarely
// the worst one. 45E only ever got ONE attachment into a message, so the
// multi-file gallery, the generated-image grid and the file panel were all
// UNMEASURED and carried the same defect. Fixing six call sites does not stop
// a seventh being written next week.
//
// So this asserts the property instead of the instances: NO renderer file
// emits a raw `<img>` tag. Anything that needs one goes through
// AuthenticatedImage, which decides whether the source is fetchable and, if it
// is not, says so out loud.
//
// The allowlist is deliberately per-file and each entry states why it is not
// the defect. An entry that cannot state that is the defect.
// ---------------------------------------------------------------------------

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const SRC_ROOT = join(__dirname, '..', '..');

/**
 * Files permitted to emit a raw `<img>`, each with the reason it is safe.
 * Adding a line here is a decision; make it out loud or use AuthenticatedImage.
 */
const RAW_IMG_ALLOWED: Record<string, string> = {
  'components/authenticated-image.tsx':
    'This IS the component. Its <img> is fed an object URL it fetched itself.',
  'features/chat/components/attachment-thumbnail.tsx':
    'Pre-send previews only. The src is a blob: URL minted locally by ' +
    'attachmentStore from the File the user picked — it never touches the ' +
    'backend, which is exactly why the preview always worked and the sent ' +
    'image did not.',
};

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === '__tests__' || entry === 'node_modules') continue;
      walk(full, out);
    } else if (entry.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Block comments only, replaced by blank lines so reported line numbers
 * stay true.
 *
 * Line comments are deliberately NOT stripped: a regex that removes `//`
 * cannot tell a comment from the middle of `http://127.0.0.1`, which is
 * exactly how P3-365's first repair broke -- and no `<img` has ever
 * appeared after a `//` on a line that also begins with one.
 */
function stripBlockComments(src: string): string {
  return src.replace(
    /\/\*[\s\S]*?\*\//g,
    (m) => '\n'.repeat((m.match(/\n/g) ?? []).length),
  );
}

describe('P0-241 class gate: no renderer file emits a raw <img>', () => {
  it('finds the files it is supposed to be scanning', () => {
    // Exit 2, not exit 0. A gate whose input did not resolve to something real
    // reports that it could not check — it does not report "clean".
    const files = walk(SRC_ROOT);
    expect(files.length, `no .tsx found under ${SRC_ROOT}`).toBeGreaterThan(20);
    for (const rel of Object.keys(RAW_IMG_ALLOWED)) {
      const abs = join(SRC_ROOT, ...rel.split('/'));
      expect(
        files.includes(abs),
        `allowlist entry ${rel} does not exist; the gate is stale`,
      ).toBe(true);
    }
  });

  it('every raw <img> is allowlisted with a stated reason', () => {
    const offenders: string[] = [];

    for (const file of walk(SRC_ROOT)) {
      const rel = relative(SRC_ROOT, file).split(sep).join('/');
      const src = stripBlockComments(readFileSync(file, 'utf8'));
      src.split('\n').forEach((line, i) => {
        // A JSX element, not the string "<img" inside prose or a comment.
        //
        // The line-start test alone is NOT enough, and Wave 47 proved it:
        // a WRAPPED block comment puts `<img> could. This was P0-241
        // again...` at the START of a continuation line, so this gate
        // reported content-panel-file.tsx:786 -- a sentence ABOUT the
        // defect -- as the defect. The same false positive 47F and 47H
        // each found in their own gates in the same wave, and the same
        // fix: read code, not the text around it (P3-365).
        if (!/^\s*<img[\s/>]/.test(line)) return;
        if (RAW_IMG_ALLOWED[rel]) return;
        offenders.push(`${rel}:${i + 1}`);
      });
    }

    expect(
      offenders,
      'These render a raw <img>. If the src is a backend URL the browser ' +
        'cannot fetch it — /v1/files/{id} needs a bearer token no <img> can ' +
        'send (P0-241). Use AuthenticatedImage, or add an allowlist entry ' +
        'saying why this one is not a backend resource.',
    ).toEqual([]);
  });
});
