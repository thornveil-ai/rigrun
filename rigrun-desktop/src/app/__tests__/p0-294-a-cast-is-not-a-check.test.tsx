// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-294 -- the highest-cost instance of "a cast is not a check".
//
// apiFetch, called with a type argument, is `await res.json()` with a
// TypeScript cast on it -- written without the angle bracket here because
// ratchet-gate counts the spelling and a comment about the class is not an
// instance of it. 127 call
// sites use it and the ratchet holds that number while the real cure -- a guard
// GENERATED from the same OpenAPI spec the client types come from -- is built.
// This file is about the one instance whose blast radius is not the feature:
//
//   src/app/artifacts/page.tsx dereferences `a.title.toLowerCase()`,
//   `a.conversation_title.toLowerCase()` and `latest.content.toLowerCase()`
//   inside a useMemo, i.e. DURING RENDER. One row missing a string field is a
//   TypeError thrown out of a render pass, which takes the gallery and the
//   shell around it, not just the list.
//
// SEARCH IS THE TRIGGER and that is why it was survivable enough to ship: the
// memo returns early on an empty query, so a malformed row sits harmlessly in
// the gallery until the user types one character.
//
// WHAT THIS FILE CANNOT SEE: the other 126 call sites. It is deliberately one
// boundary, and the row's own conclusion -- do not chase 127 sites, generate
// the guard -- is unchanged by it.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, waitFor, screen, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

let galleryRows: unknown[] = [];

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn(async () => ({ artifacts: galleryRows, total: galleryRows.length })),
    getBackendUrl: () => 'http://127.0.0.1:1',
    getBackendUrlAsync: async () => 'http://127.0.0.1:1',
    API_BASE: 'http://127.0.0.1:1/api/v1',
    getApiBaseLive: () => 'http://127.0.0.1:1/api/v1',
    apiFetchRaw: vi.fn(async () => {
      throw new Error('apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
}));

import ArtifactsPage from '../artifacts/page';

/** A well-formed row, so the gallery has something real to render beside the bad one. */
const GOOD = {
  id: 'art_ok',
  conversation_id: 'conv_1',
  conversation_title: 'Tiny project',
  type: 'code',
  title: 'Greeter',
  classification: 'unclassified',
  current_version: 1,
  versions: [
    {
      id: 'art_ok',
      version: 1,
      content: 'def greet(name):\n    return name\n',
      language: 'python',
      title: 'Greeter',
      created_at: '2026-09-11T10:00:00Z',
    },
  ],
  created_at: '2026-09-11T10:00:00Z',
  updated_at: '2026-09-11T10:00:00Z',
};

/** The server answered 200 with a row that is missing every string the render reads. */
const MALFORMED = {
  id: 'art_bad',
  conversation_id: 'conv_1',
  type: 'code',
  classification: 'unclassified',
  current_version: 1,
  versions: [{ id: 'art_bad', version: 1, created_at: '2026-09-11T10:00:00Z' }],
  created_at: '2026-09-11T10:00:00Z',
  updated_at: '2026-09-11T10:00:00Z',
};

beforeEach(() => {
  galleryRows = [];
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('P0-294 -- one malformed artifact row does not take the shell down', () => {
  it('renders the gallery, and SEARCHING it does not throw', async () => {
    galleryRows = [GOOD, MALFORMED];
    const user = userEvent.setup();

    // A render error in React is rethrown to the host. Catching it here rather
    // than letting vitest report it as an unhandled error is what makes this a
    // FAILURE with a reason instead of noise beside a green file.
    const thrown: unknown[] = [];
    const onError = (e: ErrorEvent) => {
      thrown.push(e.error ?? e.message);
      e.preventDefault();
    };
    window.addEventListener('error', onError);

    try {
      render(<ArtifactsPage />);
      await waitFor(() => {
        expect(screen.queryByText(/loading/i)).toBeNull();
      });

      // THE MUTATION APPLIED: both rows really did reach the component.
      //
      // Measured while falsifying this: without the guard the page renders
      // NOTHING AT ALL -- `document.body.textContent` is the empty string and
      // the TypeError is `Cannot read properties of undefined (reading
      // 'replace')`, thrown by the card's title formatter. So the crash lands
      // at FIRST RENDER, earlier than the row's own account of it (which named
      // the search memo). Both are the same defect; the row understated it.
      expect(document.body.textContent, 'the page rendered nothing: a row killed the first render')
        .not.toBe('');
      const search = document.querySelector('input[type="search"], input[type="text"]');
      expect(search, 'COULD NOT CHECK: the gallery rendered no search box').toBeTruthy();

      await act(async () => {
        await user.type(search as HTMLElement, 'greet');
      });

      expect(thrown, 'a row missing a string field threw out of a render pass').toEqual([]);
      // The good row still matches, so the guard did not empty the gallery.
      expect(screen.getByText('Greeter')).toBeInTheDocument();
    } finally {
      window.removeEventListener('error', onError);
    }
  });

  it('keeps the malformed row rather than hiding the user\'s data', async () => {
    galleryRows = [GOOD, MALFORMED];
    render(<ArtifactsPage />);
    await waitFor(() => {
      expect(screen.queryByText(/loading/i)).toBeNull();
    });
    // The header counts what the gallery is HOLDING. Coercing a row is not the
    // same as discarding it, and discarding would answer a rendering defect by
    // deleting something the user made.
    await waitFor(() => {
      expect(document.body.textContent).toMatch(/2\s+artifacts/i);
    });
  });
});
