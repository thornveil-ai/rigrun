// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { useToastStore, type ToastType } from '@/stores/toastStore';

// ---------------------------------------------------------------------------
// ToastContainer
//
// Renders toast notifications in the bottom-right corner. Each toast has a
// colored left border, icon, message, and dismiss button. Auto-dismiss is
// handled by the store; clicking the X dismisses immediately.
// ---------------------------------------------------------------------------

const TOAST_STYLES: Record<ToastType, { border: string; icon: string; color: string }> = {
  error: { border: 'var(--c-danger)', icon: 'M12 9v2m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z', color: 'var(--c-danger)' },
  warning: { border: '#f59e0b', icon: 'M12 9v2m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z', color: '#f59e0b' },
  success: { border: '#10b981', icon: 'M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z', color: '#10b981' },
  info: { border: 'var(--c-accent)', icon: 'M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z', color: 'var(--c-accent)' },
};

export const ToastContainer = React.memo(function ToastContainer() {
  const toasts = useToastStore((s) => s.toasts);
  const removeToast = useToastStore((s) => s.removeToast);

  // Respect prefers-reduced-motion
  const [reducedMotion, setReducedMotion] = useState(false);
  useEffect(() => {
    const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
    setReducedMotion(mql.matches);
    const handler = (e: MediaQueryListEvent) => setReducedMotion(e.matches);
    mql.addEventListener('change', handler);
    return () => mql.removeEventListener('change', handler);
  }, []);

  return (
    <div
      // FINISH.md P3-1847. 10000, not 9999, and the extra one is the whole
      // fix. Every modal in this product paints at 9999 -- settings, share,
      // export, command palette, the project dialog -- and settings-dialog.tsx
      // reaches the screen through `createPortal(..., document.body)`, which
      // appends it AFTER the app root that holds this container. Equal
      // z-index in one stacking context is decided by document order, so the
      // dialog won and a failure raised while Settings was open was painted
      // underneath it.
      //
      // P0-2602 already decided this container must remain REACHABLE while a
      // dialog is open -- that is what the exemption marker below is for. A
      // toast that is announced and then covered is the same defect with the
      // screen-reader half fixed, so the two belong at the same layer rule:
      // notifications sit above every dialog, because they are how this app
      // reports what went wrong INSIDE one.
      className="fixed bottom-4 right-4 z-[10000] flex flex-col gap-2 pointer-events-none"
      style={{ maxWidth: '380px' }}
      aria-live="polite"
      aria-label="Notifications"
      // P0-2602. An open dialog hides everything outside itself with `inert`
      // and `aria-hidden`, and `aria-hidden` is inherited — a descendant
      // cannot cancel it. Without this marker, every toast raised while a
      // dialog is open would be painted and never announced, and toasts are
      // how this app reports a failure that happened during a dialog. The
      // marker keeps the path down to this container open; `useFocusTrap`'s
      // `hideOutside` reads it.
      data-rr-modal-exempt=""
    >
      <AnimatePresence>
        {toasts.map((toast) => {
          const style = TOAST_STYLES[toast.type];
          return (
            <motion.div
              key={toast.id}
              initial={reducedMotion ? undefined : { opacity: 0, x: 80 }}
              animate={reducedMotion ? undefined : { opacity: 1, x: 0 }}
              exit={reducedMotion ? undefined : { opacity: 0, x: 80 }}
              transition={{ duration: 0.2, ease: 'easeOut' }}
              layout={!reducedMotion}
              className="pointer-events-auto flex items-start gap-2 rounded-lg px-3 py-2.5 shadow-lg"
              style={{
                backgroundColor: 'var(--c-bg-surface)',
                border: '1px solid var(--c-border)',
                borderLeft: `3px solid ${style.border}`,
              }}
              role="alert"
            >
              <svg
                className="h-4 w-4 shrink-0 mt-0.5"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
                strokeWidth="2"
                aria-hidden="true"
                style={{ color: style.color }}
              >
                <path strokeLinecap="round" strokeLinejoin="round" d={style.icon} />
              </svg>
              <span className="flex-1 text-xs" style={{ color: 'var(--c-text-primary)' }}>
                {toast.message}
              </span>
              <button
                type="button"
                className="shrink-0 rounded p-0.5 transition-colors"
                style={{ color: 'var(--c-text-tertiary)' }}
                onClick={() => removeToast(toast.id)}
                onMouseEnter={(e) => { e.currentTarget.style.color = 'var(--c-text-primary)'; }}
                onMouseLeave={(e) => { e.currentTarget.style.color = 'var(--c-text-tertiary)'; }}
                aria-label="Dismiss"
              >
                <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            </motion.div>
          );
        })}
      </AnimatePresence>
    </div>
  );
});
