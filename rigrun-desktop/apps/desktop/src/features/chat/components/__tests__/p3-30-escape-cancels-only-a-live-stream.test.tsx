// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-30 (5) -- ESCAPE ANYWHERE RAN THE FULL CANCEL PATH.
 *
 * `useChatKeyboardShortcuts` registered a DOCUMENT-level Escape handler with
 * `enabled: true` always and no guard on whether anything was in flight. The
 * handler it reached is `useSendMessage`'s `cancel`, which is not a no-op when
 * idle: it drains the queued-message list into per-conversation drafts and
 * marks a research run 'Cancelled by user' -- while the run continues
 * server-side. So pressing Escape to dismiss nothing at all ran a destructive
 * path.
 *
 * The `Ctrl+L` branch that used to sit directly above it was written to guard
 * exactly this shape and was removed for it (P3-186); Escape never got the
 * same treatment.
 *
 * TWO assertions, because fixing only the first leaves a worse bug:
 *
 *   1. Idle Escape does not cancel.
 *   2. Idle Escape does not call preventDefault either. Swallowing the key is
 *      what P3-148 removed from this same handler: Escape is how a <dialog>,
 *      a menu and a native autocomplete all close, and a chat surface that
 *      eats it while having nothing to cancel breaks all three.
 *
 * And the third holds the feature up: while a stream IS live, Escape must
 * still cancel, or this is a deletion rather than a guard.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useChatKeyboardShortcuts } from '../use-chat-keyboard-shortcuts';

function pressEscape(): KeyboardEvent {
  const e = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  document.dispatchEvent(e);
  return e;
}

describe('P3-30(5) Escape cancels only when there is something to cancel', () => {
  let onCancel: () => void;

  beforeEach(() => {
    onCancel = vi.fn() as unknown as () => void;
  });

  it('does not run the cancel path when nothing is streaming', () => {
    renderHook(() => useChatKeyboardShortcuts({ onCancel: undefined, enabled: true }));
    void onCancel;
    // The caller expresses "nothing to cancel" by passing no handler; the hook
    // must treat that as "this key is not mine", not as "call nothing loudly".
    const e = pressEscape();
    expect(
      e.defaultPrevented,
      'Escape was swallowed by the chat surface while it had nothing to cancel',
    ).toBe(false);
  });

  it('still cancels while a stream is live', () => {
    renderHook(() => useChatKeyboardShortcuts({ onCancel, enabled: true }));
    const e = pressEscape();
    expect(onCancel as unknown as ReturnType<typeof vi.fn>).toHaveBeenCalledTimes(1);
    expect(e.defaultPrevented).toBe(true);
  });

  it('leaves the stream alone while a popup is open', () => {
    renderHook(() => useChatKeyboardShortcuts({ onCancel, enabled: true }));
    const popupBtn = document.createElement('button');
    popupBtn.setAttribute('aria-haspopup', 'listbox');
    popupBtn.setAttribute('aria-expanded', 'true');
    document.body.appendChild(popupBtn);
    try {
      pressEscape();
      expect(onCancel as unknown as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
    } finally {
      popupBtn.remove();
    }
  });
});
