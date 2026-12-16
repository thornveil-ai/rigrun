// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-87 -- THE ARTIFACT PANEL OPENED ITSELF, UNANNOUNCED.
//
// Two questions were put to the product directly and both answered badly:
//
//   Is it obvious this came from a model?  Only from context. The panel sits
//   inside the app's own chrome, under the model's chosen title, with no
//   attribution, no output marker and no model name.
//
//   Can you tell what it will do before opening?  No. `artifact_start` called
//   `open('artifact', ...)` immediately, so the model took half the window
//   with no user action at all.
//
// THREE ARMS, AND THE FIRST ONE IS A SOURCE READ ON PURPOSE.
//
// The subject of arm 1 is the ABSENCE OF A CALL SITE, which is a structural
// fact about the file and not a behaviour any fixture can exhibit -- a test
// that drove the hook and observed a closed panel would pass just as happily
// against an auto-open that was merely conditional. WAVES.md asks that where a
// source read IS the right instrument this is said out loud, along with what
// it cannot see: it cannot see a NEW auto-open written in some other file, and
// it cannot see one spelled differently (a variable holding 'artifact', say).
// Comments are stripped before the read, because the fix's own comment quotes
// the call it removed -- asserting against your own explanation is the trap
// this repository has now recorded four times.
//
// Arms 2 and 3 are real: one renders the panel, one drives the classifier.
//
// WHAT THIS FILE DOES NOT COVER, from the same grouped row:
//   * the over-limit error repeating one sentence eleven times in a six-line
//     wall, and that banner having no dismiss control;
//   * `content-panel-image.tsx` having neither Download nor Copy while every
//     other panel has at least Download.
// Both are real and neither is touched here.
// ---------------------------------------------------------------------------

import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, cleanup } from '@testing-library/react';

const { mockApiFetch, mockApiFetchRaw } = vi.hoisted(() => ({
  mockApiFetch: vi.fn(),
  mockApiFetchRaw: vi.fn(),
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: mockApiFetch,
    apiFetchRaw: mockApiFetchRaw,
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    API_BASE: 'http://127.0.0.1:8787/api/v1',
  };
});

import { ContentPanel } from '../content-panel';
import { getFileIcon } from '../attachment-thumbnail';
import { useContentPanelStore } from '@/stores/contentPanelStore';
import { useArtifactStore } from '@/stores/artifactStore';

const SEND_MESSAGE = path.resolve(__dirname, '..', '..', '..', '..', 'hooks', 'useSendMessage.ts');

/** Source with comments removed, which is what every gate in this repo reads. */
function codeOf(file: string): string {
  return fs
    .readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split(/\r?\n/)
    .map((l) => l.replace(/\/\/.*$/, ''))
    .join('\n');
}

beforeEach(() => {
  mockApiFetch.mockReset();
  mockApiFetch.mockResolvedValue({});
  mockApiFetchRaw.mockReset();
  useContentPanelStore.setState({ isOpen: false, contentType: null, contentData: null });
});

afterEach(() => {
  cleanup();
  useContentPanelStore.setState({ isOpen: false, contentType: null, contentData: null });
});

describe('P3-87 -- model-authored content is labelled and does not open itself', () => {
  it('nothing in the send path opens the artifact panel on the model\u2019s behalf', () => {
    const code = codeOf(SEND_MESSAGE);

    // CALIBRATION. If the handler itself were gone, the assertion below would
    // pass over a file that no longer has the capability at all, which is a
    // different product and not a fix.
    expect(
      code,
      'useSendMessage no longer handles artifact_start, so this arm is reading the wrong file',
    ).toContain("case 'artifact_start'");

    expect(
      code.includes("open('artifact'"),
      'the send path opens the artifact panel itself. The model then commandeers half '
        + 'the window with no user action, under the app\u2019s own chrome and the model\u2019s '
        + 'own title, and the reader gets no moment at which they could decline.',
    ).toBe(false);
  });

  it('the panel says the content was written by the model', async () => {
    await act(async () => {
      useArtifactStore.setState({
        artifacts: new Map([
          ['a1', {
            id: 'a1',
            type: 'code',
            title: 'fizzbuzz',
            language: 'python',
            versions: [{ version: 1, content: 'print(1)', createdAt: Date.now() }],
            currentVersion: 1,
            conversationId: 'c1',
            messageId: 'm1',
          }],
        ]) as never,
      });
      useContentPanelStore.getState().open('artifact', { artifactId: 'a1' });
    });

    await act(async () => {
      render(<ContentPanel />);
    });

    const badge = screen.getByTestId('artifact-authorship');
    // Not a fixed string: the label goes through t(), so the assertion is that
    // it resolved to real copy rather than to a raw key or an empty node.
    const text = (badge.textContent ?? '').trim();
    expect(text.length, 'the authorship badge rendered nothing').toBeGreaterThan(0);
    expect(text, 'the authorship badge rendered its i18n key instead of its copy')
      .not.toMatch(/^artifact\./);
  });

  it('an XLSX and a PPTX get their own icons, not DOC', () => {
    // The OOXML media types all contain the word `document` inside
    // `officedocument`, and the `document` test used to come first -- so the
    // XLS and PPT branches below it were unreachable and every Office file
    // showed DOC.
    expect(
      getFileIcon(
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'budget.xlsx',
      ),
      'a spreadsheet still shows the document icon',
    ).toBe('XLS');

    expect(
      getFileIcon(
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        'deck.pptx',
      ),
      'a presentation still shows the document icon',
    ).toBe('PPT');

    // And the branch that was winning is still right for what it is for.
    expect(
      getFileIcon(
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'letter.docx',
      ),
    ).toBe('DOC');

    // The older non-OOXML types never had the collision; they are here so a
    // future reorder cannot fix one family by breaking the other.
    expect(getFileIcon('application/msword', 'old.doc')).toBe('DOC');
    expect(getFileIcon('application/vnd.ms-excel', 'old.xls')).toBe('XLS');
    expect(getFileIcon('application/vnd.ms-powerpoint', 'old.ppt')).toBe('PPT');
    expect(getFileIcon('application/pdf', 'a.pdf')).toBe('PDF');
    expect(getFileIcon('image/png', 'a.png')).toBe('IMG');
  });
});
