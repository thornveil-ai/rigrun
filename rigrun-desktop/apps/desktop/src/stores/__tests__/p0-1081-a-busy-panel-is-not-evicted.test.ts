// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1081 — an in-flight Code Mode task is not destroyed by an
 * artifact that happened to finish.
 *
 * WHAT WAS WRONG, MEASURED
 * ------------------------
 * 2026-09-15 judgement audit (in git history), P0-803. Code Mode was
 * armed, a task was typed into the correct box, Generate Plan was pressed, and
 * the panel held `Generating plan...` from t+2s to t+67s. At t+97s the panel
 * was **GONE**: the chat reply from the PREVIOUS finding had finished,
 * `useSendMessage`'s `artifact_start` handler called
 * `useContentPanelStore.open('artifact', …)`, and Code Mode was overwritten
 * with "Dark Mode Toggle Example". The audit's words: "One content panel, two
 * owners, last writer wins, no warning." Ninety-seven seconds of work,
 * unrecoverable, with nothing anywhere saying anything had happened.
 *
 * WHY THIS TEST IS ABOUT THE STORE AND NOT ABOUT `useSendMessage`
 * --------------------------------------------------------------
 * There are fifteen callers of `open`. A guard at the one that caused the loss
 * covers that one; a sixteenth caller written next month covers nothing. The
 * rule belongs to the only place a replacement can happen, and this file pins
 * it there — including for the caller that does not exist yet, which is what
 * the last case drives.
 *
 * WHAT IS DELIBERATELY NOT ASSERTED. That the refusal is a toast rather than
 * some other surface. The assertion is that the panel SURVIVED and that the
 * user was told something; which component says it is not a contract.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// P0-225 / P0-228: store-registry is three free functions and two Maps.
// `resetAllStores` is the one with teeth, so it is the named override.
vi.mock('@/lib/store-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/store-registry')>();
  return {
    ...actual,
    resetAllStores: vi.fn(),
  };
});

import { useContentPanelStore, panelOccupantIsBusy } from '../contentPanelStore';
import { useCodeModeStore, type CodeModeState } from '../codeModeStore';
import { useToastStore } from '../toastStore';

/** The artifact open that took the panel, in the shape `artifact_start` sends. */
const THE_ARTIFACT = { artifactId: 'art_darkmode_toggle_001' };

function armCodeMode(state: CodeModeState, loading = false): void {
  useCodeModeStore.setState({ active: state !== 'Off', state, loading });
  useContentPanelStore.setState({ isOpen: true, contentType: 'code-mode', contentData: null });
}

function occupant(): string | null {
  return useContentPanelStore.getState().contentType;
}

beforeEach(() => {
  useToastStore.getState().clearAll();
  useCodeModeStore.setState({ active: false, state: 'Off', loading: false });
  useContentPanelStore.setState({ isOpen: false, contentType: null, contentData: null });
});

afterEach(() => {
  useToastStore.getState().clearAll();
  useCodeModeStore.setState({ active: false, state: 'Off', loading: false });
  useContentPanelStore.setState({ isOpen: false, contentType: null, contentData: null });
});

describe('P0-1081 — the panel is not taken from an occupant that is working', () => {
  it('refuses the artifact auto-open that destroyed the t+97s task', () => {
    armCodeMode('Planning');

    useContentPanelStore.getState().open('artifact', THE_ARTIFACT);

    expect(occupant()).toBe('code-mode');
    expect(useContentPanelStore.getState().isOpen).toBe(true);
    // Silence is the other half of the defect: "nothing anywhere says anything
    // happened."
    const said = useToastStore.getState().toasts.map((t) => t.message).join(' ');
    expect(said).toContain('Code Mode');
    expect(said).toMatch(/cancel/i);
  });

  it.each<[CodeModeState, boolean]>([
    ['Planning', false],
    ['Review', false],
    ['Executing', false],
    ['Paused', false],
    // The submit is in flight for a whole planning round trip BEFORE the
    // server's answer moves `state` off Idle, and that gap is exactly when the
    // artifact stream arrives.
    ['Idle', true],
  ])('holds the panel while Code Mode is %s (loading=%s)', (state, loading) => {
    armCodeMode(state, loading);
    useContentPanelStore.getState().open('artifact', THE_ARTIFACT);
    expect(occupant()).toBe('code-mode');
  });

  it('lets the artifact through when Code Mode is idle — nothing is being protected', () => {
    armCodeMode('Idle');
    useContentPanelStore.getState().open('artifact', THE_ARTIFACT);
    expect(occupant()).toBe('artifact');
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it('never refuses a re-open of the SAME occupant — a panel does not evict itself', () => {
    armCodeMode('Executing');
    useContentPanelStore.getState().open('code-mode', null);
    expect(occupant()).toBe('code-mode');
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  // -------------------------------------------------------------------------
  // The ✕. It means "hide this panel", not "throw away what is running in it".
  // -------------------------------------------------------------------------

  it('the close button does not end a run by accident, and names the way out', () => {
    armCodeMode('Executing');

    useContentPanelStore.getState().close();

    expect(useContentPanelStore.getState().isOpen).toBe(true);
    expect(occupant()).toBe('code-mode');
    expect(useToastStore.getState().toasts.map((t) => t.message).join(' ')).toMatch(/cancel/i);
  });

  it('the close button works normally on an idle panel', () => {
    armCodeMode('Idle');
    useContentPanelStore.getState().close();
    expect(useContentPanelStore.getState().isOpen).toBe(false);
    expect(occupant()).toBeNull();
  });

  // -------------------------------------------------------------------------
  // The exception, stated rather than left to be discovered.
  // -------------------------------------------------------------------------

  it('logout still clears the panel mid-run — a wipe outranks a run', () => {
    armCodeMode('Executing');
    useContentPanelStore.getState().reset();
    expect(useContentPanelStore.getState().isOpen).toBe(false);
    expect(occupant()).toBeNull();
  });

  // -------------------------------------------------------------------------
  // The rule covers callers that do not exist yet. This is the whole reason it
  // lives in the store: `open('report', …)` is a caller P0-803 never involved.
  // -------------------------------------------------------------------------

  it('protects the occupant from a content type that was never part of the defect', () => {
    armCodeMode('Executing');
    useContentPanelStore.getState().open('report', {
      title: 'Whatever',
      markdown: '',
      sources: [],
    });
    expect(occupant()).toBe('code-mode');
  });

  // -------------------------------------------------------------------------
  // One rule, one reader. The DOM attribute the panel renders and the guard the
  // store enforces must come from the same predicate, or a driver can watch a
  // panel report "not busy" while the store refuses to replace it.
  // -------------------------------------------------------------------------

  it('exposes the same answer the guard acts on', () => {
    armCodeMode('Executing');
    expect(panelOccupantIsBusy('code-mode')).toBe(true);
    // A panel type with no work to lose is replaceable, and says so.
    expect(panelOccupantIsBusy('artifact')).toBe(false);
    expect(panelOccupantIsBusy(null)).toBe(false);

    useCodeModeStore.setState({ state: 'Idle', loading: false });
    expect(panelOccupantIsBusy('code-mode')).toBe(false);
  });
});
