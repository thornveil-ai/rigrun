// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useFocusTrap } from '@/hooks/use-focus-trap';
import { useModalEscape } from '@/hooks/use-modal-layer';
import { useConversationStore } from '@/stores/conversationStore';
import { useTranslation } from '@/lib/use-translation';
import { FeatureTierTag } from '@/components/feature-tier-tag';
import {
  classificationCheckForShare,
  type ClassificationCheckResult,
} from '@/lib/classification-guard';
import { ClassificationLevel } from '@rigrun/shared';
import {
  createShareLink,
  revokeShareLink,
  getShareStatus,
  copyToClipboard,
  shareUnavailableReason,
  EXPIRY_OPTIONS,
  type ShareExpiry,
  type ShareLink,
} from './share-utils';

// ---------------------------------------------------------------------------
// ShareDialog
//
// Share dialog for conversations. Allows generating a share link with
// configurable expiry (1h/24h/7d/30d/never), optional password protection,
// and view-only permissions. Shows existing share links with copy and
// revoke actions. Copy button provides visual feedback on success.
// ---------------------------------------------------------------------------

interface ShareDialogProps {
  isOpen: boolean;
  conversationId: string | null;
  conversationTitle: string;
  onClose: () => void;
}

export const ShareDialog = React.memo(function ShareDialog({
  isOpen,
  conversationId,
  conversationTitle,
  onClose,
}: ShareDialogProps) {
  // P3-169: only the strings a later wave added go through t() here.
  // Converting the rest of this dialog is app-wide i18n work (P3-173); what
  // this closes is the gate, and the hook is wired so the next string added
  // has somewhere to go.
  const { t } = useTranslation('sidebar');
  const activeConversation = useConversationStore((s) => s.activeConversation);

  const dialogRef = useRef<HTMLDivElement>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const modalLayer = useFocusTrap(dialogRef, isOpen);

  const [expiry, setExpiry] = useState<ShareExpiry>('7d');
  const [password, setPassword] = useState('');
  const [usePassword, setUsePassword] = useState(false);
  const [existingLinks, setExistingLinks] = useState<ShareLink[]>([]);
  const [isCreating, setIsCreating] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedLinkId, setCopiedLinkId] = useState<string | null>(null);
  // P3-123: null until the server has answered. The dialog must not guess --
  // "this link cannot leave your computer" is a claim, and asserting it from a
  // default before the answer arrives is how it gets asserted wrongly.
  const [linkIsLocalOnly, setLinkIsLocalOnly] = useState<boolean | null>(null);

  // W5-ExportShare: SIDE-C02 -- classification check for share
  const classificationResult = useMemo((): ClassificationCheckResult => {
    const classification = activeConversation?.classification ?? ClassificationLevel.UNCLASSIFIED;
    return classificationCheckForShare(classification);
  }, [activeConversation]);

  /**
   * P0-155. Why this BUILD cannot share, or null. Read once and used four
   * ways: it skips the status fetch below, it disables the form, it disables
   * the primary action, and it is the sentence rendered beside it. The three
   * functions in share-utils throw on the same predicate, so a caller that
   * never consults it still mints nothing.
   *
   * Not state and not memoised: it reads a compile-time constant, so it cannot
   * change while this dialog is mounted.
   */
  const unavailableReason = shareUnavailableReason();

  /**
   * P3-149's rule, one condition wider. Everything the form offers is dead
   * when the build cannot share, not just the button -- the defect being fixed
   * is precisely a control that looked live.
   */
  const formEnabled = classificationResult.allowed && !unavailableReason;

  // Fetch existing share links when dialog opens; clean up timers on close
  useEffect(() => {
    if (!isOpen || !conversationId) return;
    // P0-155. getShareStatus() now refuses in the demo, and asking it anyway
    // so the rejection can be poured into `error` would put the refusal in the
    // slot reserved for "your share attempt failed" -- while the note below is
    // already saying the same thing more accurately. Nothing is asked because
    // there is nothing to ask.
    if (unavailableReason) return;

    setIsLoading(true);
    setError(null);
    setExpiry('7d');
    setPassword('');
    setUsePassword(false);
    setCopiedLinkId(null);
    setLinkIsLocalOnly(null);

    getShareStatus(conversationId)
      .then((status) => {
        setExistingLinks(status.share_links ?? []);
        setLinkIsLocalOnly(status.local_only ?? null);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : 'Failed to load share status');
      })
      .finally(() => {
        setIsLoading(false);
      });

    return () => {
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, [isOpen, conversationId, unavailableReason]);

  const handleCreateLink = useCallback(async () => {
    if (!conversationId) return;

    // P0-155. The button is disabled, so reaching here means something drove
    // the handler directly. It refuses in the same words rather than falling
    // through to createShareLink's throw, so the refusal is on screen in the
    // slot the user is looking at either way.
    const unavailable = shareUnavailableReason();
    if (unavailable) {
      setError(unavailable);
      return;
    }

    // W5-ExportShare: SIDE-C02 -- block sharing of CUI+ content
    if (!classificationResult.allowed) {
      setError(classificationResult.reason ?? 'Sharing blocked by classification policy.');
      console.warn(
        `[AUDIT] Share attempt blocked for conversation ${conversationId}: ${classificationResult.reason}`,
      );
      return;
    }

    setIsCreating(true);
    setError(null);

    try {
      // P0-108: the password goes as the user typed it. It used to be replaced
      // in createShareLink() with SHA-256(SHA-256(conversationId) + password),
      // a digest nothing else in the product computed -- so the link this
      // dialog generated could not be opened with the password this dialog had
      // just collected. See the note on createShareLink.
      const link = await createShareLink(conversationId, {
        expiry,
        password: usePassword && password ? password : undefined,
        permission: 'view',
      });
      setExistingLinks((prev) => [...prev, link]);
      setLinkIsLocalOnly(link.local_only);
      // Auto-copy the new link
      await copyToClipboard(link.url);
      setCopiedLinkId(link.id);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = null;
        setCopiedLinkId(null);
      }, 2000);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create share link');
    } finally {
      setIsCreating(false);
    }
  }, [conversationId, expiry, password, usePassword, classificationResult]);

  const handleCopyLink = useCallback(async (link: ShareLink) => {
    const success = await copyToClipboard(link.url);
    if (success) {
      setCopiedLinkId(link.id);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = null;
        setCopiedLinkId(null);
      }, 2000);
    }
  }, []);

  const handleRevokeLink = useCallback(
    async (linkId: string) => {
      if (!conversationId) return;

      try {
        await revokeShareLink(conversationId, linkId);
        setExistingLinks((prev) => prev.filter((l) => l.id !== linkId));
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to revoke link');
      }
    },
    [conversationId],
  );

  /**
   * P3-149: one predicate for "the primary action can do something", used by
   * both `disabled` and the styling, so the two cannot disagree. They did:
   * `disabled` counted the classification check and `opacity` did not.
   */
  const canCreateLink = !isCreating && formEnabled;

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
        className="relative z-10 flex w-full max-w-md flex-col rounded-xl shadow-large"
        style={{
          backgroundColor: 'var(--c-bg-surface)',
          border: '1px solid var(--c-border)',
          maxHeight: '80vh',
        }}
        role="dialog"
        aria-label="Share conversation"
        aria-modal="true"
        data-testid="share-dialog"
      >
        {/* Header */}
        <div className="px-6 pt-6 pb-2">
          <div className="flex items-center gap-2">
            <h2
              className="text-base font-semibold"
              style={{ color: 'var(--c-text-primary)' }}
            >
              Share Conversation
            </h2>
            <FeatureTierTag featureId="share" />
          </div>
          <p
            className="mt-1 text-xs"
            style={{ color: 'var(--c-text-secondary)' }}
          >
            {conversationTitle}
          </p>
        </div>

        {/* W5-ExportShare: SIDE-C02 -- Classification blocked banner */}
        {!classificationResult.allowed && (
          <div
            className="mx-6 mb-2 flex items-start gap-2 rounded-lg px-3 py-2"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--c-danger) 15%, var(--c-bg-primary))',
              border: '1px solid var(--c-danger)',
            }}
            role="alert"
          >
            <svg className="mt-0.5 h-4 w-4 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                d="M18.364 18.364A9 9 0 005.636 5.636m12.728 12.728A9 9 0 015.636 5.636m12.728 12.728L5.636 5.636"
              />
            </svg>
            <div>
              <p className="text-xs font-medium" style={{ color: 'var(--c-danger)' }}>
                Sharing Blocked
              </p>
              <p className="mt-0.5 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
                {classificationResult.reason}
              </p>
            </div>
          </div>
        )}

        {/* P0-155: this BUILD cannot share.
            Rendered from the moment the dialog opens, not after a click. The
            defect was a live-looking Generate button whose only answer was a
            sentence about a regex, and an error slot that already held that
            sentence before anything had been pressed. It is `role="note"`
            rather than `role="alert"`: nothing has gone wrong and nothing was
            attempted -- this is what the build is. */}
        {unavailableReason && (
          <div
            className="mx-6 mb-2 flex items-start gap-2 rounded-lg px-3 py-2"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--c-warning, #E0A458) 15%, var(--c-bg-primary))',
              border: '1px solid var(--c-warning, #E0A458)',
            }}
            role="note"
            data-testid="share-unavailable"
          >
            <svg className="mt-0.5 h-4 w-4 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true" style={{ color: 'var(--c-warning, #E0A458)' }}>
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
              />
            </svg>
            <p className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
              {unavailableReason}
            </p>
          </div>
        )}

        {/* Content */}
        <div className="flex-1 overflow-y-auto px-6 py-4">
          {/* Create new link section */}
          <div className="mb-4">
            <h3
              className="mb-3 text-xs font-medium uppercase tracking-wider"
              style={{ color: 'var(--c-text-secondary)' }}
            >
              Generate Link
            </h3>

            {/* Expiry */}
            <div className="mb-3">
              <label
                className="mb-1 block text-xs font-medium"
                style={{ color: 'var(--c-text-secondary)' }}
                htmlFor="share-expiry"
              >
                Link expires after
              </label>
              <select
                id="share-expiry"
                className="w-full rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 disabled:cursor-not-allowed"
                style={{
                  backgroundColor: 'var(--c-bg-primary)',
                  color: 'var(--c-text-primary)',
                  border: '1px solid var(--c-border)',
                  opacity: formEnabled ? 1 : 0.5,
                }}
                value={expiry}
                onChange={(e) => setExpiry(e.target.value as ShareExpiry)}
                // P3-149: when the marking forbids sharing, the whole form is
                // dead, not just the button. It used to leave the expiry
                // select and the password checkbox fully interactive, so the
                // user configured every field and then pressed a primary
                // action that silently did nothing.
                disabled={!formEnabled}
                data-testid="share-expiry-select"
              >
                {EXPIRY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            {/* Password toggle */}
            <div className="mb-3">
              <label
                className={
                  formEnabled
                    ? 'flex items-center gap-2 cursor-pointer'
                    : 'flex items-center gap-2 cursor-not-allowed'
                }
                style={{ opacity: formEnabled ? 1 : 0.5 }}
              >
                <input
                  type="checkbox"
                  className="rounded"
                  checked={usePassword}
                  onChange={(e) => setUsePassword(e.target.checked)}
                  disabled={!formEnabled}
                  style={{ accentColor: 'var(--c-accent)' }}
                  data-testid="share-password-toggle"
                />
                <span
                  className="text-xs"
                  style={{ color: 'var(--c-text-secondary)' }}
                >
                  Require password
                </span>
              </label>
            </div>

            {/* Password input (conditionally shown) */}
            {usePassword && (
              <div className="mb-3">
                <input
                  type="password"
                  className="w-full rounded-lg px-3 py-2 text-sm outline-none focus:ring-2"
                  style={{
                    backgroundColor: 'var(--c-bg-primary)',
                    color: 'var(--c-text-primary)',
                    border: '1px solid var(--c-border)',
                  }}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Enter password"
                  autoComplete="new-password"
                  data-testid="share-password-input"
                />
              </div>
            )}

            {/*
              Permission info.

              P0-108 / P3-123. This box used to hold one sentence -- "Recipients
              can view this conversation (read-only)" -- while the payload behind
              the link carried the sharer's account id, the model's full chain of
              thought, the file id AND filename of every attachment, and every
              message in the tree INCLUDING the branches the user generated, read
              and navigated away from. The server sends only the open thread now,
              with the reasoning, ids and system prompt withheld
              (chat.SharedView), so the promise here is one the product keeps. It
              is spelled out anyway: "read-only" said what the recipient could not
              DO and nothing about what they would SEE.

              The second block is P3-123's other half. The link is built from the
              request host, which on a desktop install is 127.0.0.1 -- a URL that
              is auto-copied to the clipboard and that nobody else can open. The
              dialog said neither that it was leaving nor that it was staying;
              local_only comes from the server, which is the only party that
              knows which host the link was built from.
            */}
            <div
              className="mb-4 flex items-start gap-1.5 rounded-lg px-3 py-2"
              style={{ backgroundColor: 'var(--c-bg-primary)', border: '1px solid var(--c-border)' }}
              data-testid="share-disclosure"
            >
              <svg className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true" style={{ color: 'var(--c-text-secondary)' }}>
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                  d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
                />
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                  d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"
                />
              </svg>
              <div className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
                <p>{t('share.recipientsSee')}</p>
                <ul className="mt-1 list-disc space-y-0.5 pl-4">
                  <li>{t('share.includesMessages')}</li>
                  <li>{t('share.includesFilenames')}</li>
                </ul>
                <p className="mt-1.5">{t('share.notIncluded')}</p>
              </div>
            </div>

            {/* Where the link reaches (P3-123) */}
            {linkIsLocalOnly !== null && (
              <div
                className="mb-4 flex items-start gap-1.5 rounded-lg px-3 py-2"
                style={{ backgroundColor: 'var(--c-bg-primary)', border: '1px solid var(--c-border)' }}
                data-testid="share-reach"
              >
                <svg className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true" style={{ color: 'var(--c-text-secondary)' }}>
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                    d="M21 12a9 9 0 11-18 0 9 9 0 0118 0zM3.6 9h16.8M3.6 15h16.8M12 3a15 15 0 010 18 15 15 0 010-18z"
                  />
                </svg>
                <p className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
                  {linkIsLocalOnly ? t('share.reachLoopback') : t('share.reachLan')}
                </p>
              </div>
            )}

            {/* Generate button */}
            <button
              type="button"
              className="flex w-full items-center justify-center gap-1.5 rounded-lg px-4 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 disabled:cursor-not-allowed"
              // P3-149: this was `disabled` at `opacity: 1` on the full accent
              // background — a dead primary action that looked exactly like a
              // live one. `opacity` keyed off `isCreating` alone, which is the
              // one disabling condition that is transient; the permanent one,
              // a marking that forbids sharing, changed nothing on screen.
              style={{
                backgroundColor: canCreateLink ? 'var(--c-accent)' : 'var(--c-bg-hover)',
                color: canCreateLink ? 'var(--c-bg-primary)' : 'var(--c-text-tertiary)',
                border: canCreateLink ? '1px solid transparent' : '1px solid var(--c-border)',
                opacity: canCreateLink ? 1 : 0.55,
              }}
              disabled={!canCreateLink}
              onClick={handleCreateLink}
              onMouseEnter={(e) => {
                if (canCreateLink) e.currentTarget.style.backgroundColor = 'var(--c-accent-hover)';
              }}
              onMouseLeave={(e) => {
                if (canCreateLink) e.currentTarget.style.backgroundColor = 'var(--c-accent)';
              }}
              data-testid="share-generate-button"
            >
              <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                  d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1"
                />
              </svg>
              <span>{isCreating ? 'Generating...' : 'Generate Share Link'}</span>
            </button>
          </div>

          {/* Existing links */}
          {existingLinks.length > 0 && (
            <div>
              <h3
                className="mb-2 text-xs font-medium uppercase tracking-wider"
                style={{ color: 'var(--c-text-secondary)' }}
              >
                Active Links ({existingLinks.length})
              </h3>

              <div className="flex flex-col gap-2">
                {existingLinks.map((link) => (
                  <div
                    key={link.id}
                    className="flex items-center gap-2 rounded-lg px-3 py-2"
                    style={{
                      backgroundColor: 'var(--c-bg-primary)',
                      border: '1px solid var(--c-border)',
                    }}
                    data-testid={`share-link-${link.id}`}
                  >
                    <div className="min-w-0 flex-1">
                      <p
                        className="truncate text-xs font-mono"
                        style={{ color: 'var(--c-text-secondary)' }}
                      >
                        {link.url}
                      </p>
                      <p
                        className="mt-0.5 text-xs"
                        style={{ color: 'var(--c-text-secondary)', fontSize: '0.625rem' }}
                      >
                        {link.expires_at
                          ? `Expires ${new Date(link.expires_at).toLocaleDateString()}`
                          : 'Never expires'}
                        {link.has_password && ' \u00B7 Password protected'}
                        {' \u00B7 '}{link.view_count} view{link.view_count !== 1 ? 's' : ''}
                      </p>
                    </div>

                    {/* Copy button */}
                    <button
                      type="button"
                      className="flex-shrink-0 rounded p-1 transition-colors focus-visible:outline-none focus-visible:ring-2"
                      style={{
                        color: copiedLinkId === link.id ? 'var(--c-success)' : 'var(--c-text-secondary)',
                      }}
                      onClick={() => handleCopyLink(link)}
                      onMouseEnter={(e) => {
                        if (copiedLinkId !== link.id) {
                          e.currentTarget.style.color = 'var(--c-text-primary)';
                        }
                      }}
                      onMouseLeave={(e) => {
                        if (copiedLinkId !== link.id) {
                          e.currentTarget.style.color = 'var(--c-text-secondary)';
                        }
                      }}
                      aria-label={copiedLinkId === link.id ? 'Copied!' : 'Copy link'}
                      title={copiedLinkId === link.id ? 'Copied!' : 'Copy link'}
                      data-testid={`share-copy-${link.id}`}
                    >
                      {copiedLinkId === link.id ? (
                        <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                        </svg>
                      ) : (
                        <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                            d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"
                          />
                        </svg>
                      )}
                    </button>

                    {/* Revoke button */}
                    <button
                      type="button"
                      className="flex-shrink-0 rounded p-1 transition-colors focus-visible:outline-none focus-visible:ring-2"
                      style={{ color: 'var(--c-text-secondary)' }}
                      onClick={() => handleRevokeLink(link.id)}
                      onMouseEnter={(e) => {
                        e.currentTarget.style.color = 'var(--c-danger)';
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.color = 'var(--c-text-secondary)';
                      }}
                      aria-label="Revoke link"
                      title="Revoke link"
                      data-testid={`share-revoke-${link.id}`}
                    >
                      <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                      </svg>
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Loading state */}
          {isLoading && (
            <p className="text-center text-xs" style={{ color: 'var(--c-text-secondary)' }}>
              Loading share status...
            </p>
          )}

          {/* Error */}
          {error && (
            <p className="mt-2 text-xs" style={{ color: 'var(--c-danger)' }} role="alert">
              {error}
            </p>
          )}
        </div>

        {/* Footer */}
        <div
          className="flex justify-end px-6 pb-6 pt-2"
          style={{ borderTop: '1px solid var(--c-border)' }}
        >
          <button
            type="button"
            className="rounded-lg px-4 py-2 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 rr-hover-bg"
            style={{
              color: 'var(--c-text-secondary)',
              border: '1px solid var(--c-border)',
            }}
            onClick={onClose}
          >
            Done
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
});
