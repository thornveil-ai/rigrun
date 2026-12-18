// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildPdf, type PdfBuildResult, type PdfLine } from '@/features/sidebar/export-pdf';
import { saveBlob, type ExportSaveOutcome } from '@/lib/save-blob';
import type { ReportContentData } from '@/stores/contentPanelStore';

function cleanInlineMarkdown(line: string): string {
  return line
    .replace(/\[\^cite:(\d+)\]/g, '[$1]')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1 ($2)')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1');
}

/**
 * Render a research report to real PDF 1.4 bytes locally using the same
 * dependency-free writer chat export uses (`export-pdf.ts`), so machines
 * without Docker, pandoc, or wkhtmltopdf still get a genuine `.pdf` file (T3).
 */
export function buildResearchReportPdf(
  data: Pick<ReportContentData, 'title' | 'markdown' | 'sources'>,
): PdfBuildResult {
  const title = (data.title || 'Research Report').trim();
  const lines: PdfLine[] = [];

  lines.push({ text: title, bold: true });
  lines.push({ text: '' });

  const rawLines = (data.markdown || '').replace(/\r\n/g, '\n').split('\n');
  let inCodeFence = false;
  let hasReferencesHeading = false;

  for (const raw of rawLines) {
    const trimmed = raw.trim();
    if (/^```/.test(trimmed)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) {
      lines.push({ text: `  ${raw}` });
      continue;
    }
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const headingText = cleanInlineMarkdown(headingMatch[2].trim());
      if (/^references\b/i.test(headingText)) {
        hasReferencesHeading = true;
      }
      if (lines.length > 0 && lines[lines.length - 1].text !== '') {
        lines.push({ text: '' });
      }
      lines.push({ text: headingText, bold: true });
      continue;
    }
    if (/^[-*_]{3,}$/.test(trimmed)) {
      lines.push({ text: '----------------------------------------------------------------' });
      continue;
    }
    if (trimmed === '') {
      if (lines.length > 0 && lines[lines.length - 1].text !== '') {
        lines.push({ text: '' });
      }
      continue;
    }
    lines.push({ text: cleanInlineMarkdown(raw) });
  }

  if (!hasReferencesHeading && Array.isArray(data.sources) && data.sources.length > 0) {
    lines.push({ text: '' });
    lines.push({ text: 'References', bold: true });
    for (const src of data.sources) {
      const label = src.title?.trim() || src.domain || src.url;
      lines.push({ text: `[${src.id}] ${label} — ${src.url}` });
    }
  }

  return buildPdf({
    title,
    banner: '',
    lines,
  });
}

export async function saveResearchReportPdf(
  data: Pick<ReportContentData, 'title' | 'markdown' | 'sources'>,
  filename: string,
): Promise<ExportSaveOutcome> {
  const { bytes } = buildResearchReportPdf(data);
  const safeName = /\.pdf$/i.test(filename) ? filename : `${filename}.pdf`;
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/pdf' });
  return saveBlob(blob, safeName);
}
