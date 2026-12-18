// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1895 — the two free-text fields that reached the server
 * unbounded were the two without a `maxLength`.
 *
 * Folder name caps at 50, template title at 128, template description at 256.
 * Conversation search and template tags capped nothing: the search box sent the
 * raw query with only `encodeURIComponent` (transport encoding, not a limit),
 * and the tag field split on commas with no per-tag length, no count cap and no
 * bound on the field.
 *
 * Neither is an injection today, which is exactly why it is a P3: the cap is
 * one attribute per field and the absence was an inconsistency nobody chose.
 *
 * WHY THE FIELD ATTRIBUTE IS NOT THE WHOLE TEST. `maxLength` bounds what a
 * human TYPES. It does not bound a paste into a controlled input handled by
 * `onChange`, and it does not bound a value restored from an edited template.
 * The tag parser is therefore asserted separately, on the values it produces.
 */

import React from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn(async () => ({ items: [] })),
    getBackendUrlAsync: async () => 'http://127.0.0.1:8080',
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P3-1895: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { ConversationSearch } from '../ConversationSearch';
import { TemplateEditor } from '@/features/sidebar/template-editor';

afterEach(() => cleanup());

describe('P3-1895 every free-text field that reaches the server states a bound', () => {
  it('the conversation search box has a maxLength', () => {
    render(<ConversationSearch onSelect={() => {}} />);
    const input = screen.getByPlaceholderText('Search conversations...') as HTMLInputElement;
    expect(
      input.getAttribute('maxlength'),
      'the search query reaches the server with no stated bound',
    ).not.toBeNull();
    expect(Number(input.getAttribute('maxlength'))).toBeGreaterThan(0);
  });

  it('the template tag field has a maxLength', () => {
    render(<TemplateEditor isOpen onClose={() => {}} />);
    const input = screen.getByTestId('template-tags-input') as HTMLInputElement;
    expect(
      input.getAttribute('maxlength'),
      'template tags reach the server with no stated bound',
    ).not.toBeNull();
  });

  it('a pasted tag list is capped in length and in count, not only in the attribute', () => {
    render(<TemplateEditor isOpen onClose={() => {}} />);
    const input = screen.getByTestId('template-tags-input') as HTMLInputElement;
    // fireEvent.change bypasses maxLength exactly the way a paste into a
    // controlled input does, which is the case the attribute does not cover.
    const pasted = Array.from({ length: 40 }, (_, i) => `tag${i}` + 'x'.repeat(200)).join(',');
    fireEvent.change(input, { target: { value: pasted } });

    const chips = screen.getAllByTestId(/^template-tag-chip/);
    expect(chips.length, '40 pasted tags all became chips').toBeLessThanOrEqual(16);
    for (const chip of chips) {
      expect(
        (chip.textContent ?? '').length,
        'a single tag of 200+ characters survived intact',
      ).toBeLessThanOrEqual(32);
    }
  });
});
