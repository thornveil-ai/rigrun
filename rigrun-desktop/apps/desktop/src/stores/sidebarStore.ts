// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { create } from 'zustand';
import { registerStoreReset } from '@/lib/store-registry';
import { getSecureStorage, bootstrapSecureStorage } from '@/lib/secure-storage';

// ---------------------------------------------------------------------------
// sidebarStore
//
// Zustand store for sidebar UI state. Persists width and collapsed state to
// localStorage so the user's layout preferences survive across sessions.
//
// STORES-F-V2-05: Sensitive data (search history, recent conversation IDs)
// is encrypted via SecureStorage (AES-256-GCM) before writing to localStorage.
// Non-sensitive layout data (width, collapsed) uses plain localStorage.
//
// FINISH.md P3-114: that sentence described a mechanism that never ran.
// getSecureStorage() returned null on every install because nothing called
// initSecureStorage(), so all four guarded branches below were dead and the
// search history was simply never persisted. The bootstrap at the bottom of
// this file now derives the key from the OS keychain at module load, so the
// guards mean "encrypted storage is unavailable on this platform" rather than
// "always".
//
// STORES-F-V2-01: Provides reset() for centralized logout cleanup.
// ---------------------------------------------------------------------------

type SortField = 'updated' | 'created' | 'title' | 'messageCount' | 'cost';
type SortDirection = 'asc' | 'desc';

// ---------------------------------------------------------------------------
// Storage keys
// ---------------------------------------------------------------------------

/** Non-sensitive layout data -- plain localStorage */
const STORAGE_KEY_LAYOUT = 'rigrun:sidebar:layout';
/**
 * Sensitive CUI-adjacent data -- encrypted via SecureStorage.
 *
 * P3-114: this was 'rigrun:sidebar:searchHistory', which the "Export all data"
 * filter in settings-privacy-tab.tsx INCLUDED -- that filter excludes keys
 * beginning `rigrun:secure:`, and the one key SecureStorage was pointed at did
 * not begin with it, so the archive would have carried the encrypted blob out
 * with everything else. Moved under the prefix the filter actually names.
 */
const SECURE_KEY_SEARCH_HISTORY = 'rigrun:secure:sidebar:searchHistory';

const DEFAULT_WIDTH = 280;
const MIN_WIDTH = 200;
const MAX_WIDTH = 400;
const COLLAPSED_WIDTH = 48;

// ---------------------------------------------------------------------------
// Persistence helpers
// ---------------------------------------------------------------------------

interface PersistedLayout {
  width: number;
  isCollapsed: boolean;
}

function loadPersistedLayout(): PersistedLayout {
  // FIX: SSR guard -- localStorage is unavailable during server-side rendering
  if (typeof window === 'undefined') return { width: DEFAULT_WIDTH, isCollapsed: false };
  try {
    const raw = localStorage.getItem(STORAGE_KEY_LAYOUT);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<PersistedLayout>;
      return {
        width: typeof parsed.width === 'number'
          ? Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, parsed.width))
          : DEFAULT_WIDTH,
        isCollapsed: typeof parsed.isCollapsed === 'boolean'
          ? parsed.isCollapsed
          : false,
      };
    }
  } catch {
    // Ignore corrupt localStorage
  }
  return { width: DEFAULT_WIDTH, isCollapsed: false };
}

function savePersistedLayout(state: PersistedLayout): void {
  // FIX: SSR guard -- localStorage is unavailable during server-side rendering
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_KEY_LAYOUT, JSON.stringify(state));
  } catch {
    // localStorage may be full or unavailable
  }
}

// ---------------------------------------------------------------------------
// Store interface
// ---------------------------------------------------------------------------

// FINISH.md P0-194. `'backend'` was missing from this union while
// settings-dialog.tsx's own `SettingsTabKey` has had it all along, so
// `openSettings('backend')` did not typecheck and no control in the product
// could open the Backend tab directly — the copy that names "Settings ->
// Backend" as the remedy had no way to take you there. The two unions are
// still hand-kept in sync; this one is the subset any component may request.
// The Settings dialog's tab keys, and the ONE list of them.
//
// settings-dialog.tsx had a second spelling, `SettingsTabKey`, and the two had
// already drifted: this one was missing discovery, elite and agentic, so
// `openSettings('discovery')` could not be written at all -- three tabs the
// dialog renders were unreachable from anywhere that opens it by name. Two
// files holding one contract and never comparing it is P0-97 verbatim; the
// dialog imports this now.
export type SettingsTab =
  | 'general'
  | 'backend'
  | 'discovery'
  | 'account'
  | 'privacy'
  | 'usage'
  | 'capabilities'
  | 'connectors'
  | 'skills'
  | 'models'
  | 'routing'
  | 'elite'
  | 'agentic'
  | 'about';

export interface SidebarStore {
  // State
  width: number;
  isCollapsed: boolean;
  focusedIndex: number;
  searchQuery: string;
  sortBy: SortField;
  sortDirection: SortDirection;
  searchHistory: string[];

  // Settings dialog state (global so any component can trigger it)
  settingsOpen: boolean;
  settingsTab: SettingsTab;

  // Customize page state (full-screen overlay for Skills/Connectors)

  // Projects view state.
  //
  // PARITY 5.1. This lives in the store rather than in the sidebar's own
  // useState because the NAV is in the sidebar and the PANE is in
  // page.tsx, and the two have no other channel. It is the same seam
  // customizeOpen above already uses.
  projectsOpen: boolean;

  // PARITY 6.8. Same seam as projectsOpen above, for the same reason: the
  // nav lives in the sidebar and the pane lives in page.tsx. The gallery
  // used to need no flag because it was a different PAGE -- the sidebar
  // hard-navigated to /artifacts and the whole shell, nav included, went
  // away with it.
  artifactsOpen: boolean;

  // Actions
  setWidth: (width: number) => void;
  toggleCollapsed: () => void;
  setCollapsed: (collapsed: boolean) => void;
  setFocusedIndex: (index: number) => void;
  setSearchQuery: (query: string) => void;
  setSortBy: (field: SortField) => void;
  resetWidth: () => void;
  /**
   * FINISH.md P3-229. Returns the encrypted write, so a caller that needs the
   * entry to be on disk can await it. It used to return `void` with the write
   * fired and forgotten, which meant NOTHING -- not the app, not a test -- had
   * any way to know when the history was actually persisted.
   */
  addSearchHistory: (query: string) => Promise<void>;
  /** Returns the removal, for the same reason. */
  clearSearchHistory: () => Promise<void>;
  loadPersistedState: () => Promise<void>;
  openSettings: (tab?: SettingsTab) => void;
  closeSettings: () => void;
  openProjects: () => void;
  closeProjects: () => void;
  openArtifacts: () => void;
  closeArtifacts: () => void;

  // STORES-F-V2-01: Reset action
  reset: () => void;
}

// Constants exported for use by components
export { DEFAULT_WIDTH, MIN_WIDTH, MAX_WIDTH, COLLAPSED_WIDTH };
export type { SortField, SortDirection };

// ---------------------------------------------------------------------------
// Initial state
// ---------------------------------------------------------------------------

const persistedLayout = loadPersistedLayout();

const initialState = {
  width: persistedLayout.width,
  isCollapsed: persistedLayout.isCollapsed,
  focusedIndex: -1,
  searchQuery: '',
  sortBy: 'updated' as SortField,
  sortDirection: 'desc' as SortDirection,
  searchHistory: [] as string[],
  settingsOpen: false,
  settingsTab: 'general' as SettingsTab,
  projectsOpen: false,
  artifactsOpen: false,
};

// ---------------------------------------------------------------------------
// Zustand store
// ---------------------------------------------------------------------------

const MAX_SEARCH_HISTORY = 20;

export const useSidebarStore = create<SidebarStore>((set, get) => ({
  ...initialState,

  setWidth: (width) => {
    const clamped = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, width));
    // FIX: Read isCollapsed atomically with the set to avoid TOCTOU race
    let currentCollapsed = false;
    set((state) => {
      currentCollapsed = state.isCollapsed;
      return { width: clamped };
    });
    savePersistedLayout({ width: clamped, isCollapsed: currentCollapsed });
  },

  toggleCollapsed: () => {
    // FIX: Use functional set() to avoid TOCTOU race on rapid toggles.
    // Previously used get() then set() which could read stale state.
    let nextCollapsed = false;
    set((state) => {
      nextCollapsed = !state.isCollapsed;
      return { isCollapsed: nextCollapsed };
    });
    savePersistedLayout({ width: get().width, isCollapsed: nextCollapsed });
  },

  setCollapsed: (collapsed) => {
    // FIX: Read width atomically to avoid TOCTOU race
    let currentWidth = DEFAULT_WIDTH;
    set((state) => {
      currentWidth = state.width;
      return { isCollapsed: collapsed };
    });
    savePersistedLayout({ width: currentWidth, isCollapsed: collapsed });
  },

  setFocusedIndex: (index) => set({ focusedIndex: index }),

  setSearchQuery: (query) => set({ searchQuery: query, focusedIndex: -1 }),

  setSortBy: (field) =>
    set((state) => {
      if (state.sortBy === field) {
        // Same field: toggle direction
        return { sortDirection: state.sortDirection === 'desc' ? 'asc' : 'desc' };
      }
      // New field: use sensible default (asc for title, desc for everything else)
      return { sortBy: field, sortDirection: field === 'title' ? 'asc' : 'desc' };
    }),

  resetWidth: () => {
    // FIX: Use functional set to read isCollapsed atomically, avoiding TOCTOU
    let currentCollapsed = false;
    set((state) => {
      currentCollapsed = state.isCollapsed;
      return { width: DEFAULT_WIDTH };
    });
    savePersistedLayout({ width: DEFAULT_WIDTH, isCollapsed: currentCollapsed });
  },

  openSettings: (tab) => set({ settingsOpen: true, settingsTab: tab ?? 'general' }),
  closeSettings: () => set({ settingsOpen: false }),
  // Opening one main-pane view closes the other. Two flags with no rule
  // between them is two panes racing to render in one slot.
  openProjects: () => set({ projectsOpen: true, artifactsOpen: false }),
  closeProjects: () => set({ projectsOpen: false }),
  openArtifacts: () => set({ artifactsOpen: true, projectsOpen: false }),
  closeArtifacts: () => set({ artifactsOpen: false }),

  // STORES-F-V2-05: Store search history in encrypted storage
  // FINISH.md P3-229. Two things were wrong here and both were invisible
  // until the suite went red under CPU load.
  //
  // (1) The encrypted write lived INSIDE the set() updater. A zustand updater
  //     is a pure function of state and may be invoked more than once; issuing
  //     an I/O from it is a side effect in the wrong place, and the file's own
  //     setWidth() already shows the idiom for reading state atomically and
  //     doing the work afterwards.
  // (2) It was fire-and-forget with a swallowing .catch(), so the write had no
  //     completion anybody could observe. The persisted value therefore lagged
  //     the in-memory list by an unbounded amount, and
  //     export-all-and-secure-storage's own comment ("the write is
  //     fire-and-forget; wait for the ciphertext to land") had to wait on a
  //     PROXY for it -- "some ciphertext exists" -- which is satisfied by the
  //     FIRST of two writes and says nothing about the second. That is the
  //     flake: the test then read a one-entry history back.
  //
  // Returning the promise is the fix for (2); SecureStorage's per-key chain is
  // the fix for the ordering underneath it. Callers that do not care may still
  // ignore the result.
  addSearchHistory: (query) => {
    if (!query.trim()) return Promise.resolve();
    let updated: string[] = [];
    set((state) => {
      const filtered = state.searchHistory.filter((q) => q !== query);
      updated = [query, ...filtered].slice(0, MAX_SEARCH_HISTORY);
      return { searchHistory: updated };
    });
    const ss = getSecureStorage();
    if (!ss) return Promise.resolve();
    return ss.setItem(SECURE_KEY_SEARCH_HISTORY, JSON.stringify(updated)).catch(() => {});
  },

  clearSearchHistory: () => {
    set({ searchHistory: [] });
    const ss = getSecureStorage();
    if (!ss) return Promise.resolve();
    // Queued behind any write still encrypting, so "clear my search history"
    // cannot be undone a moment later by one of the entries it cleared.
    return ss.removeItem(SECURE_KEY_SEARCH_HISTORY).catch(() => {});
  },

  // STORES-F-V2-05: Load encrypted search history on init
  loadPersistedState: async () => {
    const ss = getSecureStorage();
    if (!ss) return;

    try {
      const raw = await ss.getItem(SECURE_KEY_SEARCH_HISTORY);
      if (raw) {
        const parsed = JSON.parse(raw);
        // FIX: Validate that every element is a string. Corrupted data could
        // contain non-string values that would crash downstream .toLowerCase() calls.
        if (Array.isArray(parsed)) {
          const validated = parsed.filter((item): item is string => typeof item === 'string');
          set({ searchHistory: validated.slice(0, MAX_SEARCH_HISTORY) });
        }
      }
    } catch {
      // Corrupted or wrong key -- start fresh
    }
  },

  // STORES-F-V2-01: Reset action for centralized logout cleanup
  reset: () => {
    // Clear encrypted storage. Queued behind any pending write, so a search
    // typed a moment before logout cannot land after the wipe.
    const ss = getSecureStorage();
    if (ss) {
      void ss.removeItem(SECURE_KEY_SEARCH_HISTORY).catch(() => {});
    }
    // Clear non-sensitive layout data
    // FIX: SSR guard on localStorage access in reset()
    if (typeof window !== 'undefined') {
      try {
        localStorage.removeItem(STORAGE_KEY_LAYOUT);
      } catch { /* ignore */ }
    }

    set({
      ...initialState,
      // Reset to defaults (don't carry over persisted values)
      width: DEFAULT_WIDTH,
      isCollapsed: false,
      searchHistory: [],
      settingsOpen: false,
      settingsTab: 'general' as SettingsTab,
      projectsOpen: false,
      artifactsOpen: false,
    });
  },
}));

// STORES-F-V2-01: Self-register for centralized reset
registerStoreReset('sidebar', () => useSidebarStore.getState().reset());

// ---------------------------------------------------------------------------
// FINISH.md P3-114 -- the caller initSecureStorage() never had.
//
// SecureStorage's singleton was never initialised anywhere in the repository,
// so getSecureStorage() returned null on every install and all four guarded
// branches above were dead code. bootstrapSecureStorage() pulls the OS-sealed
// key that electron/main/ipc/storage-encryption.ts was already generating and
// nobody was already asking for.
//
// It runs here, at module scope of the only consumer, rather than from a
// provider under src/: those crossings are enumerated in
// lib/__tests__/source-roots.test.ts and that list may shrink, not grow.
// Module scope is also strictly earlier than any component that reads
// searchHistory could mount.
//
// A failure is reported, never swallowed. Outside Electron there is no
// OS-sealed key and encrypted storage stays off -- there is no fallback to a
// key kept beside the ciphertext, which would be encryption in name only.
if (typeof window !== 'undefined') {
  void bootstrapSecureStorage().then((status) => {
    if (!status.available) {
      console.warn(`[SecureStorage] not enabled: ${status.reason}`);
      return;
    }
    void useSidebarStore.getState().loadPersistedState();
  });
}
