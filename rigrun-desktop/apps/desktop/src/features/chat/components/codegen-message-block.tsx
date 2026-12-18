// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useState } from 'react';
import {
  useCodegenStore,
  parseCodegenIsolation,
  type CodegenFile,
  type CodegenIsolation,
} from '@/stores/codegenStore';
import { useTranslation } from '@/lib/use-translation';
import { useContentPanelStore } from '@/stores/contentPanelStore';
import { getBackendUrl } from '@/lib/api';
import { downloadFromBackend } from '@/lib/download-file';
import { saveOutcomeNotice, saveFailureReason } from '@/lib/save-outcome';

// ---------------------------------------------------------------------------
// CodegenMessageBlock
//
// Renders inline in the message bubble when the assistant generates files
// via CodeInterpreter. Shows execution state + file cards with download.
// Mirrors the ResearchCard pattern.
// ---------------------------------------------------------------------------

interface CodegenMessageBlockProps {
  codegen: {
    tool_use_id?: string;
    phase?: string;
    code_preview?: string;
    files?: CodegenFile[];
    error?: string;
    duration_ms?: number;
    // FINISH.md P3-66. Optional because messages persisted before this field
    // existed do not carry it. Absent means "nobody recorded the exit code",
    // which is rendered as unknown -- never as zero.
    exit_code?: number;
    // FINISH.md P0-352 / P0-540. Where the code ran. Typed `unknown` on the
    // way in for the same reason `phase` is a bare string: this arrives from
    // persisted message metadata written by some past or future build, and
    // `parseCodegenIsolation` is what turns it into a value this component
    // will state. Absent renders as not-known, never as "contained".
    isolation?: unknown;
    /** Whether a container was promised and then not used. */
    isolation_downgraded?: boolean;
    /** The server's own words for the downgrade. */
    isolation_reason?: string;
  };
}

export const CodegenMessageBlock = React.memo(function CodegenMessageBlock({
  codegen,
}: CodegenMessageBlockProps) {
  // Use live store state if this is the actively streaming codegen
  const storePhase = useCodegenStore((s) =>
    s.activeToolUseId === codegen.tool_use_id ? s.phase : null,
  );
  const storeFiles = useCodegenStore((s) =>
    s.activeToolUseId === codegen.tool_use_id ? s.files : null,
  );
  const storeExitCode = useCodegenStore((s) =>
    s.activeToolUseId === codegen.tool_use_id ? s.exitCode : null,
  );
  const storeIsolation = useCodegenStore((s) =>
    s.activeToolUseId === codegen.tool_use_id ? s.isolation : null,
  );
  const storeDowngraded = useCodegenStore((s) =>
    s.activeToolUseId === codegen.tool_use_id ? s.isolationDowngraded : false,
  );
  const storeIsolationReason = useCodegenStore((s) =>
    s.activeToolUseId === codegen.tool_use_id ? s.isolationReason : null,
  );

  // -------------------------------------------------------------------------
  // FINISH.md P3-66. This read used to end in `?? 'complete'`, and the header
  // below used to be a two-test ternary whose ELSE arm said "N files
  // generated". Together those made every state this component does not
  // recognise -- an absent phase, the store's own 'idle', a value the backend
  // gains later -- render as a completed run that produced zero files. That is
  // the same defect as P3-132 ('unknown' drawn as "Down"), P3-166
  // (never-measured drawn as "Healthy") and P0-134 (a guess presented as a
  // measurement): a status nobody established, displayed as an outcome.
  //
  // 'idle' is deliberately narrowed to unknown rather than passed through. It
  // is a real store value, and reaching this component with it means the block
  // is asking about a run the store is not tracking -- which is precisely not
  // knowing the result, not knowing that the result was success.
  //
  // Both defaults are collapsed here on purpose. 36C's finding was that
  // repairing a silent default where it is USED does nothing while a caller
  // supplies the same default where it is DERIVED, so the narrowing happens
  // once, at the single point this component decides what it knows.
  // -------------------------------------------------------------------------
  const phase = narrowPhase(storePhase ?? codegen.phase);
  const files = storeFiles ?? codegen.files ?? [];
  const error = codegen.error;
  const { t } = useTranslation('chat');

  // -------------------------------------------------------------------------
  // FINISH.md P3-66, second half. The backend emits the executed program's
  // real exit code on codegen.complete. Nothing in the desktop looked at it:
  // a program that exited 1 still arrived here as phase 'complete' and this
  // header said "2 files generated". A failure, rendered as a success --
  // which is the same defect class as the unknown-phase default above, only
  // worse, because here the app was TOLD the run failed and said otherwise.
  //
  // Three states, kept distinct on purpose:
  //   number, non-zero -> the run failed and we know it
  //   number, zero     -> the run succeeded and we know it
  //   null/undefined   -> nobody recorded an exit code. Not success.
  // -------------------------------------------------------------------------
  const exitCode = storeExitCode ?? codegen.exit_code ?? null;
  const exitedNonZero = typeof exitCode === 'number' && exitCode !== 0;
  const succeeded = phase === 'complete' && exitCode === 0;
  const failed = phase === 'error' || (phase === 'complete' && exitedNonZero);

  // -------------------------------------------------------------------------
  // FINISH.md P0-352 / P0-540 — WHERE THE CODE RAN.
  //
  // The server has computed, serialised and transmitted this on every branch
  // since P0-352, and this block never read it. With Docker down, a chat turn
  // that generated code executed a Python program **on the user's machine,
  // outside any container**, and the only thing on screen was "2 files
  // generated". That is not a cosmetic omission: a person who believes
  // execution is sandboxed will paste code they would not otherwise run.
  //
  // FOUR STATES, AND THE FOURTH IS THE POINT.
  //
  //   'sandbox'  the server says a container ran it.
  //   'host'     the server says this machine ran it. Said plainly, and NOT
  //              as an error -- a Docker-less machine is a legitimate
  //              degradation and blaming the user's machine for the product's
  //              own policy is the failure this repo files as P3-494.
  //   'none'     nothing executed.
  //   null       NOBODY SAID. An older backend, or metadata written before
  //              this field existed. It renders as not-known, and must never
  //              fall through a falsy check into "not isolated" -- that is the
  //              `?? false` mistake Wave 53 deleted from the composer, and
  //              this is the more consequential place to repeat it.
  //
  // The store is preferred while the run is live because a `codegen.isolation`
  // event can CORRECT the start event's intention mid-flight; the persisted
  // value is what a reloaded conversation has.
  // -------------------------------------------------------------------------
  const isolation: CodegenIsolation | null =
    storeIsolation ?? parseCodegenIsolation(codegen.isolation);
  const downgraded = storeDowngraded || codegen.isolation_downgraded === true;
  const downgradeReason = storeIsolationReason ?? codegen.isolation_reason ?? null;
  // 'none' means nothing executed, and the error line already says why. A
  // second line about where a run that did not happen would have run is noise.
  // Every other state -- including the unknown one -- is shown, because
  // silence about isolation is what this row exists to end.
  const showIsolation = isolation !== 'none';

  return (
    <div
      className="my-2 overflow-hidden rounded-lg"
      style={{ backgroundColor: 'var(--c-bg-surface)', border: '1px solid var(--c-border)' }}
    >
      {/* Header */}
      <div
        className="flex items-center gap-2 px-3 py-2"
        style={{ borderBottom: '1px solid var(--c-border)' }}
      >
        <DocumentIcon />
        <span
          className="text-xs font-medium"
          style={{ color: 'var(--c-text-primary)' }}
        >
          {phase === 'running'
            ? 'Generating document...'
            : failed
              ? exitedNonZero
                ? t('codegen.exitedNonZero', { code: exitCode })
                : 'Generation failed'
              : succeeded
                ? files.length === 1
                  ? '1 file generated'
                  : `${files.length} files generated`
                : t('codegen.phaseUnknown')}
        </span>
        {phase === 'running' && <Spinner />}
        {phase === 'complete' && codegen.duration_ms != null && (
          <span className="ml-auto text-xs" style={{ color: 'var(--c-text-secondary)' }}>
            {(codegen.duration_ms / 1000).toFixed(1)}s
          </span>
        )}
      </div>

      {/* Where it ran. P0-352 / P0-540. */}
      {showIsolation && (
        <div
          className="flex flex-col gap-0.5 px-3 py-1.5 text-[11px]"
          data-testid="codegen-isolation"
          data-isolation={isolation ?? 'unknown'}
          style={{
            borderBottom: '1px solid var(--c-border)',
            color: 'var(--c-text-secondary)',
          }}
        >
          <span>
            {isolation === 'sandbox'
              ? t('codegen.isolation.sandbox')
              : isolation === 'host'
                ? t('codegen.isolation.host')
                : t('codegen.isolation.unknown')}
          </span>
          {/*
            A container was promised and not delivered. Stated separately from
            the line above because "ran on this machine" and "was going to be
            contained and then was not" are different facts, and only the
            second is a promise the product broke.

            The server's own reason is rendered verbatim when it sent one. It
            is written to be free of homework -- no terminal, no website -- and
            paraphrasing it here would put this renderer in the business of
            re-deciding something the server decided.
          */}
          {downgraded && (
            <span data-testid="codegen-isolation-downgraded" style={{ color: 'var(--c-text-tertiary)' }}>
              {downgradeReason
                ? t('codegen.isolation.downgradedBecause', { reason: downgradeReason })
                : t('codegen.isolation.downgraded')}
            </span>
          )}
        </div>
      )}

      {/* Error message */}
      {failed && error && (
        <div
          className="px-3 py-2 text-xs"
          style={{ color: 'var(--c-danger-hover)', backgroundColor: 'rgba(185, 28, 28, 0.15)' }}
        >
          {error}
        </div>
      )}

      {/* File cards */}
      {files.length > 0 && (
        <div className="flex flex-col gap-1 p-2">
          {files.map((file) => (
            <FileCard key={file.file_id} file={file} />
          ))}
        </div>
      )}
    </div>
  );
});

// ---------------------------------------------------------------------------
// narrowPhase — every value this component has not been taught is 'unknown'
//
// Deliberately NOT typed as CodegenPhase on the way in: the argument arrives
// from persisted message metadata, so it is whatever some past or future
// version of the backend wrote there. The RETURN type is the closed set this
// component actually renders, so adding a state on the backend without adding
// it here shows as unknown rather than as success.
// ---------------------------------------------------------------------------

type DisplayPhase = 'running' | 'complete' | 'error' | 'unknown';

function narrowPhase(raw: string | null | undefined): DisplayPhase {
  return raw === 'running' || raw === 'complete' || raw === 'error' ? raw : 'unknown';
}

// ---------------------------------------------------------------------------
// FileCard — individual generated file with download
// ---------------------------------------------------------------------------

function FileCard({ file }: { file: CodegenFile }) {
  const openPanel = useContentPanelStore((s) => s.open);
  const [hovered, setHovered] = useState(false);

  // FINISH.md P3-72 (3). Cross-origin <a download> is a navigation in
  // Electron, and will-navigate drops it with a main-process log line. Also
  // note the base: API_BASE is frozen at module load, so this pointed at
  // whatever backend was configured when the bundle was imported.
  // P0-167: the blob-URL rewrite still wrote nothing under `app://`. It now
  // goes through the save bridge, which can answer CANCELLED — its own outcome,
  // rendered as its own line rather than as silence or as an error.
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [downloadNotice, setDownloadNotice] = useState<string | null>(null);
  const handleDownload = useCallback(() => {
    if (!file.url) return;
    setDownloadError(null);
    setDownloadNotice(null);
    downloadFromBackend({
      path: `${getBackendUrl()}${file.url}`,
      filename: file.filename,
      mimeType: file.mime_type,
    })
      .then((outcome) => setDownloadNotice(saveOutcomeNotice(outcome)))
      .catch((e: unknown) => {
        setDownloadError(saveFailureReason(e));
      });
  }, [file]);

  const handlePreview = useCallback(() => {
    openPanel('file', {
      // FINISH.md P3-72 (3), same line of reasoning as handleDownload above:
      // API_BASE is frozen at module load, so a backend changed in Settings
      // left this pointing at the old one for the life of the process.
      url: `${getBackendUrl()}${file.url}`,
      filename: file.filename,
      mimeType: file.mime_type,
      sizeBytes: file.size_bytes,
    });
  }, [file, openPanel]);

  const icon = getFileTypeIcon(file.mime_type);

  return (
    <div
      className="flex items-center gap-3 rounded-md px-3 py-2 transition-colors"
      style={{
        backgroundColor: hovered ? 'var(--c-bg-hover)' : 'transparent',
        cursor: 'pointer',
      }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onClick={handlePreview}
    >
      {/* File type icon */}
      <div
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded"
        style={{ backgroundColor: icon.bg }}
      >
        <span className="text-xs font-bold" style={{ color: icon.fg }}>
          {icon.label}
        </span>
      </div>

      {/* File info */}
      <div className="min-w-0 flex-1">
        <div
          className="truncate text-sm font-medium"
          style={{ color: 'var(--c-text-primary)' }}
          title={file.filename}
        >
          {file.filename}
        </div>
        <div className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
          {formatFileSize(file.size_bytes)}
        </div>
      </div>

      {/* Download button */}
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          handleDownload();
        }}
        className="shrink-0 rounded p-1.5 transition-colors"
        style={{
          color: 'var(--c-text-secondary)',
          backgroundColor: hovered ? 'var(--c-bg-surface)' : 'transparent',
        }}
        title="Download"
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4" />
          <polyline points="7 10 12 15 17 10" />
          <line x1="12" y1="15" x2="12" y2="3" />
        </svg>
      </button>
      {downloadError && (
        <p role="alert" className="mt-1 text-[10px]" style={{ color: 'var(--c-danger)' }}>
          {downloadError}
        </p>
      )}
      {downloadNotice && (
        <p role="status" className="mt-1 text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
          {downloadNotice}
        </p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getFileTypeIcon(mimeType: string): { label: string; bg: string; fg: string } {
  if (mimeType.includes('word') || mimeType.includes('.document')) {
    return { label: 'DOC', bg: '#1B3A5C', fg: '#5B9BD5' };
  }
  if (mimeType.includes('presentation') || mimeType.includes('.pptx')) {
    return { label: 'PPT', bg: '#5C2D1B', fg: '#D5825B' };
  }
  if (mimeType.includes('spreadsheet') || mimeType.includes('.xlsx')) {
    return { label: 'XLS', bg: '#1B5C2D', fg: '#5BD582' };
  }
  if (mimeType.includes('pdf')) {
    return { label: 'PDF', bg: '#5C1B1B', fg: '#D55B5B' };
  }
  if (mimeType.startsWith('image/')) {
    return { label: 'IMG', bg: '#3A1B5C', fg: '#B55BD5' };
  }
  if (mimeType.includes('csv') || mimeType.includes('text/')) {
    return { label: 'TXT', bg: '#3A3A1B', fg: '#D5D55B' };
  }
  return { label: 'FILE', bg: 'var(--c-bg-hover)', fg: 'var(--c-text-secondary)' };
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function Spinner() {
  return (
    <svg
      className="animate-spin"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      style={{ color: 'var(--c-accent)' }}
    >
      <circle
        cx="12"
        cy="12"
        r="10"
        stroke="currentColor"
        strokeWidth="3"
        strokeDasharray="31 31"
        strokeLinecap="round"
      />
    </svg>
  );
}

function DocumentIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ color: 'var(--c-accent)' }}
    >
      <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z" />
      <polyline points="14 2 14 8 20 8" />
      <line x1="16" y1="13" x2="8" y2="13" />
      <line x1="16" y1="17" x2="8" y2="17" />
      <polyline points="10 9 9 9 8 9" />
    </svg>
  );
}
