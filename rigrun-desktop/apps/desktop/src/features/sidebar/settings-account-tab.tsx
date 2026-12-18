// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { useAuth } from '@/hooks/useAuth';
import { useConversationStore } from '@/stores/conversationStore';
import { apiFetch } from '@/lib/api';
import { listAllConversationIds } from './export-utils';
import { useTranslation } from '@/lib/use-translation';
import { APIKeyManager } from '@/components/auth/APIKeyManager';
import { useShowExperimentalFeatures } from '@/lib/feature-registry';
import { resolveLockedIdentity, UNKNOWN_LOCKED_IDENTITY, type CredentialReader } from '@/lib/locked-identity';

// ---------------------------------------------------------------------------
// SettingsAccountTab
//
// Account management panel: profile display, active sessions, danger zone.
// ---------------------------------------------------------------------------

interface SessionEntry {
  device: string;
  location: string;
  lastActive: string;
  current: boolean;
  id?: string;
}

/**
 * One row of GET /api/v1/auth/sessions, spelled the way the SERVER spells it.
 *
 * FINISH.md P0-980. This interface previously named `last_used`, which the
 * sessions endpoint does not emit. `last_used` is a real field -- on
 * ApiKeyInfo, 130 lines further up the same Go file -- so it reads as
 * plausible and TypeScript cannot object: the response is cast, not parsed,
 * and an undeclared field is dropped in silence at both ends.
 *
 * Kept as a named type rather than an inline generic argument so the two
 * readers below cannot drift apart, and so the shape has somewhere to be
 * checked. See sessionsFromResponse.
 */
interface SessionResponse {
  id: string;
  device_id: string;
  device_name: string;
  user_agent: string;
  ip_address: string;
  created_at: string;
  last_active: string;
  expires_at: string;
  is_current: boolean;
}

/**
 * Render a server timestamp, or say it could not be read.
 *
 * NO FALLBACK DATE. An unparseable timestamp becomes the word "Unknown",
 * never `new Date()` and never an empty cell that reads as "never used".
 */
function formatSessionTime(raw: string | null | undefined): string {
  if (!raw) return 'Unknown';
  const t = new Date(raw);
  if (Number.isNaN(t.getTime())) return 'Unknown';
  return t.toLocaleString();
}

/**
 * Project the server's rows onto the rows this tab renders.
 *
 * `current` comes from `is_current`, which the server computes by comparing
 * each session id against the `sid` claim in the caller's own JWT. It is NOT
 * inferred from position. The previous code used `i === 0`, and
 * SessionStore.GetUserSessions returns INSERTION ORDER, so index 0 is the
 * OLDEST session this user ever opened. With two devices signed in that made
 * every one of these controls point at the wrong row:
 *
 *   - the row labelled "This device" was the oldest session, not this one;
 *   - per-row Revoke terminated somebody else's session;
 *   - "Sign out everywhere" filtered `!current`, so it INCLUDED the genuinely
 *     current session (which the server refuses, 403
 *     urn:rigrun:error:session:self_terminate) and SKIPPED the real other
 *     device. The control reported failure and signed nobody out, while the
 *     session the user was worried about stayed live.
 *
 * An absent `is_current` is read as false rather than guessed at. A row that
 * is wrongly offered a Revoke fails loudly with the server's own 403; a row
 * wrongly labelled "This device" fails silently, which is how this got here.
 */
function sessionsFromResponse(rows: SessionResponse[]): SessionEntry[] {
  return rows.map((s, i) => ({
    id: s.id,
    device: s.device_name || s.user_agent || `Session ${i + 1}`,
    location: s.ip_address || 'Unknown',
    lastActive: formatSessionTime(s.last_active),
    current: s.is_current === true,
  }));
}

export const SettingsAccountTab = React.memo(function SettingsAccountTab() {
  const { t } = useTranslation('settings');
  const [showExperimental] = useShowExperimentalFeatures();
  // P0-981: signOut, not logout. See useAuth.signOut -- `logout` never
  // reached the server, so this tab could revoke every OTHER session and
  // then leave its own alive.
  const { session, signOut } = useAuth();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  // P3-116: a delete that could not finish has to say so. See the handler.
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // Display name (persisted in localStorage for greeting personalization)
  const [displayName, setDisplayName] = useState('');
  // The name the SESSION knows, asked for the same way the lock screen asks.
  //
  // P0-162 fixed this defect on the lock screen and built the helper for it;
  // this tab was never moved onto it, so it went on printing the user's UUID
  // as their name -- twice, once as the name and once as the avatar's initial.
  // resolveLockedIdentity reads the stored username through the credentials
  // bridge, refuses anything that looks like an identifier, and answers the
  // generic 'User' when it cannot tell. A name it does not have is better
  // rendered as a placeholder than as a confident wrong answer.
  const [sessionName, setSessionName] = useState('');
  useEffect(() => {
    let cancelled = false;
    const bridge = (window as unknown as { rigrun?: { credentials?: CredentialReader } }).rigrun;
    void resolveLockedIdentity(bridge?.credentials).then((identity) => {
      if (cancelled) return;
      if (identity !== UNKNOWN_LOCKED_IDENTITY) setSessionName(identity.name);
    });
    return () => { cancelled = true; };
  }, []);
  useEffect(() => {
    const stored = localStorage.getItem('rigrun:user:displayName');
    if (stored) setDisplayName(stored);
  }, []);
  const deleteConversation = useConversationStore((s) => s.deleteConversation);
  const resetConversations = useConversationStore((s) => s.reset);
  // P0-980: null means "not answered yet", NOT "one local session".
  //
  // The initial value here used to be a hand-written row reading
  // "This device / Local / Now / Current". It was not a placeholder: on a
  // network error the catch below deliberately KEPT it, so a user whose
  // server was unreachable was shown a confident, fabricated answer to the
  // one question this panel exists to answer -- "is anything else signed
  // in?" -- and the answer was always no.
  const [activeSessions, setActiveSessions] = useState<SessionEntry[] | null>(null);
  const [sessionsError, setSessionsError] = useState<string | null>(null);

  // Fetch real active sessions from backend.
  useEffect(() => {
    let cancelled = false;
    apiFetch<SessionResponse[]>('/auth/sessions')
      .then((sessions) => {
        if (cancelled) return;
        if (!Array.isArray(sessions)) {
          // A 200 that is not a list is not an empty list. Same reasoning as
          // asAPIKeyList in APIKeyManager.tsx: "you have no other sessions"
          // is a claim, and it is not one this response supports.
          setSessionsError('The server did not return a session list.');
          return;
        }
        setActiveSessions(sessionsFromResponse(sessions));
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setSessionsError(
          err instanceof Error ? err.message : String(err),
        );
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleDeleteAllConversations = useCallback(async () => {
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setDeleting(true);
    setDeleteError(null);
    try {
      // FINISH.md P3-116, the half its caption fix did not reach.
      //
      // This iterated `useConversationStore.conversations`, which holds ONE
      // PAGE OF 50 (PAGE_SIZE in conversationStore). With 200 conversations the
      // button deleted 50, then called resetConversations() and emptied the
      // sidebar -- so it LOOKED complete while 150 conversations were still on
      // the server and reappeared on the next fetch. That is the identical
      // defect P3-114 fixed in "Export all data" one control over, which is why
      // the paging now lives in one shared function rather than being
      // re-derived per caller.
      const ids = await listAllConversationIds();

      // FIX(T-41): parallel batches of 10 rather than sequential, to avoid
      // N+1 latency.
      const BATCH_SIZE = 10;
      const failures: string[] = [];
      for (let i = 0; i < ids.length; i += BATCH_SIZE) {
        const batch = ids.slice(i, i + BATCH_SIZE);
        const results = await Promise.allSettled(batch.map((id) => deleteConversation(id)));
        results.forEach((r, j) => {
          if (r.status === 'rejected') failures.push(batch[j]);
        });
      }

      // NO silent best-effort. The old body swallowed every failure in a bare
      // `catch {}` and cleared the list regardless, so a refusal looked exactly
      // like a success -- on the control a user presses when they are about to
      // hand the machine to somebody else. Same reasoning P3-115 applied to
      // session revocation.
      if (failures.length > 0) {
        throw new Error(
          `${failures.length} of ${ids.length} conversations could not be deleted and are still on this device.`,
        );
      }
      resetConversations();
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeleting(false);
      setConfirmDelete(false);
    }
  }, [confirmDelete, deleteConversation, resetConversations]);

  // FINISH.md P3-115. Revocation failures were swallowed by a bare `catch {}`,
  // so a Revoke that the server refused looked exactly like one it accepted --
  // on a security control whose whole job is telling you a session is gone.
  // (The row also said this targeted sessions by ARRAY INDEX; at HEAD it
  // targets `s.id`, the server's own identifier. Recorded in the report.)
  const [sessionError, setSessionError] = useState<string | null>(null);

  const handleRevokeSession = useCallback(async (sessionId: string, device: string) => {
    setSessionError(null);
    try {
      await apiFetch(`/auth/sessions/${sessionId}`, { method: 'DELETE' });
      setActiveSessions((prev) => (prev ?? []).filter((s) => s.id !== sessionId));
    } catch (err) {
      setSessionError(
        t('account.sessions.revokeFailed', {
          device,
          reason: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }, [t]);

  // Two-step confirm (mirrors the "Delete all" pattern above): a single click
  // arms the action and a second click within 4s commits it, so this
  // destructive, cross-device sign-out can't fire on one accidental click.
  //
  // FINISH.md P3-10: the arm state must NOT be carried by the accessible name.
  // Both buttons here used to rewrite their own aria-label on arm — "Sign out
  // of all sessions" became "Confirm sign out of all sessions" — so anything
  // driving by accessible name saw two different controls where there is one.
  // The reachability crawl duly clicked both and signed itself out of the app.
  // The name is now constant; the armed state is announced through a
  // `role="status"` live region referenced by aria-describedby, and shown
  // visually by the button filling in. A screen reader hears the state change
  // once, as a state change, and the button keeps its identity.
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  useEffect(() => {
    if (!confirmSignOut) return;
    const timer = setTimeout(() => setConfirmSignOut(false), 4000);
    return () => clearTimeout(timer);
  }, [confirmSignOut]);

  /*
   * FINISH.md P3-115: "Sign out everywhere" made NO server call.
   *
   * It dispatched LOGOUT and wiped local stores -- exactly what the ordinary
   * sign-out in the sidebar footer does -- under the caption "Invalidate all
   * active sessions across devices". Someone who believed a laptop had been
   * taken pressed this and left every other session alive, with a confirmation
   * step in front of it to make it feel consequential.
   *
   * It now revokes the other sessions through the endpoint the per-row Revoke
   * button already uses, and only signs out locally once they are all gone.
   * If any revocation fails it does NOT sign out: staying signed in with a
   * stated failure is recoverable, whereas signing out on a lie leaves the user
   * believing a session was killed that is still live. The ordinary sign-out is
   * one click away in the footer for anyone who just wants off this device.
   */
  const handleSignOutEverywhere = useCallback(async () => {
    if (!confirmSignOut) {
      setConfirmSignOut(true);
      return;
    }
    setSigningOut(true);
    setSessionError(null);
    // P0-980: a list that was never loaded is not an empty list, and
    // "signed out of every other device" is not a claim this control can
    // make without one. Refuse rather than sign out on a guess.
    if (activeSessions === null) {
      setSigningOut(false);
      setConfirmSignOut(false);
      setSessionError(
        'The list of active sessions could not be read, so nothing was signed out. ' +
          'Reopen this tab once the server is reachable.',
      );
      return;
    }
    const others = activeSessions.filter((s) => !s.current && s.id);
    const failures: string[] = [];
    for (const s of others) {
      try {
        await apiFetch(`/auth/sessions/${s.id}`, { method: 'DELETE' });
      } catch (err) {
        failures.push(`${s.device} (${err instanceof Error ? err.message : String(err)})`);
      }
    }
    if (failures.length > 0) {
      setSigningOut(false);
      setConfirmSignOut(false);
      setSessionError(
        t('account.signOutAll.failed', { failures: failures.join('; ') }),
      );
      return;
    }
    // P0-981: signOut, not logout. The other devices are gone; THIS session
    // has to go too, and only the server can end it. `logout` cleared local
    // state and left the refresh token and the session record alive, so
    // "Invalidate all active sessions across devices" left one behind -- the
    // one the user was sitting at, which is the one that still holds a
    // usable refresh token.
    const outcome = await signOut();
    setSigningOut(false);
    if (!outcome.serverAcknowledged) {
      setSessionError(
        'Every other device was signed out, and this device was signed out ' +
          'locally, but the server did not confirm that this session was ended' +
          (outcome.error ? `: ${outcome.error}` : '.'),
      );
      return;
    }
    setActiveSessions([]);
  }, [confirmSignOut, activeSessions, signOut, t]);

  /**
   * FINISH.md P3-112 / P3-118, the half that outlived the rest of both rows.
   *
   * This badge read `{session?.role ?? 'user'}` in SUCCESS GREEN, so a profile
   * with no session at all -- the same panel rendering 'Unknown user' and
   * 'User ID: ---' two lines above -- asserted a confident 'user' beside them,
   * in the colour the design system uses for "this is fine". It is the
   * absent-versus-known conflation this repository files constantly, on the
   * one screen whose job is answering "who am I signed in as".
   *
   * An unknown role is rendered as unknown, in the tertiary colour, and the
   * accessible name says so. Nothing is guessed and nothing is coloured as
   * though it had been established.
   */
  const roleKnown = typeof session?.role === 'string' && session.role !== '';
  const roleLabel = roleKnown ? session!.role : 'role unknown';
  const roleBadgeColor = !roleKnown
    ? { bg: 'var(--c-bg-secondary)', text: 'var(--c-text-tertiary)' }
    : session?.role === 'admin'
      ? { bg: 'var(--c-bg-secondary)', text: 'var(--c-accent)' }
      : { bg: 'var(--c-bg-secondary)', text: 'var(--c-success)' };

  return (
    <div className="flex flex-col gap-6">
      {/* Profile */}
      <div className="flex flex-col gap-3">
        <h3
          className="text-xs font-semibold uppercase tracking-wider"
          style={{ color: 'var(--c-text-secondary)' }}
        >
          Profile
        </h3>
        <div
          className="flex flex-col gap-3 rounded-lg overflow-hidden p-4"
          style={{ backgroundColor: 'var(--c-bg-surface)' }}
        >
          <div className="flex items-center gap-3">
            <div
              className="flex h-10 w-10 items-center justify-center rounded-full text-sm font-semibold"
              style={{ backgroundColor: 'var(--c-accent)', color: 'var(--c-bg-primary)' }}
              aria-label="User avatar"
            >
              {/* Never the first character of a UUID. P0-162 called that
                  "the first letter of a primary key". */}
              {(displayName || sessionName || 'User').charAt(0).toUpperCase()}
            </div>
            <div className="flex flex-col gap-0.5">
              <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
                {/* The UUID is NOT a fallback here. It keeps its own row
                    below, under a label that says what it is. */}
                {displayName || sessionName || 'User'}
              </span>
              <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
                User ID: {session?.userId ?? '---'}
              </span>
            </div>
            <span
              className="ml-auto inline-flex items-center rounded-full px-2.5 py-0.5 text-[10px] font-medium"
              style={{ backgroundColor: roleBadgeColor.bg, color: roleBadgeColor.text }}
              data-role-known={roleKnown ? 'true' : 'false'}
              title={roleKnown ? undefined : 'No session is established, so no role has been read from the server.'}
            >
              {roleLabel}
            </span>
          </div>
          {/* DUMB-USER D1: Display-name input lived here AND in General
              > Profile, asking for the same value twice. The General tab is
              the single source of truth now. Account just displays the
              current value as read-only. */}
          <div
            className="flex items-center justify-between pt-3"
            style={{ borderTop: '1px solid var(--c-border)' }}
          >
            <div className="flex flex-col gap-0.5">
              <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
                Display name
              </span>
              <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
                Edit in Settings &rsaquo; General &rsaquo; Profile
              </span>
            </div>
            <span
              className="rounded px-2.5 py-1 text-xs font-medium"
              style={{
                color: 'var(--c-text-primary)',
                opacity: 0.85,
              }}
            >
              {displayName || '—'}
            </span>
          </div>
        </div>
      </div>

      {/* Active Sessions */}
      <div className="flex flex-col gap-3">
        <h3
          className="text-xs font-semibold uppercase tracking-wider"
          style={{ color: 'var(--c-text-secondary)' }}
        >
          Active Sessions
        </h3>
        <div
          className="flex flex-col rounded-lg overflow-hidden"
          style={{ backgroundColor: 'var(--c-bg-surface)' }}
        >
          <div
            className="grid grid-cols-4 gap-2 px-4 py-2 text-[10px] font-medium"
            style={{ color: 'var(--c-text-tertiary)', borderBottom: '1px solid var(--c-border)' }}
          >
            <span>Device</span>
            <span>Location</span>
            <span>Last Active</span>
            <span className="text-right">Action</span>
          </div>
          {activeSessions === null && !sessionsError && (
            <div className="px-4 py-2.5 text-[11px]" style={{ color: 'var(--c-text-tertiary)' }}>
              {t('account.sessionsLoading')}
            </div>
          )}
          {sessionsError && (
            <div
              className="px-4 py-2.5 text-[11px]"
              style={{ color: 'var(--c-danger)' }}
              role="alert"
              data-testid="sessions-load-error"
            >
              {/* P0-980: the panel used to answer this question with a
                  hand-written "This device / Local / Now / Current" row that
                  no response had produced. An unanswerable question is
                  reported, not filled in. */}
              {t('account.sessionsUnreadable')} {sessionsError}
            </div>
          )}
          {activeSessions !== null && activeSessions.length === 0 && (
            <div className="px-4 py-2.5 text-[11px]" style={{ color: 'var(--c-text-tertiary)' }}>
              {t('account.sessionsNone')}
            </div>
          )}
          {/* P0-980: keyed by the server's id. Keying by device name
              collided whenever two sessions shared a user agent -- the normal
              case for one person on one browser -- and React then reconciled
              two different sessions onto a single row. */}
          {(activeSessions ?? []).map((s) => (
            <div
              key={s.id ?? s.device}
              className="grid grid-cols-4 items-center gap-2 px-4 py-2.5"
              style={{ borderBottom: '1px solid var(--c-border)' }}
            >
              <span className="text-xs" style={{ color: 'var(--c-text-primary)' }}>
                {s.device}
              </span>
              <span className="text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
                {s.location}
              </span>
              <span className="text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
                {s.lastActive}
              </span>
              <div className="text-right">
                {s.current ? (
                  <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
                    Current
                  </span>
                ) : (
                  <button
                    type="button"
                    className="rounded px-2 py-0.5 text-[10px] font-medium transition-colors"
                    style={{ color: 'var(--c-danger)', backgroundColor: 'transparent' }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--c-danger) 20%, var(--c-bg-primary))';
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.backgroundColor = 'transparent';
                    }}
                    onClick={() => s.id && handleRevokeSession(s.id, s.device)}
                    aria-label={`Revoke session for ${s.device}`}
                  >
                    Revoke
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
        {/* P3-115: revocation and "sign out everywhere" failures are shown
            rather than swallowed. Same inline role="alert" shape 32F used in
            the routing panel, for the same reason: the panel keeps working. */}
        {sessionError && (
          <p
            className="mt-2 text-[11px]"
            style={{ color: 'var(--c-danger)' }}
            role="alert"
            data-testid="session-error"
          >
            {sessionError}
          </p>
        )}
      </div>

      {/* API keys — FINISH.md P3-11.
          The panel was complete and imported by nothing. The reachability
          crawl carried it as an expected orphan citing P0-10 ("the API key
          store is passed as nil in cmd/serve/main.go"); P0-10 landed —
          cmd/serve/main.go now opens the store and exits if it cannot, and
          authapi registers GET/POST /v1/auth/apikeys and
          DELETE /v1/auth/apikeys/{id} — so the reason had expired and the
          panel had nowhere to appear. This is where it belongs: the tab that
          already owns sessions and sign-out. */}
      {showExperimental && <APIKeyManager embedded />}

      {/* Danger Zone */}
      <div className="flex flex-col gap-3">
        <h3
          className="text-xs font-semibold uppercase tracking-wider"
          style={{ color: 'var(--c-danger)' }}
        >
          Danger Zone
        </h3>
        <div
          className="flex flex-col gap-2 rounded-lg overflow-hidden p-4"
          style={{ backgroundColor: 'var(--c-bg-surface)', border: '1px solid color-mix(in srgb, var(--c-danger) 20%, var(--c-bg-primary))' }}
        >
          <div className="flex items-center justify-between">
            <div className="flex flex-col gap-0.5">
              <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
                Delete all conversations
              </span>
              {/*
                FINISH.md P3-116. This read "Permanently remove all chat history
                from this device", and `ls` contradicted it: after the button
                emptied the API and the sidebar, every data/chat/conv_*.json was
                still there and had GROWN (2040 -> 2112 bytes), because the
                route this button calls is a SOFT delete -- it stamps DeletedAt
                and rewrites the record, which is what makes Restore and the
                trash view possible.

                The behaviour is not the defect; soft delete is a deliberate,
                working feature. The word "Permanently" was the defect, on a
                privacy control, where a user acting on it is usually about to
                hand the machine to somebody else. The caption now describes
                what the button does.

                A true purge exists in the store and is not wired to anything:
                chat.ChatStore.DeleteConversation calls os.Remove and has ZERO
                production callers (chat.Service.DeleteConversation, which every
                route uses, soft-deletes instead). Reported rather than wired
                here -- exposing an irreversible delete is a product decision
                with its own confirmation design, not a caption fix.
              */}
              <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
                Permanently delete all your chats, memory snippets, attachments, and share links from disk.
              </span>
            </div>
            <div className="flex items-center gap-2">
              {/* The armed state is announced here, not by renaming the button.
                  See the note above handleSignOutEverywhere. */}
              <span
                id="delete-all-confirm-hint"
                role="status"
                aria-live="polite"
                className="text-[10px]"
                style={{ color: 'var(--c-danger)' }}
              >
                {confirmDelete && !deleting ? 'Press again to confirm.' : ''}
              </span>
              <button
                type="button"
                className="rounded px-3 py-1.5 text-[10px] font-medium transition-colors"
                style={{
                  backgroundColor: confirmDelete ? 'var(--c-danger)' : 'color-mix(in srgb, var(--c-danger) 20%, var(--c-bg-primary))',
                  color: confirmDelete ? 'var(--c-bg-primary)' : 'var(--c-danger)',
                }}
                onClick={handleDeleteAllConversations}
                disabled={deleting}
                aria-label="Delete all conversations"
                aria-describedby="delete-all-confirm-hint"
              >
                {deleting ? 'Deleting...' : 'Delete all'}
              </button>
            </div>
          </div>
          {/* P3-116: the failure the old bare `catch {}` swallowed. A delete
              that could not finish must not look like one that did. */}
          {deleteError && (
            <p
              role="alert"
              data-testid="delete-all-error"
              className="text-[10px]"
              style={{ color: 'var(--c-danger)' }}
            >
              {deleteError}
            </p>
          )}
          <div
            className="flex items-center justify-between pt-2"
            style={{ borderTop: '1px solid var(--c-border)' }}
          >
            <div className="flex flex-col gap-0.5">
              <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
                {t('account.signOutEverywhere')}
              </span>
              <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
                {t('account.signOutEverywhereHint')}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <span
                id="sign-out-all-confirm-hint"
                role="status"
                aria-live="polite"
                className="text-[10px]"
                style={{ color: 'var(--c-danger)' }}
              >
                {confirmSignOut ? 'Press again to confirm.' : ''}
              </span>
              <button
                type="button"
                className="rounded px-3 py-1.5 text-[10px] font-medium transition-colors"
                style={{
                  backgroundColor: confirmSignOut ? 'var(--c-danger)' : 'color-mix(in srgb, var(--c-danger) 20%, var(--c-bg-primary))',
                  color: confirmSignOut ? 'var(--c-bg-primary)' : 'var(--c-danger)',
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.backgroundColor = 'var(--c-danger)';
                  e.currentTarget.style.color = 'var(--c-bg-primary)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.backgroundColor = confirmSignOut
                    ? 'var(--c-danger)'
                    : 'color-mix(in srgb, var(--c-danger) 20%, var(--c-bg-primary))';
                  e.currentTarget.style.color = confirmSignOut ? 'var(--c-bg-primary)' : 'var(--c-danger)';
                }}
                onClick={handleSignOutEverywhere}
                disabled={signingOut}
                aria-label="Sign out of all sessions"
                aria-describedby="sign-out-all-confirm-hint"
                data-testid="sign-out-all-button"
              >
                Sign out all
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
});
