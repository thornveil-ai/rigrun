// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1638 — TURNING RESEARCH ON ARMED WEB SEARCH; TURNING RESEARCH
 * OFF LEFT IT ARMED.
 *
 * MEASURED AT HEAD, headed Chromium against the real app, one click each,
 * `aria-checked` read off the ＋ menu's own rows:
 *
 *   start               Research=false   Web search=false
 *   click Research ->   Research=true    Web search=TRUE
 *   click Research ->   Research=false   Web search=TRUE
 *
 * So one curious click at a product whose welcome screen promises "Nothing you
 * type leaves this computer unless you point RigRun at a server or add a cloud
 * API key" leaves an egress path armed that the user never chose and cannot
 * discover they now have without opening the menu again.
 *
 * `toggle-menu.tsx` already knew how to unwind a coupled mode -- its own
 * `handleToggleBuild` calls `onToggleResearch(false)` -- and did it for one
 * pair and not the other.
 *
 * WHY THE FIX IS NOT `onToggleWebSearch(false)` IN THE DISABLE BRANCH
 * -------------------------------------------------------------------
 * Because that unwinds a web search the user turned on THEMSELVES, which is the
 * same defect pointing the other way. The coupling now remembers whether it was
 * the thing that armed it, and that memory cannot live in `toggle-menu.tsx`:
 * that component is unmounted every time the menu closes. It lives in
 * `rich-input-container`, beside both booleans and the policy.
 *
 * WHAT THIS DRIVES: the real composer and the real ＋ menu, clicking the real
 * rows, reading the same `aria-checked` attributes the browser measurement
 * read. No handler is called directly -- the defect was in the wiring between
 * two components, so a test that calls one of them proves nothing.
 *
 * FALSIFICATION: removing the unwind branch from `handleToggleResearch` -- HEAD
 * exactly -- turns case 1 red and leaves cases 2 and 3 green, which is the
 * signature of a one-directional coupling. Recorded in the lane report.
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

/** Open the ＋ menu, the way a user does. */
async function openMenu(): Promise<void> {
  await act(async () => {
    document.querySelector<HTMLButtonElement>('[data-testid="toggle-menu-button"]')!.click();
  });
}

/** Click a row by its visible label, the way a user does. */
async function clickRow(label: string): Promise<void> {
  const row = Array.from(document.querySelectorAll('[role="menuitemcheckbox"]')).find((r) =>
    (r.textContent || '').trim().startsWith(label),
  );
  if (!row) throw new Error(`no ＋ menu row starting with ${label}`);
  await act(async () => {
    (row as HTMLButtonElement).click();
  });
}

/** What the ＋ menu says about itself, which is what the browser measured. */
async function menuState(): Promise<Record<string, string | null>> {
  await openMenu();
  const out: Record<string, string | null> = {};
  for (const r of document.querySelectorAll('[role="menuitemcheckbox"]')) {
    const label = (r.textContent || '').trim();
    if (label.startsWith('Research')) out.research = r.getAttribute('aria-checked');
    if (label.startsWith('Web search')) out.webSearch = r.getAttribute('aria-checked');
  }
  // Leave the menu closed so the next `openMenu` is a fresh mount, exactly as
  // it is for a user — the component's inability to remember anything across
  // that boundary is half the finding.
  await act(async () => {
    document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  });
  return out;
}

function mountComposer(): void {
  render(
    <RichInputContainer onSend={vi.fn()} isStreaming={false} conversationId="conv-1" />,
  );
}

describe('P0-1638 — research unwinds the web search it armed, and only that one', () => {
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
    localStorage.clear();
  });

  // -------------------------------------------------------------------------
  // 1. THE FINDING. The exact three-step sequence the browser measured.
  // -------------------------------------------------------------------------

  it('leaves web search OFF after research is switched on and off again', async () => {
    mountComposer();

    expect(await menuState()).toEqual({ research: 'false', webSearch: 'false' });

    await openMenu();
    await clickRow('Research');
    expect(await menuState()).toEqual({ research: 'true', webSearch: 'true' });

    await openMenu();
    await clickRow('Research');
    // HEAD answered `webSearch: 'true'` here.
    expect(await menuState()).toEqual({ research: 'false', webSearch: 'false' });
  });

  // -------------------------------------------------------------------------
  // 2. THE OTHER DIRECTION, which is why the fix is not an unconditional
  //    `onToggleWebSearch(false)`. A web search the USER armed survives
  //    research being switched off.
  // -------------------------------------------------------------------------

  it("does not take away a web search the user armed themselves", async () => {
    mountComposer();

    await openMenu();
    await clickRow('Web search');
    expect(await menuState()).toEqual({ research: 'false', webSearch: 'true' });

    await openMenu();
    await clickRow('Research');
    expect(await menuState()).toEqual({ research: 'true', webSearch: 'true' });

    await openMenu();
    await clickRow('Research');
    expect(await menuState()).toEqual({ research: 'false', webSearch: 'true' });
  });

  // -------------------------------------------------------------------------
  // 3. AND THE USER TAKING THE CONTROL BACK ENDS THE ARRANGEMENT. Research
  //    armed it, the user then re-armed it deliberately after turning it off;
  //    research must not confiscate it on the way out.
  // -------------------------------------------------------------------------

  it('stops owning web search once the user has touched that control', async () => {
    mountComposer();

    await openMenu();
    await clickRow('Research');
    expect(await menuState()).toEqual({ research: 'true', webSearch: 'true' });

    // The user turns it off, then back on. It is theirs now.
    await openMenu();
    await clickRow('Web search');
    await openMenu();
    await clickRow('Web search');
    expect(await menuState()).toEqual({ research: 'true', webSearch: 'true' });

    await openMenu();
    await clickRow('Research');
    expect(await menuState()).toEqual({ research: 'false', webSearch: 'true' });
  });
});
