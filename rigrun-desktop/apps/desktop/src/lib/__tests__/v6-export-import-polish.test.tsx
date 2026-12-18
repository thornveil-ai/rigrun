// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

const importExportFileMock = vi.fn();

vi.mock('@/features/sidebar/export-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/sidebar/export-utils')>();
  return {
    ...actual,
    importExportFile: (...args: unknown[]) => importExportFileMock(...args),
  };
});

import { getFeature } from '@/lib/feature-registry';
import {
  formatConversationAsMarkdown,
  formatConversationAsPdfLines,
  type ExportableConversation,
} from '@/features/sidebar/export-utils';
import { ImportDialog } from '@/features/sidebar/import-dialog';

describe('V6: export registry row, empty system block omission, and import dialog classification chrome', () => {
  beforeEach(() => {
    localStorage.clear();
    importExportFileMock.mockReset();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it('export-import registry row lists only the formats ExportDialog actually offers (JSON, Markdown, PDF)', () => {
    const entry = getFeature('export-import');
    expect(entry).toBeDefined();
    expect(entry?.name).toBe('Export and import a chat (JSON, Markdown, PDF)');
    expect(entry?.name).not.toContain('HTML');
  });

  it('Markdown and PDF exports omit empty root system nodes while keeping non-empty system prompts', () => {
    const convWithEmptyRoot: ExportableConversation = {
      id: 'conv_v6_1',
      title: 'Iceland Population 2025',
      model: 'gemma3:4b',
      classification: 'unclassified',
      created_at: '2026-11-28T18:30:29Z',
      updated_at: '2026-11-28T18:31:00Z',
      messages: [
        {
          id: 'root',
          parent_id: null,
          role: 'system',
          content: { type: 'text', text: '' },
          created_at: '2026-11-28T18:30:29Z',
        },
        {
          id: 'm1',
          parent_id: 'root',
          role: 'user',
          content: { type: 'text', text: 'What is the population of Iceland?' },
          created_at: '2026-11-28T18:30:30Z',
        },
        {
          id: 'm2',
          parent_id: 'm1',
          role: 'assistant',
          content: { type: 'text', text: 'Around 389,000 in 2025.' },
          created_at: '2026-11-28T18:30:35Z',
        },
      ],
    };

    const md = formatConversationAsMarkdown(convWithEmptyRoot);
    expect(md).not.toContain('### System');
    expect(md).toContain('### User');
    expect(md).toContain('### Assistant');

    const pdfLines = formatConversationAsPdfLines(convWithEmptyRoot).map((l) => l.text).join('\n');
    expect(pdfLines).not.toMatch(/^System\s+-/m);
    expect(pdfLines).toContain('Messages:       2');

    // Non-empty system prompt must still be preserved.
    const convWithSystemPrompt: ExportableConversation = {
      ...convWithEmptyRoot,
      messages: [
        {
          id: 'root',
          parent_id: null,
          role: 'system',
          content: { type: 'text', text: 'Always answer in haiku.' },
          created_at: '2026-11-28T18:30:29Z',
        },
        ...convWithEmptyRoot.messages.slice(1),
      ],
    };
    const mdWithPrompt = formatConversationAsMarkdown(convWithSystemPrompt);
    expect(mdWithPrompt).toContain('### System');
    expect(mdWithPrompt).toContain('Always answer in haiku.');
  });

  it('ImportDialog omits "unclassified" from preview and restored banner by default while keeping CUI', async () => {
    importExportFileMock.mockResolvedValueOnce({
      id: 'conv_restored_1',
      title: 'Iceland Population 2025',
      classification: 'unclassified',
      messages_imported: 3,
    });

    render(<ImportDialog isOpen onClose={() => {}} />);

    const envelope = JSON.stringify({
      version: '1.0',
      exported_at: '2026-11-28T18:32:00Z',
      conversation: {
        id: 'conv_orig',
        title: 'Iceland Population 2025',
        classification: 'unclassified',
      },
    });
    const input = screen.getByTestId('import-file-input') as HTMLInputElement;
    const file = new File([envelope], 'iceland.json', { type: 'application/json' });
    Object.defineProperty(file, 'arrayBuffer', {
      value: async () => new TextEncoder().encode(envelope).buffer,
    });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    fireEvent.change(input);

    await waitFor(() => {
      expect(screen.getByTestId('import-preview')).toHaveTextContent('Iceland Population 2025');
    });
    expect(screen.getByTestId('import-preview').textContent).not.toMatch(/unclassified/i);

    fireEvent.click(screen.getByTestId('import-run-button'));

    await waitFor(() => {
      expect(screen.getByTestId('import-success')).toBeInTheDocument();
    });
    expect(screen.getByTestId('import-success').textContent).toContain('Iceland Population 2025');
    expect(screen.getByTestId('import-success').textContent).toContain('3 messages');
    expect(screen.getByTestId('import-success').textContent).not.toMatch(/unclassified/i);

    cleanup();

    // Control: a real CUI marking MUST still be shown in preview and success.
    importExportFileMock.mockResolvedValueOnce({
      id: 'conv_restored_2',
      title: 'Pier Sixteen Loading Plan',
      classification: 'CUI',
      messages_imported: 5,
    });
    render(<ImportDialog isOpen onClose={() => {}} />);
    const cuiEnvelope = JSON.stringify({
      version: '1.0',
      exported_at: '2026-11-28T18:32:00Z',
      conversation: {
        id: 'conv_cui',
        title: 'Pier Sixteen Loading Plan',
        classification: 'CUI',
      },
    });
    const input2 = screen.getByTestId('import-file-input') as HTMLInputElement;
    const file2 = new File([cuiEnvelope], 'pier.json', { type: 'application/json' });
    Object.defineProperty(file2, 'arrayBuffer', {
      value: async () => new TextEncoder().encode(cuiEnvelope).buffer,
    });
    Object.defineProperty(input2, 'files', { value: [file2], configurable: true });
    fireEvent.change(input2);

    await waitFor(() => {
      expect(screen.getByTestId('import-preview')).toHaveTextContent('CUI');
    });
    fireEvent.click(screen.getByTestId('import-run-button'));
    await waitFor(() => {
      expect(screen.getByTestId('import-success')).toHaveTextContent(/as CUI/i);
    });
  });
});
