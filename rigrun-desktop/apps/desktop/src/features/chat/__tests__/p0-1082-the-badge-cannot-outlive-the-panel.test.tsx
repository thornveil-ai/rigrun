// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1082 — a lit "Disable code mode" over a panel that is gone.
 *
 * WHAT WAS WRONG, MEASURED
 * ------------------------
 * 2026-09-15 judgement audit (in git history), the tail of P0-803: the
 * panel had been evicted, and "`button[aria-label="Disable code mode"]` is
 * still present and lit — the badge claims a mode whose surface has been
 * deleted." It is the same class as the finding above it: a control asserting a
 * state nobody verified.
 *
 * WHY IT COSTS MORE AFTER P0-1080. The badge is now the only thing on screen
 * telling a user that their next Enter leaves the chat. A badge whose panel is
 * gone is therefore not a cosmetic lie; it is a silent change of destination.
 *
 * THE FIX IS A DELETION OF A SECOND FACT, NOT A NEW CHECK. "Code mode is armed"
 * and "the Code Mode panel is the occupant" were two booleans that happened to
 * agree because `handleToggleCodeMode` kept them in step in ONE direction. The
 * other direction is enforced here, which is what makes them one fact.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, cleanup, waitFor } from '@testing-library/react';

const apiFetchMock = vi.fn();
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});
vi.mock('@/hooks/SendMessageContext', () => ({
  useSendMessageContext: () => ({ streamingModel: null }),
}));

import { RichInputContainer } from '../components/rich-input-container';
import { useCodeModeStore } from '@/stores/codeModeStore';
import { useContentPanelStore } from '@/stores/contentPanelStore';
import { useAttachmentStore } from '../stores/attachmentStore';

/** Every command this test's seam saw posted to /code/mode. */
function commands(): string[] {
  return apiFetchMock.mock.calls
    .filter(([path, opts]) => path === '/code/mode' && (opts as { method?: string })?.method === 'POST')
    .map(([, opts]) => (JSON.parse((opts as { body: string }).body) as { command: string }).command);
}

describe('P0-1082 — armed and on screen are one fact', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
    // The server's answer to `toggle` when code mode goes off.
    apiFetchMock.mockResolvedValue({ state: 'Off', active: false, summary: 'Code mode is off.' });
    localStorage.clear();
    useAttachmentStore.setState({ attachments: [], isUploading: false, error: null });
    useCodeModeStore.setState({ active: false, state: 'Off', loading: false, plan: null, error: null });
    useContentPanelStore.setState({ isOpen: false, contentType: null, contentData: null });
  });

  afterEach(() => {
    cleanup();
    useCodeModeStore.setState({ active: false, state: 'Off', loading: false, plan: null, error: null });
    useContentPanelStore.setState({ isOpen: false, contentType: null, contentData: null });
  });

  it('the badge is lit while the panel is the occupant', () => {
    useCodeModeStore.setState({ active: true, state: 'Idle' });
    useContentPanelStore.setState({ isOpen: true, contentType: 'code-mode', contentData: null });

    render(<RichInputContainer onSend={vi.fn()} isStreaming={false} />);

    expect(screen.getByLabelText('Disable code mode')).toBeTruthy();
    expect(commands()).toEqual([]);
  });

  it('disarms rather than outliving a panel that is no longer Code Mode', async () => {
    // The exact end state of P0-803: mode armed, panel showing the artifact
    // that replaced it.
    useCodeModeStore.setState({ active: true, state: 'Idle' });
    useContentPanelStore.setState({
      isOpen: true,
      contentType: 'artifact',
      contentData: { artifactId: 'art_darkmode_toggle_001' },
    });

    await act(async () => {
      render(<RichInputContainer onSend={vi.fn()} isStreaming={false} />);
    });

    expect(commands()).toEqual(['toggle']);
    await waitFor(() => {
      expect(screen.queryByLabelText('Disable code mode')).toBeNull();
    });
  });

  it('disarms when the panel is closed outright', async () => {
    useCodeModeStore.setState({ active: true, state: 'Idle' });
    useContentPanelStore.setState({ isOpen: true, contentType: 'code-mode', contentData: null });

    await act(async () => {
      render(<RichInputContainer onSend={vi.fn()} isStreaming={false} />);
    });
    expect(commands()).toEqual([]);

    await act(async () => {
      useContentPanelStore.getState().close();
    });

    expect(commands()).toEqual(['toggle']);
    await waitFor(() => {
      expect(screen.queryByLabelText('Disable code mode')).toBeNull();
    });
  });

  it('turning code mode off does not turn it back on', async () => {
    // The race this effect can CAUSE, and the reason `loading` is in its guard.
    // `handleToggleCodeMode(false)` calls `toggle()` and `close()` in the same
    // tick; `toggle` sets `loading` synchronously but `active` only moves when
    // the server answers, so the next render is {active: true, panel: closed} —
    // byte-identical to an eviction. Un-guarded, the effect fires a second
    // toggle and code mode comes back on over a panel that is gone.
    useCodeModeStore.setState({ active: true, state: 'Idle' });
    useContentPanelStore.setState({ isOpen: true, contentType: 'code-mode', contentData: null });

    await act(async () => {
      render(<RichInputContainer onSend={vi.fn()} isStreaming={false} />);
    });

    // Exactly what the badge's onClick does, in the order it does it.
    await act(async () => {
      const store = useCodeModeStore.getState();
      const turnedOff = store.toggle();
      useContentPanelStore.getState().close();
      await turnedOff;
    });

    expect(commands()).toEqual(['toggle']);
    expect(useCodeModeStore.getState().active).toBe(false);
    await waitFor(() => {
      expect(screen.queryByLabelText('Disable code mode')).toBeNull();
    });
  });

  it('does not disarm a mode that was never armed', async () => {
    useContentPanelStore.setState({
      isOpen: true,
      contentType: 'artifact',
      contentData: { artifactId: 'art-1' },
    });

    await act(async () => {
      render(<RichInputContainer onSend={vi.fn()} isStreaming={false} />);
    });

    expect(commands()).toEqual([]);
  });
});
