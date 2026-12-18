// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';

// ---------------------------------------------------------------------------
// FINISH.md P0-470, the renderer half.
//
// The upstream summariser failure is one defect. The renderer's willingness to
// present a refusal as a finished report is a second and INDEPENDENT one, and
// this file is about the second.
//
// 52A's packaged run, verbatim: the panel titled **Research Report**, labelled
// **296 sources cited**, containing *"I cannot fulfill this request because the
// 'Research Findings' provided do not contain any information"*, beside a chat
// message reading *"Click the report panel on the right to read the full
// analysis."*
//
// THE HARD CONSTRAINT, and the reason this file exists rather than a regex:
// the renderer must not learn it is holding a refusal by READING the refusal.
// Apology matching is English-only in a product shipping five languages, it
// changes with the model, and it mis-fires on a genuine report about refusals.
// The last test here pins that rule by rendering a real report whose text IS an
// apology and asserting no warning appears.
// ---------------------------------------------------------------------------

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    getBackendUrl: () => 'http://127.0.0.1:8787',
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    getBearerToken: vi.fn().mockResolvedValue('t'),
    // P0-218 / mock-policy. Spreading the real module is the rule -- it is
    // what makes an export nobody thought about the REAL export, after a
    // hand-listed double silently dropped one and vitest logged an
    // unhandled rejection under a green summary.
    //
    // apiFetch and apiFetchRaw are the cost of that rule, and they are not
    // optional here: they are the only two functions in lib/api.ts that call
    // fetch(), so inheriting them points this jsdom test at whatever backend
    // happens to be running on the machine -- including the owner's, on 8787.
    //
    // They reject rather than resolve. A test in this file that reaches the
    // network has lost its subject, and a silent {} would let it keep going
    // and report a pass about nothing.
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
import { useResearchStore, type ResearchSynthesis } from '@/stores/researchStore';

const REFUSAL =
  "I cannot fulfill this request because the 'Research Findings' provided do not " +
  "contain any information. Every section in your input contains the error message: " +
  "'Summary generation failed.'";

const SOURCES = Array.from({ length: 296 }, (_, i) => ({
  id: i + 1,
  title: `Source ${i + 1}`,
  url: `https://example.com/${i + 1}`,
  domain: 'example.com',
}));

function renderPanel(synthesis: ResearchSynthesis | null, markdown = REFUSAL) {
  useResearchStore.setState({ synthesis, verification: null });
  return render(
    <ContentPanelReport
      data={{
        title: 'Thermal Infrared Small Object Detection for Drones',
        markdown,
        sources: SOURCES,
        pdfUrl: '/research/pdf/resp_1',
      }}
    />,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  global.fetch = vi.fn().mockResolvedValue({ status: 404, ok: false, headers: new Headers(), text: async () => '' }) as never;
});

describe('P0-470 — the panel does not present a refusal as a report', () => {
  it('states that no section was summarised, in the panel, above the body', () => {
    renderPanel({ status: 'none', total: 6, failed: 6 });

    const notice = screen.getByTestId('report-synthesis-notice');
    expect(notice.getAttribute('role')).toBe('alert');
    expect(notice.textContent).toContain('None of the 6 sections could be summarised');
  });

  it('stops calling 296 sources "cited" by a document that cites none', () => {
    renderPanel({ status: 'none', total: 6, failed: 6 });

    const count = screen.getByTestId('report-source-count');
    // The most damaging string on 52A's screen. A count over a document that
    // cites none of them is not a fact about the document; it is authority
    // borrowed from the collection phase.
    expect(count.textContent).toBe('296 sources collected, none cited');
    expect(count.textContent).not.toBe('296 sources cited');
  });

  it('does not lay the refusal out as the document, and does not delete it either', () => {
    renderPanel({ status: 'none', total: 6, failed: 6 });

    // Still present -- destroying evidence would be its own failure.
    expect(screen.getByTestId('md').textContent).toContain('I cannot fulfill this request');
    // But behind a disclosure that names it, not under the heading.
    const details = screen.getByTestId('report-unsynthesized-body');
    expect(details.tagName).toBe('DETAILS');
    expect((details as HTMLDetailsElement).open).toBe(false);
    expect(details.textContent).toContain('what the report model returned when it was given no summaries');
  });

  it('refuses to export a non-report as a report, and says why before the press', () => {
    renderPanel({ status: 'none', total: 6, failed: 6 });

    // Addressed by testid, not by label: P0-470 makes the label change when
    // the control is disabled, which is the P3-19 trap that cost an earlier
    // lane a run on `imagegen-generate`.
    for (const id of ['report-export-pdf', 'report-export-docx', 'report-export-pptx']) {
      const btn = screen.getByTestId(id) as HTMLButtonElement;
      expect(btn.disabled).toBe(true);
      // 52G's rule from P0-363: the control states the reason BEFORE it is
      // pressed, not after.
      expect(btn.getAttribute('title')).toContain('no analysis to export');
      expect(btn.getAttribute('aria-label')).toContain('no analysis to export');
    }
  });

  it('warns proportionally on a partial run and names the count', () => {
    renderPanel({ status: 'partial', total: 6, failed: 2 });

    expect(screen.getByTestId('report-synthesis-notice').textContent)
      .toContain('2 of 6 sections could not be summarised');
    // A partial report IS a report: it lays out normally and stays exportable.
    expect(screen.queryByTestId('report-unsynthesized-body')).toBeNull();
    expect(screen.getByTestId('report-source-count').textContent).toBe(
      '296 sources collected, none cited',
    );
  });

  it('says nothing at all about a healthy report', () => {
    renderPanel({ status: 'complete', total: 6, failed: 0 }, '## A real report\n\nWith findings.');
    expect(screen.queryByTestId('report-synthesis-notice')).toBeNull();
    expect(screen.getByTestId('report-source-count').textContent).toBe(
      '296 sources collected, none cited',
    );
  });

  it('the count is the citations in the body', () => {
    renderPanel(
      { status: 'complete', total: 6, failed: 0 },
      'Beryllium [^cite:1]. Gold [^cite:2] [^cite:1]. Ghost [^cite:999].',
    );
    expect(screen.getByTestId('report-source-count').textContent).toBe('2 of 296 sources cited');
  });

  it('V2: counts numbered bracket citations like [39, 41, 42] and [61] in the body while ignoring links and References', () => {
    renderPanel(
      { status: 'complete', total: 5, failed: 0 },
      [
        '## Chemical Composition',
        'LFP stability [39, 41, 42]. Lattice [42]. NMC [48, 52] and molar ratio [61].',
        'Out of range [999] and markdown link [7](https://example.com).',
        '',
        '## References',
        '[10] Uncited reference entry',
      ].join('\n'),
    );
    expect(screen.getByTestId('report-source-count').textContent).toBe('6 of 296 sources cited');
  });

  it('makes NO claim either way about a report persisted before the field existed', () => {
    // P3-171's rule, one field over: unknown is not a warning and it is not an
    // all-clear. A null synthesis renders nothing.
    renderPanel(null, '## An old report\n\nWith findings [1].');
    expect(screen.queryByTestId('report-synthesis-notice')).toBeNull();
    expect(screen.queryByTestId('report-unsynthesized-body')).toBeNull();
  });
});

describe('P0-470 — the signal is the pipeline, never the text', () => {
  it('does not flag a genuine report whose subject happens to be refusals', () => {
    renderPanel(
      { status: 'complete', total: 3, failed: 0 },
      '## When models refuse\n\nA model may answer "I cannot fulfill this request" when its ' +
        'context is empty [1]. I am sorry to report this is common [2].',
    );
    // Under apology-text matching this is a false positive. Under the section
    // outcome it is exactly what it is: a finished report.
    expect(screen.queryByTestId('report-synthesis-notice')).toBeNull();
    expect(screen.queryByTestId('report-unsynthesized-body')).toBeNull();
  });

  it('DOES flag an all-failed run whose body carries no apology words at all', () => {
    // The mirror case. If the renderer were matching text, a non-English or
    // non-apologetic body would slip through. The outcome is what decides.
    renderPanel({ status: 'none', total: 6, failed: 6 }, 'لا تتوفر أي نتائج بحث لإعداد هذا التقرير.');
    expect(screen.getByTestId('report-synthesis-notice')).toBeTruthy();
  });
});
