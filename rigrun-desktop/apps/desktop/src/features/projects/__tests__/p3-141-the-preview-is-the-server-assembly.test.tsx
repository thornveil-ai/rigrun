// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-141 -- THE CONTEXT PREVIEW OVERSTATED WHAT THE MODEL RECEIVES
 * BY 14x, UNDER COPY ASSERTING THE OPPOSITE.
 *
 * The header read `938948 chars (~234737 tokens)`; the server's own assembly
 * of the same project was 66,864 bytes, because injection is capped at 64 KB
 * with `[... content truncated ...]` and `[N additional document(s) omitted
 * due to size limits]` notices the preview never showed. Its footer states
 * "This context is automatically prepended to the message history."
 *
 * The preview was also a SECOND implementation, emitting `### name` where the
 * server emits `--- Document: name (type) ---`, so even its shape was not what
 * ships. `GET /projects/{id}/context` exists and now returns
 * `assembled_context`, produced by the same `storage.AssembleProjectContext`
 * the chat path calls.
 *
 * THE THREE CASES, and the third is the one that keeps the fix honest:
 *   1. What the server assembled is what is rendered -- notices included.
 *   2. The character count is taken from THAT string, not from the documents.
 *   3. A failed request shows a failure. Falling back to the local assembly
 *      would put the 14x number back on screen on exactly the day nobody could
 *      check it.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';

const apiFetch = vi.fn();

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...a: unknown[]) => apiFetch(...a),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { ProjectContextPanel } from '../project-context-panel';
import { useProjectStore } from '@/stores/projectStore';

const PROJECT_ID = 'proj-1';

/** What the server really emits, truncation notices and all. */
const SERVER_ASSEMBLY =
  '## Project Context Documents\n' +
  '--- Document: contract.pdf (text) ---\n' +
  'the first sixty-four kilobytes of it\n' +
  '[... content truncated ...]\n' +
  '\n[3 additional document(s) omitted due to size limits]\n';

function seedProject(): void {
  useProjectStore.setState({
    projects: new Map([
      [
        PROJECT_ID,
        {
          id: PROJECT_ID,
          name: 'Contracts',
          description: '',
          color: '#4DACB0',
          icon: 'folder',
          classification: 'unclassified',
          custom_instructions: 'Be terse.',
          system_prompt_prefix: '',
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
        },
      ],
    ]),
    // Four large documents: the client-side assembly would report all of them.
    documents: new Map([
      [
        PROJECT_ID,
        ['a', 'b', 'c', 'd'].map((id) => ({
          id,
          project_id: PROJECT_ID,
          name: `${id}.txt`,
          content: 'x'.repeat(200_000),
          content_type: 'text',
          size_bytes: 200_000,
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
        })),
      ],
    ]),
  } as never);
}

function openPreview(): void {
  render(<ProjectContextPanel projectId={PROJECT_ID} />);
  fireEvent.click(screen.getByText(/Context Preview/i));
}

beforeEach(() => {
  apiFetch.mockReset();
  seedProject();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('P3-141 the preview is the server assembly', () => {
  it("renders the server's string, truncation notices included", async () => {
    apiFetch.mockImplementation(async (path: string) => {
      if (path === `/projects/${PROJECT_ID}/context`) {
        return { assembled_context: SERVER_ASSEMBLY };
      }
      return { documents: [] };
    });

    openPreview();

    await waitFor(() => {
      expect(screen.getByText(/additional document\(s\) omitted due to size limits/i)).toBeTruthy();
    });
    expect(
      screen.getByText(/content truncated/i),
      'the omission is the half a user most needs and the one the old preview hid',
    ).toBeTruthy();
  });

  it('counts the characters of what is SENT, not of what was uploaded', async () => {
    apiFetch.mockImplementation(async (path: string) =>
      path === `/projects/${PROJECT_ID}/context`
        ? { assembled_context: SERVER_ASSEMBLY }
        : { documents: [] },
    );

    openPreview();

    await waitFor(() => {
      expect(screen.getByText(`${SERVER_ASSEMBLY.length} chars (~${Math.ceil(SERVER_ASSEMBLY.length / 4)} tokens)`)).toBeTruthy();
    });

    // 800,000 characters of documents are in the store. A count derived from
    // them rather than from the injection is the whole row.
    expect(
      screen.queryByText(/800000 chars|8000\d\d chars/),
      'the header is counting the uploads again',
    ).toBeNull();
  });

  it('says it could not ask, rather than answering from the client', async () => {
    apiFetch.mockImplementation(async (path: string) => {
      if (path === `/projects/${PROJECT_ID}/context`) {
        throw new Error('backend is not reachable');
      }
      return { documents: [] };
    });

    openPreview();

    await waitFor(() => {
      expect(screen.getByText(/could not read this project's assembled context/i)).toBeTruthy();
    });
    expect(
      screen.queryByText(/chars \(~/),
      'a number was shown for an assembly nobody was able to read',
    ).toBeNull();
  });
});
