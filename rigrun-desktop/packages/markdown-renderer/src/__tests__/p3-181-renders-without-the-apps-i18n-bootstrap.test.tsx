// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-181 -- THE MARKDOWN RENDERER RENDERS WITHOUT THE APP'S i18n
// BOOTSTRAP.
//
// P3-169 added `react-i18next` to this package because CitationChip and
// CitationLink render user-facing copy and had no other route to `t()`. Right
// for the copy, and it coupled a markdown-to-DOM package to the consuming
// app's translation bootstrap: a CLI renderer, an export path or a test
// harness that mounts this package alone had no way to render a citation.
//
// THE FIRST TWO CASES USE THE REAL LIBRARY, UNMOCKED. That is the whole point:
// the condition under test is "no i18next instance exists", and a hand-written
// double of react-i18next would be asserting my belief about the library
// rather than the library. Probed here before writing this file: with no
// instance, react-i18next v16 does NOT throw -- `useTranslation` returns a `t`
// that echoes the key and an `i18n` of `undefined`. So the key coming back IS
// the signal, and it is the only one the fix needs.
//
// The third case mocks an INITIALISED instance, because that state cannot be
// reached without the app's bootstrap, and it is the mutation guard that
// matters: a fallback that also fires when the app HAS translations would
// silently delete every localisation this package exists to honour.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

import { CITATION_FALLBACKS } from '../citation-strings';
import { CitationChip } from '../components/CitationChip';

afterEach(() => {
  cleanup();
  vi.resetModules();
  vi.doUnmock('react-i18next');
});

describe('P3-181 the renderer does not require the app i18n bootstrap', () => {
  it('renders English copy against the REAL react-i18next with no instance', () => {
    render(<CitationChip citationId={12} sourceData={undefined} />);
    expect(screen.getByText(CITATION_FALLBACKS['citation.unresolvedText'])).toBeTruthy();
  });

  it('never lets a raw key reach the screen', () => {
    const { container } = render(<CitationChip citationId={12} sourceData={undefined} />);
    // `citation.unresolvedText` as literal text is what the bootstrap-coupled
    // version rendered whenever the namespace was missing.
    expect(container.textContent).not.toContain('citation.unresolved');
    expect(container.innerHTML).not.toContain('citation.unresolved');
  });

  it('interpolates into the fallback rather than printing the placeholder', () => {
    const { container } = render(<CitationChip citationId={12} sourceData={undefined} />);
    expect(container.innerHTML).not.toContain('{{id}}');
    expect(container.innerHTML).toContain('12');
  });

  it('still prefers the app translation when there is one', async () => {
    vi.doMock('react-i18next', () => ({
      useTranslation: () => ({
        t: (key: string) =>
          key === 'citation.unresolvedText' ? 'fuente no disponible' : key,
      }),
    }));
    vi.resetModules();
    const { CitationChip: Chip } = await import('../components/CitationChip');
    render(<Chip citationId={12} sourceData={undefined} />);
    expect(screen.getByText('fuente no disponible')).toBeTruthy();
    expect(screen.queryByText(CITATION_FALLBACKS['citation.unresolvedText'])).toBeNull();
  });
});
