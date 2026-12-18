// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-1010 / P3-1011 / P3-1012 -- "the sidebar's first three
// sentences to a new user", from the 2026-09-15 dumb-user audit.
//
//   P3-1010  "All 1 conversations loaded."
//   P3-1011  "Start your first conversation / Type a message below to get
//            started" -- rendered IN THE SIDEBAR, where "below" points at the
//            avatar, a status dot, a shield and a gear.
//   P3-1012  once one conversation exists, the row prints THE SAME TEXT TWICE:
//            a truncated title above a full preview of the identical string.
//
// All three were green to every gate: the element existed, the text rendered,
// the count was correct arithmetic.
//
// P3-1010 and P3-1011 are driven through the REAL i18next instance rather than
// by reading the JSON, because the defect in 1010 is a PLURAL RESOLUTION and a
// bundle assertion would pass against a component that never sends `count`.
//
// WHAT THE ARABIC ARM DOES NOT CATCH, measured rather than assumed. It was
// written to say that a missing `_two` or `_few` would surface as the raw key.
// Deleting `allLoaded_two` from ar/sidebar.json and re-running left all six
// cases GREEN: i18next falls back to `_other`, which is grammatically wrong in
// Arabic and perfectly renderable. So this arm proves the key RESOLVES at
// every count -- which is what stops `sidebar:list.allLoaded` appearing on a
// screen -- and proves nothing about whether the form is the right one. The
// six forms are still spelled out, for the same reason
// `systemStatus.chatModelCount` spells them out; nothing here gates that.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn(async () => ({})),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
    getBackendUrl: () => 'http://localhost:8787',
  };
});

// Importing this initialises i18next; see its own header for why the two
// cannot be separated.
import '@/lib/use-translation';
import i18next from 'i18next';
import { ConversationItem } from '../conversation-item';

async function withLanguage<T>(lng: string, fn: () => T): Promise<T> {
  const previous = i18next.language;
  await i18next.changeLanguage(lng);
  try {
    return fn();
  } finally {
    await i18next.changeLanguage(previous);
  }
}

afterEach(() => {
  cleanup();
});

describe('P3-1010 -- the sidebar counts conversations grammatically', () => {
  it('does not say "All 1 conversations loaded"', async () => {
    await withLanguage('en', () => {
      const one = i18next.t('sidebar:list.allLoaded', { count: 1 });
      // Verbatim the sentence the audit photographed.
      expect(one).not.toBe('All 1 conversations loaded');
      expect(one).not.toMatch(/\b1 conversations\b/);
      // And it still says the thing it is for: there is nothing more to load.
      expect(one.length).toBeGreaterThan(0);
      expect(one).not.toContain('list.allLoaded');
    });
  });

  it('still names the number once there is more than one', async () => {
    await withLanguage('en', () => {
      expect(i18next.t('sidebar:list.allLoaded', { count: 7 })).toBe(
        'All 7 conversations loaded',
      );
    });
  });

  it('resolves in Arabic at every count its grammar distinguishes', async () => {
    await withLanguage('ar', () => {
      // The calibration this file exists for: English needs two forms and
      // Arabic needs six, so a two- or few- count is exactly where a partial
      // translation falls through to the raw key on a shipped locale.
      for (const count of [0, 1, 2, 3, 11, 100]) {
        const said = i18next.t('sidebar:list.allLoaded', { count });
        expect(said, `ar count=${count}`).not.toContain('allLoaded');
        expect(said.length, `ar count=${count}`).toBeGreaterThan(0);
      }
    });
  });
});

describe('P3-1011 -- the sidebar does not point at a control in another column', () => {
  it('names the chat box instead of saying "below"', async () => {
    await withLanguage('en', () => {
      const hint = i18next.t('sidebar:list.emptyHint');
      expect(hint).not.toMatch(/\bbelow\b/i);
      expect(hint).toMatch(/chat box/i);
    });
    await withLanguage('ar', () => {
      // "in the bottom" -- the same false direction in the shipped locale.
      expect(i18next.t('sidebar:list.emptyHint')).not.toContain('في الأسفل');
    });
  });
});

describe('P3-1012 -- a row does not print the same sentence twice', () => {
  const BASE = {
    id: 'c1',
    title: 'In one short sentence, what is the capital of France?',
    preview: 'In one short sentence, what is the capital of France?',
    updated_at: new Date().toISOString(),
    created_at: new Date().toISOString(),
  };

  function renderRow(conversation: Record<string, unknown>) {
    return render(
      <ConversationItem
        conversation={conversation as never}
        isActive={false}
        isFocused={false}
        isPendingDelete={false}
        onSelect={() => {}}
        onContextAction={() => {}}
      />,
    );
  }

  beforeEach(() => {
    cleanup();
  });

  it('drops a preview that is byte-for-byte the title', () => {
    renderRow(BASE);
    // Exactly one node carries the sentence. Before the fix there were two:
    // the CSS-truncated title and a full copy underneath it.
    expect(screen.getAllByText(BASE.title).length).toBe(1);
  });

  it('keeps a preview that carries anything the title does not', () => {
    // The calibration arm. Without it, the assertion above also passes against
    // a fix that simply deleted the preview -- which would be a deletion sold
    // as a de-duplication.
    const longer = `${BASE.title} It is Paris, and it has been since 987.`;
    renderRow({ ...BASE, preview: longer });
    expect(screen.queryByText(longer)).not.toBeNull();
  });
});
