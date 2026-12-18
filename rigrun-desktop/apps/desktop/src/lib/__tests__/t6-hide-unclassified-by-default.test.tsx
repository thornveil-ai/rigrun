// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';

const apiFetchMock = vi.fn();

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('apiFetchRaw not expected in T6 test');
    }),
  };
});

import { ConversationHeader } from '@/features/chat/components/conversation-header';
import { MemoryFactsPanel } from '@/features/settings/memory-facts-panel';
import {
  formatConversationAsMarkdown,
  formatConversationAsPdfLines,
  renderConversationAsPdf,
  type ExportableConversation,
} from '@/features/sidebar/export-utils';

const SAMPLE_CONV: ExportableConversation = {
  id: 'conv_t6_1',
  title: 'Weekend Plans',
  model: 'gemma3:4b',
  classification: 'unclassified',
  created_at: '2026-11-28T10:00:00Z',
  updated_at: '2026-11-28T10:05:00Z',
  messages: [
    {
      id: 'm1',
      parent_id: null,
      role: 'user',
      content: { type: 'text', text: 'Plan a short hike.' },
      created_at: '2026-11-28T10:00:00Z',
    },
    {
      id: 'm2',
      parent_id: 'm1',
      role: 'assistant',
      content: { type: 'text', text: 'Try the ridge loop.' },
      created_at: '2026-11-28T10:01:00Z',
    },
  ],
};

describe('T6: hide UNCLASSIFIED badge, export header lines, and memory labels by default', () => {
  beforeEach(() => {
    localStorage.clear();
    apiFetchMock.mockReset();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it('hides the UNCLASSIFIED badge on an empty conversation header by default', () => {
    render(
      <ConversationHeader
        conversationId="conv_empty"
        title="New Chat"
        classification="UNCLASSIFIED"
        isEmpty
      />,
    );
    expect(screen.queryByText(/unclassified/i)).toBeNull();
  });

  it('omits UNCLASSIFIED banner and Classification header line from Markdown and PDF exports by default', () => {
    const md = formatConversationAsMarkdown(SAMPLE_CONV);
    expect(md).not.toContain('UNCLASSIFIED');
    expect(md).not.toContain('**Classification:**');
    expect(md).toContain('# Weekend Plans');
    expect(md).toContain('Try the ridge loop.');

    const pdfLines = formatConversationAsPdfLines(SAMPLE_CONV).map((l) => l.text).join('\n');
    expect(pdfLines).not.toContain('UNCLASSIFIED');
    expect(pdfLines).not.toContain('Classification:');

    const pdf = renderConversationAsPdf(SAMPLE_CONV);
    const pdfStr = new TextDecoder('latin1').decode(pdf.bytes);
    expect(pdfStr).not.toContain('UNCLASSIFIED');
  });

  it('keeps real CUI markings on exports', () => {
    const cuiConv: ExportableConversation = { ...SAMPLE_CONV, classification: 'cui' };
    const md = formatConversationAsMarkdown(cuiConv);
    expect(md).toContain('**Classification:** CUI');
    const pdfStr = new TextDecoder('latin1').decode(renderConversationAsPdf(cuiConv).bytes);
    expect(pdfStr).toContain('Classification: CUI');
  });

  it('hides the "unclassified" label on memory facts by default while keeping CUI labels', async () => {
    apiFetchMock.mockResolvedValueOnce({
      records: [
        {
          id: 'fact-1',
          source_id: 'conv_1',
          text: 'Dog is called Biscuit the Beagle',
          source_type: 'memory_fact',
          classification: 'unclassified',
          created_at: '2026-11-28T10:00:00Z',
        },
        {
          id: 'fact-2',
          source_id: 'conv_2',
          text: 'Controlled project note',
          source_type: 'memory_fact',
          classification: 'cui',
          created_at: '2026-11-28T10:01:00Z',
        },
      ],
      total: 2,
      offset: 0,
      limit: 20,
    });

    render(<MemoryFactsPanel />);
    await waitFor(() => expect(screen.getByText(/Biscuit the Beagle/)).toBeTruthy());

    expect(screen.queryByText(/^unclassified$/i)).toBeNull();
    expect(screen.getByText(/^cui$/i)).toBeTruthy();
  });
});
