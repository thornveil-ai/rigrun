// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1042 -- "Six mode toggles, five interaction models, no statement
 * of which combine."
 *
 * The audit's complaint was never that the BEHAVIOUR is wrong. By wave 70 it
 * is correct and enforced: P0-1638 put the web-search coupling beside both
 * booleans so it unwinds exactly what it armed, Build and Research are
 * mutually exclusive in `toggle-menu.tsx`, and every row is a
 * `role="menuitemcheckbox"` carrying `aria-checked`. The complaint is the
 * sentence the audit ends on -- *"None of that is expressed."* Six adjacent,
 * identically-styled rows behave five different ways and the product told
 * nobody, so the only way to learn the rules was to trip over one.
 *
 * WHY `aria-describedby` RATHER THAN TEXT INSIDE THE ROW. The first attempt
 * rendered the sentence inside the button, which joined it to the row's
 * accessible NAME ("Code Mode Takes over the side panel, checkbox") and broke
 * five of p0-283's sixteen cases, because that file names rows by their first
 * line of text. A hint is a description of a control, not part of what the
 * control is called, and saying so structurally is what keeps both true.
 *
 * WHAT THIS DOES NOT COVER: `Web search`'s hint is suppressed whenever a
 * policy `note` is present, because a warning and a description competing for
 * the same two lines is how a real block comes to read as ordinary prose. A
 * user whose classification forbids external search sees the refusal, not the
 * coupling -- which is the right order and is asserted below.
 */

import React from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

import { ToggleMenu } from '../toggle-menu';

afterEach(() => cleanup());

function renderMenu(overrides: Partial<React.ComponentProps<typeof ToggleMenu>> = {}) {
  const props = {
    anchorRect: new DOMRect(0, 0, 200, 40),
    onFileUpload: vi.fn(),
    webSearchEnabled: false,
    onToggleWebSearch: vi.fn(),
    researchMode: false,
    onToggleResearch: vi.fn(),
    buildMode: false,
    onToggleBuild: vi.fn(),
    toolsEnabled: false,
    onToggleTools: vi.fn(),
    imageGenEnabled: false,
    onToggleImageGen: vi.fn(),
    codeModeEnabled: false,
    onToggleCodeMode: vi.fn(),
    stylePresetId: 'normal',
    onSelectStyle: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  } as React.ComponentProps<typeof ToggleMenu>;
  return render(<ToggleMenu {...props} />);
}

/** The sentence a screen reader would announce after this row's name. */
function describedText(testIdOrLabel: string): string {
  const row =
    screen.queryByTestId(testIdOrLabel) ??
    screen.getByRole('menuitemcheckbox', { name: testIdOrLabel });
  const id = row.getAttribute('aria-describedby');
  if (!id) return '';
  return document.getElementById(id)?.textContent?.trim() ?? '';
}

describe('P3-1042 the ＋ menu states how its toggles relate', () => {
  it('says that Build takes over Send and turns Research off', () => {
    renderMenu();
    const text = describedText('toggle-build');
    expect(text).toMatch(/send/i);
    expect(text).toMatch(/research/i);
  });

  it('says that Research takes over Send and arms Web search', () => {
    renderMenu();
    const text = describedText('Research');
    expect(text).toMatch(/send/i);
    expect(text).toMatch(/web search/i);
  });

  it('says that Tools is a standing preference rather than a mode', () => {
    renderMenu();
    expect(describedText('Tools')).toMatch(/every message/i);
  });

  it('says that Image Gen and Code Mode take the same surface', () => {
    renderMenu();
    const imageGen = describedText('Image Gen');
    const codeMode = describedText('Code Mode');
    expect(imageGen).toMatch(/panel/i);
    // The same sentence, because it is the same fact about the same single
    // panel -- which is precisely what the audit says nothing told the user.
    expect(codeMode).toBe(imageGen);
  });

  it('resolves real English, not a key', () => {
    renderMenu();
    expect(describedText('Tools')).not.toMatch(/toggles\.hint/);
  });

  it('a policy refusal wins the line over a description', () => {
    renderMenu({ webSearchBlockedNote: 'Blocked at this classification.' });
    const row = screen.getByTestId('toggle-web-search');
    expect(row.getAttribute('aria-describedby')).toBeNull();
    expect(row.textContent).toContain('Blocked at this classification.');
  });
});
