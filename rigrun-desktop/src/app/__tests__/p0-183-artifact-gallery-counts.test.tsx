// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-183 -- the other half of "prove the artifact surface works".
//
// The field report paired "a fenced code block renders as nothing" with "the
// Artifacts view reports 0 artifacts", and the second is not a gallery bug: the
// count is a pure function of what GET /v1/artifacts returns, and the backend
// had rejected the markers it then emitted as text (artifact_parser.go's
// loud-failure path) -- which the bubble's stripper deleted along with the rest
// of the answer. So nothing about the gallery needed fixing; what was missing
// was any run in which artifacts existed AND the answer survived to be seen.
//
// This asserts the gallery half for the same two PATHED artifacts the bubble
// test renders cards for (art_greet01 / art_readme1, src/greet.py + README.md):
// given those two rows, the header reads "2 artifacts" and not "0 artifacts".
//
// The bubble half lives in
// apps/desktop/src/features/chat/components/__tests__/
// p0-183-code-blocks-render.test.tsx. They are two files because a module under
// apps/desktop/src may not import back into src/ (source-roots.test.ts), and an
// artificial relative crossing would be worse than two honest files.
//
// SAFETY: `apiFetch` is mocked. No request leaves this process -- a real
// backend may be listening on :8787 and this suite must not touch it.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, waitFor } from '@testing-library/react';

const apiCalls: string[] = [];
let galleryRows: unknown[] = [];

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
    apiFetch: vi.fn(async (path: string) => {
      apiCalls.push(path);
      return { artifacts: galleryRows, total: galleryRows.length };
    }),
    getBackendUrl: () => 'http://127.0.0.1:1',
    getBackendUrlAsync: async () => 'http://127.0.0.1:1',
    API_BASE: 'http://127.0.0.1:1/api/v1',
    getApiBaseLive: () => 'http://127.0.0.1:1/api/v1',
    // P0-218: NOT in this file's original hand-list, and added deliberately.
    // Under `...actual` an export nobody names is the REAL one, and this is a
    // function that opens a socket. It throws rather than returning a benign
    // value so that an unstubbed call is a visible failure, not a quiet nothing.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
}));

import ArtifactsPage from '../artifacts/page';

/** The shape GET /v1/artifacts returns for the two-file project answer. */
const TWO_PATHED_ARTIFACTS = [
  {
    id: 'art_greet01',
    conversation_id: 'conv_1',
    conversation_title: 'Tiny project',
    type: 'code',
    title: 'Greeter',
    classification: 'unclassified',
    current_version: 1,
    versions: [
      {
        id: 'art_greet01',
        version: 1,
        content: ['def greet(name):', '    return name', ''].join('\n'),
        language: 'python',
        title: 'Greeter',
        created_at: '2026-09-11T10:00:00Z',
      },
    ],
    created_at: '2026-09-11T10:00:00Z',
    updated_at: '2026-09-11T10:00:00Z',
  },
  {
    id: 'art_readme1',
    conversation_id: 'conv_1',
    conversation_title: 'Tiny project',
    type: 'document',
    title: 'Readme',
    classification: 'unclassified',
    current_version: 1,
    versions: [
      {
        id: 'art_readme1',
        version: 1,
        content: ['# Greet', ''].join('\n'),
        title: 'Readme',
        created_at: '2026-09-11T10:00:00Z',
      },
    ],
    created_at: '2026-09-11T10:00:00Z',
    updated_at: '2026-09-11T10:00:00Z',
  },
];

beforeEach(() => {
  apiCalls.length = 0;
  galleryRows = [];
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('P0-183: the Artifacts view counts the artifacts a turn produced', () => {
  it('reads "2 artifacts" for the two pathed artifacts of one answer', async () => {
    galleryRows = TWO_PATHED_ARTIFACTS;

    const { container } = render(<ArtifactsPage />);

    await waitFor(() => expect(apiCalls).toContain('/artifacts'));
    await waitFor(() => expect(container.textContent).toContain('2 artifacts'));
    expect(container.textContent).not.toContain('0 artifacts');

    // Both titles are on the page, so the count is not a number beside an
    // empty list.
    expect(container.textContent).toContain('Greeter');
    expect(container.textContent).toContain('Readme');
  });

  it('still reads "0 artifacts" when the backend really has none (control)', async () => {
    galleryRows = [];

    const { container } = render(<ArtifactsPage />);

    await waitFor(() => expect(apiCalls).toContain('/artifacts'));
    await waitFor(() => expect(container.textContent).toContain('0 artifacts'));
  });
});
