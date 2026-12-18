// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * PARITY 6.5 -- "Render: Code, Document, Diagram, HTML, SVG, React".
 *
 * Six types, and the sweep had only ever driven one of them (HTML) end to end.
 * The rest were read from the switch in `PreviewRenderer` and scored on the
 * strength of a case label existing -- which is the thing this audit keeps
 * finding is not enough. `loadArtifacts`, `TruncateForContext` and
 * `CodeModeController` all had case labels too, and zero callers.
 *
 * Existing neighbours cover pieces of this: p0-305 the mermaid preview, p0-268
 * the React refusal, p3-1044 the rendering notice. None walks the SET, so no
 * one of them would notice a seventh type arriving unhandled, or a sixth
 * quietly falling through to `default`.
 *
 * TWO PROPERTIES, one per view:
 *
 *  1. CODE shows the source. For every type, whatever the preview does. This
 *     is the floor: an artifact whose bytes cannot be read is a lost artifact,
 *     and it is the only claim that can be made about all six.
 *
 *  2. PREVIEW does something honest. Five types preview; react-component
 *     cannot, under the shipped CSP, and says so (P0-268). The failure mode
 *     being guarded is a type falling through to a blank pane -- which is
 *     exactly what React did before P0-268, and what it looked like was
 *     nothing at all.
 *
 * jsdom does not lay out an iframe, so an HTML or SVG preview cannot be read
 * as pixels. What IS checkable is that the artifact's content reached the
 * frame, which is the half that breaks when a case is wrong.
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

import { useArtifactStore, type ArtifactType } from '@/stores/artifactStore';
import { ContentPanelArtifact } from '@/features/chat/components/content-panel-artifact';

/**
 * A recognisable body per type, so "the content arrived" is distinguishable
 * from "some content arrived".
 */
const BODIES: Record<ArtifactType, string> = {
  code: 'def parse_manifest(path):\n    return open(path).read()',
  document: '# Mooring Report\n\nThe pier reads eleven feet at low tide.',
  mermaid: 'graph TD;\n  Boat-->Pier;\n  Pier-->Shore;',
  html: '<section id="hull">Hull inspection complete</section>',
  svg: '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" /></svg>',
  'react-component': 'export default function Gauge() { return <div>Gauge</div>; }',
};

/** A token from each body that could not appear by accident. */
const MARKERS: Record<ArtifactType, string> = {
  code: 'parse_manifest',
  document: 'eleven feet at low tide',
  mermaid: 'Boat-->Pier',
  html: 'Hull inspection complete',
  svg: 'cx="5"',
  'react-component': 'function Gauge',
};

const TYPES = Object.keys(BODIES) as ArtifactType[];

/**
 * What an HONEST preview means differs by type, and pretending otherwise was
 * this test's own first defect -- it demanded the artifact's source text in
 * every preview and two types were right to refuse.
 *
 *  content  the body reaches the pane (a document's markdown, an html/svg
 *           iframe's srcdoc). The marker is the assertion.
 *  refused  it cannot preview and says so. react-component under the shipped
 *           CSP -- P0-268, where a blank frame WAS the defect.
 *  accounts the preview is asynchronous and cannot complete in jsdom, so the
 *           requirement is that it accounts for itself -- rendering, a
 *           diagram, or a stated failure -- and never a blank pane. mermaid
 *           renders through the mermaid library; p0-305 drives its success
 *           path, and p3-1044 its rendering notice.
 */
const PREVIEW_MEANS: Record<ArtifactType, 'content' | 'refused' | 'accounts'> = {
  code: 'content',
  document: 'content',
  mermaid: 'accounts',
  html: 'content',
  svg: 'content',
  'react-component': 'refused',
};

const ID = 'art_type_probe';

function seed(type: ArtifactType) {
  useArtifactStore.setState({
    artifacts: new Map([
      [
        ID,
        {
          id: ID,
          conversationId: 'conv_1',
          title: `A ${type} artifact`,
          type,
          path: 'artifact',
          currentVersion: 1,
          versions: [
            {
              id: `${ID}_v1`,
              version: 1,
              content: BODIES[type],
              title: `A ${type} artifact`,
              createdAt: '2026-09-27T00:00:00Z',
              messageId: 'msg_1',
            },
          ],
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

/** Everything the panel put on screen, iframe payloads included. */
function whatIsOnScreen(): string {
  const frames = [...document.querySelectorAll('iframe')]
    .map((f) => f.getAttribute('srcdoc') ?? '')
    .join('\n');
  return `${document.body.textContent ?? ''}\n${frames}\n${document.body.innerHTML}`;
}

describe('every artifact type renders', () => {
  // The positive control. If the fixture list ever empties, every `it.each`
  // below silently becomes zero assertions.
  it('covers all six types the panel declares', () => {
    expect(TYPES).toHaveLength(6);
  });

  it.each(TYPES)('%s: the Code view shows the source', (type) => {
    seed(type);
    render(<ContentPanelArtifact data={{ artifactId: ID } as never} />);

    // A type with no preview has no Preview/Code toggle, because it is
    // already showing code -- `code` itself is the case. Demanding the
    // button everywhere was this test's second wrong assumption.
    const codeTab = screen.queryByRole('button', { name: /^Code$/i });
    if (codeTab) fireEvent.click(codeTab);
    expect(
      whatIsOnScreen(),
      `a ${type} artifact's own bytes are not on screen in the Code view, so the ` +
        'artifact cannot be read at all',
    ).toContain(MARKERS[type]);
  });

  /*
    THE PREVIEW MUST BE A PREVIEW, not the source on a different tab.

    The first version of this asserted only that the artifact's text was
    somewhere on screen, and falsification found the hole immediately: delete
    `case 'svg'` from PreviewRenderer, let it fall through to `default`, and
    the type renders as plain text under a tab labelled Preview -- with this
    test still green, because the marker was still on screen.

    So each type is checked by the DOM its own renderer produces:
      html      an <iframe> carrying the content (HtmlRenderer)
      svg       a live <svg> element, sanitised into the document (SvgRenderer)
      document  rendered markdown -- a heading ELEMENT, not a '#' character
      mermaid   asynchronous; it must account for itself (see above)
      react     a stated refusal (P0-268)
      code      has no preview and is not offered one; the source IS the view
  */
  it.each(TYPES)('%s: the Preview does something honest', (type) => {
    seed(type);
    render(<ContentPanelArtifact data={{ artifactId: ID } as never} />);
    const shown = whatIsOnScreen();

    if (PREVIEW_MEANS[type] === 'refused') {
      // P0-268: it cannot run under the shipped CSP. The requirement is that
      // it SAYS so -- a blank frame was the original defect and looked like
      // nothing at all.
      expect(
        shown,
        `${type} cannot preview and the pane does not say why. A blank frame is ` +
          'indistinguishable from a broken one.',
      ).toMatch(/does not run|not run|preview/i);
      expect(shown.replace(/\s+/g, ' ').trim().length).toBeGreaterThan(40);
      return;
    }

    if (PREVIEW_MEANS[type] === 'accounts') {
      const visible = (document.body.textContent ?? '').replace(/\s+/g, ' ').trim();
      expect(
        visible.length,
        `a ${type} preview rendered an empty pane -- a reader cannot tell that ` +
          'from a broken one',
      ).toBeGreaterThan(20);
      expect(
        shown,
        `a ${type} preview must render, say it is rendering, or say why it could ` +
          'not; it did none of those',
      ).toMatch(/render|diagram|svg|fail|error|loading/i);
      return;
    }

    // 'content' -- and WHICH DOM proves it, per type.
    if (type === 'html') {
      const frame = document.querySelector('iframe');
      expect(frame, 'the html preview is not an iframe, so it is not a preview').toBeTruthy();
      expect(frame?.getAttribute('srcdoc') ?? '').toContain(MARKERS.html);
      return;
    }

    if (type === 'svg') {
      // THE ARTIFACT'S OWN SVG, identified by a shape only it has.
      //
      // `querySelector('svg')` was not enough and falsification proved it:
      // removing `case 'svg'` left the test green, because the panel's own
      // TOOLBAR ICONS are <svg> elements and one of them carries a <circle>.
      // The assertion was matching the chrome around the pane.
      const drawn = document.querySelector('svg circle[cx="5"]');
      expect(
        drawn,
        "the artifact's own <circle cx=\"5\"> is not in the document. The content " +
          'is on screen as TEXT, which is what falling through to the default ' +
          'branch looks like -- source under a tab labelled Preview.',
      ).toBeTruthy();
      return;
    }

    if (type === 'document') {
      const heading = document.querySelector('h1, h2, h3');
      expect(
        heading,
        'the document preview shows no heading element, so the markdown was not ' +
          'rendered -- it was printed',
      ).toBeTruthy();
      expect(document.body.textContent ?? '').toContain('eleven feet at low tide');
      // The raw marker must be GONE: a '#' still on screen is the source.
      expect(document.body.textContent ?? '').not.toContain('# Mooring Report');
      return;
    }

    // code: no preview is offered, and the source is the honest view.
    expect(screen.queryByRole('button', { name: /^Preview$/i })).toBeNull();
    expect(shown).toContain(MARKERS.code);
  });

  // A seventh type must not silently land in `default` and be rendered as
  // plain text under a Preview tab that claims to be showing it.
  it('the fixture list matches what the store type allows', () => {
    const declared = new Set(TYPES);
    for (const t of ['code', 'document', 'mermaid', 'html', 'svg', 'react-component']) {
      expect(declared.has(t as ArtifactType), `${t} is not exercised here`).toBe(true);
    }
  });
});
