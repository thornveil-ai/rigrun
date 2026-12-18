// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  draftKey,
  readDraft,
  writeDraft,
  clearDraft,
  restoreDraft,
  adoptNewDraft,
} from '../composer-draft';

beforeEach(() => {
  localStorage.clear();
});

describe('draftKey', () => {
  it('scopes drafts per conversation', () => {
    expect(draftKey('conv-1')).not.toBe(draftKey('conv-2'));
  });

  it('gives a conversation-less composer its own slot', () => {
    expect(draftKey(null)).toBe('rigrun:draft:new');
    expect(draftKey(undefined)).toBe('rigrun:draft:new');
    expect(draftKey('')).toBe('rigrun:draft:new');
  });
});

describe('read/write/clear', () => {
  it('round-trips text', () => {
    writeDraft('conv-1', 'half a thought');
    expect(readDraft('conv-1')).toBe('half a thought');
  });

  it('returns empty string rather than null when absent', () => {
    expect(readDraft('nope')).toBe('');
  });

  it('clears rather than storing whitespace', () => {
    writeDraft('conv-1', 'something');
    writeDraft('conv-1', '   ');
    expect(readDraft('conv-1')).toBe('');
  });

  it('does not leak a draft across conversations', () => {
    writeDraft('conv-1', 'mine');
    expect(readDraft('conv-2')).toBe('');
  });

  it('survives localStorage being unavailable', () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    // A lost draft must never fail the action that triggered it.
    expect(() => writeDraft('conv-1', 'text')).not.toThrow();
    spy.mockRestore();
  });
});

// Pressing Stop discards queued messages. That text was typed by the user and
// never sent, so discarding it to honour the button would trade one silent loss
// for another.
describe('restoreDraft', () => {
  it('puts discarded queued text back', () => {
    restoreDraft('conv-1', ['first queued', 'second queued']);
    const got = readDraft('conv-1');
    expect(got).toContain('first queued');
    expect(got).toContain('second queued');
  });

  it('keeps existing composer text first and appends the recovered text', () => {
    writeDraft('conv-1', 'what I am typing now');
    restoreDraft('conv-1', ['queued earlier']);

    const got = readDraft('conv-1');
    // What the user is looking at right now keeps the top position.
    expect(got.indexOf('what I am typing now')).toBeLessThan(got.indexOf('queued earlier'));
  });

  it('never destroys existing text', () => {
    writeDraft('conv-1', 'precious');
    restoreDraft('conv-1', ['recovered']);
    expect(readDraft('conv-1')).toContain('precious');
  });

  it('does nothing when there is nothing to recover', () => {
    writeDraft('conv-1', 'untouched');
    restoreDraft('conv-1', []);
    expect(readDraft('conv-1')).toBe('untouched');
  });

  it('ignores blank queued entries rather than padding the draft', () => {
    restoreDraft('conv-1', ['   ', '', '\n']);
    expect(readDraft('conv-1')).toBe('');
  });

  it('routes each message to the conversation it was composed in', () => {
    // A queued send remembers its origin, so Stop must not dump text from one
    // conversation into another.
    restoreDraft('conv-1', ['for one']);
    restoreDraft('conv-2', ['for two']);

    expect(readDraft('conv-1')).toBe('for one');
    expect(readDraft('conv-2')).toBe('for two');
  });

  it('clears cleanly once the recovered text is sent', () => {
    restoreDraft('conv-1', ['recovered']);
    clearDraft('conv-1');
    expect(readDraft('conv-1')).toBe('');
  });
});

// FINISH.md P3-18. `rigrun:draft:new` is the composer before it has a name, and
// the first send gives it one. The transition is a rename, not a switch to a
// different conversation, so the draft goes with it — and the nameless slot
// must not survive, or the next fresh chat opens holding it.
describe('adoptNewDraft', () => {
  it('carries the nameless draft to the conversation that was just created', () => {
    writeDraft(null, 'what I was actually going to ask');
    adoptNewDraft('conv-new');

    expect(readDraft('conv-new')).toBe('what I was actually going to ask');
  });

  it('does not leave the nameless slot behind for the next new chat', () => {
    writeDraft(null, 'half a question');
    adoptNewDraft('conv-new');

    expect(readDraft(null)).toBe('');
  });

  it('prefers the on-screen text, because saving is debounced by 500ms', () => {
    // The stored copy can be half a second stale — every character typed inside
    // that window exists only in the editor.
    writeDraft(null, 'half a quest');
    adoptNewDraft('conv-new', 'half a question typed since the last save');

    expect(readDraft('conv-new')).toBe('half a question typed since the last save');
  });

  it('falls back to the stored copy when the editor cannot be read', () => {
    // TiptapEditor uses `immediatelyRender: false`, so the handle is null on the
    // first commit and the caller has nothing to pass. Up to 500ms stale beats
    // losing the draft.
    writeDraft(null, 'the stored copy');
    adoptNewDraft('conv-new', undefined);

    expect(readDraft('conv-new')).toBe('the stored copy');
  });

  it('clears the nameless slot even when there was nothing to carry', () => {
    writeDraft(null, '   ');
    adoptNewDraft('conv-new');

    expect(readDraft(null)).toBe('');
    expect(readDraft('conv-new')).toBe('');
  });

  it('refuses to run without an id rather than writing back into the new slot', () => {
    // Without the guard this clears `rigrun:draft:new` and then writes straight
    // back into it, because draftKey('') IS the new slot.
    writeDraft(null, 'still being typed');
    adoptNewDraft('');

    expect(readDraft(null)).toBe('still being typed');
  });

  it('never destroys a draft the destination already had', () => {
    // Cannot happen from the only caller — a conversation created moments ago
    // has no draft — but if it ever does, neither text is thrown away.
    writeDraft('conv-new', 'already there');
    writeDraft(null, 'the nameless one');
    adoptNewDraft('conv-new');

    expect(readDraft('conv-new')).toContain('already there');
  });
});
