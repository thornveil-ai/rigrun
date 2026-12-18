// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useConversationStore } from '@/stores/conversationStore';
import { useTranslation } from '@/lib/use-translation';
import { useFocusTrap } from '@/hooks/use-focus-trap';
import { useModalEscape } from '@/hooks/use-modal-layer';
import {
  classificationCheckForExport,
  type ClassificationCheckResult,
} from '@/lib/classification-guard';
import type { ClassificationLevel } from '@rigrun/shared';
import {
  type ExportFormat,
  formatConversationAsMarkdown,
  formatConversationAsJSON,
  generatePdfPreview,
  exportConversationLocally,
  exportUnavailableReason,
  classificationBanner,
  MissingClassificationError,
  type ExportableConversation,
  type ExportableMessage,
} from './export-utils';
import { HAS_DOD_POSTURE } from '@/lib/dod-posture';

// ---------------------------------------------------------------------------
// ExportDialog
//
// Export dialog with format tabs (JSON / Markdown / PDF). Shows a preview pane
// of the file and provides a download button.
//
// P3-146: all three formats are rendered client-side and all three go through
// the same audit gate. PDF used to call the backend at
// /api/v1/conversations/{id}/export?format=pdf -- a route that answers 400 for
// that format -- so the tab, its preview and its Download button had never once
// produced a file, and the 400 arrived at the user as the generic "Bad request.
// Please check your input and try again." See export-pdf.ts.
// ---------------------------------------------------------------------------

interface ExportDialogProps {
  isOpen: boolean;
  conversationId: string | null;
  onClose: () => void;
}

const FORMAT_TABS: { value: ExportFormat; label: string; icon: string }[] = [
  { value: 'json', label: 'JSON', icon: '{ }' },
  { value: 'md', label: 'Markdown', icon: '#' },
  { value: 'pdf', label: 'PDF', icon: '\u25A4' },
];

export const ExportDialog = React.memo(function ExportDialog({
  isOpen,
  conversationId,
  onClose,
}: ExportDialogProps) {
  // P3-169: the i18n gate was RED at HEAD because Waves 30-32 added English to
  // this file (and seven others) while nothing read the gate. Only the string
  // those waves added goes through t() here -- converting the rest of this
  // dialog is app-wide i18n work (P3-173) and belongs to whoever takes it, but
  // the hook and the namespace are wired now so the next string added has a
  // place to go.
  const { t } = useTranslation('sidebar');
  const activeConversation = useConversationStore((s) => s.activeConversation);
  const messages = useConversationStore((s) => s.messages);

  const dialogRef = useRef<HTMLDivElement>(null);
  const modalLayer = useFocusTrap(dialogRef, isOpen);

  const [format, setFormat] = useState<ExportFormat>('json');
  const [isExporting, setIsExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /**
   * What the last export actually did. FINISH.md P0-160.
   *
   * This was `const [success, setSuccess] = useState(false)`, set to true on
   * the line after `await exportConversationLocally(...)` -- a call that
   * returned void and, in the packaged shell, wrote no file and could not say
   * so. The dialog announced "Export downloaded successfully!" and closed
   * itself four seconds later over an export that had not happened.
   *
   * Three states, not a boolean: a user who dismissed the native save dialog
   * did not succeed and did not hit an error, and a boolean has nowhere to put
   * that. `written` carries the path when the shell knows it, so the sentence
   * on screen names the file instead of asserting one exists.
   */
  const [outcome, setOutcome] = useState<
    null | { kind: 'written'; path: string | null } | { kind: 'cancelled' }
  >(null);
  const [passphrase, setPassphrase] = useState('');
  const [passphraseConfirm, setPassphraseConfirm] = useState('');

  // W5-ExportShare: SIDE-C01 -- classification check for export.
  //
  // P0-107: this used to read `activeConversation?.classification ??
  // UNCLASSIFIED`. A missing classification is not evidence of UNCLASSIFIED --
  // every conversation the backend creates has one -- so the absent case now
  // blocks the export instead of quietly downgrading it.
  const classificationResult = useMemo((): ClassificationCheckResult => {
    const classification = activeConversation?.classification;
    if (!classification) {
      return {
        allowed: false,
        requiresEncryption: false,
        reason:
          'This conversation has no classification recorded. Export is blocked: a file cannot be written without a marking.',
      };
    }
    return classificationCheckForExport(classification as ClassificationLevel);
  }, [activeConversation]);

  // The banner text shown on the dialog, and the same text the file carries.
  const banner = useMemo((): string | null => {
    try {
      return classificationBanner(activeConversation?.classification);
    } catch {
      return null;
    }
  }, [activeConversation]);

  // Reset state on open. There is no cleanup any more: the auto-close timer
  // this effect used to cancel is gone with P3-316(2), and a ref kept only to
  // clear a timer nothing arms is a timer somebody will re-arm.
  useEffect(() => {
    if (isOpen) {
      setFormat('json');
      setIsExporting(false);
      setError(null);
      setOutcome(null);
      setPassphrase('');
      setPassphraseConfirm('');
    }
  }, [isOpen]);

  // P0-101: an encrypted export is always the restorable JSON archive. An
  // encrypted Markdown blob would decrypt into something the importer cannot
  // read, which is the shredder this dialog used to be. Rather than let the
  // user pick a tab and silently write something else, the tab is pinned.
  useEffect(() => {
    if (isOpen && classificationResult.requiresEncryption && format !== 'json') {
      setFormat('json');
    }
  }, [isOpen, classificationResult.requiresEncryption, format]);

  // Build exportable conversation (only while the dialog is open, so a mounted
  // closed dialog does not serialize the full transcript on every chat render).
  const exportableConversation = useMemo((): ExportableConversation | null => {
    if (!isOpen || !activeConversation || !conversationId) return null;
    if (activeConversation.id !== conversationId) return null;

    return {
      id: activeConversation.id,
      title: activeConversation.title,
      model: activeConversation.model,
      // P0-107: the marking travels with the data. No default -- the guard
      // above has already blocked the export if this is absent.
      classification: activeConversation.classification,
      created_at: activeConversation.created_at,
      updated_at: activeConversation.updated_at,
      root_id: activeConversation.root_id,
      active_path: activeConversation.active_path,
      total_tokens: activeConversation.total_tokens,
      total_cost: activeConversation.total_cost,
      // P0-101: the tree structure (id / parent_id) and P0-107: the metadata
      // both have to survive, or the file is either unrestorable or a
      // transcript with silent turns in it.
      //
      // P3-122: `content` used to be flattened here --
      //
      //   typeof m.content === 'string' ? m.content
      //     : m.content?.type === 'text' ? m.content.text : ''
      //
      // -- which turned every array, tool call, tool result, image and file
      // into the empty string, and then handed the result to
      // extractExportContent, an extractor that handles all of those shapes
      // correctly and was being called on the flattened remains. The raw
      // content goes through untouched now; the rendering decision belongs to
      // the formatter, not to the thing assembling the payload.
      messages: messages.map((m): ExportableMessage => ({
        id: m.id,
        parent_id: m.parent_id,
        // P3-145: the transcript formats resolve the displayed branch from
        // this, through the same getActivePath walk the chat view uses.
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
  }, [isOpen, activeConversation, conversationId, messages]);

  // Preview text
  const preview = useMemo(() => {
    if (!isOpen) return '';
    if (!exportableConversation) return 'No conversation data available.';

    try {
      switch (format) {
        case 'json': {
          const json = formatConversationAsJSON(exportableConversation);
          // Show first ~800 chars
          return json.length > 800 ? json.slice(0, 800) + '\n...' : json;
        }
        case 'md': {
          const md = formatConversationAsMarkdown(exportableConversation);
          return md.length > 800 ? md.slice(0, 800) + '\n...' : md;
        }
        case 'pdf':
          // P3-146: the preview is the file. This used to render
          // generateExportPreview -- a "[User] ..." digest resembling nothing
          // any export produced -- on the one tab whose export could not run.
          return generatePdfPreview(exportableConversation);
      }
    } catch (err) {
      // An unmarkable conversation cannot be previewed either -- the preview
      // must show the same file the Download button would write.
      if (err instanceof MissingClassificationError) return err.message;
      throw err;
    }
  }, [isOpen, exportableConversation, format]);

  const handleExport = useCallback(async () => {
    if (!exportableConversation || !conversationId) return;

    // W5-ExportShare: SIDE-C01 -- enforce classification check before export
    if (!classificationResult.allowed) {
      setError(classificationResult.reason ?? 'Export blocked by classification policy.');
      console.warn(
        `[AUDIT] Export attempt blocked for conversation ${conversationId}: ${classificationResult.reason}`,
      );
      return;
    }

    // SIDE-C01: If encryption is required, validate passphrase
    if (classificationResult.requiresEncryption) {
      if (!passphrase || passphrase.length < 8) {
        setError('A passphrase of at least 8 characters is required for exporting classified content.');
        return;
      }
      if (passphrase !== passphraseConfirm) {
        setError('Passphrases do not match.');
        return;
      }
    }

    setIsExporting(true);
    setError(null);
    setOutcome(null);

    try {
      // Every format is rendered in the renderer and every format passes the
      // P0-103 audit gate inside exportConversationLocally before a byte is
      // written. The passphrase encrypts when one was supplied (required for
      // classified content); PDF cannot be encrypted, and the format tabs are
      // already pinned to JSON whenever encryption is required.
      const saved = await exportConversationLocally(
        exportableConversation,
        format,
        passphrase.trim() ? passphrase : undefined,
      );

      // P0-160: the ONLY branch that may claim success, and the only one that
      // closes the dialog. A cancelled save leaves the dialog open with the
      // Download button live, because the next thing the user wants is
      // another go at it -- not a window that congratulates itself and
      // vanishes over a file that does not exist.
      if (saved.status === 'cancelled') {
        setOutcome({ kind: 'cancelled' });
        return;
      }
      // P3-316(2). THE DIALOG NO LONGER CLOSES ITSELF ON SUCCESS.
      //
      // In the packaged app `export-cancelled` rendered and `export-success`
      // never appeared within 9 seconds of a successful export. Both lines are
      // written and both are correct — the difference is that this one used to
      // delete itself. A success armed a timer that called `onClose()`, the
      // parent unmounted the dialog, and the one sentence in the whole flow
      // that names the file the user just created went with it. A cancellation
      // armed nothing and stayed on screen indefinitely.
      //
      // So the quiet path was success and the loud path was cancellation, which
      // is backwards: the outcome that produced a file the user now has to find
      // is the outcome that is worth reading, and it was the one racing a
      // stopwatch. P3-150 had already met this — it found the countdown shorter
      // than the sentence takes to read and raised it from 1000ms to 4000ms —
      // but raising the number only moves the race, it does not end it.
      //
      // The cancelled branch above already leaves the dialog open, and says why:
      // the next thing the user wants is the dialog. That is just as true when
      // the write succeeded and the sentence names a path. One behaviour for
      // both, and the user closes the dialog when they have read it.
      setOutcome({ kind: 'written', path: saved.path });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Export failed');
    } finally {
      setIsExporting(false);
    }
    // `onClose` is no longer a dependency: nothing in this callback closes the
    // dialog since P3-316(2) removed the success auto-close. Left in, it is a
    // stale reminder that a success used to dismiss its own announcement.
  }, [exportableConversation, conversationId, format, classificationResult, passphrase, passphraseConfirm]);

  /**
   * P3-149: one predicate for "the Download button can do something", read by
   * both `disabled` and the styling so the two cannot drift apart.
   */
  /**
   * P0-149. Why this BUILD cannot export, or null. Read once, used three ways:
   * it disables the button, it is the sentence shown beside it, and
   * exportConversationLocally throws on the same predicate so a caller that
   * never consults it still cannot write a file.
   */
  const unavailableReason = exportUnavailableReason();

  const canDownload =
    !isExporting &&
    !!exportableConversation &&
    classificationResult.allowed &&
    !unavailableReason;

  // P3-148: Escape used to be a React `onKeyDown` on the overlay div, so it
  // only worked while focus was still inside that subtree. Click anything the
  // dialog itself does not focus -- the preview pane, a heading, the backdrop --
  // and focus moves to `body`, the event never reaches the div, and Escape
  // silently stops closing the dialog. Dismissal is bound at the document now
  // and gated to the topmost modal layer, so it works from anywhere without
  // stealing the key from a dialog stacked above this one.
  useModalEscape(isOpen, onClose, modalLayer);

  if (!isOpen) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[9999] flex items-center justify-center"
    >
      {/* Backdrop */}
      <div
        className="absolute inset-0"
        style={{ backgroundColor: 'rgba(0, 0, 0, 0.6)' }}
        onClick={onClose}
      />

      {/* Dialog */}
      <div
        ref={dialogRef}
        className="relative z-10 flex w-full max-w-lg flex-col rounded-xl shadow-large"
        style={{
          backgroundColor: 'var(--c-bg-surface)',
          border: '1px solid var(--c-border)',
          maxHeight: '80vh',
        }}
        role="dialog"
        aria-label="Export conversation"
        aria-modal="true"
        data-testid="export-dialog"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 pt-6 pb-4">
          <h2
            className="text-base font-semibold"
            style={{ color: 'var(--c-text-primary)' }}
          >
            Export Conversation
            {/* Gated on the DoD posture, like the other six surfaces.

                Export was deliberately left out of Wave 72's pass and the
                reasoning was right for the FILE -- an exported document
                carrying its own marking is provenance, and the JSON still
                contains "classification". It was wrong for the DIALOG: a
                marking in a mono/bold pill on screen is chrome whatever the
                file it describes contains, and a public build was showing
                UNCLASSIFIED here.

                NARROWER THAN THE OTHER FIVE SURFACES, deliberately. The
                first version of this gate hid the badge on any non-DoD
                build, and P0-107 and P3-150 both failed -- correctly. They
                seed CUI, and suppressing a REAL marking is not the same
                mistake as showing UNCLASSIFIED to someone who never asked
                about classification; it is the opposite and the worse one.

                So: a marking that MEANS something is always shown, and
                UNCLASSIFIED -- which is the absence of one -- is shown only
                where the posture asks for it.

                `banner` is still computed -- it is the text the file
                carries -- and the Export Blocked warning below is untouched,
                because that is the classification GUARD and a public build
                never trips it. */}
            {banner && (HAS_DOD_POSTURE || banner !== 'UNCLASSIFIED') && (
              <span
                className="ml-2 rounded px-1.5 py-0.5 font-mono text-[10px] font-bold tracking-wide"
                style={{
                  border: '1px solid var(--c-border)',
                  color: 'var(--c-text-secondary)',
                }}
                data-testid="export-classification-banner"
              >
                {banner}
              </span>
            )}
          </h2>
          <button
            type="button"
            className="rounded p-1 transition-colors focus-visible:outline-none focus-visible:ring-2"
            style={{ color: 'var(--c-text-secondary)' }}
            onClick={onClose}
            onMouseEnter={(e) => {
              e.currentTarget.style.color = 'var(--c-text-primary)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.color = 'var(--c-text-secondary)';
            }}
            aria-label="Close"
          >
            <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* Format tabs */}
        <div
          className="flex gap-1 px-6 pb-4"
          role="tablist"
          aria-label="Export format"
        >
          {FORMAT_TABS.map((tab) => (
            <button
              key={tab.value}
              type="button"
              role="tab"
              aria-selected={format === tab.value}
              className="flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2"
              style={{
                backgroundColor: format === tab.value ? 'var(--c-bg-hover)' : 'transparent',
                color: format === tab.value ? 'var(--c-text-primary)' : 'var(--c-text-secondary)',
                border: format === tab.value ? '1px solid var(--c-border)' : '1px solid transparent',
              }}
              onClick={() => setFormat(tab.value)}
              // P0-101: an encrypted export is the restorable JSON archive, so
              // the other tabs would be promising a file they do not produce.
              disabled={classificationResult.requiresEncryption && tab.value !== 'json'}
              title={
                classificationResult.requiresEncryption && tab.value !== 'json'
                  ? t('export.encryptedIsJson')
                  : undefined
              }
              data-testid={`export-tab-${tab.value}`}
            >
              <span
                className="font-mono text-xs"
                style={{
                  color: format === tab.value ? 'var(--c-accent)' : 'var(--c-text-secondary)',
                }}
              >
                {tab.icon}
              </span>
              <span>{tab.label}</span>
            </button>
          ))}
        </div>

        {/* W5-ExportShare: SIDE-C01 -- Classification warning banner */}
        {!classificationResult.allowed && (
          <div
            className="mx-6 mb-4 flex items-start gap-2 rounded-lg px-3 py-2"
            style={{
              backgroundColor: 'var(--c-bg-surface)',
              border: '1px solid var(--c-danger, #EF5350)',
            }}
            role="alert"
          >
            <svg className="mt-0.5 h-4 w-4 flex-shrink-0" fill="none" stroke="var(--c-danger, #EF5350)" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-2.5L13.732 4c-.77-.833-1.964-.833-2.732 0L4.082 16.5c-.77.833.192 2.5 1.732 2.5z"
              />
            </svg>
            <div>
              <p className="text-xs font-medium" style={{ color: 'var(--c-danger, #EF5350)' }}>
                Export Blocked
              </p>
              <p className="mt-0.5 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
                {classificationResult.reason}
              </p>
            </div>
          </div>
        )}

        {/* W5-ExportShare: SIDE-C01 -- Encryption required banner + passphrase */}
        {classificationResult.allowed && classificationResult.requiresEncryption && (
          <div className="mx-6 mb-4">
            <div
              className="mb-3 flex items-start gap-2 rounded-lg px-3 py-2"
              style={{
                backgroundColor: 'var(--c-bg-surface)',
                border: '1px solid var(--c-warning, #F59E0B)',
              }}
            >
              <svg className="mt-0.5 h-4 w-4 flex-shrink-0" fill="none" stroke="var(--c-warning, #F59E0B)" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                  d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z"
                />
              </svg>
              <div>
                <p className="text-xs font-medium" style={{ color: 'var(--c-warning, #F59E0B)' }}>
                  Encryption Required
                </p>
                <p className="mt-0.5 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
                  {classificationResult.reason}
                </p>
              </div>
            </div>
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
                placeholder="Enter encryption passphrase (min 8 chars)"
                data-testid="export-passphrase-input"
              />
              <input
                type="password"
                className="w-full rounded-lg px-3 py-2 text-sm outline-none focus:ring-2"
                style={{
                  backgroundColor: 'var(--c-bg-primary)',
                  color: 'var(--c-text-primary)',
                  border: '1px solid var(--c-border)',
                }}
                value={passphraseConfirm}
                onChange={(e) => setPassphraseConfirm(e.target.value)}
                placeholder="Confirm passphrase"
                data-testid="export-passphrase-confirm-input"
              />
            </div>
          </div>
        )}

        {/* Preview pane */}
        <div className="flex-1 overflow-hidden px-6 pb-4">
          <div
            className="h-48 overflow-auto rounded-lg p-3"
            style={{
              backgroundColor: 'var(--c-bg-primary)',
              border: '1px solid var(--c-border)',
              fontFamily: format === 'json' ? "'JetBrains Mono', monospace" : "'Inter', sans-serif",
            }}
          >
            <pre
              className="whitespace-pre-wrap text-xs"
              style={{ color: 'var(--c-text-secondary)' }}
              data-testid="export-preview"
            >
              {preview}
            </pre>
          </div>
        </div>

        {/* Footer */}
        <div
          className="flex items-center justify-between px-6 pb-6"
          style={{ borderTop: '1px solid var(--c-border)', paddingTop: '16px' }}
        >
          {/* P3-150: a completed export is announced.
              A MutationObserver watching every aria-live and role=status region
              in the document through a SUCCESSFUL export recorded ZERO
              mutations. The success line below already existed, but it was a
              plain <p> with no live-region role, so nothing told assistive
              technology it had appeared -- and the dialog then removed itself one
              second later, under the time it takes to read it.
              The region is rendered unconditionally and empty, because an
              aria-live region inserted at the same moment as its own text is
              not reliably announced. */}
          <div className="min-w-0" role="status" aria-live="polite" data-testid="export-status">
            {/* P0-149: rendered unconditionally-when-set rather than only after a
                click. A build that cannot export has to say so while the button
                is still unpressed -- the defect was a Download button that looked
                live and answered with a sentence about a regex. */}
            {unavailableReason && (
              <p
                className="text-xs"
                style={{ color: 'var(--c-warning, #E0A458)' }}
                role="note"
                data-testid="export-unavailable"
              >
                {unavailableReason}
              </p>
            )}
            {error && (
              <p className="text-xs" style={{ color: 'var(--c-danger, #EF5350)' }} role="alert">
                {error}
              </p>
            )}
            {/* P0-160: success names the file the shell actually wrote. The
                old line said "Export downloaded successfully!" unconditionally,
                including in the packaged app where no download had occurred. */}
            {outcome?.kind === 'written' && (
              <p
                className="text-xs"
                style={{ color: 'var(--c-success, #4ECDC4)' }}
                data-testid="export-success"
              >
                {outcome.path
                  ? `Saved to ${outcome.path}`
                  : 'Export downloaded successfully!'}
              </p>
            )}
            {/* Cancelling the native save dialog is neither. Said plainly, in
                the neutral colour, with the dialog left open. */}
            {outcome?.kind === 'cancelled' && (
              <p
                className="text-xs"
                style={{ color: 'var(--c-text-secondary)' }}
                data-testid="export-cancelled"
              >
                {t('export.saveCancelled')}
              </p>
            )}
          </div>

          <div className="flex gap-2">
            <button
              type="button"
              className="rounded-lg px-4 py-2 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 rr-hover-bg"
              style={{
                color: 'var(--c-text-secondary)',
                border: '1px solid var(--c-border)',
              }}
              onClick={onClose}
            >
              Cancel
            </button>
            <button
              type="button"
              className="flex items-center gap-1.5 rounded-lg px-4 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 disabled:cursor-not-allowed"
              // P3-149: a disabled control has to look disabled. `opacity` was
              // keyed off `isExporting` alone -- the one condition that lasts a
              // moment -- while the conditions that last, an unloaded
              // conversation and a marking that forbids the export, disabled
              // the button and changed nothing on screen. Measured
              // `disabled: true` with `opacity: 1` and the full accent
              // background: pixel-identical to the live control. One predicate
              // now drives both, so they cannot disagree again.
              style={{
                backgroundColor: canDownload ? 'var(--c-accent)' : 'var(--c-bg-hover)',
                color: canDownload ? 'var(--c-bg-primary)' : 'var(--c-text-tertiary)',
                border: canDownload ? '1px solid transparent' : '1px solid var(--c-border)',
                opacity: canDownload ? 1 : 0.55,
              }}
              disabled={!canDownload}
              onClick={handleExport}
              onMouseEnter={(e) => {
                if (canDownload) {
                  e.currentTarget.style.backgroundColor = 'var(--c-accent-hover, #E08B6D)';
                }
              }}
              onMouseLeave={(e) => {
                if (canDownload) e.currentTarget.style.backgroundColor = 'var(--c-accent)';
              }}
              data-testid="export-download-button"
            >
              <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                  d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"
                />
              </svg>
              <span>{isExporting ? 'Exporting...' : 'Download'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
});
