// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * P3-52 — typing a word that MATCHES something replaced the whole window with
 * "Something went wrong".
 *
 * THE FIELD-NAME SPLIT, measured on both sides
 * --------------------------------------------
 * `GET /api/v1/conversations/search` is served by `handleSearchConversations`,
 * which builds `SearchResultResponse{ConversationResponse, Score, Highlight}`.
 * `ConversationResponse` serialises the conversation's title as **`summary`**
 * (conversation_handlers.go — `Summary string \`json:"summary"\``), and there is
 * no `title` and no `preview` anywhere in that struct.
 *
 * The client renders `highlightMatch(result.title, query)`, and `highlightMatch`
 * opens with `text.toLowerCase()`. So every matching row threw a TypeError
 * INSIDE RENDER, and the only ErrorBoundary above it wraps the whole
 * authenticated shell — which is why the chat pane died along with the sidebar.
 *
 * THE INVERSION THAT LET IT SHIP
 * ------------------------------
 * A query with ZERO results renders "No conversations found" and is completely
 * fine. Only a query that FINDS something crashes. Any smoke test that searched
 * for a nonsense string passed, which is presumably what happened.
 *
 * WHERE IT IS FIXED
 * -----------------
 * Two places, deliberately, because they are two different defects:
 *
 *  1. `highlightMatch` is made total — a renderer that crashes the application
 *     on an unexpected value is a bug independently of what fed it.
 *  2. The wire object is NORMALISED ONCE, at the response boundary, so the
 *     component's `SearchResult` always has the `title` its type promises. The
 *     field-name split is the root cause; without this the next reader of
 *     `result.title` reintroduces the row.
 *
 * A decode/repair pass at the render site would have fixed neither.
 */

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, act, cleanup, waitFor } from '@testing-library/react';

const apiFetchMock = vi.fn();

// P0-218: spread the real module, override only the network.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    getBackendUrlAsync: async () => 'http://127.0.0.1:8080',
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P3-52: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { ConversationSearch } from '../ConversationSearch';

/**
 * EXACTLY what the Go handler emits for a match — `summary`, no `title`, no
 * `preview`, `score: 0` and no `highlight` (the chat-backed adapter sets
 * Score 0 and leaves Highlight empty, and `omitempty` then drops the key).
 *
 * Hand-built rather than fetched so this test is hermetic, and kept honest by
 * `pins the server's field name` below, which reads the Go source.
 */
const WIRE_ROW_FROM_GO = {
  id: 'conv-42',
  summary: 'Rust ownership rules',
  model: 'auto',
  created_at: '2026-09-01T10:00:00Z',
  updated_at: '2026-09-02T10:00:00Z',
  message_count: 12,
  score: 0,
};

/** An ErrorBoundary standing in for the app-level one, so a render throw is
 *  observable as a replaced tree rather than an unhandled error. */
class Boundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    if (this.state.error) {
      return <div data-testid="crashed">Something went wrong: {this.state.error.message}</div>;
    }
    return this.props.children;
  }
}

beforeEach(() => {
  apiFetchMock.mockReset();
  vi.useFakeTimers({ shouldAdvanceTime: true });
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

async function typeAndSettle(text: string) {
  const input = screen.getByPlaceholderText('Search conversations...');
  await act(async () => {
    fireEvent.change(input, { target: { value: text } });
  });
  // The component debounces by 300ms before it calls the endpoint.
  await act(async () => {
    vi.advanceTimersByTime(400);
    await Promise.resolve();
  });
}

describe('P3-52 — a matching search result does not crash the application', () => {
  it('renders the match instead of throwing, with the title the server actually sent', async () => {
    apiFetchMock.mockResolvedValue({ items: [WIRE_ROW_FROM_GO] });

    render(
      <Boundary>
        <ConversationSearch onSelect={() => {}} />
      </Boundary>,
    );

    await typeAndSettle('Rust');

    // The window is still the search, not an error page.
    expect(screen.queryByTestId('crashed')).toBeNull();

    // And the row carries the text the server sent under `summary`, with the
    // matched substring split out by the highlighter.
    await waitFor(() => {
      expect(screen.getByRole('option')).toBeTruthy();
    });
    expect(screen.getByRole('option').textContent).toContain('Rust');
    expect(screen.getByRole('option').textContent).toContain('ownership rules');
  });

  it('the zero-result path still behaves — this is the half that always worked', async () => {
    apiFetchMock.mockResolvedValue({ items: [] });

    render(
      <Boundary>
        <ConversationSearch onSelect={() => {}} />
      </Boundary>,
    );

    await typeAndSettle('zzzzznothing');

    expect(screen.queryByTestId('crashed')).toBeNull();
    expect(screen.getByText('No conversations found')).toBeTruthy();
  });

  it('a row with NEITHER title nor summary still renders, and is still selectable', async () => {
    // A genuinely untitled conversation: `summary` is "" on the wire. The row
    // must survive, because losing the ability to open it is a worse outcome
    // than an unnamed row.
    apiFetchMock.mockResolvedValue({
      items: [{ ...WIRE_ROW_FROM_GO, summary: '' }],
    });
    const onSelect = vi.fn();

    render(
      <Boundary>
        <ConversationSearch onSelect={onSelect} />
      </Boundary>,
    );

    await typeAndSettle('Rust');

    expect(screen.queryByTestId('crashed')).toBeNull();
    await waitFor(() => expect(screen.getByRole('option')).toBeTruthy());
    fireEvent.click(screen.getByRole('option'));
    expect(onSelect).toHaveBeenCalledWith('conv-42');
  });

  it('a future response that DOES carry `title` is preferred over `summary`', async () => {
    // The normaliser must not become the reason the field split can never be
    // closed on the server: if `title` arrives it wins.
    apiFetchMock.mockResolvedValue({
      items: [{ ...WIRE_ROW_FROM_GO, title: 'Rust borrow checker', summary: 'stale summary' }],
    });

    render(
      <Boundary>
        <ConversationSearch onSelect={() => {}} />
      </Boundary>,
    );

    await typeAndSettle('Rust');

    await waitFor(() => expect(screen.getByRole('option')).toBeTruthy());
    expect(screen.getByRole('option').textContent).toContain('Rust borrow checker');
    expect(screen.getByRole('option').textContent).not.toContain('stale summary');
  });

  it('pins the server field name this normalisation exists for', async () => {
    // Cross-module assertion, P3-361's pattern: the client-side repair is only
    // correct while the Go handler really does serialise the title as
    // `summary`. When someone closes the split at the source this fails and
    // says the repair can be retired — rather than leaving a silent mapping
    // nobody can justify.
    const fs = await import('node:fs');
    const path = await import('node:path');
    const go = fs.readFileSync(
      path.join(
        __dirname,
        '..', '..', '..', '..', '..', '..', '..', '..',
        'go-server', 'internal', 'server', 'conversation_handlers.go',
      ),
      'utf8',
    );
    expect(go).toContain('Summary      string     `json:"summary"`');
    // and still no `title` on the response struct
    expect(go).not.toContain('`json:"title"`');
  });
});
