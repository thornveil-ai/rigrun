// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { apiFetch } from '@/lib/api';
import { useTranslation } from '@/lib/use-translation';
import { useFocusTrap } from '@/hooks/use-focus-trap';
import { useModalEscape } from '@/hooks/use-modal-layer';
import { FeatureTierTag } from '@/components/feature-tier-tag';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * The shape of authapi.APIKeyView -- the server's WIRE type for a key.
 *
 * FINISH.md P0-980/P0-982. Two things changed under this interface and both
 * were invisible from here:
 *
 *   1. The endpoint used to marshal auth.APIKey, the STORAGE record, whose
 *      `key_hash` (SHA-256 of the full credential) and `user_id` were in
 *      every response body. This interface does not declare them, and
 *      TypeScript drops an undeclared field in silence -- which is exactly
 *      why nobody noticed a credential digest on the wire.
 *
 *   2. `expires_at` and `last_used_at` were non-pointer time.Time fields
 *      tagged `,omitempty` on the Go side. That tag does not omit a struct,
 *      so a key that NEVER EXPIRES arrived as "0001-01-01T00:00:00Z" and
 *      getKeyStatus below -- `new Date(expires_at) < new Date()` -- called it
 *      EXPIRED. Every non-expiring key in the product carried an "expired"
 *      badge, and a never-used key read "Jan 1, 1, 12:00 AM".
 *
 * They are `string | null` rather than optional: the server always sends the
 * key, and `null` is what "never" looks like. An optional field would make
 * absent and null two states for one fact.
 */
interface APIKeyInfo {
  id: string;
  name: string;
  key_prefix: string;
  scopes: string[];
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  revoked: boolean;
  revoked_at: string | null;
}

interface CreateAPIKeyRequest {
  name: string;
  scopes: string[];
  expires_at?: string;
}

interface CreateAPIKeyResponse {
  key: string;
  key_info: APIKeyInfo;
}

interface APIKeyManagerProps {
  /**
   * Override the API base. Leave unset: apiFetch resolves the live backend
   * URL itself, which is what Remote and Shared modes depend on.
   */
  apiBaseUrl?: string;
  accessToken?: string;
  /**
   * Render as a section of a larger page rather than as a page of its own.
   *
   * FINISH.md P3-11 put this panel inside the Settings > Account tab, which
   * already centres and pads its own content and heads its sections with h3.
   * Standalone it keeps the page treatment it was written with.
   */
  embedded?: boolean;
}

// ---------------------------------------------------------------------------
// Available scopes
// ---------------------------------------------------------------------------

/**
 * FINISH.md P0-1160. This list used to be `chat:read`, `chat:write`,
 * `models:read`, `files:read` and `files:write` — FIVE VALUES THIS SERVER HAS
 * NEVER BEEN ABLE TO GRANT. No route gate consults any of them and no login
 * mints any of them, so the panel offered a vocabulary with no overlap at all
 * with `claims.Perms`, the one field a scope actually travels in.
 *
 * It failed in two opposite directions and the second is the dangerous one:
 *
 *   - a non-administrator who ticked ANY box got 403, because
 *     `authorizeRequestedScopes` compares the request with `claims.Perms` and a
 *     login puts `["read","write"]` there;
 *   - ticking NOTHING minted a key carrying `read` and `write` — broader than
 *     anything the checkboxes named — and nothing on screen said so. A control
 *     that offers narrowing and silently widens is worse than no control.
 *
 * The values below are now a registered SUBSET of `auth.GrantableScopes`
 * (go-server/internal/auth/scopes.go), gated by
 * `.github/scripts/check-contract-enums.mjs` as `apikey.scope`. Adding a member
 * there fails that gate until this list is decided about, which is the point:
 * the defect was never the five wrong strings, it was that nothing compared
 * them with anything.
 *
 * Two members are deliberately omitted and the gate records why:
 *   - `admin` — a checkbox that hands its bearer administrator is not a
 *     checkbox. The server still refuses it to non-administrators.
 *   - `manage_users` — minted only by the OIDC role mapping; no route consults
 *     it, so a box for it would be a box that does nothing.
 *
 * The labels stay literal rather than moving to `t()` on purpose: the scope
 * VALUES are wire identifiers, and the surrounding 34 strings in this file are
 * the i18n baseline's business, not this row's.
 */
const AVAILABLE_SCOPES = [
  { value: 'read', label: 'Read', description: 'Baseline read access. Every account already holds this.' },
  { value: 'write', label: 'Write', description: 'Baseline write access. Every account already holds this.' },
  { value: 'files', label: 'Files', description: 'Upload, download, list and delete files' },
  { value: 'tools', label: 'Tools', description: 'Run tools and the code sandbox' },
  { value: 'apikeys', label: 'API keys', description: 'Create and revoke API keys' },
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * FINISH.md P0-285. `apiFetch<APIKeyInfo[]>` is an UNCHECKED ASSERTION, not a
 * validation — it tells `tsc` what to believe about a value nobody looked at.
 * `setKeys(data)` then put whatever arrived into state and `keys.length` /
 * `keys.map(...)` ran on it INSIDE RENDER, so a non-array 200 threw a
 * `TypeError` during rendering and the boundary above replaced the whole app.
 *
 * This is [[P3-400]]'s defect with a different method name, and it is checked
 * at the boundary once for the same reason: the shape is a property of the
 * RESPONSE, so a guard at each of the two render sites guarantees the third
 * reader reintroduces it.
 *
 * NOTHING IS COERCED AND NOTHING IS DROPPED. A response that is not a list of
 * objects is REFUSED whole — it is not filtered down to the rows that happen
 * to parse, because a filtered list renders as a shorter but plausible set of
 * keys, and "you have two API keys" is a claim. `null` here means "the server
 * did not answer this question", and the caller says so on screen instead of
 * rendering an empty table that reads as "you have no keys".
 */
function asAPIKeyList(data: unknown): APIKeyInfo[] | null {
  if (!Array.isArray(data)) return null;
  for (const row of data) {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) return null;
  }
  return data as APIKeyInfo[];
}

function formatDate(dateStr?: string | null): string {
  if (!dateStr) return 'Never';
  const date = new Date(dateStr);
  // P0-982: an unparseable timestamp says so. It does not become today.
  if (Number.isNaN(date.getTime())) return 'Unknown';
  return date.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function getKeyStatus(key: APIKeyInfo): 'active' | 'expired' | 'revoked' {
  if (key.revoked) return 'revoked';
  if (key.expires_at && new Date(key.expires_at) < new Date()) return 'expired';
  return 'active';
}

function statusBadgeClasses(status: 'active' | 'expired' | 'revoked'): string {
  switch (status) {
    case 'active':
      return 'bg-tier-local/15 text-tier-local border-tier-local/30';
    case 'expired':
      return 'bg-security-consentAmber/15 text-security-consentAmberDark border-security-consentAmber/30';
    case 'revoked':
      return '';
  }
}

function statusBadgeStyle(status: 'active' | 'expired' | 'revoked'): React.CSSProperties {
  if (status === 'revoked') {
    return {
      backgroundColor: 'rgba(239, 68, 68, 0.15)',
      color: 'var(--c-danger)',
      borderColor: 'rgba(239, 68, 68, 0.3)',
    };
  }
  return {};
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

// FINISH.md P0-984. The default was the LITERAL string '/api/v1', and it is
// passed to apiFetch as `baseUrl`, which apiFetch uses VERBATIM: `baseUrl ??
// getApiBaseLive()`. So this panel — alone among every call site in the app
// — addressed the renderer's own origin instead of the configured backend.
//
// It worked only where a dev proxy rewrites /api/v1. In packaged Electron,
// and in Remote or Shared backend mode, getApiBaseLive() returns
// `${getBackendUrl()}/api/v1` and this returned a path relative to the app
// shell, so Settings > Account > API Keys reported a load failure on the
// exact configurations the product ships in.
//
// Undefined, not a literal: apiFetch already knows where the backend is.
export function APIKeyManager({ apiBaseUrl, accessToken, embedded = false }: APIKeyManagerProps) {
  const { t } = useTranslation('settings');
  const [keys, setKeys] = useState<APIKeyInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Create modal state
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [newKeyName, setNewKeyName] = useState('');
  const [newKeyScopes, setNewKeyScopes] = useState<Set<string>>(new Set());
  const [newKeyExpiry, setNewKeyExpiry] = useState('');
  const [creating, setCreating] = useState(false);

  // Created key display state
  const [createdKey, setCreatedKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  // Revoke confirmation state
  const [revokeTarget, setRevokeTarget] = useState<APIKeyInfo | null>(null);
  const [revoking, setRevoking] = useState(false);

  // Hover states
  const [createBtnHover, setCreateBtnHover] = useState(false);
  const [copyBtnHover, setCopyBtnHover] = useState(false);
  const [dismissHover, setDismissHover] = useState(false);
  const [hoveredRowId, setHoveredRowId] = useState<string | null>(null);
  const [revokeRowHoverId, setRevokeRowHoverId] = useState<string | null>(null);
  const [cancelBtnHover, setCancelBtnHover] = useState(false);
  const [createKeyBtnHover, setCreateKeyBtnHover] = useState(false);
  const [revokeCancelHover, setRevokeCancelHover] = useState(false);
  const [revokeConfirmHover, setRevokeConfirmHover] = useState(false);
  const [scopeHoverId, setScopeHoverId] = useState<string | null>(null);

  const fetchOpts = useMemo(() => ({
    token: accessToken ?? null,
    baseUrl: apiBaseUrl,
  }), [accessToken, apiBaseUrl]);

  // Fetch keys
  const fetchKeys = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await apiFetch<unknown>('/auth/apikeys', fetchOpts);
      // P0-285. See asAPIKeyList. The old line was `setKeys(data)`.
      const list = asAPIKeyList(data);
      if (list === null) {
        setKeys([]);
        setError(t('account.apiKeys.unexpectedShape'));
        return;
      }
      setKeys(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load API keys');
    } finally {
      setLoading(false);
    }
  }, [fetchOpts, t]);

  useEffect(() => {
    fetchKeys();
  }, [fetchKeys]);

  // Create key
  const handleCreate = useCallback(async () => {
    if (!newKeyName.trim()) return;
    setCreating(true);
    setError(null);
    try {
      const body: CreateAPIKeyRequest = {
        name: newKeyName.trim(),
        scopes: Array.from(newKeyScopes),
      };
      if (newKeyExpiry) {
        body.expires_at = new Date(newKeyExpiry).toISOString();
      }
      const data = await apiFetch<CreateAPIKeyResponse>('/auth/apikeys', {
        ...fetchOpts,
        method: 'POST',
        body: JSON.stringify(body),
      });
      setCreatedKey(data.key);
      setShowCreateModal(false);
      setNewKeyName('');
      setNewKeyScopes(new Set());
      setNewKeyExpiry('');
      await fetchKeys();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create API key');
    } finally {
      setCreating(false);
    }
  }, [newKeyName, newKeyScopes, newKeyExpiry, fetchOpts, fetchKeys]);

  // Copy key to clipboard
  const handleCopy = useCallback(async () => {
    if (!createdKey) return;
    try {
      await navigator.clipboard.writeText(createdKey);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // BUG FIX: Do NOT insert the API key into the DOM via execCommand fallback.
      // That exposes the secret to DOM inspection and extensions.
      // Instead, inform the user to copy manually.
      setError('Clipboard unavailable. Please select and copy the key manually.');
    }
  }, [createdKey]);

  // Revoke key
  const handleRevoke = useCallback(async () => {
    if (!revokeTarget) return;
    setRevoking(true);
    setError(null);
    try {
      await apiFetch<void>(`/auth/apikeys/${revokeTarget.id}`, {
        ...fetchOpts,
        method: 'DELETE',
      });
      setRevokeTarget(null);
      await fetchKeys();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to revoke API key');
    } finally {
      setRevoking(false);
    }
  }, [revokeTarget, fetchOpts, fetchKeys]);

  // Toggle scope
  const toggleScope = useCallback((scope: string) => {
    setNewKeyScopes((prev) => {
      const next = new Set(prev);
      if (next.has(scope)) {
        next.delete(scope);
      } else {
        next.add(scope);
      }
      return next;
    });
  }, []);

  return (
    <div className={embedded ? '' : 'max-w-4xl mx-auto p-6'}>
      <div className={`flex items-center justify-between ${embedded ? 'mb-3' : 'mb-6'}`}>
        <div>
          <div className="flex items-center gap-2">
            {embedded ? (
              <h3 className="text-xs font-semibold uppercase tracking-wider" style={{ color: 'var(--c-text-secondary)' }}>
                API Keys
              </h3>
            ) : (
              <h2 className="text-2xl font-bold" style={{ color: 'var(--c-text-primary)' }}>API Keys</h2>
            )}
            <FeatureTierTag featureId="account-api-keys" />
          </div>
          <p className={`${embedded ? 'text-[10px] mt-1' : 'text-sm mt-1'}`} style={{ color: 'var(--c-text-secondary)' }}>
            Manage your API keys for programmatic access to RigRun.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowCreateModal(true)}
          onMouseEnter={() => setCreateBtnHover(true)}
          onMouseLeave={() => setCreateBtnHover(false)}
          className="px-4 py-2 rounded-lg transition-colors duration-150 font-medium text-sm"
          style={{
            backgroundColor: createBtnHover ? 'var(--c-accent-hover)' : 'var(--c-accent)',
            color: 'var(--c-bg-primary)',
          }}
        >
          Create New Key
        </button>
      </div>

      {/* Error banner */}
      {error && (
        <div
          className="mb-4 p-3 rounded-lg text-sm"
          style={{
            backgroundColor: 'rgba(239, 68, 68, 0.1)',
            border: '1px solid rgba(239, 68, 68, 0.2)',
            color: 'var(--c-danger)',
          }}
        >
          {error}
        </div>
      )}

      {/* Created key banner */}
      {createdKey && (
        <div className="mb-4 p-4 bg-security-consentAmber/10 border-2 border-security-consentAmber/40 rounded-lg">
          <p className="text-sm font-semibold text-security-consentAmberDark mb-2">
            Your new API key (this will not be shown again):
          </p>
          <div className="flex items-center gap-2">
            <code
              className="flex-1 px-3 py-2 rounded text-sm font-mono break-all"
              style={{
                backgroundColor: 'var(--c-bg-primary)',
                border: '1px solid var(--c-border)',
                color: 'var(--c-text-primary)',
              }}
            >
              {createdKey}
            </code>
            <button
              onClick={handleCopy}
              onMouseEnter={() => setCopyBtnHover(true)}
              onMouseLeave={() => setCopyBtnHover(false)}
              className="px-3 py-2 rounded transition-colors duration-150 text-sm font-medium whitespace-nowrap"
              style={{
                backgroundColor: copyBtnHover ? 'var(--c-bg-hover)' : 'var(--c-bg-secondary)',
                color: 'var(--c-text-primary)',
              }}
            >
              {copied ? 'Copied!' : 'Copy'}
            </button>
          </div>
          <button
            onClick={() => setCreatedKey(null)}
            onMouseEnter={() => setDismissHover(true)}
            onMouseLeave={() => setDismissHover(false)}
            className="mt-2 text-xs underline transition-colors duration-150"
            style={{
              color: dismissHover ? 'var(--c-text-primary)' : 'var(--c-text-secondary)',
            }}
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Keys table */}
      {loading ? (
        <div className="text-center py-12" style={{ color: 'var(--c-text-secondary)' }}>Loading API keys...</div>
      ) : error ? (
        // P0-285. "No API keys yet" is a CLAIM ABOUT THE ACCOUNT, and it must
        // not be made on the strength of a request that failed or answered in
        // a shape this panel refused. The error block above already says what
        // happened; an empty-state beside it would contradict it.
        null
      ) : keys.length === 0 ? (
        <div
          className="text-center py-12 border-dashed rounded-lg"
          style={{ color: 'var(--c-text-secondary)', borderWidth: '1px', borderColor: 'var(--c-border)' }}
        >
          No API keys yet. Create one to get started.
        </div>
      ) : (
        <div className="overflow-x-auto rounded-lg" style={{ border: '1px solid var(--c-border)' }}>
          <table className="w-full text-sm">
            <thead style={{ backgroundColor: 'var(--c-bg-secondary)' }}>
              <tr>
                <th className="text-left px-4 py-3 font-medium" style={{ color: 'var(--c-text-primary)' }}>Name</th>
                <th className="text-left px-4 py-3 font-medium" style={{ color: 'var(--c-text-primary)' }}>Key Prefix</th>
                <th className="text-left px-4 py-3 font-medium" style={{ color: 'var(--c-text-primary)' }}>Scopes</th>
                <th className="text-left px-4 py-3 font-medium" style={{ color: 'var(--c-text-primary)' }}>Created</th>
                <th className="text-left px-4 py-3 font-medium" style={{ color: 'var(--c-text-primary)' }}>Last Used</th>
                <th className="text-left px-4 py-3 font-medium" style={{ color: 'var(--c-text-primary)' }}>Status</th>
                <th className="text-right px-4 py-3 font-medium" style={{ color: 'var(--c-text-primary)' }}>Actions</th>
              </tr>
            </thead>
            <tbody style={{ borderColor: 'var(--c-border)' }}>
              {keys.map((key) => {
                const status = getKeyStatus(key);
                return (
                  <tr
                    key={key.id}
                    onMouseEnter={() => setHoveredRowId(key.id)}
                    onMouseLeave={() => setHoveredRowId(null)}
                    className="transition-colors duration-150"
                    style={{
                      backgroundColor: hoveredRowId === key.id ? 'var(--c-bg-secondary)' : undefined,
                      borderBottom: '1px solid var(--c-border)',
                    }}
                  >
                    <td className="px-4 py-3 font-medium" style={{ color: 'var(--c-text-primary)' }}>{key.name}</td>
                    <td className="px-4 py-3 font-mono text-xs" style={{ color: 'var(--c-text-secondary)' }}>
                      {key.key_prefix}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap gap-1">
                        {key.scopes?.map((scope) => (
                          <span
                            key={scope}
                            className="px-2 py-0.5 rounded text-xs"
                            style={{
                              backgroundColor: 'var(--c-bg-secondary)',
                              color: 'var(--c-text-secondary)',
                            }}
                          >
                            {scope}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td className="px-4 py-3" style={{ color: 'var(--c-text-secondary)' }}>{formatDate(key.created_at)}</td>
                    <td className="px-4 py-3" style={{ color: 'var(--c-text-secondary)' }}>{formatDate(key.last_used_at)}</td>
                    <td className="px-4 py-3">
                      <span
                        className={`inline-block px-2 py-0.5 rounded border text-xs font-medium capitalize ${statusBadgeClasses(status)}`}
                        style={statusBadgeStyle(status)}
                      >
                        {status}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right">
                      {status === 'active' && (
                        <button
                          onClick={() => setRevokeTarget(key)}
                          onMouseEnter={() => setRevokeRowHoverId(key.id)}
                          onMouseLeave={() => setRevokeRowHoverId(null)}
                          className="text-sm font-medium transition-colors duration-150"
                          style={{
                            color: revokeRowHoverId === key.id ? 'rgba(239, 68, 68, 0.8)' : 'var(--c-danger)',
                          }}
                        >
                          Revoke
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Create modal */}
      {showCreateModal && (
        <CreateKeyDialog
          newKeyName={newKeyName}
          setNewKeyName={setNewKeyName}
          newKeyScopes={newKeyScopes}
          toggleScope={toggleScope}
          scopeHoverId={scopeHoverId}
          setScopeHoverId={setScopeHoverId}
          newKeyExpiry={newKeyExpiry}
          setNewKeyExpiry={setNewKeyExpiry}
          creating={creating}
          cancelBtnHover={cancelBtnHover}
          setCancelBtnHover={setCancelBtnHover}
          createKeyBtnHover={createKeyBtnHover}
          setCreateKeyBtnHover={setCreateKeyBtnHover}
          onClose={() => setShowCreateModal(false)}
          onCancel={() => {
            setShowCreateModal(false);
            setNewKeyName('');
            setNewKeyScopes(new Set());
            setNewKeyExpiry('');
          }}
          onCreate={handleCreate}
        />
      )}

      {/* Revoke confirmation dialog */}
      {revokeTarget && (
        <RevokeKeyDialog
          targetName={revokeTarget.name}
          revoking={revoking}
          revokeCancelHover={revokeCancelHover}
          setRevokeCancelHover={setRevokeCancelHover}
          revokeConfirmHover={revokeConfirmHover}
          setRevokeConfirmHover={setRevokeConfirmHover}
          onClose={() => setRevokeTarget(null)}
          onRevoke={handleRevoke}
        />
      )}
    </div>
  );
}

interface CreateKeyDialogProps {
  newKeyName: string;
  setNewKeyName: (v: string) => void;
  newKeyScopes: Set<string>;
  toggleScope: (value: string) => void;
  scopeHoverId: string | null;
  setScopeHoverId: (v: string | null) => void;
  newKeyExpiry: string;
  setNewKeyExpiry: (v: string) => void;
  creating: boolean;
  cancelBtnHover: boolean;
  setCancelBtnHover: (v: boolean) => void;
  createKeyBtnHover: boolean;
  setCreateKeyBtnHover: (v: boolean) => void;
  onClose: () => void;
  onCancel: () => void;
  onCreate: () => void;
}

function CreateKeyDialog({
  newKeyName,
  setNewKeyName,
  newKeyScopes,
  toggleScope,
  scopeHoverId,
  setScopeHoverId,
  newKeyExpiry,
  setNewKeyExpiry,
  creating,
  cancelBtnHover,
  setCancelBtnHover,
  createKeyBtnHover,
  setCreateKeyBtnHover,
  onClose,
  onCancel,
  onCreate,
}: CreateKeyDialogProps) {
  const { t } = useTranslation('settings');
  const panelRef = useRef<HTMLDivElement>(null);
  const layer = useFocusTrap(panelRef, true);
  useModalEscape(true, onClose, layer);

  return createPortal(
    <div
      className="fixed inset-0 flex items-center justify-center z-50"
      style={{ backgroundColor: 'rgba(0, 0, 0, 0.8)' }}
      role="dialog"
      aria-modal="true"
      aria-label="Create New API Key"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        ref={panelRef}
        className="rounded-xl shadow-large p-6 w-full max-w-md mx-4"
        style={{
          backgroundColor: 'var(--c-bg-surface)',
          border: '1px solid var(--c-border)',
        }}
      >
        <h3 className="text-lg font-bold mb-4" style={{ color: 'var(--c-text-primary)' }}>Create New API Key</h3>

        <label className="block mb-3">
          <span className="text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>Key Name</span>
          <input
            type="text"
            value={newKeyName}
            onChange={(e) => setNewKeyName(e.target.value)}
            placeholder="e.g., CI/CD Pipeline"
            className="mt-1 block w-full px-3 py-2 rounded-lg text-sm outline-none transition-colors duration-150"
            style={{
              border: '1px solid var(--c-border)',
              backgroundColor: 'var(--c-bg-primary)',
              color: 'var(--c-text-primary)',
            }}
          />
        </label>

        <fieldset className="mb-3">
          <legend className="text-sm font-medium mb-2" style={{ color: 'var(--c-text-primary)' }}>Scopes</legend>
          <div className="space-y-2">
            {AVAILABLE_SCOPES.map((scope) => (
              <label
                key={scope.value}
                onMouseEnter={() => setScopeHoverId(scope.value)}
                onMouseLeave={() => setScopeHoverId(null)}
                className="flex items-start gap-2 p-2 rounded cursor-pointer transition-colors duration-150"
                style={{
                  backgroundColor: scopeHoverId === scope.value ? 'var(--c-bg-secondary)' : undefined,
                }}
              >
                <input
                  type="checkbox"
                  checked={newKeyScopes.has(scope.value)}
                  onChange={() => toggleScope(scope.value)}
                  className="mt-0.5 rounded"
                  style={{ accentColor: 'var(--c-accent)', borderColor: 'var(--c-border)' }}
                />
                <div>
                  <div className="text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>{scope.label}</div>
                  <div className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>{scope.description}</div>
                </div>
              </label>
            ))}
          </div>
          {newKeyScopes.size === 0 && (
            <p
              className="mt-2 text-xs"
              style={{ color: 'var(--c-text-secondary)' }}
              data-testid="apikey-inherits-notice"
            >
              {t('account.apiKeys.noScopesInherits')}
            </p>
          )}
        </fieldset>

        <label className="block mb-4">
          <span className="text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>
            Expiration Date (optional)
          </span>
          <input
            type="datetime-local"
            value={newKeyExpiry}
            onChange={(e) => setNewKeyExpiry(e.target.value)}
            className="mt-1 block w-full px-3 py-2 rounded-lg text-sm outline-none transition-colors duration-150"
            style={{
              border: '1px solid var(--c-border)',
              backgroundColor: 'var(--c-bg-primary)',
              color: 'var(--c-text-primary)',
            }}
          />
        </label>

        <div className="flex justify-end gap-3">
          <button
            onClick={onCancel}
            onMouseEnter={() => setCancelBtnHover(true)}
            onMouseLeave={() => setCancelBtnHover(false)}
            className="px-4 py-2 text-sm rounded-lg transition-colors duration-150"
            style={{
              color: 'var(--c-text-primary)',
              backgroundColor: cancelBtnHover ? 'var(--c-bg-hover)' : 'var(--c-bg-secondary)',
            }}
          >
            Cancel
          </button>
          <button
            onClick={onCreate}
            disabled={creating || !newKeyName.trim()}
            onMouseEnter={() => setCreateKeyBtnHover(true)}
            onMouseLeave={() => setCreateKeyBtnHover(false)}
            className="px-4 py-2 text-sm rounded-lg transition-colors duration-150 disabled:opacity-50 disabled:cursor-not-allowed font-medium"
            style={{
              color: 'var(--c-bg-primary)',
              backgroundColor: createKeyBtnHover ? 'var(--c-accent-hover)' : 'var(--c-accent)',
            }}
          >
            {creating ? 'Creating...' : 'Create Key'}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

interface RevokeKeyDialogProps {
  targetName: string;
  revoking: boolean;
  revokeCancelHover: boolean;
  setRevokeCancelHover: (v: boolean) => void;
  revokeConfirmHover: boolean;
  setRevokeConfirmHover: (v: boolean) => void;
  onClose: () => void;
  onRevoke: () => void;
}

function RevokeKeyDialog({
  targetName,
  revoking,
  revokeCancelHover,
  setRevokeCancelHover,
  revokeConfirmHover,
  setRevokeConfirmHover,
  onClose,
  onRevoke,
}: RevokeKeyDialogProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const layer = useFocusTrap(panelRef, true);
  useModalEscape(true, onClose, layer);

  return createPortal(
    <div
      className="fixed inset-0 flex items-center justify-center z-50"
      style={{ backgroundColor: 'rgba(0, 0, 0, 0.8)' }}
      role="dialog"
      aria-modal="true"
      aria-label="Revoke API Key confirmation"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        ref={panelRef}
        className="rounded-xl shadow-large p-6 w-full max-w-sm mx-4"
        style={{
          backgroundColor: 'var(--c-bg-surface)',
          border: '1px solid var(--c-border)',
        }}
      >
        <h3 className="text-lg font-bold mb-2" style={{ color: 'var(--c-text-primary)' }}>Revoke API Key</h3>
        <p className="text-sm mb-1" style={{ color: 'var(--c-text-secondary)' }}>
          Are you sure you want to revoke{' '}
          <span className="font-semibold" style={{ color: 'var(--c-text-primary)' }}>{targetName}</span>?
        </p>
        <p className="text-sm mb-4" style={{ color: 'var(--c-danger)' }}>
          This action cannot be undone. Any applications using this key will lose access.
        </p>
        <div className="flex justify-end gap-3">
          <button
            onClick={onClose}
            onMouseEnter={() => setRevokeCancelHover(true)}
            onMouseLeave={() => setRevokeCancelHover(false)}
            className="px-4 py-2 text-sm rounded-lg transition-colors duration-150"
            style={{
              color: 'var(--c-text-primary)',
              backgroundColor: revokeCancelHover ? 'var(--c-bg-hover)' : 'var(--c-bg-secondary)',
            }}
          >
            Cancel
          </button>
          <button
            onClick={onRevoke}
            disabled={revoking}
            onMouseEnter={() => setRevokeConfirmHover(true)}
            onMouseLeave={() => setRevokeConfirmHover(false)}
            className="px-4 py-2 text-sm rounded-lg transition-colors duration-150 disabled:opacity-50 font-medium"
            style={{
              color: 'var(--c-bg-primary)',
              backgroundColor: revokeConfirmHover ? 'rgba(239, 68, 68, 0.9)' : 'var(--c-danger)',
            }}
          >
            {revoking ? 'Revoking...' : 'Revoke Key'}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
