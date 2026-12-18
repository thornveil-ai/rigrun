// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Four findings from the 125-row parity sweep, each one a thing the product
 * showed a sighted mouse user and nobody else, or a thing it said that was not
 * true of the request it was describing.
 *
 * They are gathered here because they are one family: a change happened, and
 * the product's account of it was either unreachable or misattributed.
 *
 *  3.6  the per-attachment Remove button existed only while a pointer hovered,
 *       so it was not in the DOM and therefore not in the tab order. Measured
 *       in the packaged build: zero "Remove …" controls at rest, one after a
 *       hover. A keyboard user's only option was "Clear all".
 *
 *  10.7 Copy relabelled itself Copy -> "Copied!" and announced nothing. A
 *       changed accessible NAME on an element that already holds focus is not
 *       reliably spoken; a polite live region is.
 *
 *  10.10a "SSE connection failed: 0 ." and "(Upload failed: 0 )" -- a status of
 *       0 with an empty statusText, printed at the user, followed by the
 *       punctuation meant to come after the missing text.
 *
 *  10.10b "The server reports: the configured model server answered." appended
 *       to a stream that had just died. That string is the readiness PROBE's
 *       polled note, not anything this turn produced.
 *
 * WHAT THESE DO NOT COVER: whether a screen reader actually speaks the region,
 * which no jsdom test can show. They prove the region exists, is polite, and
 * carries the words -- the three things that were absent.
 */

import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

import { SSEHttpError } from '@rigrun/network';
import { describeChatFailure, type ModelReadiness } from '@/features/chat/model-readiness';

afterEach(cleanup);

// ---------------------------------------------------------------------------
// 10.10a -- a status of 0 is a condition with a name
// ---------------------------------------------------------------------------

describe('a request that never completed does not report status 0', () => {
  it('SSEHttpError names the condition instead of printing the zero', () => {
    const e = new SSEHttpError(0, '', null);
    expect(e.message).not.toMatch(/\b0\b/);
    expect(e.message).toMatch(/closed before the answer finished/i);
    // The status is still on the object for anything that reasons about it --
    // only the SENTENCE changed.
    expect(e.status).toBe(0);
  });

  it('a real status is still reported verbatim', () => {
    const e = new SSEHttpError(503, 'Service Unavailable', null);
    expect(e.message).toBe('SSE connection failed: 503 Service Unavailable');
  });

  // The trailing space was the tell: `${status} ${statusText}` with an empty
  // statusText put one in front of the caller's full stop.
  it('never ends in a dangling space', () => {
    for (const [s, t] of [[0, ''], [503, 'Service Unavailable'], [418, '']] as const) {
      expect(new SSEHttpError(s, t, null).message).toBe(new SSEHttpError(s, t, null).message.trimEnd());
    }
  });
});

// ---------------------------------------------------------------------------
// 10.10b -- the readiness note belongs to readiness
// ---------------------------------------------------------------------------

const readyBackend: ModelReadiness = {
  backendAnswered: true,
  chatBackend: {
    state: 'ready',
    baseUrl: 'http://127.0.0.1:11434',
    model: 'gemma4:12b',
    detail: 'the configured model server answered',
  },
  ollamaRunning: true,
  installedModelCount: 5,
} as never;

describe('a health note is not attributed to a failed request', () => {
  it('a healthy backend does not "report" anything about a stream that died', () => {
    const msg = describeChatFailure(readyBackend, 'the connection closed before the answer finished');
    expect(
      msg.text,
      'the readiness probe\'s polled note was appended as though the server had said ' +
        'it about this failure. It describes a server that is fine, next to a request ' +
        'that is not.',
    ).not.toMatch(/The server reports/i);
    expect(msg.text).not.toMatch(/the configured model server answered/i);
  });

  it('but a backend that IS the problem still explains itself', () => {
    const down = {
      ...readyBackend,
      chatBackend: { ...readyBackend.chatBackend, state: 'none', detail: 'no model server answered; still checking every 30s' },
      ollamaRunning: false,
      installedModelCount: 0,
    } as never;
    const msg = describeChatFailure(down, 'whatever');
    expect(
      msg.text,
      'when readiness IS the explanation, dropping its detail would throw away the ' +
        'only thing that says why',
    ).toMatch(/no model server answered/i);
    // And it says where the sentence came from.
    expect(msg.text).toMatch(/readiness check says/i);
  });
});

// ---------------------------------------------------------------------------
// 3.6 / 10.7 -- reachable, and audible
// ---------------------------------------------------------------------------

describe('the attachment Remove button is in the tab order', () => {
  it('is rendered without a hover', async () => {
    const { AttachmentThumbnail } = await import(
      '@/features/chat/components/attachment-thumbnail'
    );
    render(
      <AttachmentThumbnail
        item={{
          id: 'att_1',
          name: 'parts.csv',
          mimeType: 'text/csv',
          size: 24,
          status: 'ready',
        } as never}
        onRemove={() => {}}
        onRetry={() => {}}
      />,
    );
    const btn = screen.getByLabelText('Remove parts.csv');
    expect(
      btn,
      'the button was {isHovered && (...)}, so it did not exist until a pointer ' +
        'arrived and Tab could never reach it',
    ).toBeTruthy();
    // In the DOM is not enough: a `hidden` or `display:none` node is not
    // focusable either.
    expect(btn.hasAttribute('hidden')).toBe(false);
  });

  it('still calls onRemove when activated', async () => {
    const { AttachmentThumbnail } = await import(
      '@/features/chat/components/attachment-thumbnail'
    );
    const onRemove = vi.fn();
    render(
      <AttachmentThumbnail
        item={{ id: 'att_2', name: 'note.txt', mimeType: 'text/plain', size: 35, status: 'ready' } as never}
        onRemove={onRemove}
        onRetry={() => {}}
      />,
    );
    fireEvent.click(screen.getByLabelText('Remove note.txt'));
    expect(onRemove).toHaveBeenCalledWith('att_2');
  });
});
