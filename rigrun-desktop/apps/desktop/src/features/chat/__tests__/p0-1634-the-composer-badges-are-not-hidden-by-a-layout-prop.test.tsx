// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1634 — THE CONTROL THAT SAYS WHERE THE COMPOSER SENDS WAS
 * `display:none` EXACTLY WHEN IT WAS NEEDED.
 *
 * MEASURED AT HEAD, headed Chromium at 1600x900, against the real app on a
 * fresh profile. Code Mode armed, landing screen:
 *
 *   [data-code-mode-target]  present
 *     aria-pressed           "true"
 *     aria-label             "Disable code mode"
 *     title                  "Code mode is on: the next message you send goes
 *                             to Code Mode as a task, not to the chat..."
 *     getBoundingClientRect  {x:0, y:0, w:0, h:0}
 *   grandparent className    "mt-1.5 flex items-center justify-between hidden"
 *
 * Then 43 characters typed into the composer: IDENTICAL. Still hidden, still
 * 0x0. Because `isEmpty` is not "the text is empty" -- it is
 * `messages.length === 0 && !isLoading` (`chat-layout.tsx:227`), declared as
 * "input is part of centered empty state - removes border/bg". It is a LAYOUT
 * prop, and it governed every indicator later added to that flex row.
 *
 * Every existence gate in this repository passed on that element. Only geometry
 * disagreed, and nothing was measuring geometry.
 *
 * WHY THIS TEST ASSERTS ANCESTRY AND NOT GEOMETRY
 * -----------------------------------------------
 * jsdom performs no layout: `getBoundingClientRect()` returns zeros for every
 * element, visible or not, so the measurement that FOUND this defect cannot
 * also gate it here. The faithful proxy is the mechanism -- is this control
 * inside an element carrying the `hidden` class -- which is the one thing that
 * was true of the badge and false of the web search pill beside it. The browser
 * measurement is in the lane report; this is what keeps it from coming back.
 *
 * FALSIFICATION, both directions. Adding `${isEmpty ? 'hidden' : ''}` to the
 * in-editor pill row -- which is precisely the defect, one line -- turns the
 * first three cases red. Restoring by sha256 turns them green. Recorded in the
 * lane report.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, cleanup } from '@testing-library/react';

const apiFetchMock = vi.fn();
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
    getBackendUrlAsync: vi.fn(async () => 'http://127.0.0.1:0'),
  };
});
vi.mock('@/hooks/SendMessageContext', () => ({
  useSendMessageContext: () => ({ streamingModel: null }),
}));

import { RichInputContainer } from '../components/rich-input-container';
import { useAttachmentStore } from '../stores/attachmentStore';
import { useCodeModeStore } from '@/stores/codeModeStore';
import { useImagegenStore } from '@/stores/imagegenStore';
import { useContentPanelStore } from '@/stores/contentPanelStore';
import { CAP_WEB_SEARCH_KEY } from '@/lib/capability-prefs';

/**
 * The landing screen, which is what `isEmpty` means and the surface the finding
 * is about: a conversation with no messages in it yet.
 */
function renderLandingComposer(): void {
  render(
    <RichInputContainer
      onSend={vi.fn()}
      isStreaming={false}
      conversationId="conv-landing"
      isEmpty
    />,
  );
}

/**
 * Every button whose whole label is "Research". Two of these on one composer is
 * the duplication; the ＋ menu row is excluded by the exact-match, since it
 * carries a description as well.
 */
function researchChips(): HTMLButtonElement[] {
  return Array.from(document.querySelectorAll('button')).filter(
    (b) => (b.textContent || '').trim() === 'Research',
  );
}

/** Is this control inside something the stylesheet has switched off? */
function insideAHiddenAncestor(el: Element | null): boolean {
  if (!el) throw new Error('the control this assertion is about was not rendered at all');
  return el.closest('.hidden') !== null;
}

describe('P0-1634 — a composer indicator is not switched off by a layout prop', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
    apiFetchMock.mockResolvedValue({});
    localStorage.clear();
    useAttachmentStore.setState({ attachments: [], isUploading: false, error: null });
    useCodeModeStore.setState({ active: false, state: 'Off', loading: false, plan: null, error: null });
    useContentPanelStore.setState({ isOpen: false, contentType: null, contentData: null });
    useImagegenStore.getState().reset();
  });

  afterEach(() => {
    cleanup();
    useCodeModeStore.setState({ active: false, state: 'Off', loading: false, plan: null, error: null });
    useContentPanelStore.setState({ isOpen: false, contentType: null, contentData: null });
    useImagegenStore.getState().reset();
  });

  // -------------------------------------------------------------------------
  // The three indicators that were behind the layout rule. The web search pill
  // is the control that was already out in front of it -- it is here as the
  // CALIBRATION case, so a run where every assertion passes for the wrong
  // reason is distinguishable from one where the fix worked.
  // -------------------------------------------------------------------------

  it('shows the Code Mode target on the landing screen, where it decides the first send', () => {
    useCodeModeStore.setState({ active: true, state: 'Idle', loading: false, summary: '' });
    useContentPanelStore.setState({ isOpen: true, contentType: 'code-mode', contentData: null });
    renderLandingComposer();

    const badge = document.querySelector('[data-code-mode-target]');
    expect(badge).not.toBeNull();
    expect(badge!.getAttribute('aria-pressed')).toBe('true');
    expect(insideAHiddenAncestor(badge)).toBe(false);
  });

  it('shows the Image Gen target on the landing screen', () => {
    useContentPanelStore.setState({ isOpen: true, contentType: 'imagegen-prompt', contentData: {} });
    renderLandingComposer();

    const badge = document.querySelector('[data-imagegen-target]');
    expect(badge).not.toBeNull();
    expect(badge!.getAttribute('aria-pressed')).toBe('true');
    expect(insideAHiddenAncestor(badge)).toBe(false);
  });

  it('keeps the web search pill visible on the landing screen — the case that was already right', () => {
    // The real key and the real encoding — `readCapability` JSON-parses it.
    localStorage.setItem(CAP_WEB_SEARCH_KEY, 'true');
    renderLandingComposer();

    const pill = document.querySelector('[data-testid="web-search-pill"]');
    expect(pill).not.toBeNull();
    expect(insideAHiddenAncestor(pill)).toBe(false);
  });

  // -------------------------------------------------------------------------
  // THE SIBLING DEFECT THE MEASUREMENT FOUND AND THE ROW DID NOT NAME.
  //
  // Research had TWO indicators, not a hidden one: an always-visible chip
  // inside the editor box (measured live at x787 y593, 77x19) AND a second
  // badge in the hidden row below with a different label and the same onClick.
  // So "the row hides the Research badge" was true and misleading -- showing
  // that row would have rendered two Research chips side by side. The duplicate
  // is deleted rather than moved.
  // -------------------------------------------------------------------------

  it('renders exactly one Research indicator once research is armed, not two', async () => {
    render(
      <RichInputContainer
        onSend={vi.fn()}
        isStreaming={false}
        conversationId="conv-with-messages"
        isEmpty={false}
      />,
    );

    // Off: neither chip. This is the calibration half -- without it, a run
    // where the composer failed to render at all would also report "one".
    expect(researchChips()).toHaveLength(0);

    // Arm it the way a user does, through the real ＋ menu.
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="toggle-menu-button"]')!.click();
    });
    const row = Array.from(document.querySelectorAll('[role="menuitemcheckbox"]')).find((r) =>
      (r.textContent || '').trim().startsWith('Research'),
    )!;
    await act(async () => {
      (row as HTMLButtonElement).click();
    });

    // At HEAD this was TWO: an always-visible chip inside the editor box
    // (measured live at x787 y593, 77x19) and a second badge in the row below
    // with a different aria-label and the same onClick.
    expect(researchChips()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// The duplicate cannot be counted by rendering, because arming research needs a
// click into a portalled menu that jsdom cannot lay out. It CAN be counted in
// the source, which is where the duplication lives: two `<button>`s whose
// aria-label is a Research toggle.
//
// This is a cross-file text pin of the kind P3-361 established. It is here
// rather than in a lint rule because the thing being protected is a JUDGEMENT
// -- one capability, one indicator -- that no general rule states.
// ---------------------------------------------------------------------------
describe('P0-1634 — one capability, one indicator, counted in the source', () => {
  it('declares exactly one Research toggle and one Code Mode toggle in the composer', async () => {
    const fs = await import('node:fs/promises');
    const nodePath = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    // Same derivation as `p0-1646-does-not-rule-out-what-it-never-measured`:
    // `import.meta.url` is not a file: URL to `new URL(...)` under this runner,
    // so the path is resolved rather than constructed.
    const here = nodePath.dirname(fileURLToPath(import.meta.url));
    const src = await fs.readFile(
      nodePath.join(here, '..', 'components', 'rich-input-container.tsx'),
      'utf-8',
    );

    // JSX ATTRIBUTES ONLY, and that distinction is load-bearing: every one of
    // these strings also appears inside the component's explanatory comments,
    // so a naive substring count reports 2 and 3 where the DOM has 1. Matching
    // an attribute alone on its own line is what separates the declaration from
    // the prose about it. Line endings are normalised because this repo's
    // working tree is CRLF and a `\n` needle silently matches nothing.
    const attributeLines = (label: string) =>
      src
        .replace(/\r\n/g, '\n')
        .split('\n')
        .filter((l) => l.trim() === `aria-label="${label}"`).length;

    expect(attributeLines('Research mode active — click to disable')).toBe(1);
    expect(attributeLines('Disable research mode')).toBe(0);
    expect(attributeLines('Disable code mode')).toBe(1);
    expect(attributeLines('Disable image generation')).toBe(1);

    // And the layout rule governs exactly ONE row -- the whole point of
    // P0-1634: a badge added beside it must not be hidden by a class that
    // was never about badges.
    //
    // The CONDITION is deliberately not named. It has already changed once
    // (owner, 2026-09-23: the keyboard hint this row used to hold is gone,
    // and it now holds the attachment notice), and naming it here would
    // make this guard fail on a rename rather than on the defect. It would
    // also be unmatchable: the old condition still appears in three of the
    // component's explanatory comments, which is exactly the trap the
    // helper above is written to avoid.
    const conditionalRows = src.match(
      /mt-1\.5 flex items-center justify-between \$\{[^}]*\}/g,
    );
    expect(conditionalRows).toHaveLength(1);
  });
});
