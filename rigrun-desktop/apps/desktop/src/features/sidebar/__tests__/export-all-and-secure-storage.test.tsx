// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-114 -- both halves.
//
// (1) "Export all data" exported ONE conversation. The payload mapped the
//     store's conversation list -- one page of 50 -- to id, title and
//     timestamps, and attached message content for the ACTIVE conversation
//     alone, under a caption reading "Download all conversations and settings
//     as a JSON archive". Someone backing up before a wipe kept the open chat
//     and lost the rest, with nothing in the file to say so.
//
// (2) 174 lines of AES-256-GCM protected nothing. `initSecureStorage()` had
//     zero callers, so `_instance` was permanently null, `getSecureStorage()`
//     always returned null, and the header comment described a mechanism that
//     never ran. The key would also have been salted with a constant identical
//     on every install.
//
// Both are driven through the real entry points: the real settings tab and its
// real Export button for (1), and the real sidebar store's own persist/reload
// path for (2), with the bytes read out of the real localStorage.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

import {
  serveConversationPage,
  fakeConversationIds,
  SERVER_CURSOR_PARAM,
} from './fake-conversation-list';

// ---------------------------------------------------------------------------
// A backend with more conversations than one page, so paging is exercised.
// ---------------------------------------------------------------------------

const TOTAL_CONVERSATIONS = 63;
const PAGE = 50;

const conversationIds = fakeConversationIds(TOTAL_CONVERSATIONS);

/** Conversations the fake backend refuses to export. */
let unreadable = new Set<string>();
let listCalls: string[] = [];
let exportCalls: string[] = [];

function envelopeFor(id: string): string {
  return JSON.stringify({
    version: '1.0',
    exported_at: '2026-08-01T10:00:00Z',
    conversation: {
      id,
      title: `Conversation ${id}`,
      model: 'gemma4:e4b',
      classification: 'cui',
      messages: [
        {
          id: `${id}_m0`,
          role: 'user',
          content: { type: 'text', text: `the body of ${id}` },
          created_at: '2026-08-01T10:00:00Z',
        },
      ],
      active_path: [],
      metadata: { message_count: 1 },
    },
  });
}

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
    // FINISH.md P0-920: the body here was a regex for `cursor=` -- the
    // CLIENT's spelling, not the handler's -- so 63 conversations could not
    // distinguish a working loop from one that re-fetched page one. It now
    // delegates to one fake modelled on `paginateMetas`.
    apiFetch: async (p: string) => {
      listCalls.push(p);
      return serveConversationPage(p, conversationIds);
    },
    apiFetchRaw: async (p: string) => {
      exportCalls.push(p);
      const id = /\/conversations\/([^/]+)\/export/.exec(p)?.[1] ?? '';
      if (unreadable.has(decodeURIComponent(id))) {
        throw new Error('The requested resource was not found.');
      }
      return new Response(envelopeFor(decodeURIComponent(id)), { status: 200 });
    },
    getBackendUrl: () => 'http://localhost:8787',
  };
});

import { SettingsPrivacyTab } from '../settings-privacy-tab';
import {
  exportAllConversations,
  collectLocalSettings,
  IncompleteDataExportError,
  SECURE_KEY_PREFIX,
} from '../export-utils';
import {
  SecureStorage,
  bootstrapSecureStorage,
  getSecureStorage,
  destroySecureStorage,
  SECURE_STORAGE_SALT_KEY,
} from '@/lib/secure-storage';
import { useSidebarStore } from '@/stores/sidebarStore';
import { useConversationStore } from '@/stores/conversationStore';

/**
 * Seed the conversation store the way the running app has it: one page loaded,
 * one conversation open with its messages. That is exactly the state the old
 * "Export all data" read from, and reading from it is what made the archive
 * one conversation deep.
 */
function seedConversationStore() {
  useConversationStore.setState({
    conversations: conversationIds.slice(0, PAGE).map((id) => ({
      id,
      title: `Conversation ${id}`,
      created_at: '2026-08-01T10:00:00Z',
      updated_at: '2026-08-01T10:05:00Z',
    })) as never,
    activeConversation: {
      id: conversationIds[0],
      title: `Conversation ${conversationIds[0]}`,
    } as never,
    messages: [
      {
        id: 'm0',
        role: 'user',
        content: { type: 'text', text: 'the open chat' },
        created_at: '2026-08-01T10:00:00Z',
      },
    ] as never,
  });
}

// ---------------------------------------------------------------------------
// Download capture
// ---------------------------------------------------------------------------

let captured: { blob: Blob; filename: string }[] = [];

beforeEach(() => {
  captured = [];
  listCalls = [];
  exportCalls = [];
  unreadable = new Set();
  localStorage.clear();
  destroySecureStorage();

  const objectUrls = new Map<string, Blob>();
  vi.stubGlobal('URL', {
    ...URL,
    createObjectURL: (blob: Blob) => {
      const url = `blob:mock/${objectUrls.size}`;
      objectUrls.set(url, blob);
      return url;
    },
    revokeObjectURL: () => {},
  });

  const realCreate = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
    const el = realCreate(tag);
    if (tag === 'a') {
      const anchor = el as HTMLAnchorElement;
      anchor.click = () => {
        const blob = objectUrls.get(anchor.href);
        if (blob) captured.push({ blob, filename: anchor.download });
      };
    }
    return el;
  }) as typeof document.createElement);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  destroySecureStorage();
  localStorage.clear();
});

async function capturedJson(): Promise<Record<string, unknown>> {
  await waitFor(() => expect(captured.length).toBe(1), { timeout: 5000 });
  return JSON.parse(await captured[0].blob.text());
}

// ---------------------------------------------------------------------------
// (1) Export all data
// ---------------------------------------------------------------------------

describe('P3-114: "Export all data" exports all the data', () => {
  it('writes every conversation with its messages, from the real button', async () => {
    localStorage.setItem('rigrun:privacy:telemetry', 'false');
    seedConversationStore();

    render(<SettingsPrivacyTab />);
    fireEvent.click(screen.getByTestId('export-all-data-button'));

    const archive = await capturedJson();
    const conversations = archive.conversations as Record<string, unknown>[];

    // The store held one page; the archive holds all of them.
    expect(conversations.length).toBe(TOTAL_CONVERSATIONS);
    expect(conversations.length).toBeGreaterThan(PAGE);
    // Paging really happened rather than one truncated request -- and named
    // the parameter the Go handler reads. FINISH.md P0-920: this line used to
    // assert `cursor=`, the spelling the server ignores, so it passed while
    // the loop fetched page one five hundred times.
    expect(listCalls.length).toBe(2);
    expect(listCalls[1]).toContain(`${SERVER_CURSOR_PARAM}=`);
    expect(listCalls[1]).not.toContain('cursor=');

    // Every entry carries its messages -- not just the active conversation.
    for (const entry of conversations) {
      const conv = entry.conversation as Record<string, unknown>;
      const messages = conv.messages as Record<string, unknown>[];
      expect(messages.length).toBeGreaterThan(0);
      // P0-107's marking survives into the archive too.
      expect(conv.classification).toBe('cui');
    }

    const ids = conversations.map((c) => (c.conversation as { id: string }).id);
    expect(new Set(ids).size).toBe(TOTAL_CONVERSATIONS);
    expect(ids).toContain(conversationIds[TOTAL_CONVERSATIONS - 1]);

    // Settings still ride along.
    expect((archive.settings as Record<string, unknown>)['rigrun:privacy:telemetry'])
      .toBe(false);

    // The old shape is gone: there is no privileged "the one open chat" field.
    expect(archive).not.toHaveProperty('activeConversation');

    expect(captured[0].filename).toMatch(/^rigrun-export-\d{4}-\d{2}-\d{2}\.json$/);
  });

  it('writes nothing at all when one conversation cannot be read', async () => {
    unreadable = new Set([conversationIds[7]]);

    render(<SettingsPrivacyTab />);
    fireEvent.click(screen.getByTestId('export-all-data-button'));

    await waitFor(() =>
      expect(screen.getByTestId('export-all-data-error')).toBeInTheDocument(),
    );
    // A partial archive that claims to be complete is the harm here.
    expect(captured).toEqual([]);
    expect(screen.getByTestId('export-all-data-error').textContent).toContain(
      conversationIds[7],
    );

    await expect(exportAllConversations()).rejects.toThrow(IncompleteDataExportError);
  });

  it('excludes the encrypted-storage keys, and there is now one to exclude', async () => {
    // Before P3-114 nothing in the product wrote a `rigrun:secure:` key, so
    // this filter was a check that could not fail.
    localStorage.setItem(`${SECURE_KEY_PREFIX}kdf-salt`, 'c2FsdA==');
    localStorage.setItem(`${SECURE_KEY_PREFIX}sidebar:searchHistory`, 'ciphertext');
    localStorage.setItem('rigrun:sidebar:layout', '{"width":280}');

    const settings = collectLocalSettings();
    expect(Object.keys(settings)).toContain('rigrun:sidebar:layout');
    for (const key of Object.keys(settings)) {
      expect(key.startsWith(SECURE_KEY_PREFIX)).toBe(false);
    }

    render(<SettingsPrivacyTab />);
    fireEvent.click(screen.getByTestId('export-all-data-button'));
    const archive = await capturedJson();
    expect(JSON.stringify(archive.settings)).not.toContain('ciphertext');
  });
});

// ---------------------------------------------------------------------------
// (2) Encryption at rest is connected
// ---------------------------------------------------------------------------

/** The preload bridge, as electron/preload/index.ts exposes it. */
function installBridge(key: string, available = true) {
  (window as unknown as { rigrun: unknown }).rigrun = {
    storageEncryption: {
      getKey: async () => key,
      isAvailable: async () => available,
    },
  };
}

describe('P3-114: SecureStorage holds a key instead of always being null', () => {
  it('bootstraps from the OS-sealed key the app was already generating', async () => {
    expect(getSecureStorage()).toBeNull();

    installBridge('bK9x3mQ7pL2vR8sT4wY6zA1cD5eF0gH+jK3lM7nP9qU=');
    const status = await bootstrapSecureStorage();

    expect(status).toEqual({ available: true });
    // This was permanently null before: initSecureStorage had zero callers.
    expect(getSecureStorage()).not.toBeNull();
  });

  it('round-trips a value through localStorage as ciphertext, not plaintext', async () => {
    installBridge('bK9x3mQ7pL2vR8sT4wY6zA1cD5eF0gH+jK3lM7nP9qU=');
    await bootstrapSecureStorage();
    const store = getSecureStorage()!;

    const secret = 'pier sixteen berth assignment';
    await store.setItem('rigrun:secure:probe', secret);

    const onDisk = localStorage.getItem('rigrun:secure:probe')!;
    expect(onDisk).not.toContain(secret);
    expect(onDisk).not.toBe(secret);

    expect(await store.getItem('rigrun:secure:probe')).toBe(secret);
  });

  it('a different install cannot read it -- the salt is no longer a constant', async () => {
    installBridge('bK9x3mQ7pL2vR8sT4wY6zA1cD5eF0gH+jK3lM7nP9qU=');
    await bootstrapSecureStorage();
    await getSecureStorage()!.setItem('rigrun:secure:probe', 'pier sixteen');

    const saltA = localStorage.getItem(SECURE_STORAGE_SALT_KEY);
    expect(saltA).toBeTruthy();
    // 32 random bytes, base64.
    expect(atob(saltA!).length).toBe(32);

    // A second install: same code, different OS-sealed key, different salt.
    const blob = localStorage.getItem('rigrun:secure:probe')!;
    localStorage.removeItem(SECURE_STORAGE_SALT_KEY);
    destroySecureStorage();
    installBridge('ZZZx3mQ7pL2vR8sT4wY6zA1cD5eF0gH+jK3lM7nP9qU=');
    await bootstrapSecureStorage();

    const saltB = localStorage.getItem(SECURE_STORAGE_SALT_KEY);
    expect(saltB).not.toBe(saltA);

    localStorage.setItem('rigrun:secure:probe', blob);
    expect(await getSecureStorage()!.getItem('rigrun:secure:probe')).toBeNull();
  });

  it('keeps one salt across restarts rather than orphaning what it wrote', async () => {
    installBridge('bK9x3mQ7pL2vR8sT4wY6zA1cD5eF0gH+jK3lM7nP9qU=');
    await bootstrapSecureStorage();
    await getSecureStorage()!.setItem('rigrun:secure:probe', 'pier sixteen');
    const salt = localStorage.getItem(SECURE_STORAGE_SALT_KEY);

    destroySecureStorage();
    await bootstrapSecureStorage();

    expect(localStorage.getItem(SECURE_STORAGE_SALT_KEY)).toBe(salt);
    expect(await getSecureStorage()!.getItem('rigrun:secure:probe')).toBe('pier sixteen');
  });

  it('refuses rather than falling back when the OS cannot seal a key', async () => {
    installBridge('unused', false);
    const status = await bootstrapSecureStorage();
    expect(status.available).toBe(false);
    expect(status.reason).toMatch(/keychain is unavailable/);
    // NO FALLBACKS: no key derived from something sitting beside the ciphertext.
    expect(getSecureStorage()).toBeNull();
  });

  it('reports the absent bridge instead of silently doing nothing', async () => {
    delete (window as unknown as { rigrun?: unknown }).rigrun;
    const status = await bootstrapSecureStorage();
    expect(status.available).toBe(false);
    expect(status.reason).toMatch(/storage-encryption bridge/);
    expect(getSecureStorage()).toBeNull();
  });

  it('logout clears the memoised bootstrap, so the next login re-derives', async () => {
    installBridge('bK9x3mQ7pL2vR8sT4wY6zA1cD5eF0gH+jK3lM7nP9qU=');
    await bootstrapSecureStorage();
    expect(getSecureStorage()).not.toBeNull();

    // What store-registry.ts does on logout.
    destroySecureStorage();
    SecureStorage.purgeAll('rigrun:');
    expect(getSecureStorage()).toBeNull();

    await bootstrapSecureStorage();
    expect(getSecureStorage()).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The consumer, end to end
// ---------------------------------------------------------------------------

describe('P3-114: the sidebar search history actually persists now', () => {
  it('survives a reload through the store\'s own persist and load path', async () => {
    installBridge('bK9x3mQ7pL2vR8sT4wY6zA1cD5eF0gH+jK3lM7nP9qU=');
    await bootstrapSecureStorage();

    // FINISH.md P3-229. This used to read:
    //
    //     useSidebarStore.getState().addSearchHistory('pier sixteen');
    //     useSidebarStore.getState().addSearchHistory('loading plan');
    //     // The write is fire-and-forget; wait for the ciphertext to land.
    //     await waitFor(() => expect(localStorage.getItem(KEY)).toBeTruthy());
    //
    // and that is this whole flake class in four lines. The write really was
    // fire-and-forget -- addSearchHistory returned void -- so the test could
    // not await the thing it was about to assert on, and waited on a PROXY
    // instead: "some ciphertext exists". That proxy is satisfied by the FIRST
    // of the two writes and says nothing whatever about the second. When the
    // second had not landed yet, the reload below read a one-entry history
    // back and the suite went red -- on a busy machine, in a file nobody had
    // touched in a fortnight.
    //
    // The fix is not a longer wait. addSearchHistory returns its write now, so
    // there is something real to await. Both are issued before either is
    // awaited, which is the concurrent shape a user typing two searches
    // quickly actually produces.
    await Promise.all([
      useSidebarStore.getState().addSearchHistory('pier sixteen'),
      useSidebarStore.getState().addSearchHistory('loading plan'),
    ]);

    const onDisk = localStorage.getItem('rigrun:secure:sidebar:searchHistory')!;
    expect(onDisk).toBeTruthy();
    expect(onDisk).not.toContain('pier sixteen');

    // Simulate a restart: state gone, storage kept.
    useSidebarStore.setState({ searchHistory: [] });
    await useSidebarStore.getState().loadPersistedState();

    expect(useSidebarStore.getState().searchHistory).toEqual([
      'loading plan',
      'pier sixteen',
    ]);
  });

  // -------------------------------------------------------------------------
  // FINISH.md P3-229 -- the defect UNDER the flake.
  //
  // SecureStorage.setItem was `await encrypt(); localStorage.setItem()`. Which
  // of two concurrent writes to one key landed last was decided by which
  // encryption finished first, so the caller's order carried no weight at all.
  // Search-history payloads are similar sizes, so in practice the loser is
  // usually the right one and the bug hides; make the payloads asymmetric and
  // the later write is lost 96% of the time (300 iterations, node webcrypto,
  // measured 2026-09-10).
  //
  // These two cases force the reordering instead of waiting for a loaded
  // machine to supply it. That is not a synthetic scenario -- it is exactly
  // what a loaded machine supplies, made repeatable, and it is the only way to
  // assert the ORDERING PROPERTY rather than assert against today's luck.
  // -------------------------------------------------------------------------
  describe('P3-229: the last write issued is the one that survives', () => {
    /** Make the first encryption finish after the second. */
    function reorderEncryption() {
      const real = crypto.subtle.encrypt.bind(crypto.subtle);
      let call = 0;
      vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(
        async (...args: Parameters<typeof real>) => {
          const mine = ++call;
          const out = await real(...args);
          if (mine === 1) await new Promise((r) => setTimeout(r, 50));
          return out;
        },
      );
    }

    it('keeps the second value when the first encryption finishes last', async () => {
      installBridge('bK9x3mQ7pL2vR8sT4wY6zA1cD5eF0gH+jK3lM7nP9qU=');
      await bootstrapSecureStorage();
      const store = getSecureStorage()!;
      // Derive the key first, so the spy below sees only the two encryptions
      // under test.
      await store.setItem('rigrun:secure:warmup', 'x');

      reorderEncryption();
      await Promise.all([
        store.setItem('rigrun:secure:probe', 'FIRST'),
        store.setItem('rigrun:secure:probe', 'SECOND'),
      ]);

      expect(await store.getItem('rigrun:secure:probe')).toBe('SECOND');
    });

    it('a clear is not undone by a write that was still encrypting', async () => {
      installBridge('bK9x3mQ7pL2vR8sT4wY6zA1cD5eF0gH+jK3lM7nP9qU=');
      await bootstrapSecureStorage();
      await useSidebarStore.getState().addSearchHistory('warmup');

      reorderEncryption();
      const write = useSidebarStore.getState().addSearchHistory('pier sixteen');
      const clear = useSidebarStore.getState().clearSearchHistory();
      await Promise.all([write, clear]);

      // The entry the user asked to be rid of is gone, not resurrected a
      // moment later by a write that was in the air when they asked.
      expect(localStorage.getItem('rigrun:secure:sidebar:searchHistory')).toBeNull();
      await useSidebarStore.getState().loadPersistedState();
      expect(useSidebarStore.getState().searchHistory).toEqual([]);
    });
  });
});
