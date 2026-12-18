// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';

// ---------------------------------------------------------------------------
// FINISH.md P3-690 and P3-691.
//
// P3-690: `content-panel.tsx` installed a `document` keydown that called
// `preventDefault()` and `close()` on EVERY Escape while the panel was open.
// `use-modal-layer.ts`'s own header calls that the bug the registry exists to
// retire -- *"a global handler must not act while a modal is open... they must
// return WITHOUT calling preventDefault"* -- and `toggle-menu.tsx:131` claims
// it *"was the last one left owning Escape outside the layer."* It was not.
//
// The reported symptom was small: Escape after toggling Code Mode closes the
// panel it just opened. The handler behind it was not: it also took Escape
// away from any dialog stacked above the panel, and from an in-progress IME
// composition in a product shipping ja/ko/ar.
//
// P3-691: there was NO `data-testid="content-panel"` anywhere in the tree --
// verified at zero occurrences in `src` AND in `e2e` -- and three of 52A's
// drivers queried it, got null, and reported results anyway.
// ---------------------------------------------------------------------------

vi.mock('@/stores/artifactStore', () => ({
  useArtifactStore: Object.assign(
    (sel: (s: unknown) => unknown) => sel({ artifacts: [], currentArtifactId: null }),
    { getState: () => ({ artifacts: [], currentArtifactId: null }) },
  ),
}));

// Every panel body is stubbed: this file is about the HOST -- its Escape
// handling and its address -- not about what any one body renders.
// Written out one per line rather than through a helper: `vi.mock` factories
// are hoisted above every top-level binding, so a shared `stub()` is a
// ReferenceError at mock time (measured, not assumed).
vi.mock('../content-panel-image', () => ({ ContentPanelImage: () => <div /> }));
vi.mock('../content-panel-code', () => ({ ContentPanelCode: () => <div /> }));
vi.mock('../content-panel-html', () => ({ ContentPanelHTML: () => <div /> }));
vi.mock('../content-panel-file', () => ({ ContentPanelFile: () => <div /> }));
vi.mock('../content-panel-research', () => ({ ContentPanelResearch: () => <div /> }));
vi.mock('../content-panel-build', () => ({ ContentPanelBuild: () => <div /> }));
vi.mock('../content-panel-files-gallery', () => ({ ContentPanelFilesGallery: () => <div /> }));
vi.mock('../content-panel-report', () => ({ ContentPanelReport: () => <div /> }));
vi.mock('../content-panel-artifact', () => ({ ContentPanelArtifact: () => <div /> }));
vi.mock('../imagegen-prompt-panel', () => ({
  ImagegenPromptPanel: () => <textarea data-testid="panel-input" defaultValue="a blue square" />,
}));
vi.mock('../content-panel-imagegen-gallery', () => ({ ContentPanelImagegenGallery: () => <div /> }));
vi.mock('@/features/projects/project-context-panel', () => ({ ProjectContextPanel: () => <div /> }));
// P0-1080. This stub used to be a `<textarea placeholder="e.g. Add a dark
// mode">`, because the real Code Mode panel rendered a second composer. It
// does not any more — the main composer submits the task — so a stub with a
// text field in it would have this file certifying a shape the product no
// longer has. The focus case below moved to the image generator's prompt,
// which is a real text field in a real panel.
vi.mock('../code-mode-panel', () => ({ CodeModePanel: () => <div /> }));

import { ContentPanel } from '../content-panel';
import { useContentPanelStore } from '@/stores/contentPanelStore';
import { pushModalLayer, popModalLayer, __resetModalLayersForTest } from '@/hooks/use-modal-layer';

function openPanel(type: Parameters<ReturnType<typeof useContentPanelStore.getState>['open']>[0]) {
  act(() => {
    useContentPanelStore.getState().open(type, null);
  });
}

beforeEach(() => {
  __resetModalLayersForTest();
  act(() => useContentPanelStore.getState().reset());
});

afterEach(() => {
  __resetModalLayersForTest();
});

describe('P3-691 — the panel has an address', () => {
  it('carries the hook three drivers assumed existed', () => {
    render(<ContentPanel />);
    openPanel('code-mode');
    expect(screen.getByTestId('content-panel')).toBeTruthy();
  });

  it('publishes WHICH panel it is, which the title ladder computed and dropped', () => {
    render(<ContentPanel />);
    openPanel('code-mode');
    expect(screen.getByTestId('content-panel').getAttribute('data-content-type')).toBe('code-mode');
    openPanel('report');
    expect(screen.getByTestId('content-panel').getAttribute('data-content-type')).toBe('report');
  });
});

describe('P3-690 — Escape belongs to whatever is actually in front', () => {
  it('leaves the key alone while a modal is stacked above the panel', () => {
    render(<ContentPanel />);
    openPanel('report');

    const layer = pushModalLayer();
    const e = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => { document.dispatchEvent(e); });

    // The panel stays. This is P3-148 verbatim: a dialog opened ON TOP had its
    // Escape cancelled and the thing UNDERNEATH closed.
    expect(screen.queryByTestId('content-panel')).toBeTruthy();
    // And, decisively, the key was NOT cancelled -- so the modal's own handler
    // still sees a live event.
    expect(e.defaultPrevented).toBe(false);

    popModalLayer(layer);
  });

  it('does not close on an Escape that belongs to an IME composition', () => {
    render(<ContentPanel />);
    openPanel('report');

    // `isComposing` is a getter on KeyboardEvent and cannot be assigned, so it
    // is defined on the instance. The legacy `keyCode === 229` path some IMEs
    // still send is asserted separately below.
    const composing = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    Object.defineProperty(composing, 'isComposing', { get: () => true });
    act(() => { document.dispatchEvent(composing); });
    expect(screen.queryByTestId('content-panel')).toBeTruthy();
    expect(composing.defaultPrevented).toBe(false);

    act(() => { fireEvent.keyDown(document, { key: 'Escape', keyCode: 229 }); });
    expect(screen.queryByTestId('content-panel')).toBeTruthy();
  });

  it('gives the first Escape to the field the user is typing in, and the second to the panel', () => {
    render(<ContentPanel />);
    openPanel('imagegen-prompt');

    const input = screen.getByTestId('panel-input') as HTMLTextAreaElement;
    input.focus();
    expect(document.activeElement).toBe(input);

    // First press: the field loses focus, the panel and its draft survive.
    // This is the reported symptom's general fix -- derived from WHERE FOCUS
    // IS, so it holds for the image generator's prompt and for any panel added
    // later, with no per-panel special case anywhere.
    act(() => { fireEvent.keyDown(document, { key: 'Escape' }); });
    expect(screen.queryByTestId('content-panel')).toBeTruthy();
    expect(document.activeElement).not.toBe(input);

    // Second press: focus is no longer in the field, so the panel closes.
    act(() => { fireEvent.keyDown(document, { key: 'Escape' }); });
    expect(screen.queryByTestId('content-panel')).toBeNull();
  });

  it('still closes on a plain Escape with nothing in front of it', () => {
    render(<ContentPanel />);
    openPanel('report');
    act(() => { fireEvent.keyDown(document, { key: 'Escape' }); });
    expect(screen.queryByTestId('content-panel')).toBeNull();
  });
});
