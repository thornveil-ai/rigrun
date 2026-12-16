// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { registerStoreReset } from '@/lib/store-registry';
import { apiFetch, getFileApiBase } from '@/lib/api';

// ---------------------------------------------------------------------------
// connectorsStore
//
// Manages MCP-compatible connectors: built-in integrations (GitHub, etc.)
// and user-registered custom MCP servers. Syncs with Go backend at
// /v1/connectors, with localStorage as cache.
// ---------------------------------------------------------------------------

export type ConnectorStatus = 'connected' | 'disconnected' | 'error' | 'connecting';
export type ConnectorType = 'builtin' | 'custom';
export type ConnectorCategory = 'development' | 'productivity' | 'communication' | 'data' | 'custom';

export interface Connector {
  id: string;
  name: string;
  description: string;
  type: ConnectorType;
  category: ConnectorCategory;
  status: ConnectorStatus;
  icon?: string;
  config: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

interface ConnectorsState {
  connectors: Connector[];
  showMarketplace: boolean;
  showCustomDialog: boolean;
  searchQuery: string;
  categoryFilter: ConnectorCategory | 'all';
  loading: boolean;
  error: string | null;
  lastFetched: number | null;
}

interface ConnectorsActions {
  fetchConnectors: () => Promise<void>;
  setConnectors: (connectors: Connector[]) => void;
  connectConnector: (id: string) => void;
  disconnectConnector: (id: string) => void;
  addCustomConnector: (data: { name: string; description: string; serverUrl: string }) => void;
  removeConnector: (id: string) => void;
  setShowMarketplace: (show: boolean) => void;
  setShowCustomDialog: (show: boolean) => void;
  setSearch: (query: string) => void;
  setCategoryFilter: (category: ConnectorCategory | 'all') => void;
  reset: () => void;
}

// ---------------------------------------------------------------------------
// API response types (match Go backend ConnectorV1Response)
// ---------------------------------------------------------------------------

interface ConnectorApiResponse {
  id: string;
  name: string;
  description: string;
  type: string;
  category: string;
  status: string;
  icon?: string;
  config: Record<string, string>;
  created_at: string;
  updated_at: string;
}

// FIX: Runtime validation sets instead of blind 'as' type assertions.
// Malformed backend data will fall back to safe defaults instead of
// propagating invalid strings through the UI.
const VALID_CONNECTOR_TYPES = new Set<ConnectorType>(['builtin', 'custom']);
const VALID_CONNECTOR_CATEGORIES = new Set<ConnectorCategory>(['development', 'productivity', 'communication', 'data', 'custom']);
const VALID_CONNECTOR_STATUSES = new Set<ConnectorStatus>(['connected', 'disconnected', 'error', 'connecting']);

/** Convert backend snake_case response to frontend camelCase Connector. */
function apiToConnector(r: ConnectorApiResponse): Connector {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    type: VALID_CONNECTOR_TYPES.has(r.type as ConnectorType) ? (r.type as ConnectorType) : 'custom',
    category: VALID_CONNECTOR_CATEGORIES.has(r.category as ConnectorCategory) ? (r.category as ConnectorCategory) : 'custom',
    status: VALID_CONNECTOR_STATUSES.has(r.status as ConnectorStatus) ? (r.status as ConnectorStatus) : 'disconnected',
    icon: r.icon,
    config: r.config ?? {},
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

// ---------------------------------------------------------------------------
// Built-in connector catalog (fallback when backend is unavailable)
// ---------------------------------------------------------------------------

const BUILT_IN_CONNECTORS: Connector[] = [
  {
    id: 'builtin_github',
    name: 'GitHub',
    description: 'Connect to GitHub repositories, issues, and pull requests',
    type: 'builtin',
    category: 'development',
    status: 'disconnected',
    config: {},
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
  },
  {
    id: 'builtin_jira',
    name: 'JIRA',
    description: 'Access JIRA projects, issues, and workflows',
    type: 'builtin',
    category: 'productivity',
    status: 'disconnected',
    config: {},
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
  },
  {
    id: 'builtin_confluence',
    name: 'Confluence',
    description: 'Search and reference Confluence documentation and pages',
    type: 'builtin',
    category: 'productivity',
    status: 'disconnected',
    config: {},
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
  },
  {
    id: 'builtin_sharepoint',
    name: 'SharePoint',
    description: 'Access SharePoint sites, documents, and lists',
    type: 'builtin',
    category: 'productivity',
    status: 'disconnected',
    config: {},
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
  },
  {
    id: 'builtin_mattermost',
    name: 'Mattermost',
    description: 'Search and send messages in Mattermost channels',
    type: 'builtin',
    category: 'communication',
    status: 'disconnected',
    config: {},
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
  },
  {
    id: 'builtin_gitlab',
    name: 'GitLab',
    description: 'Connect to GitLab repositories, merge requests, and CI/CD',
    type: 'builtin',
    category: 'development',
    status: 'disconnected',
    config: {},
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
  },
];

// ---------------------------------------------------------------------------
// Initial state
// ---------------------------------------------------------------------------

const initialState: ConnectorsState = {
  connectors: BUILT_IN_CONNECTORS,
  showMarketplace: false,
  showCustomDialog: false,
  searchQuery: '',
  categoryFilter: 'all',
  loading: false,
  error: null,
  lastFetched: null,
};

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export const useConnectorsStore = create<ConnectorsState & ConnectorsActions>()(
  persist(
    (set, get) => ({
      ...initialState,

      // -------------------------------------------------------------------
      // fetchConnectors — sync with Go backend
      // -------------------------------------------------------------------
      fetchConnectors: async () => {
        set({ loading: true, error: null });
        try {
          const data = await apiFetch<{ connectors: ConnectorApiResponse[]; total: number }>(
            '/connectors',
            { baseUrl: getFileApiBase() },
          );
          const apiConnectors = data.connectors.map(apiToConnector);

          // Merge: API response is authoritative. Any built-in connectors
          // not returned (backend doesn't have them yet) get merged in.
          const apiIds = new Set(apiConnectors.map((c) => c.id));
          const missingBuiltIns = BUILT_IN_CONNECTORS.filter((c) => !apiIds.has(c.id));

          set({
            connectors: [...apiConnectors, ...missingBuiltIns],
            loading: false,
            lastFetched: Date.now(),
          });
        } catch (err) {
          // Backend unavailable — keep localStorage cache
          set({
            loading: false,
            error: err instanceof Error ? err.message : 'Failed to fetch connectors',
          });
        }
      },

      setConnectors: (connectors) => set({ connectors }),

      // -------------------------------------------------------------------
      // connectConnector — optimistic status update + API sync
      // -------------------------------------------------------------------
      connectConnector: (id) => {
        // Built-in connectors are not yet implemented — surface clear error.
        //
        // FINISH.md P0-206: the UI no longer OFFERS this for a built-in (the
        // row shows a "Coming later" badge, not a button), so this branch is
        // now a guard rather than a path a user can walk. It stays, because it
        // is the invariant -- a built-in is never marked connected while
        // nothing stands behind it -- and it is asserted directly at the store
        // in features/sidebar/__tests__/dead-settings-controls.test.tsx so it
        // does not become an unproven guard.
        const connector = get().connectors.find((c) => c.id === id);
        if (connector?.type === 'builtin') {
          set({
            error: `${connector.name} integration is not yet implemented`,
          });
          return;
        }

        // FIX: Capture per-item previous status for revert instead of full array snapshot
        const prevStatus = connector?.status ?? 'disconnected';

        // Optimistic update (functional set)
        set((state) => ({
          connectors: state.connectors.map((c) =>
            c.id === id ? { ...c, status: 'connected' as ConnectorStatus, updatedAt: new Date().toISOString() } : c,
          ),
        }));

        // API sync
        apiFetch<ConnectorApiResponse>(`/connectors/${encodeURIComponent(id)}`, {
          baseUrl: getFileApiBase(),
          method: 'PUT',
          body: JSON.stringify({ status: 'connected' }),
        }).catch(() => {
          // Revert only the specific connector's status
          set((state) => ({
            connectors: state.connectors.map((c) =>
              c.id === id ? { ...c, status: prevStatus } : c,
            ),
          }));
        });
      },

      // -------------------------------------------------------------------
      // disconnectConnector — optimistic status update + API sync
      // -------------------------------------------------------------------
      disconnectConnector: (id) => {
        // FIX: Capture per-item previous status for revert instead of full array snapshot
        const prevStatus = get().connectors.find((c) => c.id === id)?.status ?? 'connected';

        // Optimistic update (functional set)
        set((state) => ({
          connectors: state.connectors.map((c) =>
            c.id === id ? { ...c, status: 'disconnected' as ConnectorStatus, updatedAt: new Date().toISOString() } : c,
          ),
        }));

        // API sync
        apiFetch<ConnectorApiResponse>(`/connectors/${encodeURIComponent(id)}`, {
          baseUrl: getFileApiBase(),
          method: 'PUT',
          body: JSON.stringify({ status: 'disconnected' }),
        }).catch(() => {
          // Revert only the specific connector's status
          set((state) => ({
            connectors: state.connectors.map((c) =>
              c.id === id ? { ...c, status: prevStatus } : c,
            ),
          }));
        });
      },

      // -------------------------------------------------------------------
      // addCustomConnector — optimistic add + API create
      // -------------------------------------------------------------------
      addCustomConnector: (data) => {
        const tempId = 'temp_' + crypto.randomUUID();
        const now = new Date().toISOString();
        const optimistic: Connector = {
          id: tempId,
          name: data.name,
          description: data.description,
          type: 'custom',
          category: 'custom',
          status: 'disconnected',
          config: { serverUrl: data.serverUrl },
          createdAt: now,
          updatedAt: now,
        };

        // Optimistic add + close dialog
        set((state) => ({
          connectors: [...state.connectors, optimistic],
          showCustomDialog: false,
        }));

        // API create — replace temp ID with server ID on success
        apiFetch<ConnectorApiResponse>('/connectors', {
          baseUrl: getFileApiBase(),
          method: 'POST',
          body: JSON.stringify({
            name: data.name,
            description: data.description,
            config: { serverUrl: data.serverUrl },
          }),
        })
          .then((resp) => {
            const created = apiToConnector(resp);
            set((state) => ({
              connectors: state.connectors.map((c) => (c.id === tempId ? created : c)),
            }));
          })
          .catch(() => {
            // Keep local connector with temp ID so user doesn't lose work
          });
      },

      // -------------------------------------------------------------------
      // removeConnector — optimistic delete + API sync
      // -------------------------------------------------------------------
      removeConnector: (id) => {
        const connector = get().connectors.find((c) => c.id === id);
        if (!connector || connector.type === 'builtin') return;

        // FIX: Capture the specific connector for per-item revert
        const deletedConnector = { ...connector };

        // Optimistic remove (functional set)
        set((state) => ({
          connectors: state.connectors.filter((c) => c.id !== id),
        }));

        // API delete (skip for temp IDs)
        if (!id.startsWith('temp_')) {
          apiFetch<void>(`/connectors/${encodeURIComponent(id)}`, {
            baseUrl: getFileApiBase(),
            method: 'DELETE',
          }).catch(() => {
            // Revert: re-insert the specific connector instead of replacing
            // the entire array
            set((state) => ({
              connectors: [...state.connectors, deletedConnector],
            }));
          });
        }
      },

      setShowMarketplace: (show) => set({ showMarketplace: show }),
      setShowCustomDialog: (show) => set({ showCustomDialog: show }),
      setSearch: (query) => set({ searchQuery: query }),
      setCategoryFilter: (category) => set({ categoryFilter: category }),

      // FIX(T-39): Create a fresh state object on every reset() call instead of
      // reusing the shared initialState reference.  Spreading initialState
      // produces a shallow copy with fresh top-level properties, and the nested
      // BUILT_IN_CONNECTORS array is treated as immutable so sharing is safe.
      reset: () => set({ ...initialState }),
    }),
    {
      name: 'rigrun:connectors',
      // FIX(T-38): Strip the config field from persisted connectors to avoid
      // storing secrets (API keys, tokens) in unencrypted localStorage.
      partialize: (state) => ({
        connectors: state.connectors.map(({ config: _config, ...rest }) => ({
          ...rest,
          config: {},
        })),
      }),
    },
  ),
);

// Self-register for global store reset
registerStoreReset('connectors', () => useConnectorsStore.getState().reset());
