// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * PARITY 6.9 -- the versions were kept and could not be reached.
 *
 * `artifactStore` carries `versions: ArtifactVersion[]`, each with its own
 * content, title and createdAt, plus `currentVersion`. The panel rendered
 * exactly one of them -- `versions[versions.length - 1]` -- and the only
 * acknowledgement the others existed was a `v{n}` badge. No previous/next
 * control existed anywhere in content-panel-artifact.tsx, so an earlier version
 * could not be viewed, compared or restored.
 *
 * History stored and made unreachable is this repository's signature shape: the
 * writing half built, the reading half never joined up -- `TruncateForContext`,
 * `CodeModeController` and `loadArtifacts` all shipped with zero callers.
 *
 * WHAT IS ASSERTED: that navigating changes the CONTENT on screen, not merely
 * the number in the badge. A navigator that moves a label and renders the same
 * bytes is the same defect wearing a control.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn(async () => ({})),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { useArtifactStore } from '@/stores/artifactStore';
import { ContentPanelArtifact } from '@/features/chat/components/content-panel-artifact';

const ART = 'art_versions_1';

function version(n: number, content: string) {
  return {
    id: `${ART}_v${n}`,
    version: n,
    content,
    title: 'Red Circle',
    createdAt: new Date(2026, 0, n).toISOString(),
    messageId: `msg_${n}`,
  };
}

function seed(count: number) {
  const versions = Array.from({ length: count }, (_, i) =>
    version(i + 1, `<p>version ${i + 1} body</p>`),
  );
  useArtifactStore.setState({
    artifacts: new Map([
      [
        ART,
        {
          id: ART,
          conversationId: 'conv_1',
          title: 'Red Circle',
          type: 'html',
          path: 'index.html',
          currentVersion: count,
          versions,
        },
      ],
    ]),
  } as never);
}

beforeEach(() => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: (q: string) => ({
      matches: false, media: q, onchange: null,
      addListener: () => {}, removeListener: () => {},
      addEventListener: () => {}, removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('an artifact with history can be navigated', () => {
  it('opens on the latest version, as it always did', () => {
    seed(3);
    render(<ContentPanelArtifact data={{ artifactId: ART } as never} />);
    expect(screen.getByTestId('artifact-version-indicator').textContent).toContain('v3');
  });

  it('steps back to an earlier version and shows ITS content', () => {
    seed(3);
    render(<ContentPanelArtifact data={{ artifactId: ART } as never} />);

    fireEvent.click(screen.getByLabelText('Previous version'));
    const indicator = screen.getByTestId('artifact-version-indicator');
    expect(indicator.textContent).toContain('v2');
    // And it says this is not the current one, or a reader who navigated back
    // has no way to tell they are looking at history.
    expect(indicator.textContent).toMatch(/of\s*3/);

    fireEvent.click(screen.getByLabelText('Previous version'));
    expect(screen.getByTestId('artifact-version-indicator').textContent).toContain('v1');
  });

  // THE BADGE IS NOT THE POINT. A navigator that moves a number and renders
  // the same bytes is the original defect wearing a control, so the CONTENT
  // is what this asserts. Read from the Code view, which renders the source
  // as text -- the Preview is an iframe and jsdom will not lay it out.
  it('renders the content of the selected version, not just its number', () => {
    seed(3);
    render(<ContentPanelArtifact data={{ artifactId: ART } as never} />);

    const code = screen.getByRole('button', { name: /^Code$/i });
    fireEvent.click(code);
    expect(document.body.textContent).toContain('version 3 body');

    fireEvent.click(screen.getByLabelText('Previous version'));
    expect(
      document.body.textContent,
      'the indicator moved to v2 and the body still shows v3 -- the navigator ' +
        'is decorative',
    ).toContain('version 2 body');
    expect(document.body.textContent).not.toContain('version 3 body');
  });

  it('stops at the ends rather than wrapping', () => {
    seed(2);
    render(<ContentPanelArtifact data={{ artifactId: ART } as never} />);
    // At the latest, Next is spent.
    expect(screen.getByLabelText('Next version')).toBeDisabled();
    fireEvent.click(screen.getByLabelText('Previous version'));
    expect(screen.getByLabelText('Previous version')).toBeDisabled();
    expect(screen.getByLabelText('Next version')).not.toBeDisabled();
  });

  // A single-version artifact must not grow a navigator that can only ever be
  // disabled -- that is clutter, and the owner has been explicit about clutter.
  it('shows no navigator when there is only one version', () => {
    seed(1);
    render(<ContentPanelArtifact data={{ artifactId: ART } as never} />);
    expect(screen.queryByLabelText('Previous version')).toBeNull();
    expect(screen.queryByLabelText('Next version')).toBeNull();
  });
});
