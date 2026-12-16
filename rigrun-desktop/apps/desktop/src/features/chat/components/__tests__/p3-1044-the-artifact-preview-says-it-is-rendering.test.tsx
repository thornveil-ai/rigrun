// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1044 — THE ARTIFACT PREVIEW PAINTED A BLANK RECTANGLE FOR
 * SECONDS AND NOTHING SAID WHY.
 *
 * `content-panel-artifact.tsx` rendered its `srcDoc` iframe with no `onLoad`,
 * no skeleton and no text, so the intermediate state was a void
 * indistinguishable from a dead feature. That is not hypothetical in this
 * component: its own P0-268 header records a preview that WAS dead and
 * "stayed a blank white rectangle" — so "still rendering" and "this never
 * worked" were the same pixels.
 *
 * WHY AN OVERLAY IS SAFE HERE, and this is the load-bearing part: P0-268
 * measured that a `srcdoc` frame fires `load` EVEN WHEN THE CSP HAS GUTTED ITS
 * CONTENTS. The usual objection to a spinner over an iframe — that a refused
 * document never completes and the spinner becomes permanent — does not apply.
 * Whatever the frame ends up showing, `load` arrives.
 *
 * WHAT THIS FILE DOES NOT COVER, named rather than left to be discovered:
 * `content-panel-html.tsx` is the OTHER generated-HTML surface in this
 * directory and has the identical shape — `srcDoc`, no `onLoad`, no skeleton.
 * It is untouched here because it is a peer lane's file this wave; the
 * omission is filed, not forgotten.
 */

import React from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

import { ContentPanelArtifact } from '../content-panel-artifact';
import { useArtifactStore } from '@/stores/artifactStore';

afterEach(() => {
  cleanup();
  useArtifactStore.getState().reset();
});

function seedHtmlArtifact(content: string, id = 'h1') {
  const st = useArtifactStore.getState();
  st.startArtifact({ artifact_id: id, type: 'html', title: 'Page' }, 'c1', 'm1');
  st.appendContent({ artifact_id: id, content });
  st.completeArtifact({ artifact_id: id, version: 1 });
}

describe('P3-1044 — the gap between opening the pane and seeing the page is stated', () => {
  it('says it is rendering before the frame has loaded, and stops once it has', () => {
    seedHtmlArtifact('<p>hi</p>');
    const { container } = render(<ContentPanelArtifact data={{ artifactId: 'h1' }} />);

    const overlay = screen.getByTestId('artifact-preview-rendering');
    // Asserted against real resolved English, not the key: `vitest.setup.ts`
    // loads the locale bundles, so a key that does not exist in `en` would
    // come back as the key itself and fail here.
    expect(overlay.textContent).toMatch(/rendering/i);
    expect(overlay.textContent).not.toContain('preview.rendering');

    const frame = container.querySelector('iframe')!;
    fireEvent.load(frame);
    expect(screen.queryByTestId('artifact-preview-rendering')).toBeNull();
  });

  it('comes back when the artifact changes, because that is a new load', () => {
    // An overlay keyed on MOUNT rather than on the document would report every
    // render after the first as instant — which is the same class of silence
    // one size down.
    seedHtmlArtifact('<p>one</p>', 'h1');
    seedHtmlArtifact('<p>a completely different page</p>', 'h2');
    const { container, rerender } = render(<ContentPanelArtifact data={{ artifactId: 'h1' }} />);
    const first = container.querySelector('iframe')!;
    const firstDoc = first.getAttribute('srcdoc')!;
    fireEvent.load(first);
    expect(screen.queryByTestId('artifact-preview-rendering')).toBeNull();

    rerender(<ContentPanelArtifact data={{ artifactId: 'h2' }} />);

    const second = container.querySelector('iframe')!;
    expect(second.getAttribute('srcdoc')).not.toBe(firstDoc);
    expect(screen.getByTestId('artifact-preview-rendering')).toBeTruthy();
  });
});
