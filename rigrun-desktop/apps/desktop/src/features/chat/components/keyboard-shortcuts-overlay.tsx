// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useRef } from 'react';
import { useFocusTrap } from '@/hooks/use-focus-trap';
import { useModalEscape } from '@/hooks/use-modal-layer';
import { isAppleKeyboard } from '@/lib/modifier-key';

// ---------------------------------------------------------------------------
// KeyboardShortcutsOverlay
//
// A full-screen overlay (Ctrl+?) showing all available keyboard shortcuts,
// organized into categories. Closes on Escape, clicking outside, or pressing
// Ctrl+? again.
// ---------------------------------------------------------------------------

interface KeyboardShortcutsOverlayProps {
  open: boolean;
  onClose: () => void;
}

// P3-1897: one detection, shared. The GLYPH stays here -- a key-cap
// shows the symbol where prose shows the word.
const MOD = isAppleKeyboard() ? '⌘' : 'Ctrl';

function Category({ label }: { label: string }) {
  return (
    <div className="pb-1 pt-4 first:pt-0">
      <span
        className="text-[10px] font-semibold uppercase tracking-wider"
        style={{ color: 'var(--c-accent)' }}
      >
        {label}
      </span>
    </div>
  );
}

function Shortcut({ label, keys }: { label: string; keys: string }) {
  return (
    <div
      className="flex items-center justify-between py-1.5"
      style={{ borderBottom: '1px solid var(--c-border)' }}
    >
      <span className="text-xs" style={{ color: 'var(--c-text-primary)' }}>
        {label}
      </span>
      <kbd
        className="rounded px-2 py-0.5 font-mono text-[10px]"
        style={{ backgroundColor: 'var(--c-bg-hover)', color: 'var(--c-text-secondary)' }}
      >
        {keys}
      </kbd>
    </div>
  );
}

export const KeyboardShortcutsOverlay = React.memo(function KeyboardShortcutsOverlay({
  open,
  onClose,
}: KeyboardShortcutsOverlayProps) {
  const overlayRef = useRef<HTMLDivElement>(null);
  const modalLayer = useFocusTrap(overlayRef, open);

  // FINISH.md P3-180. THE SHARPEST OF THE TEN, because it was in the CAPTURE
  // phase: a capture-phase document listener runs before anything the modal
  // layer can see, so no amount of correctness in `use-modal-layer` protected
  // against it. With this overlay open over another dialog, Escape closed THIS
  // one no matter which was on top -- and with it open UNDER one, it still
  // took the key first and closed itself.
  //
  // `useFocusTrap` already registers this overlay as a layer (that is what its
  // return value is); it was simply never consulted. `useModalEscape` binds in
  // the BUBBLE phase and answers only while this is the topmost layer, which
  // is both halves of the fix.
  useModalEscape(open, onClose, modalLayer);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center"
      style={{ backgroundColor: 'var(--c-overlay)' }}
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Keyboard shortcuts"
    >
      <div
        ref={overlayRef}
        className="relative w-full max-w-lg rounded-xl p-6 shadow-2xl"
        style={{
          backgroundColor: 'var(--c-bg-primary)',
          border: '1px solid var(--c-border)',
          maxHeight: '80vh',
          overflowY: 'auto',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="mb-4 flex items-center justify-between">
          <h2
            className="text-base font-semibold"
            style={{ color: 'var(--c-text-primary)' }}
          >
            Keyboard Shortcuts
          </h2>
          <button
            type="button"
            className="flex items-center justify-center rounded-md p-1.5 transition-colors rr-hover-bg rr-hover-fg"
            style={{ color: 'var(--c-text-secondary)' }}
            onClick={onClose}
            aria-label="Close shortcuts overlay"
          >
            <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* Two-column layout */}
        <div className="grid grid-cols-2 gap-x-8">
          {/* Left column */}
          <div>
            <Category label="Navigation" />
            <Shortcut label="New conversation" keys={`${MOD}+N`} />
            <Shortcut label="Search conversations" keys={`${MOD}+K`} />
            <Shortcut label="Toggle sidebar" keys={`${MOD}+B`} />
            <Shortcut label="Navigate conversations" keys="↑ / ↓" />
            <Shortcut label="Open conversation" keys="Enter" />
            <Shortcut label="Show shortcuts" keys={`${MOD}+?`} />

            <Category label="Chat" />
            <Shortcut label="Send message" keys="Enter" />
            <Shortcut label="New line" keys="Shift+Enter" />
            <Shortcut label="Stop / Cancel" keys="Escape" />
            <Shortcut label="Switch model" keys={`${MOD}+M`} />
            <Shortcut label="Settings" keys={`${MOD}+Shift+,`} />
          </div>

          {/* Right column */}
          <div>
            <Category label="Formatting" />
            <Shortcut label="Bold" keys={`${MOD}+B`} />
            <Shortcut label="Italic" keys={`${MOD}+I`} />
            <Shortcut label="Inline code" keys={`${MOD}+E`} />
            <Shortcut label="Underline" keys={`${MOD}+U`} />

            <Category label="General" />
            <Shortcut label="Show shortcuts" keys={`${MOD}+?`} />
          </div>
        </div>

        {/* Footer hint */}
        <div className="mt-4 text-center">
          <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
            Press <kbd className="rounded px-1 py-0.5 font-mono text-[10px]" style={{ backgroundColor: 'var(--c-bg-hover)', color: 'var(--c-text-secondary)' }}>Esc</kbd> to close
          </span>
        </div>
      </div>
    </div>
  );
});
