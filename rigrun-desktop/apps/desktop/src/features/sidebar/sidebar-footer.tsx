// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useSidebarStore } from '@/stores/sidebarStore';
import { resetAllStores } from '@/lib/store-registry';
import { apiFetch } from '@/lib/api';
import { useBackendStatus } from '@/hooks/use-backend-status';
import { useTranslation } from '@/lib/use-translation';
import { useModalEscape, useModalLayer } from '@/hooks/use-modal-layer';

// ---------------------------------------------------------------------------
// SidebarFooter
//
// Bottom section of the sidebar with user profile (avatar + name/plan)
// and a settings gear icon.
// ---------------------------------------------------------------------------

const APP_VERSION = process.env.NEXT_PUBLIC_APP_VERSION ?? '0.3.0';

// FINISH.md P3-227 -- `userInitials`, `userName` and `userPlan` ARE GONE.
//
// The row's triage rule, applied: "a prop nothing passes and nothing reads
// is dead weight, but a prop nothing passes and the component DOES read is a
// live branch that can never be reached". These were the second kind, which
// is the worse one. `sidebar.tsx:777` is the ONLY caller and passes
// `onOpenSettings` and `onSignOut` and nothing else, so `userName` was
// permanently undefined -- and four `if (!userName)` guards existed to
// choose between the prop and localStorage. One side of each of those was
// unreachable, and the identity actually shown has always come from
// localStorage.
//
// So the branches went with the props. Behaviour is unchanged by
// construction: every guard was true on every render this component has ever
// had, and `userInitials` defaulted to 'U' at a site only reached when
// `displayName` is empty.
//
// Wiring them instead was the other permitted answer and is the wrong one
// here: the identity is edited in Settings -> Profile, which writes
// localStorage and dispatches the events this file already listens for
// (P3-115). A prop would be a SECOND source for one fact -- the
// duplicate-implementation shape this ledger files more than any other.
interface SidebarFooterProps {
  onOpenSettings?: () => void;
  onSignOut?: () => void;
}

export const SidebarFooter = React.memo(function SidebarFooter({
  onOpenSettings,
  onSignOut,
}: SidebarFooterProps) {
  // Read display name, plan and avatar colour from localStorage. P3-227:
  // there is no longer a prop to prefer over it, because there never was one
  // in practice.
  const { t } = useTranslation('sidebar');
  const [displayName, setDisplayName] = useState('');
  const [plan, setPlan] = useState('');
  const [avatarColor, setAvatarColor] = useState('var(--c-accent)');

  useEffect(() => {
    const stored = localStorage.getItem('rigrun:user:displayName');
    if (stored) setDisplayName(stored);
    const storedPlan = localStorage.getItem('rigrun:user:plan');
    if (storedPlan) setPlan(storedPlan);
    else setPlan(`v${APP_VERSION}`);
    const storedColor = localStorage.getItem('rigrun:user:avatarColor');
    if (storedColor) setAvatarColor(storedColor);
  }, []);

  // P3-115: the identity edited in Settings -> Profile reached ONE of its two
  // consumers. src/app/page.tsx subscribed to 'rigrun:user:displayName-changed'
  // so the greeting updated live; this footer read localStorage once on mount
  // and never again, so changing your name updated the greeting and not the
  // footer standing right below it. The avatar colour dispatched no event at
  // all, and now does. Both are read here, from the same pair of events.
  useEffect(() => {
    const readIdentity = () => {
      setDisplayName(localStorage.getItem('rigrun:user:displayName') ?? '');
      setAvatarColor(localStorage.getItem('rigrun:user:avatarColor') ?? 'var(--c-accent)');
    };
    window.addEventListener('rigrun:user:displayName-changed', readIdentity);
    window.addEventListener('rigrun:user:avatarColor-changed', readIdentity);
    // Another window in the same profile writing the key.
    window.addEventListener('storage', readIdentity);
    return () => {
      window.removeEventListener('rigrun:user:displayName-changed', readIdentity);
      window.removeEventListener('rigrun:user:avatarColor-changed', readIdentity);
      window.removeEventListener('storage', readIdentity);
    };
  }, []);

  const [menuOpen, setMenuOpen] = useState(false);
  const toggleMenu = useCallback(() => setMenuOpen((p) => !p), []);
  const containerRef = useRef<HTMLDivElement>(null);
  const isCollapsed = useSidebarStore((s) => s.isCollapsed);

  // Paranoid mode quick-toggle state (synced via custom event)
  const [paranoidMode, setParanoidMode] = useState(false);
  useEffect(() => {
    // Read paranoid_mode from routing config (it's returned as read-only there)
    apiFetch<{ paranoid_mode: boolean }>('/routing/config')
      .then((cfg) => setParanoidMode(cfg.paranoid_mode))
      .catch(() => {});
    // Listen for changes from Routing settings or other sources
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<boolean>).detail;
      setParanoidMode(detail);
    };
    window.addEventListener('paranoid-mode-changed', handler);
    return () => window.removeEventListener('paranoid-mode-changed', handler);
  }, []);
  const toggleParanoid = useCallback(() => {
    const next = !paranoidMode;
    setParanoidMode(next);
    window.dispatchEvent(new CustomEvent('paranoid-mode-changed', { detail: next }));
    // Use the routing config endpoint (no admin scope required)
    apiFetch<void>('/routing/config', {
      method: 'PUT',
      body: JSON.stringify({ paranoid_mode: next }),
    }).catch(() => {
      setParanoidMode(!next); // revert on failure
      window.dispatchEvent(new CustomEvent('paranoid-mode-changed', { detail: !next }));
    });
  }, [paranoidMode]);

  // FINISH.md P3-180. The Escape half was a bare document listener, so this
  // footer menu answered Escape from anywhere while it was open -- including
  // from inside a dialog opened above it, which then stayed open while the
  // menu behind it closed. It is now a modal layer like every other
  // dismissable surface, and answers only while it is the topmost one.
  //
  // The outside-click half stays as it was: it is scoped by geometry, not by
  // stacking order.
  const menuLayer = useModalLayer(menuOpen);
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  useModalEscape(menuOpen, closeMenu, menuLayer);

  useEffect(() => {
    if (!menuOpen) return;
    function handleClickOutside(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [menuOpen]);

  // Backend & Ollama status for connection indicator (Wave 4A)
  const backendStatus = useBackendStatus();
  const [startingOllama, setStartingOllama] = useState(false);

  // In Remote mode, Ollama status is irrelevant — the remote server
  // handles inference directly via vLLM/smart-router, not Ollama.
  const isRemote = typeof window !== 'undefined' && (
    ('rigrun' in window) ? false /* Electron checks pref async elsewhere */ :
    localStorage.getItem('rigrun_backend_mode') === 'remote'
  );

  type StatusLevel = 'green' | 'yellow' | 'red';
  // FINISH.md P3-22. This used to weight `rollingMemoryStatus` first and
  // label it "Memory layer offline". That probe targets port 8096, which is
  // a compatibility alias binding the SAME handler chain as 8787 — it adds no
  // memory behaviour, so it reported nothing about memory. On Jesse's machine
  // it pinned the pill yellow with that copy while /api/v1/memory/search was
  // returning real vector results, and it would have gone green with memory
  // fully disabled. The probe is still taken (lib/api.ts fails open on it)
  // but it is not a user status: failing open means chat keeps working, so
  // there is nothing to report and nothing to act on.
  //
  // Memory is now reported by the server, which is the only thing that knows.
  // FINISH.md P0-1636. ONE VALUE, NOT "ANYTHING THAT IS NOT ok".
  //
  // This pill's copy is `status.localEngineNotRunning` — "Local model engine
  // not running" — so it may only fire on the one value that means exactly
  // that: an Ollama engine exists in this backend and is not answering.
  //
  // The other two are not that sentence:
  //   'unknown'         no answer. Already excluded, and correctly: an
  //                     unmeasured engine is not a stopped one.
  //   'not_configured'  there is no Ollama in this build at all — a
  //                     llama.cpp/vLLM-backed server. Nothing is down; there
  //                     is nothing to be down. Rendering "Local model engine
  //                     not running" there is the same overclaim in the
  //                     opposite direction to the one this row is about.
  //
  // The server-side half of this row is what makes the distinction real:
  // `ollama_status` now describes the OLLAMA ENGINE and never the chat
  // delegate, so a remote-vLLM adoption no longer turns this light amber for a
  // machine whose Ollama is running fine. Whether CHAT can be served is a
  // different question with a different field (`status` / `chat_backend`), and
  // conflating them is what produced a body that said "unavailable" and
  // "adopted" at once.
  const ollamaDown = !isRemote && backendStatus.ollamaStatus === 'unavailable';
  // 'unknown' is NOT degraded and NOT healthy — we simply have no answer
  // (unreachable backend, or one predating memory_status). It gets its own
  // copy below rather than being folded into either colour.
  const memoryDown =
    backendStatus.memoryStatus === 'unavailable' ||
    backendStatus.memoryStatus === 'not_configured';
  const statusLevel: StatusLevel = !backendStatus.connected
    ? 'red'
    : ollamaDown
      ? 'yellow'
      : memoryDown
        ? 'yellow'
        : 'green';

  // DUMB-USER C2: Single status pill prioritizes worst-state. Copy is the
  // honest, user-facing description (was: "Ollama not running" — stale; we
  // run vLLM/llama.cpp, not Ollama).
  const statusLabel =
    statusLevel === 'red'
      ? t('status.backendUnreachable')
      : ollamaDown
        ? t('status.localEngineNotRunning')
        : backendStatus.memoryStatus === 'unavailable'
          ? t('status.memoryUnavailable')
          : backendStatus.memoryStatus === 'not_configured'
            ? t('status.memoryNotConfigured')
            : t('status.allSystemsConnected');

  // Shown as its own line so an unmeasured state is visible as unmeasured,
  // instead of being absorbed into a green pill that claims more than we know.
  const memoryDetail =
    backendStatus.memoryStatus === 'unknown' && backendStatus.connected
      ? t('status.memoryUnknown')
      : null;

  const statusColor =
    statusLevel === 'green'
      ? '#10b981'
      : statusLevel === 'yellow'
        ? '#f59e0b'
        : 'var(--c-danger, #ef4444)';

  const handleStartOllama = useCallback(async () => {
    if (startingOllama) return;
    setStartingOllama(true);
    try {
      if (typeof window !== 'undefined' && 'rigrun' in window) {
        await window.rigrun!.setup.startOllama();
      }
    } catch {
      // Toast handled elsewhere
    } finally {
      setStartingOllama(false);
    }
  }, [startingOllama]);

  // Derive initials consistently for both collapsed and expanded states.
  // P3-227: the fallback was `userInitials`, whose default was 'U' and whose
  // prop nothing passed -- so the literal is what it always resolved to.
  const initials = displayName ? displayName.charAt(0).toUpperCase() : 'U';

  if (isCollapsed) {
    return (
      <div
        className="flex flex-col items-center gap-2 py-3 px-1"
        style={{ borderTop: '1px solid var(--c-border)' }}
      >
        {/* Settings icon */}
        <button
          type="button"
          className="flex items-center justify-center rounded-md p-2 transition-colors focus-visible:outline-none focus-visible:ring-2 rr-hover-bg rr-hover-fg"
          style={{ color: 'var(--c-text-secondary)' }}
          onClick={onOpenSettings}
          aria-label={t('settings')}
          title={t('settings')}
        >
          <svg
            className="h-4 w-4"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
            aria-hidden="true"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"
            />
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
            />
          </svg>
        </button>

        {/* Status dot (collapsed) */}
        <div
          className="h-2 w-2 rounded-full shrink-0"
          style={{ backgroundColor: statusColor }}
          title={statusLabel}
        />

        {/* User avatar */}
        <div
          className="flex h-7 w-7 items-center justify-center rounded-full text-xs font-medium select-none"
          style={{ backgroundColor: 'var(--c-bg-hover)', color: 'var(--c-text-secondary)' }}
          title={displayName || t('user')}
        >
          {initials}
        </div>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className="relative flex items-center justify-between px-4 py-3"
      style={{ borderTop: '1px solid var(--c-border)' }}
    >
      {/* User profile button */}
      <button
        type="button"
        className="flex items-center gap-2.5 rounded-lg px-1.5 py-1 transition-colors rr-hover-bg"
        style={{ color: 'var(--c-text-primary)' }}
        onClick={toggleMenu}
        aria-label={t('userMenu')}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
      >
        {/* Avatar */}
        <div
          className="flex h-7 w-7 items-center justify-center rounded-full text-xs font-semibold select-none"
          style={{ backgroundColor: avatarColor, color: 'var(--c-bg-primary)' }}
        >
          {initials}
        </div>
        {/* Name + Plan */}
        <div className="flex flex-col items-start">
          <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
            {displayName || t('user')}
          </span>
          <span style={{ color: 'var(--c-text-secondary)', fontSize: '0.6rem' }}>
            {plan}
          </span>
        </div>
        {/* Chevron — rotates when menu is open */}
        <svg
          className={`h-3 w-3 transition-transform ${menuOpen ? 'rotate-180' : ''}`}
          style={{ color: 'var(--c-text-secondary)' }}
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
          aria-hidden="true"
        >
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
        </svg>
      </button>

      {/* User menu dropdown — opens upward */}
      {menuOpen && (
        <div
          className="absolute bottom-full left-2 z-50 mb-1 min-w-[200px] overflow-hidden rounded-lg py-1 shadow-lg"
          style={{ backgroundColor: 'var(--c-bg-surface)', border: '1px solid var(--c-border)' }}
          role="menu"
        >
          {/* User info header */}
          <div className="px-3 py-2" style={{ borderBottom: '1px solid var(--c-border)' }}>
            <div className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
              {displayName || t('user')}
            </div>
            <div className="text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
              {plan}
            </div>
          </div>

          {/* Settings */}
          <button
            type="button"
            className="flex w-full items-center justify-between px-3 py-2 text-xs transition-colors rr-hover-bg"
            style={{ color: 'var(--c-text-primary)' }}
            onClick={() => {
              setMenuOpen(false);
              onOpenSettings?.();
            }}
            role="menuitem"
          >
            <div className="flex items-center gap-2.5">
              <svg className="h-3.5 w-3.5 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={1.75} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
                <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
              </svg>
              {t('settings')}
            </div>
            <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>{t('settingsShortcut')}</span>
          </button>

          {/* Help */}
          <button
            type="button"
            className="flex w-full items-center gap-2.5 px-3 py-2 text-xs transition-colors rr-hover-bg"
            style={{ color: 'var(--c-text-primary)' }}
            onClick={() => {
              setMenuOpen(false);
              useSidebarStore.getState().openSettings('about');
            }}
            role="menuitem"
          >
            <svg className="h-3.5 w-3.5 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={1.75} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M8.228 9c.549-1.165 2.03-2 3.772-2 2.21 0 4 1.343 4 3 0 1.4-1.278 2.575-3.006 2.907-.542.104-.994.54-.994 1.093m0 3h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
            {t('getHelp')}
          </button>

          {/* Separator */}
          <div style={{ borderTop: '1px solid var(--c-border)', margin: '2px 0' }} />

          {/* Sign out */}
          <button
            type="button"
            className="flex w-full items-center gap-2.5 px-3 py-2 text-xs transition-colors rr-hover-bg"
            style={{ color: 'var(--c-text-primary)' }}
            onClick={() => {
              setMenuOpen(false);
              if (onSignOut) {
                onSignOut();
              } else {
                // Default sign-out: reset all stores and reload
                resetAllStores();
                window.location.reload();
              }
            }}
            role="menuitem"
          >
            <svg className="h-3.5 w-3.5 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={1.75} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" />
            </svg>
            {t('signOut')}
          </button>
        </div>
      )}

      <div className="flex items-center gap-1">
        {/* Connection status indicator (Wave 4A) */}
        <div className="relative group">
          <div
            className="flex items-center justify-center rounded-md p-1.5"
            title={statusLabel}
          >
            <div
              className="h-2 w-2 rounded-full"
              style={{ backgroundColor: statusColor }}
              data-testid="sidebar-status-dot"
            />
          </div>
          {/* Tooltip on hover */}
          <div
            className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 hidden group-hover:block z-50"
          >
            <div
              className="whitespace-nowrap rounded-md px-2.5 py-1.5 text-[11px] shadow-lg"
              style={{
                backgroundColor: 'var(--c-bg-surface)',
                border: '1px solid var(--c-border)',
                color: 'var(--c-text-primary)',
              }}
            >
              <div className="flex items-center gap-1.5">
                <div
                  className="h-1.5 w-1.5 rounded-full shrink-0"
                  style={{ backgroundColor: statusColor }}
                />
                {statusLabel}
              </div>
              {memoryDetail && (
                <div
                  className="mt-1 text-[10px]"
                  style={{ color: 'var(--c-text-secondary)' }}
                  data-testid="sidebar-memory-detail"
                >
                  {memoryDetail}
                </div>
              )}
              {/* P3-22: this offers to start Ollama, so it must appear only
                  when OLLAMA is the problem. Gating it on `yellow` meant a
                  memory-subsystem warning rendered a "Start local engine"
                  button that could not address it. */}
              {ollamaDown && (
                <button
                  type="button"
                  className="mt-1.5 w-full rounded px-2 py-0.5 text-[10px] font-medium transition-colors"
                  style={{
                    backgroundColor: 'var(--c-bg-hover)',
                    color: 'var(--c-text-primary)',
                    border: '1px solid var(--c-border)',
                  }}
                  onClick={handleStartOllama}
                  disabled={startingOllama}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.backgroundColor = 'var(--c-accent)';
                    e.currentTarget.style.color = 'var(--c-bg-primary)';
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.backgroundColor = 'var(--c-bg-hover)';
                    e.currentTarget.style.color = 'var(--c-text-primary)';
                  }}
                >
                  {startingOllama ? t('status.starting') : t('status.startLocalEngine')}
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Paranoid mode quick-toggle */}
        <button
          type="button"
          className="flex items-center justify-center rounded-md p-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2"
          style={{
            color: paranoidMode ? 'var(--c-danger)' : 'var(--c-text-secondary)',
            backgroundColor: paranoidMode ? 'color-mix(in srgb, var(--c-danger) 12%, transparent)' : 'transparent',
          }}
          onClick={toggleParanoid}
          onMouseEnter={(e) => {
            e.currentTarget.style.backgroundColor = paranoidMode
              ? 'color-mix(in srgb, var(--c-danger) 20%, transparent)'
              : 'var(--c-bg-hover)';
            if (!paranoidMode) e.currentTarget.style.color = 'var(--c-text-primary)';
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.backgroundColor = paranoidMode
              ? 'color-mix(in srgb, var(--c-danger) 12%, transparent)'
              : 'transparent';
            if (!paranoidMode) e.currentTarget.style.color = 'var(--c-text-secondary)';
          }}
          aria-label={paranoidMode ? t('airGappedMode.on') : t('airGappedMode.off')}
          title={paranoidMode ? t('airGappedMode.onTitle') : t('airGappedMode.offTitle')}
        >
          <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z" />
          </svg>
        </button>

        {/* Settings gear */}
        <button
          type="button"
          className="flex items-center justify-center rounded-md p-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 rr-hover-bg rr-hover-fg"
          style={{ color: 'var(--c-text-secondary)' }}
          onClick={onOpenSettings}
          aria-label={t('settings')}
          title={t('settings')}
        >
        <svg
          className="h-4 w-4"
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
          aria-hidden="true"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"
          />
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
          />
          </svg>
        </button>
      </div>
    </div>
  );
});
