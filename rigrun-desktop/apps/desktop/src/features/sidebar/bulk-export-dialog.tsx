// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Conversation, Message } from '@rigrun/chat-engine';
import { apiFetch } from '@/lib/api';
import { useFocusTrap } from '@/hooks/use-focus-trap';
import { useModalEscape } from '@/hooks/use-modal-layer';
import { useConversationStore } from '@/stores/conversationStore';
import { useTranslation } from '@/lib/use-translation';
import {
  classificationCheckForExport,
  sanitizeConversationIdForAPI,
} from '@/lib/classification-guard';
import type { ClassificationLevel } from '@rigrun/shared';
import {
  exportConversationLocally,
  exportUnavailableReason,
  type ExportableConversation,
  type ExportableMessage,
} from './export-utils';

// ---------------------------------------------------------------------------
// BulkExportDialog — FINISH.md P3-149, P3-150.
//
// WHAT WAS WRONG
// --------------
// Selecting three conversations and clicking Export in the bulk bar ran
// `setExportDialogConvId(ids[0])`. That threw away everything but the first
// id, and — unlike the context-menu path right beside it — never activated
// even that one. The single-conversation dialog returns null from its
// `exportableConversation` memo unless the ACTIVE conversation matches the id
// it was handed, so it opened titled "Export Conversation", singular, showing
// "No conversation data available", over a Download button measured
// `disabled: true` with `opacity: 1` and the full accent background. Three
// selected, nothing exported, and the dead button was pixel-identical to the
// live one.
//
// WHY THIS IS A SEPARATE COMPONENT AND NOT THE SAME DIALOG WITH AN ARRAY
// ----------------------------------------------------------------------
// P3-121 is that ONE action had TWO dialogs. This is not that: "export this
// conversation" and "export these eleven" ask different questions. A batch has
// to report per-item outcome (one of eleven can be SECRET and refused while
// the other ten are written), it cannot show a preview of a file it is not
// producing, and its progress is a real thing to render. What must NOT fork is
// the part that decides WHAT lands on disk, and none of that lives here:
// marking, formatting, encryption and the pre-write audit record all come from
// `export-utils`, byte for byte the same path the single dialog takes.
//
// Every rule the single dialog enforces is enforced here per conversation:
//   - SECRET and above are refused, and named in the results.
//   - CUI and CONFIDENTIAL require a passphrase, asked for BEFORE the click
//     (P3-150) — not reported as an error after it.
//   - An encrypted export is the restorable JSON archive, so the format
//     selector is pinned when the batch contains anything that needs one.
//   - A conversation with no recorded marking is refused, not defaulted.
//   - `exportConversationLocally` records the export in the audit chain before
//     it writes, and a failure there stops that file.
// ---------------------------------------------------------------------------

type BulkFormat = 'json' | 'md';

interface BulkExportDialogProps {
  isOpen: boolean;
  conversationIds: string[];
  onClose: () => void;
}

/**
 * P0-160: `cancelled` is a state of its own.
 *
 * A batch where the user dismissed the native save dialog on conversation 3
 * of 7 has three written files, one that was never written, and no error. The
 * old three-state type had to call that either `done` (a lie -- the row would
 * have counted into "3 written") or `failed` (also a lie, and it would have
 * pushed the summary into its warning colour over a deliberate user action).
 */
type ItemState =
  | { status: 'pending' }
  | { status: 'running' }
  | { status: 'done'; path: string | null }
  | { status: 'cancelled' }
  | { status: 'failed'; reason: string };

interface Row {
  id: string;
  title: string;
  classification: string | null;
  /** null when the conversation could not be loaded at all. */
  allowed: boolean | null;
  requiresEncryption: boolean;
  reason?: string;
  state: ItemState;
}

/** GET /conversations/{id} embeds the thread; that is how setActiveConversation loads one. */
async function loadConversation(id: string): Promise<Conversation & { messages?: Message[] }> {
  const safeId = sanitizeConversationIdForAPI(id);
  return apiFetch<Conversation & { messages?: Message[] }>(`/conversations/${safeId}`);
}

function toExportable(
  conv: Conversation & { messages?: Message[] },
): ExportableConversation {
  return {
    id: conv.id,
    title: conv.title,
    model: conv.model,
    // No default. `classificationBanner` throws if this is absent, which is
    // what stops an unmarked file being written.
    classification: conv.classification,
    created_at: conv.created_at,
    updated_at: conv.updated_at,
    root_id: conv.root_id,
    active_path: conv.active_path,
    total_tokens: conv.total_tokens,
    total_cost: conv.total_cost,
    messages: (conv.messages ?? []).map((m): ExportableMessage => ({
      id: m.id,
      parent_id: m.parent_id,
      // P3-145: the transcript formats resolve the displayed branch from this,
      // through the same getActivePath walk the chat view uses.
      active_child_id: m.active_child_id,
      role: m.role,
      content: m.content as ExportableMessage['content'],
      created_at: m.created_at,
      model: m.model,
      tokens_input: m.tokens_input,
      tokens_output: m.tokens_output,
      cost: m.cost,
      metadata: m.metadata,
    })),
  };
}

export const BulkExportDialog = React.memo(function BulkExportDialog({
  isOpen,
  conversationIds,
  onClose,
}: BulkExportDialogProps) {
  const { t } = useTranslation('sidebar');
  const dialogRef = useRef<HTMLDivElement>(null);
  const modalLayer = useFocusTrap(dialogRef, isOpen);
  const conversations = useConversationStore((s) => s.conversations);

  const [format, setFormat] = useState<BulkFormat>('json');
  const [rows, setRows] = useState<Row[]>([]);
  const [isSurveying, setIsSurveying] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [finished, setFinished] = useState(false);
  const [passphrase, setPassphrase] = useState('');
  const [passphraseConfirm, setPassphraseConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);

  // A synchronous lock. `isExporting` is state and does not land before a
  // second click can arrive — the single dialog carries the same guard.
  const runningRef = useRef(false);

  // Survey every selected conversation BEFORE offering the button, so the
  // policy is on screen rather than discovered by pressing Export. P3-150.
  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;

    setRows([]);
    setFormat('json');
    setPassphrase('');
    setPassphraseConfirm('');
    setError(null);
    setFinished(false);
    setIsExporting(false);
    runningRef.current = false;
    setIsSurveying(true);

    (async () => {
      const surveyed: Row[] = [];
      for (const id of conversationIds) {
        const known = conversations.find((c) => c.id === id);
        try {
          const conv = await loadConversation(id);
          const classification = conv.classification ?? null;
          if (!classification) {
            surveyed.push({
              id,
              title: conv.title,
              classification: null,
              allowed: false,
              requiresEncryption: false,
              reason: t('bulkExport.noMarking'),
              state: { status: 'pending' },
            });
            continue;
          }
          const check = classificationCheckForExport(classification as ClassificationLevel);
          surveyed.push({
            id,
            title: conv.title,
            classification,
            allowed: check.allowed,
            requiresEncryption: check.requiresEncryption,
            reason: check.reason,
            state: { status: 'pending' },
          });
        } catch (err) {
          surveyed.push({
            id,
            title: known?.title ?? id,
            classification: null,
            allowed: null,
            requiresEncryption: false,
            reason: err instanceof Error ? err.message : String(err),
            state: { status: 'pending' },
          });
        }
      }
      if (cancelled) return;
      setRows(surveyed);
      setIsSurveying(false);
    })();

    return () => {
      cancelled = true;
    };
    // `conversations` is read only for a fallback title on a load failure and
    // must not re-run the survey when the list refreshes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, conversationIds, t]);

  const exportable = useMemo(() => rows.filter((r) => r.allowed === true), [rows]);
  const refused = useMemo(() => rows.filter((r) => r.allowed !== true), [rows]);
  const needsPassphrase = useMemo(
    () => exportable.some((r) => r.requiresEncryption),
    [exportable],
  );

  // Same rule as the single dialog: an encrypted export is the restorable JSON
  // archive, so Markdown is not on offer when one is required.
  useEffect(() => {
    if (needsPassphrase && format !== 'json') setFormat('json');
  }, [needsPassphrase, format]);

  const passphraseError =
    needsPassphrase && passphrase && passphraseConfirm && passphrase !== passphraseConfirm
      ? t('bulkExport.passphraseMismatch')
      : null;

  // P0-149: the same build-level refusal the single-conversation dialog reads.
  // exportConversationLocally throws on this predicate too, so a bulk run that
  // got past the button would still write nothing -- this is the affordance.
  const unavailableReason = exportUnavailableReason();

  const canExport =
    !unavailableReason &&
    !isSurveying &&
    !isExporting &&
    !finished &&
    exportable.length > 0 &&
    (!needsPassphrase ||
      (passphrase.length >= 8 && passphrase === passphraseConfirm));

  const handleExport = useCallback(async () => {
    if (!canExport || runningRef.current) return;
    runningRef.current = true;
    setIsExporting(true);
    setError(null);

    try {
      for (const row of rows) {
        if (row.allowed !== true) continue;
        setRows((prev) =>
          prev.map((r) => (r.id === row.id ? { ...r, state: { status: 'running' } } : r)),
        );
        try {
          const conv = await loadConversation(row.id);
          const saved = await exportConversationLocally(
            toExportable(conv),
            format,
            row.requiresEncryption || passphrase.length > 0 ? passphrase : undefined,
          );
          // P0-160: the row records what the save actually did. Only a real
          // write counts into the "written" tally below.
          const state: ItemState =
            saved.status === 'cancelled'
              ? { status: 'cancelled' }
              : { status: 'done', path: saved.path };
          setRows((prev) => prev.map((r) => (r.id === row.id ? { ...r, state } : r)));
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          setRows((prev) =>
            prev.map((r) =>
              r.id === row.id ? { ...r, state: { status: 'failed', reason } } : r,
            ),
          );
        }
      }
      setFinished(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsExporting(false);
      runningRef.current = false;
    }
  }, [canExport, rows, format, passphrase]);

  useModalEscape(isOpen, onClose, modalLayer);

  const written = rows.filter((r) => r.state.status === 'done').length;
  const failed = rows.filter((r) => r.state.status === 'failed').length;
  const cancelled = rows.filter((r) => r.state.status === 'cancelled').length;

  if (!isOpen) return null;

  return createPortal(
    <div className="fixed inset-0 z-[9999] flex items-center justify-center">
      <div
        className="absolute inset-0"
        style={{ backgroundColor: 'rgba(0, 0, 0, 0.6)' }}
        onClick={onClose}
      />

      <div
        ref={dialogRef}
        className="relative z-10 flex w-full max-w-lg flex-col rounded-xl shadow-large"
        style={{
          backgroundColor: 'var(--c-bg-surface)',
          border: '1px solid var(--c-border)',
          maxHeight: '80vh',
        }}
        role="dialog"
        aria-label={t('bulkExport.title', { n: conversationIds.length })}
        aria-modal="true"
        data-testid="bulk-export-dialog"
      >
        <div className="flex items-center justify-between px-6 pt-6 pb-4">
          <h2 className="text-base font-semibold" style={{ color: 'var(--c-text-primary)' }}>
            {t('bulkExport.title', { n: conversationIds.length })}
          </h2>
          <button
            type="button"
            className="rounded p-1 transition-colors focus-visible:outline-none focus-visible:ring-2"
            style={{ color: 'var(--c-text-secondary)' }}
            onClick={onClose}
            aria-label={t('bulkExport.close')}
          >
            <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* Format */}
        <div className="flex gap-1 px-6 pb-3" role="tablist" aria-label={t('bulkExport.format')}>
          {(['json', 'md'] as BulkFormat[]).map((f) => {
            const disabled = needsPassphrase && f !== 'json';
            return (
              <button
                key={f}
                type="button"
                role="tab"
                aria-selected={format === f}
                className="rounded-lg px-4 py-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 disabled:cursor-not-allowed"
                style={{
                  backgroundColor: format === f ? 'var(--c-bg-hover)' : 'transparent',
                  color: format === f ? 'var(--c-text-primary)' : 'var(--c-text-secondary)',
                  border:
                    format === f ? '1px solid var(--c-border)' : '1px solid transparent',
                  opacity: disabled ? 0.45 : 1,
                }}
                disabled={disabled}
                title={disabled ? t('bulkExport.encryptedIsJson') : undefined}
                onClick={() => setFormat(f)}
                data-testid={`bulk-export-tab-${f}`}
              >
                {f === 'json' ? t('bulkExport.formatJson') : t('bulkExport.formatMarkdown')}
              </button>
            );
          })}
        </div>

        {/* Encryption, asked BEFORE the click when the selection needs it. */}
        {needsPassphrase && (
          <div className="mx-6 mb-3">
            <p className="mb-2 text-xs font-medium" style={{ color: 'var(--c-warning, #F59E0B)' }}>
              {t('bulkExport.encryptionRequired')}
            </p>
            <div className="flex flex-col gap-2">
              <input
                type="password"
                className="w-full rounded-lg px-3 py-2 text-sm outline-none focus:ring-2"
                style={{
                  backgroundColor: 'var(--c-bg-primary)',
                  color: 'var(--c-text-primary)',
                  border: '1px solid var(--c-border)',
                }}
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
                placeholder={t('bulkExport.passphrasePlaceholder')}
                autoComplete="new-password"
                data-testid="bulk-export-passphrase"
              />
              <input
                type="password"
                className="w-full rounded-lg px-3 py-2 text-sm outline-none focus:ring-2"
                style={{
                  backgroundColor: 'var(--c-bg-primary)',
                  color: 'var(--c-text-primary)',
                  border: passphraseError
                    ? '1px solid var(--c-danger, #EF5350)'
                    : '1px solid var(--c-border)',
                }}
                value={passphraseConfirm}
                onChange={(e) => setPassphraseConfirm(e.target.value)}
                placeholder={t('bulkExport.passphraseConfirmPlaceholder')}
                autoComplete="new-password"
                data-testid="bulk-export-passphrase-confirm"
              />
              {passphraseError && (
                <p className="text-xs" style={{ color: 'var(--c-danger, #EF5350)' }}>
                  {passphraseError}
                </p>
              )}
            </div>
          </div>
        )}

        {/* The selection, itemised. */}
        <div className="flex-1 overflow-y-auto px-6 pb-4">
          {isSurveying ? (
            <p className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
              {t('bulkExport.checking')}
            </p>
          ) : (
            <ul className="flex flex-col gap-1" data-testid="bulk-export-list">
              {rows.map((row) => (
                <li
                  key={row.id}
                  className="flex items-start justify-between gap-2 rounded-lg px-3 py-2"
                  style={{
                    backgroundColor: 'var(--c-bg-primary)',
                    border: '1px solid var(--c-border)',
                  }}
                  data-testid={`bulk-export-row-${row.id}`}
                >
                  <div className="min-w-0">
                    <p className="truncate text-xs" style={{ color: 'var(--c-text-primary)' }}>
                      {row.title}
                    </p>
                    <p
                      className="mt-0.5 font-mono text-[10px]"
                      style={{ color: 'var(--c-text-secondary)' }}
                    >
                      {row.classification ?? t('bulkExport.unknownMarking')}
                    </p>
                    {row.allowed !== true && row.reason && (
                      <p className="mt-0.5 text-[10px]" style={{ color: 'var(--c-danger, #EF5350)' }}>
                        {row.reason}
                      </p>
                    )}
                  </div>
                  <span
                    className="shrink-0 text-[10px] font-medium"
                    style={{
                      color:
                        row.state.status === 'done'
                          ? 'var(--c-success, #4ECDC4)'
                          : row.state.status === 'failed'
                            ? 'var(--c-danger, #EF5350)'
                            : 'var(--c-text-secondary)',
                    }}
                    data-testid={`bulk-export-state-${row.id}`}
                  >
                    {row.state.status === 'done'
                      ? t('bulkExport.written')
                      : row.state.status === 'cancelled'
                        ? t('bulkExport.cancelled')
                        : row.state.status === 'failed'
                          ? t('bulkExport.failed')
                          : row.state.status === 'running'
                            ? t('bulkExport.writing')
                            : row.allowed === true
                              ? t('bulkExport.willExport')
                              : t('bulkExport.refused')}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {rows.length > 0 && refused.length > 0 && !finished && (
            <p className="mt-2 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
              {t('bulkExport.refusedSummary', {
                refused: refused.length,
                total: rows.length,
              })}
            </p>
          )}
        </div>

        <div
          className="flex items-center justify-between gap-3 px-6 pb-6"
          style={{ borderTop: '1px solid var(--c-border)', paddingTop: '16px' }}
        >
          {/* P3-150: a completed export is announced. A MutationObserver over
              every aria-live and role=status region recorded ZERO mutations
              through a successful export in either of the old dialogs. */}
          <div className="min-w-0 flex-1" role="status" aria-live="polite">
            {error && (
              <p className="text-xs" style={{ color: 'var(--c-danger, #EF5350)' }}>
                {error}
              </p>
            )}
            {unavailableReason && (
              <p
                className="text-xs"
                style={{ color: 'var(--c-warning, #E0A458)' }}
                role="note"
                data-testid="bulk-export-unavailable"
              >
                {unavailableReason}
              </p>
            )}
            {finished && (
              <p
                className="text-xs"
                style={{ color: failed > 0 ? 'var(--c-warning, #F59E0B)' : 'var(--c-success, #4ECDC4)' }}
                data-testid="bulk-export-summary"
              >
                {t('bulkExport.summary', {
                  written,
                  failed,
                  cancelled,
                  refused: refused.length,
                })}
              </p>
            )}
          </div>

          <div className="flex shrink-0 gap-2">
            <button
              type="button"
              className="rounded-lg px-4 py-2 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2"
              style={{ color: 'var(--c-text-secondary)', border: '1px solid var(--c-border)' }}
              onClick={onClose}
            >
              {finished ? t('bulkExport.done') : t('bulkExport.cancel')}
            </button>
            {!finished && (
              <button
                type="button"
                className="rounded-lg px-4 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 disabled:cursor-not-allowed"
                // P3-149: a disabled control looks disabled. The old Download
                // button was `disabled: true` at `opacity: 1` on the full
                // accent background — indistinguishable from live.
                style={{
                  backgroundColor: canExport ? 'var(--c-accent)' : 'var(--c-bg-hover)',
                  color: canExport ? 'var(--c-bg-primary)' : 'var(--c-text-tertiary)',
                  border: canExport ? '1px solid transparent' : '1px solid var(--c-border)',
                  opacity: canExport ? 1 : 0.55,
                }}
                disabled={!canExport}
                onClick={handleExport}
                data-testid="bulk-export-run-button"
              >
                {isExporting
                  ? t('bulkExport.exporting')
                  : t('bulkExport.exportCount', { n: exportable.length })}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
});
