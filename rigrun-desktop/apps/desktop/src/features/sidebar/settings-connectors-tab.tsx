// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { PreviewNote } from './preview-note';
import { FeatureTierTag } from '@/components/feature-tier-tag';
import { useFocusTrap } from '@/hooks/use-focus-trap';
import { useModalEscape } from '@/hooks/use-modal-layer';
import { useConnectorsStore } from '@/stores/connectorsStore';
import type { Connector, ConnectorCategory } from '@/stores/connectorsStore';

// ---------------------------------------------------------------------------
// SettingsConnectorsTab
//
// MCP-compatible connector management. Shows built-in connectors with
// connect/disconnect buttons, a marketplace browser, and custom connector
// registration.
// ---------------------------------------------------------------------------

export const SettingsConnectorsTab = React.memo(function SettingsConnectorsTab() {
  const connectors = useConnectorsStore((s) => s.connectors);
  const showMarketplace = useConnectorsStore((s) => s.showMarketplace);
  const showCustomDialog = useConnectorsStore((s) => s.showCustomDialog);
  const connectConnector = useConnectorsStore((s) => s.connectConnector);
  const disconnectConnector = useConnectorsStore((s) => s.disconnectConnector);
  const setShowMarketplace = useConnectorsStore((s) => s.setShowMarketplace);
  const setShowCustomDialog = useConnectorsStore((s) => s.setShowCustomDialog);
  const addCustomConnector = useConnectorsStore((s) => s.addCustomConnector);
  const removeConnector = useConnectorsStore((s) => s.removeConnector);

  const fetchConnectors = useConnectorsStore((s) => s.fetchConnectors);
  useEffect(() => { fetchConnectors(); }, [fetchConnectors]);

  // FINISH.md P3-115. The store has always set an `error` string -- clicking
  // Connect on any of the six built-ins sets
  // "<name> integration is not yet implemented" -- and the word "error" did not
  // appear once in this file. Nothing else subscribed to it either, so six
  // buttons swallowed every click in silence. Rendered here, in the same
  // inline role="alert" shape 32F used for the routing panel's save failures.
  const connectError = useConnectorsStore((s) => s.error);

  const builtInConnectors = useMemo(
    () => connectors.filter((c) => c.type === 'builtin'),
    [connectors],
  );

  const customConnectors = useMemo(
    () => connectors.filter((c) => c.type === 'custom'),
    [connectors],
  );

  return (
    <div className="flex flex-col gap-6">
      {/* Honest labeling (PR#46 review, then FINISH.md P0-206): connector CRUD
          works, no OAuth flow is offered in v1, and nothing in the send path
          consumes connector data. The note now says COMING LATER rather than
          describing a broken feature, because the six built-ins below no longer
          offer a control that cannot finish — see ComingLaterBadge. */}
      <PreviewNote detail="Connectors are coming later. Adding a custom MCP server stores its configuration only; the six built-in connectors are not built yet and cannot be started from here; and nothing on this tab pulls outside data into a conversation in this build." />
      {connectError && (
        <p
          className="rounded-md px-3 py-2 text-[11px]"
          style={{
            color: 'var(--c-danger, #EF5350)',
            backgroundColor: 'color-mix(in srgb, #EF5350 8%, transparent)',
          }}
          role="alert"
          data-testid="connectors-error"
        >
          {connectError}
        </p>
      )}
      {/* Header */}
      <div className="flex flex-col gap-2">
        <p className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
          Allow the AI to reference other apps and services for more context.
          Connectors use the open MCP (Model Context Protocol) standard.
        </p>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => setShowMarketplace(true)}
            className="flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[10px] font-medium transition-colors"
            style={{ backgroundColor: 'var(--c-bg-hover)', color: 'var(--c-accent)' }}
            onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = 'var(--c-bg-secondary)'; }}
            onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = 'var(--c-bg-hover)'; }}
          >
            <svg className="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="11" cy="11" r="8" strokeWidth="2" />
              <path d="M21 21l-4.35-4.35" strokeWidth="2" strokeLinecap="round" />
            </svg>
            Browse connectors
          </button>
          <button
            type="button"
            onClick={() => setShowCustomDialog(true)}
            className="flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[10px] font-medium transition-colors"
            style={{ backgroundColor: 'var(--c-bg-hover)', color: 'var(--c-text-primary)' }}
            onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = 'var(--c-bg-secondary)'; }}
            onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = 'var(--c-bg-hover)'; }}
          >
            <svg className="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
            </svg>
            Add custom connector
          </button>
        </div>
      </div>

      {/* Built-in connectors */}
      <div className="flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <h3
            className="text-xs font-semibold uppercase tracking-wider"
            style={{ color: 'var(--c-text-secondary)' }}
          >
            Available Connectors
          </h3>
          <FeatureTierTag featureId="connectors" />
        </div>
        <div
          className="flex flex-col rounded-lg overflow-hidden"
          style={{ backgroundColor: 'var(--c-bg-surface)' }}
        >
          {/* FINISH.md P0-206. No `onConnect` is passed for a built-in, and
              ConnectorRow offers no control for one either: a built-in cannot
              be connected in v1 (there is no OAuth flow and nothing consumes
              connector data), so the launch-correct behaviour is not to offer
              the start of something that cannot finish. P3-115 made the six
              buttons SAY what happened; this removes the six buttons. */}
          {builtInConnectors.map((connector) => (
            <ConnectorRow key={connector.id} connector={connector} />
          ))}
        </div>
      </div>

      {/* Custom connectors */}
      {customConnectors.length > 0 && (
        <div className="flex flex-col gap-3">
          <h3
            className="text-xs font-semibold uppercase tracking-wider"
            style={{ color: 'var(--c-text-secondary)' }}
          >
            Custom Connectors
          </h3>
          <div
            className="flex flex-col rounded-lg overflow-hidden"
            style={{ backgroundColor: 'var(--c-bg-surface)' }}
          >
            {customConnectors.map((connector) => (
              <ConnectorRow
                key={connector.id}
                connector={connector}
                onConnect={() => connectConnector(connector.id)}
                onDisconnect={() => disconnectConnector(connector.id)}
                onRemove={() => removeConnector(connector.id)}
              />
            ))}
          </div>
        </div>
      )}

      {/* MCP info */}
      <div
        className="flex items-start gap-3 rounded-lg px-4 py-3"
        style={{ backgroundColor: 'var(--c-bg-surface)', border: '1px solid var(--c-border)' }}
      >
        <svg className="mt-0.5 h-4 w-4 shrink-0" fill="none" stroke="var(--c-accent)" viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="12" cy="12" r="10" strokeWidth="1.5" />
          <path d="M12 16v-4M12 8h.01" strokeWidth="2" strokeLinecap="round" />
        </svg>
        <div className="flex flex-col gap-1">
          <span className="text-[10px] font-medium" style={{ color: 'var(--c-text-primary)' }}>
            Built on Model Context Protocol (MCP)
          </span>
          <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
            MCP is an open standard for connecting AI assistants to external tools and data sources.
            Any MCP-compatible server can be added as a custom connector.
          </span>
        </div>
      </div>

      {/* Marketplace modal */}
      {showMarketplace && (
        <MarketplaceDialog
          connectors={builtInConnectors}
          onClose={() => setShowMarketplace(false)}
        />
      )}

      {/* Custom connector dialog */}
      {showCustomDialog && (
        <CustomConnectorDialog
          onSubmit={addCustomConnector}
          onCancel={() => setShowCustomDialog(false)}
        />
      )}
    </div>
  );
});

// ---------------------------------------------------------------------------
// ConnectorRow
// ---------------------------------------------------------------------------

function ConnectorRow({
  connector,
  onConnect,
  onDisconnect,
  onRemove,
}: {
  connector: Connector;
  // OPTIONAL, AND THE REASON IS THE ROW. FINISH.md P0-206: a built-in connector
  // has no connect action in v1, so its call site passes neither handler and
  // this row renders no control instead of one that refuses.
  onConnect?: () => void;
  onDisconnect?: () => void;
  onRemove?: () => void;
}) {
  const isConnected = connector.status === 'connected';
  // A built-in is not implemented and cannot be started. connectorsStore has
  // always refused one ("<name> integration is not yet implemented"); P3-115
  // made that refusal visible, and P0-206 stops offering the action at all.
  const comingLater = connector.type === 'builtin';

  return (
    <div
      className="flex items-center justify-between px-4 py-3"
      style={{ borderBottom: '1px solid var(--c-border)' }}
    >
      <div className="flex items-center gap-3">
        <ConnectorIcon category={connector.category} />
        <div className="flex flex-col gap-0.5">
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
              {connector.name}
            </span>
            {isConnected && (
              <span
                className="inline-flex items-center rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                style={{ backgroundColor: 'var(--c-success-bg)', color: 'var(--c-success)' }}
              >
                Connected
              </span>
            )}
          </div>
          <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
            {connector.description}
          </span>
        </div>
      </div>
      <div className="flex items-center gap-2">
        {comingLater ? (
          <ComingLaterBadge />
        ) : isConnected ? (
          <button
            type="button"
            onClick={onDisconnect}
            aria-label={`Disconnect ${connector.name}`}
            className="rounded px-3 py-1.5 text-[10px] font-medium transition-colors"
            style={{ backgroundColor: 'var(--c-danger-bg)', color: 'var(--c-danger)' }}
            onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = 'var(--c-danger)'; e.currentTarget.style.color = 'var(--c-text-primary)'; }}
            onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = 'var(--c-danger-bg)'; e.currentTarget.style.color = 'var(--c-danger)'; }}
          >
            Disconnect
          </button>
        ) : (
          <button
            type="button"
            onClick={onConnect}
            // DUMB-USER G3: every Connect button shared the same accessible
            // name. Pair with the connector name so SR users can distinguish.
            aria-label={`Connect ${connector.name}`}
            className="rounded px-3 py-1.5 text-[10px] font-medium transition-colors"
            style={{ backgroundColor: 'var(--c-bg-hover)', color: 'var(--c-accent)' }}
            onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = 'var(--c-bg-secondary)'; }}
            onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = 'var(--c-bg-hover)'; }}
          >
            Connect
          </button>
        )}
        {onRemove && (
          <button
            type="button"
            onClick={onRemove}
            className="flex items-center justify-center rounded p-1 transition-colors"
            style={{ color: 'var(--c-text-secondary)' }}
            onMouseEnter={(e) => { e.currentTarget.style.color = 'var(--c-danger)'; }}
            onMouseLeave={(e) => { e.currentTarget.style.color = 'var(--c-text-secondary)'; }}
            aria-label={`Remove ${connector.name}`}
          >
            <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
            </svg>
          </button>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// ComingLaterBadge
//
// FINISH.md P0-206. ONE component, used by the connector list and by the
// marketplace browser, so the tab says the same thing in both places and the
// sentence exists once. It is a <span>, deliberately: a disabled button is
// still a control, and a control for a feature that does not exist is the
// facade this row was opened to remove. "Coming later", not "failed" and not
// "unavailable" -- nothing is broken; the feature is not built.
// ---------------------------------------------------------------------------

function ComingLaterBadge() {
  return (
    <span
      data-testid="connector-coming-later"
      className="inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium"
      style={{ backgroundColor: 'var(--c-bg-hover)', color: 'var(--c-text-tertiary)' }}
    >
      Coming later
    </span>
  );
}

// ---------------------------------------------------------------------------
// ConnectorIcon
// ---------------------------------------------------------------------------

function ConnectorIcon({ category }: { category: ConnectorCategory }) {
  const iconColor = 'var(--c-accent)';
  const bgColor = 'var(--c-bg-hover)';

  const iconPaths: Record<ConnectorCategory, React.ReactNode> = {
    development: (
      <path d="M16 18l6-6-6-6M8 6l-6 6 6 6" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    ),
    productivity: (
      <path d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" strokeWidth="1.5" strokeLinecap="round" />
    ),
    communication: (
      <path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    ),
    data: (
      <path d="M4 7v10c0 2.21 3.582 4 8 4s8-1.79 8-4V7M4 7c0 2.21 3.582 4 8 4s8-1.79 8-4M4 7c0-2.21 3.582-4 8-4s8 1.79 8 4M4 12c0 2.21 3.582 4 8 4s8-1.79 8-4" strokeWidth="1.5" />
    ),
    custom: (
      <path d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101M10.172 13.828a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1" strokeWidth="1.5" strokeLinecap="round" />
    ),
  };

  return (
    <div
      className="flex h-8 w-8 items-center justify-center rounded-lg shrink-0"
      style={{ backgroundColor: bgColor }}
    >
      <svg className="h-4 w-4" fill="none" stroke={iconColor} viewBox="0 0 24 24" aria-hidden="true">
        {iconPaths[category]}
      </svg>
    </div>
  );
}

// ---------------------------------------------------------------------------
// MarketplaceDialog
// ---------------------------------------------------------------------------

/**
 * Make an overlay behave like a dialog — FINISH.md P3-9.
 *
 * Both overlays in this file were `fixed inset-0 z-[10000]` and nothing else:
 * no role, no Escape, no focus trap, dismissable only by the backdrop or the X.
 * Tab walked straight out of the overlay into the Settings dialog behind it,
 * and the only reason the reachability crawl ever escaped is that Escape
 * reached Settings' own window listener and closed the whole stack — the
 * overlay went with it by accident, not by design.
 *
 * ESCAPE: FINISH.md P3-180 REPLACED THE PHASE TRICK WITH THE STACK.
 *
 * This used to be a CAPTURE-phase window listener that stopped propagation, so
 * it ran before the bubble-phase listener in settings-dialog.tsx -- which is
 * what made Escape close the top overlay and leave Settings open. It worked,
 * and it worked for a reason that only holds while both files agree about the
 * phase each one picked. A capture listener beats the modal layer BY DESIGN,
 * so this also beat every surface that does play by the rules, and nothing
 * outside these two files could participate in the ordering.
 *
 * `useFocusTrap` above already registers this overlay as a modal LAYER; its
 * return value was simply never consulted. `useModalEscape` answers only while
 * this is the topmost layer, which states the same property structurally:
 * the overlay is above Settings, so it takes Escape and Settings does not.
 *
 * Both overlays are also PORTALLED to document.body, and that is load-bearing
 * rather than tidiness. Rendered in place they are DOM descendants of the
 * Settings dialog, which runs its own focus trap over everything it contains —
 * including, therefore, the overlay. Settings' trap saw the overlay's last
 * button as its own last focusable, wrapped Tab back to Settings' first
 * control, and threw focus straight out of the overlay on the fifth press. Two
 * nested traps over the same elements is one trap with a hole in it. Outside
 * the subtree, Settings' element list no longer contains the overlay, its
 * handler sees an activeElement it does not own and declines, and the overlay's
 * own trap is the only one holding the ring.
 */
function useDialogBehaviour(ref: React.RefObject<HTMLElement | null>, onClose: () => void) {
  const layer = useFocusTrap(ref, true);
  useModalEscape(true, onClose, layer);
}

function MarketplaceDialog({
  connectors,
  onClose,
}: {
  connectors: Connector[];
  onClose: () => void;
}) {
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState<ConnectorCategory | 'all'>('all');

  const filtered = useMemo(() => {
    const q = search.toLowerCase();
    return connectors.filter((c) => {
      if (category !== 'all' && c.category !== category) return false;
      if (q && !c.name.toLowerCase().includes(q) && !c.description.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [connectors, search, category]);

  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogBehaviour(dialogRef, onClose);

  const categories: { value: ConnectorCategory | 'all'; label: string }[] = [
    { value: 'all', label: 'All' },
    { value: 'development', label: 'Development' },
    { value: 'productivity', label: 'Productivity' },
    { value: 'communication', label: 'Communication' },
    { value: 'data', label: 'Data' },
  ];

  return createPortal(
    <div
      className="fixed inset-0 z-[10000] flex items-center justify-center"
      style={{ backgroundColor: 'rgba(0,0,0,0.5)' }}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="connector-marketplace-title"
        className="flex w-full max-w-2xl flex-col rounded-xl shadow-2xl"
        style={{ backgroundColor: 'var(--c-bg-primary)', border: '1px solid var(--c-border)', maxHeight: '80vh' }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4" style={{ borderBottom: '1px solid var(--c-border)' }}>
          <div className="flex flex-col gap-1">
            <h3 id="connector-marketplace-title" className="text-sm font-semibold" style={{ color: 'var(--c-text-primary)' }}>
              Browse Connectors
            </h3>
            <p className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
              Connect tools and services using the Model Context Protocol
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex items-center justify-center rounded-md p-1.5 transition-colors rr-hover-bg"
            style={{ color: 'var(--c-text-secondary)' }}
            aria-label="Close marketplace"
          >
            <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* Search + Filters */}
        <div className="flex items-center gap-3 px-6 py-3" style={{ borderBottom: '1px solid var(--c-border)' }}>
          <div className="relative flex-1">
            <svg
              className="absolute left-2.5 top-1/2 h-3 w-3 -translate-y-1/2"
              fill="none" stroke="var(--c-text-secondary)" viewBox="0 0 24 24" aria-hidden="true"
            >
              <circle cx="11" cy="11" r="8" strokeWidth="2" />
              <path d="M21 21l-4.35-4.35" strokeWidth="2" strokeLinecap="round" />
            </svg>
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search connectors..."
              className="w-full rounded-md py-1.5 pl-8 pr-3 text-[10px] outline-none"
              style={{ backgroundColor: 'var(--c-bg-surface)', color: 'var(--c-text-primary)', border: '1px solid var(--c-border)' }}
            />
          </div>
          <div className="flex gap-1">
            {categories.map((cat) => (
              <button
                key={cat.value}
                type="button"
                onClick={() => setCategory(cat.value)}
                className="rounded-full px-2.5 py-1 text-[10px] font-medium transition-colors"
                style={{
                  backgroundColor: category === cat.value ? 'var(--c-bg-hover)' : 'transparent',
                  color: category === cat.value ? 'var(--c-accent)' : 'var(--c-text-secondary)',
                  border: `1px solid ${category === cat.value ? 'var(--c-accent)' : 'var(--c-border)'}`,
                }}
              >
                {cat.label}
              </button>
            ))}
          </div>
        </div>

        {/* Grid */}
        <div className="flex-1 overflow-y-auto px-6 py-4">
          <div className="grid grid-cols-2 gap-3">
            {filtered.map((connector) => (
              <div
                key={connector.id}
                className="flex items-start gap-3 rounded-lg p-3 transition-colors"
                style={{ backgroundColor: 'var(--c-bg-surface)', border: '1px solid var(--c-border)' }}
              >
                <ConnectorIcon category={connector.category} />
                <div className="flex flex-1 flex-col gap-1">
                  <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
                    {connector.name}
                  </span>
                  <span className="line-clamp-2 text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
                    {connector.description}
                  </span>
                </div>
                {/* FINISH.md P0-206: this browser lists the SIX BUILT-INS and
                    nothing else, and a built-in cannot be connected in v1. The
                    `+` button that used to sit here called connectConnector,
                    which refuses every built-in and sets an error string --
                    dressing a refusal up as an action. It is a label now. */}
                <div className="mt-0.5 shrink-0">
                  <ComingLaterBadge />
                </div>
              </div>
            ))}
          </div>
          {filtered.length === 0 && (
            <div className="py-8 text-center">
              <span className="text-xs" style={{ color: 'var(--c-text-tertiary)' }}>No connectors match your search</span>
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

// ---------------------------------------------------------------------------
// CustomConnectorDialog
// ---------------------------------------------------------------------------

function CustomConnectorDialog({
  onSubmit,
  onCancel,
}: {
  onSubmit: (data: { name: string; description: string; serverUrl: string }) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [serverUrl, setServerUrl] = useState('');

  const dialogRef = useRef<HTMLFormElement>(null);
  useDialogBehaviour(dialogRef, onCancel);

  const handleSubmit = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      if (!name.trim() || !serverUrl.trim()) return;
      onSubmit({
        name: name.trim(),
        description: description.trim(),
        serverUrl: serverUrl.trim(),
      });
    },
    [name, description, serverUrl, onSubmit],
  );

  return createPortal(
    <div
      className="fixed inset-0 z-[10000] flex items-center justify-center"
      style={{ backgroundColor: 'rgba(0,0,0,0.5)' }}
      onClick={(e) => { if (e.target === e.currentTarget) onCancel(); }}
    >
      <form
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="custom-connector-title"
        onSubmit={handleSubmit}
        className="flex w-full max-w-md flex-col gap-4 rounded-xl p-6 shadow-2xl"
        style={{ backgroundColor: 'var(--c-bg-primary)', border: '1px solid var(--c-border)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <h3 id="custom-connector-title" className="text-sm font-semibold" style={{ color: 'var(--c-text-primary)' }}>
          Add Custom Connector
        </h3>
        <p className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
          Connect any MCP-compatible server to extend the AI&apos;s capabilities.
        </p>

        <div className="flex flex-col gap-1.5">
          <label className="text-[10px] font-medium" style={{ color: 'var(--c-text-secondary)' }}>Name</label>
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Internal Wiki"
            className="w-full rounded-md px-3 py-2 text-xs outline-none"
            style={{ backgroundColor: 'var(--c-bg-hover)', color: 'var(--c-text-primary)', border: '1px solid var(--c-border)' }}
            autoFocus
            required
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <label className="text-[10px] font-medium" style={{ color: 'var(--c-text-secondary)' }}>MCP Server URL</label>
          <input
            type="url"
            value={serverUrl}
            onChange={(e) => setServerUrl(e.target.value)}
            placeholder="https://mcp.example.com/v1"
            className="w-full rounded-md px-3 py-2 text-xs outline-none"
            style={{ backgroundColor: 'var(--c-bg-hover)', color: 'var(--c-text-primary)', border: '1px solid var(--c-border)' }}
            required
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <label className="text-[10px] font-medium" style={{ color: 'var(--c-text-secondary)' }}>Description (optional)</label>
          <input
            type="text"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="What does this connector provide?"
            className="w-full rounded-md px-3 py-2 text-xs outline-none"
            style={{ backgroundColor: 'var(--c-bg-hover)', color: 'var(--c-text-primary)', border: '1px solid var(--c-border)' }}
          />
        </div>

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="rounded-md px-4 py-2 text-xs font-medium transition-colors rr-hover-bg"
            style={{ color: 'var(--c-text-secondary)' }}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="rounded-md px-4 py-2 text-xs font-medium transition-colors"
            style={{ backgroundColor: 'var(--c-accent)', color: 'var(--c-bg-primary)' }}
            onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = 'var(--c-accent-hover)'; }}
            onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = 'var(--c-accent)'; }}
          >
            Add Connector
          </button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
