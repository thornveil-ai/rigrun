// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';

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

import { useContentPanelStore } from '../contentPanelStore';

describe('contentPanelStore — Zustand store for content panel UI state', () => {
  beforeEach(() => {
    useContentPanelStore.getState().reset();
  });

  describe('initial state', () => {
    it('should start closed with no content', () => {
      const state = useContentPanelStore.getState();
      expect(state.isOpen).toBe(false);
      expect(state.contentType).toBeNull();
      expect(state.contentData).toBeNull();
    });
  });

  describe('open', () => {
    it('should open the panel with specified content type and data', () => {
      useContentPanelStore.getState().open('image', { url: 'https://example.com/img.png', alt: 'Test' });

      const state = useContentPanelStore.getState();
      expect(state.isOpen).toBe(true);
      expect(state.contentType).toBe('image');
      expect(state.contentData).toEqual({ url: 'https://example.com/img.png', alt: 'Test' });
    });

    it('should replace content when opened with a different type', () => {
      useContentPanelStore.getState().open('image', { url: 'img.png' });
      useContentPanelStore.getState().open('code', { code: 'console.log()', language: 'javascript' });

      const state = useContentPanelStore.getState();
      expect(state.contentType).toBe('code');
      expect(state.contentData).toEqual({ code: 'console.log()', language: 'javascript' });
    });
  });

  describe('close', () => {
    it('should close the panel and clear content', () => {
      useContentPanelStore.getState().open('image', { url: 'img.png' });
      useContentPanelStore.getState().close();

      const state = useContentPanelStore.getState();
      expect(state.isOpen).toBe(false);
    });
  });

  describe('reset', () => {
    it('should restore the store to initial state', () => {
      useContentPanelStore.getState().open('file', {
        fileId: 'f-1',
        filename: 'doc.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 1024,
      });

      useContentPanelStore.getState().reset();

      const state = useContentPanelStore.getState();
      expect(state.isOpen).toBe(false);
      expect(state.contentType).toBeNull();
      expect(state.contentData).toBeNull();
    });
  });
});
