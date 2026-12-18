// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1280 — the content-type discriminant reaches the DOM as a fact,
 * not only as a title string.
 *
 * `content-panel.tsx`'s own note on `data-content-type` says it: *"the
 * `contentType` ladder forty lines above computes this exact value and spends
 * it ENTIRELY on a human-readable title string. The discriminant itself — the
 * thing a test, a metric or a bug report would want — never reached the DOM."*
 * Half of that was fixed by P3-691 (the attribute). This is the other half: the
 * ladder is now a table keyed by the discriminant, so the compiler checks it is
 * exhaustive, and the panel publishes the one further fact a driver needs to
 * see the P0-803 defect at all — whether its occupant is mid-work.
 *
 * WHY THE BUSY ATTRIBUTE IS NOT DECORATION. The audit's panel was open,
 * addressable and correct at t+67s and gone at t+97s. Every DOM assertion this
 * repository owns was true at both moments. The fact that separates them —
 * "something is running in here and replacing it destroys work" — had no
 * selector, and a judgement lane looking at screenshots could only find it by
 * watching for 97 seconds.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, cleanup } from '@testing-library/react';

vi.mock('@/stores/artifactStore', () => ({
  useArtifactStore: Object.assign(
    (sel: (s: unknown) => unknown) => sel({ artifacts: new Map(), currentArtifactId: null }),
    { getState: () => ({ artifacts: new Map(), currentArtifactId: null }) },
  ),
}));

// The host, not the bodies. Same reasoning as p3-690, and written out one per
// line for the same measured reason: `vi.mock` factories hoist above every
// top-level binding, so a shared helper is a ReferenceError at mock time.
vi.mock('../content-panel-image', () => ({ ContentPanelImage: () => <div /> }));
vi.mock('../content-panel-code', () => ({ ContentPanelCode: () => <div /> }));
vi.mock('../content-panel-html', () => ({ ContentPanelHTML: () => <div /> }));
vi.mock('../content-panel-file', () => ({ ContentPanelFile: () => <div /> }));
vi.mock('../content-panel-research', () => ({ ContentPanelResearch: () => <div /> }));
vi.mock('../content-panel-build', () => ({ ContentPanelBuild: () => <div /> }));
vi.mock('../content-panel-files-gallery', () => ({ ContentPanelFilesGallery: () => <div /> }));
vi.mock('../content-panel-report', () => ({ ContentPanelReport: () => <div /> }));
vi.mock('../content-panel-artifact', () => ({ ContentPanelArtifact: () => <div /> }));
vi.mock('../imagegen-prompt-panel', () => ({ ImagegenPromptPanel: () => <div /> }));
vi.mock('../content-panel-imagegen-gallery', () => ({ ContentPanelImagegenGallery: () => <div /> }));
vi.mock('@/features/projects/project-context-panel', () => ({ ProjectContextPanel: () => <div /> }));
vi.mock('../code-mode-panel', () => ({ CodeModePanel: () => <div /> }));

import { ContentPanel } from '../content-panel';
import { useContentPanelStore, type ContentPanelType } from '@/stores/contentPanelStore';
import { useCodeModeStore } from '@/stores/codeModeStore';

/** Every content type the store can hold. The union, written once. */
const EVERY_TYPE: Array<NonNullable<ContentPanelType>> = [
  'image', 'code', 'html', 'file', 'research', 'build', 'files-gallery',
  'report', 'artifact', 'project-context', 'imagegen-prompt',
  'imagegen-gallery', 'code-mode',
];

function openPanel(type: NonNullable<ContentPanelType>): void {
  act(() => {
    useContentPanelStore.setState({ isOpen: true, contentType: type, contentData: null });
  });
}

beforeEach(() => {
  useCodeModeStore.setState({ active: false, state: 'Off', loading: false });
  useContentPanelStore.setState({ isOpen: false, contentType: null, contentData: null });
});

afterEach(() => {
  cleanup();
  useCodeModeStore.setState({ active: false, state: 'Off', loading: false });
  useContentPanelStore.setState({ isOpen: false, contentType: null, contentData: null });
});

describe('P3-1280 — the panel says what it is, and whether anything is in it', () => {
  it('gives every content type its own heading — none falls through to "Preview"', () => {
    render(<ContentPanel />);
    const generic: string[] = [];
    for (const type of EVERY_TYPE) {
      openPanel(type);
      const heading = screen.getByTestId('content-panel').querySelector('h3')?.textContent ?? '';
      expect(screen.getByTestId('content-panel').getAttribute('data-content-type')).toBe(type);
      // `artifact` legitimately falls back to the artifact's own name, which
      // the stubbed store reports as "Artifact".
      if (heading === 'Preview') generic.push(type);
    }
    expect(generic).toEqual([]);
  });

  it('publishes whether its occupant is mid-work, and keeps it live', () => {
    render(<ContentPanel />);
    openPanel('code-mode');

    const panel = () => screen.getByTestId('content-panel');
    expect(panel().getAttribute('data-occupant-busy')).toBe('false');

    act(() => {
      useCodeModeStore.setState({ active: true, state: 'Executing', loading: false });
    });
    expect(panel().getAttribute('data-occupant-busy')).toBe('true');

    act(() => {
      useCodeModeStore.setState({ state: 'Idle', loading: false });
    });
    expect(panel().getAttribute('data-occupant-busy')).toBe('false');
  });

  it('a panel holding nothing of consequence says so, whatever is running elsewhere', () => {
    render(<ContentPanel />);
    act(() => {
      useCodeModeStore.setState({ active: true, state: 'Executing', loading: false });
    });
    openPanel('artifact');
    expect(screen.getByTestId('content-panel').getAttribute('data-occupant-busy')).toBe('false');
  });
});
