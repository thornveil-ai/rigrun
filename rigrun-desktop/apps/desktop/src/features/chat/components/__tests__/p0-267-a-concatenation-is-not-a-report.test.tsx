// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';

// ---------------------------------------------------------------------------
// FINISH.md P0-267, the renderer half — and the branch P0-405's fix did not
// reach.
//
// P0-470 gave the panel a signal so it could stop presenting a refusal as a
// report, and it works. But the signal was derived from SECTION outcomes alone,
// and the pipeline has a second way to hand back something that is not an
// analysis: `fallbackReport` concatenates the section digests whenever the
// REPORT MODEL itself errors. A run whose sections all succeeded and whose
// report model failed therefore arrived here as:
//
//     synthesisStatus: 'complete'   — and every section HAD succeeded
//     SynthesisNotice: null         — it only reacts to 'none' and 'partial'
//     chat message:    "Click the report panel on the right to read the full
//                       analysis."
//
// i.e. exactly the shape P0-405 is about, reached by the one route nobody had
// driven. The fallback is kept rather than refused, because concatenated
// digests are real gathered text and deleting the run throws away what it
// found — so it is LABELLED, which is the other option P0-267 named.
//
// TWO PLACES COULD HAVE SWALLOWED IT, and both are pinned below:
//   1. `parseSynthesis` narrows untrusted metadata and returns null for any
//      status it does not recognise. A new server value with no client arm is
//      not a warning that fails to render — it is a warning that renders as
//      NOTHING, which is indistinguishable from a healthy report.
//   2. `SynthesisNotice` returns null for anything it does not have copy for.
//
// AND THE RULE HOLDS: nothing here reads the report text. `fallbackReport`'s
// output is assembled by the server and would be trivially greppable, which is
// precisely why it must not be grepped — a renderer that recognises a degraded
// document by its prose is one template change away from silence.
// ---------------------------------------------------------------------------

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    getBackendUrl: () => 'http://127.0.0.1:8787',
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    getBearerToken: vi.fn().mockResolvedValue('t'),
    apiFetch: vi.fn(async () => {
      throw new Error('apiFetch is not stubbed in this test; it must not reach the network');
    }),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('apiFetchRaw is not stubbed in this test; it must not reach the network');
    }),
  };
});

vi.mock('@rigrun/markdown-renderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div data-testid="md">{content}</div>,
}));

vi.mock('@/lib/use-translation', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

import { ContentPanelReport } from '../content-panel-report';
import {
  useResearchStore,
  parseSynthesis,
  type ResearchSynthesis,
} from '@/stores/researchStore';

// What fallbackReport actually produces: headings and the section summaries,
// verbatim. Note that it looks like a perfectly ordinary report, which is the
// whole reason the signal cannot come from the text.
const CONCATENATION =
  '## Counter-UAS effector integration\n\n' +
  '### Effector classes\n\nA real summary of this section.\n\n' +
  '### Integration constraints\n\nA real summary of this section.\n\n' +
  '### Field results\n\nA real summary of this section.';

const SOURCES = Array.from({ length: 212 }, (_, i) => ({
  id: i + 1,
  title: `Source ${i + 1}`,
  url: `https://example.com/${i + 1}`,
  domain: 'example.com',
}));

function renderPanel(synthesis: ResearchSynthesis | null, markdown = CONCATENATION) {
  useResearchStore.setState({ synthesis, verification: null });
  return render(
    <ContentPanelReport
      data={{
        title: 'Counter-UAS effector integration',
        markdown,
        sources: SOURCES,
        pdfUrl: '/research/pdf/resp_1',
      }}
    />,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  global.fetch = vi.fn().mockResolvedValue({
    status: 404, ok: false, headers: new Headers(), text: async () => '',
  }) as never;
});

describe('P0-267 — a concatenation of digests is not an analysis', () => {
  // DEFECT 1: the narrowing step. This is the quiet one — a status the client
  // does not know about becomes null, and null renders nothing at all.
  it('does not discard the fallback signal while narrowing the metadata', () => {
    const got = parseSynthesis('fallback', 3, 0);
    expect(got).not.toBeNull();
    expect(got).toEqual({ status: 'fallback', total: 3, failed: 0 });
  });

  it('still rejects a status the server does not send', () => {
    expect(parseSynthesis('probably-fine', 3, 0)).toBeNull();
    expect(parseSynthesis('fallback', 'three', 0)).toBeNull();
  });

  // DEFECT 2: the notice. Every section succeeded, so nothing in the section
  // counts is wrong — and the document is still not an analysis.
  it('says the report was never written, on a run where every section succeeded', () => {
    renderPanel({ status: 'fallback', total: 3, failed: 0 });

    const notice = screen.getByTestId('report-synthesis-notice');
    expect(notice.getAttribute('role')).toBe('alert');
    expect(notice.textContent).toContain('could not be written');
    // It must NOT accuse the sections, which were fine. Blaming the wrong step
    // sends a reader to re-run the part that worked.
    expect(notice.textContent).not.toContain('could not be summarised');
  });

  it('names what the panel is actually holding, so the reader can use it', () => {
    renderPanel({ status: 'fallback', total: 3, failed: 0 });
    const notice = screen.getByTestId('report-synthesis-notice');
    // The concatenated digests are real gathered material. The notice has to
    // say that, or it reads as "this is worthless" about something that is not.
    expect(notice.textContent).toContain('section summaries');
  });

  // THE RULE. A model-written report whose text is shaped exactly like the
  // concatenation gets no warning, because the signal is the pipeline's err.
  it('does not detect a concatenation by reading the document', () => {
    renderPanel({ status: 'complete', total: 3, failed: 0 }, CONCATENATION);
    expect(screen.queryByTestId('report-synthesis-notice')).toBeNull();
  });

  // Unknown stays unknown: a report persisted before the field existed renders
  // no banner and makes no claim in either direction.
  it('renders nothing for a report that predates the signal', () => {
    renderPanel(null);
    expect(screen.queryByTestId('report-synthesis-notice')).toBeNull();
  });
});
