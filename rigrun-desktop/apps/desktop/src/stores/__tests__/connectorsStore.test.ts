// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockApiFetch } = vi.hoisted(() => ({
  mockApiFetch: vi.fn().mockResolvedValue({}),
}));

// FINISH.md P0-218. Spread the real module, then override only the network.
//
// This mock used to hand-list the exports it wanted. When P3-318 joined
// `rolling_alias`, the code under test began calling `setRollingAliasHealth` --
// absent from all 71 hand-lists -- and vitest raised an UNHANDLED REJECTION
// instead of a failure, so a file could throw five times and still report PASS.
// importOriginal makes that drift impossible rather than merely detectable:
// every export that is not deliberately replaced below is the real one.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: mockApiFetch,
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    API_BASE: 'http://127.0.0.1:8787/api/v1',
    getFileApiBase: () => 'http://127.0.0.1:8787/v1',
    // P0-218: NOT in this file's original hand-list, and added deliberately.
    // Under `...actual` an export nobody names is the REAL one, and this is a
    // function that opens a socket. It throws rather than returning a benign
    // value so that an unstubbed call is a visible failure, not a quiet nothing.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

// P0-225. store-registry is NOT a store — it is three free functions and two
// Maps, so it is the `@/lib/api` shape and the same conversion applies.
// `registerStoreReset` and `registerStoreRef` are `Map.set` and are safe real;
// `resetAllStores` is the one with teeth (it destroys SecureStorage and purges
// three localStorage prefixes), so it is the named override — the same rule as
// apiFetch/apiFetchRaw, for the same reason.
vi.mock('@/lib/store-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/store-registry')>();
  return {
    ...actual,
    resetAllStores: vi.fn(),
  };
});

import { useConnectorsStore, type Connector } from '../connectorsStore';

function makeConnector(overrides: Partial<Connector> = {}): Connector {
  return {
    id: 'conn-1',
    name: 'GitHub',
    description: 'GitHub integration',
    type: 'builtin',
    category: 'development',
    status: 'disconnected',
    config: {},
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('connectorsStore — Zustand store for MCP connectors', () => {
  beforeEach(() => {
    useConnectorsStore.getState().reset();
    mockApiFetch.mockReset().mockResolvedValue({});
  });

  describe('initial state', () => {
    it('should start with built-in connectors and empty search', () => {
      const state = useConnectorsStore.getState();
      // Built-in connectors are pre-populated
      expect(Array.isArray(state.connectors)).toBe(true);
      expect(state.showMarketplace).toBe(false);
      expect(state.showCustomDialog).toBe(false);
      expect(state.searchQuery).toBe('');
      expect(state.categoryFilter).toBe('all');
      expect(state.loading).toBe(false);
      expect(state.error).toBeNull();
    });
  });

  describe('setConnectors', () => {
    it('should replace the connectors list', () => {
      const connectors = [makeConnector({ id: 'c1' }), makeConnector({ id: 'c2' })];
      useConnectorsStore.getState().setConnectors(connectors);

      expect(useConnectorsStore.getState().connectors).toEqual(connectors);
    });
  });

  describe('UI state toggles', () => {
    it('should toggle marketplace visibility', () => {
      useConnectorsStore.getState().setShowMarketplace(true);
      expect(useConnectorsStore.getState().showMarketplace).toBe(true);

      useConnectorsStore.getState().setShowMarketplace(false);
      expect(useConnectorsStore.getState().showMarketplace).toBe(false);
    });

    it('should toggle custom dialog visibility', () => {
      useConnectorsStore.getState().setShowCustomDialog(true);
      expect(useConnectorsStore.getState().showCustomDialog).toBe(true);
    });

    it('should set search query', () => {
      useConnectorsStore.getState().setSearch('github');
      expect(useConnectorsStore.getState().searchQuery).toBe('github');
    });

    it('should set category filter', () => {
      useConnectorsStore.getState().setCategoryFilter('productivity');
      expect(useConnectorsStore.getState().categoryFilter).toBe('productivity');
    });
  });

  describe('connectConnector / disconnectConnector', () => {
    it('should set connector status to connected on connect', () => {
      // Must use type: 'custom' — built-in connectors are not connectable
      const conn = makeConnector({ id: 'gh', status: 'disconnected', type: 'custom' });
      useConnectorsStore.getState().setConnectors([conn]);
      useConnectorsStore.getState().connectConnector('gh');

      const updated = useConnectorsStore.getState().connectors.find((c) => c.id === 'gh');
      expect(updated?.status).toBe('connected');
    });

    it('should set connector status to disconnected on disconnect', () => {
      const conn = makeConnector({ id: 'gh', status: 'connected', type: 'custom' });
      useConnectorsStore.getState().setConnectors([conn]);
      useConnectorsStore.getState().disconnectConnector('gh');

      const updated = useConnectorsStore.getState().connectors.find((c) => c.id === 'gh');
      expect(updated?.status).toBe('disconnected');
    });
  });

  describe('reset', () => {
    it('should restore the store to initial state', () => {
      useConnectorsStore.getState().setSearch('test');
      useConnectorsStore.getState().setShowMarketplace(true);
      useConnectorsStore.getState().setCategoryFilter('data');

      useConnectorsStore.getState().reset();

      const state = useConnectorsStore.getState();
      expect(state.searchQuery).toBe('');
      expect(state.showMarketplace).toBe(false);
      expect(state.categoryFilter).toBe('all');
      expect(state.loading).toBe(false);
      expect(state.error).toBeNull();
    });
  });
});
