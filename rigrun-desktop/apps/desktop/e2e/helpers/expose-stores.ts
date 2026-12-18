// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Page } from '@playwright/test';

// ---------------------------------------------------------------------------
// expose-stores.ts — Test Helper
//
// Monkey-patches Zustand's `create` function at page startup so every store
// created in the app is registered on `window.__STORES__` by name. This
// allows E2E tests to inject state via `page.evaluate()`.
//
// Also provides `bypassOnboarding()` to skip the setup wizard in tests.
//
// Usage:
//   import { exposeStores, getStore, setStoreState, bypassOnboarding } from './helpers/expose-stores';
//
//   test.beforeEach(async ({ page }) => {
//     await bypassOnboarding(page);
//     await exposeStores(page);
//   });
//
//   // Later in a test:
//   await setStoreState(page, 'attachment', { attachments: [...], error: null });
// ---------------------------------------------------------------------------

/**
 * Set localStorage flags to skip the onboarding wizard.
 * Must be called BEFORE `page.goto()`.
 */
export async function bypassOnboarding(page: Page): Promise<void> {
  await page.addInitScript(() => {
    localStorage.setItem('rigrun_onboarding_completed', 'true');
  });
}

/**
 * Intercepts Zustand store creation to expose all stores on `window.__STORES__`.
 * Must be called BEFORE `page.goto()` so the init script runs before app code.
 */
export async function exposeStores(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const stores: Record<string, any> = {};
    (window as any).__STORES__ = stores;

    // Zustand stores created with `create()` return a hook function with
    // setState, getState, subscribe, destroy methods attached.
    // We intercept by wrapping the `create` export at the module level.
    //
    // Unfortunately, in a bundled Next.js app we cannot easily intercept
    // ES module imports. Instead, we use a MutationObserver to poll for
    // known store globals that the app may set, or we use a Proxy on
    // Object.defineProperty to catch Zustand devtools registration.

    // Alternative approach: since Zustand stores call `create()` which
    // returns a `UseBoundStore` hook, and stores often register themselves
    // via `registerStoreReset(name, fn)`, we can intercept that.

    // We'll set up a Proxy that detects when stores register:
    const origDefineProperty = Object.defineProperty;
    Object.defineProperty = function (obj: any, prop: string | symbol, desc: PropertyDescriptor) {
      const result = origDefineProperty.call(Object, obj, prop, desc);
      // Zustand devtools sets __ZUSTAND__ on window
      if (prop === '__ZUSTAND__' && typeof desc?.value === 'object') {
        Object.assign(stores, desc.value);
      }
      return result;
    } as typeof Object.defineProperty;
  });
}

/**
 * Set state on a Zustand store exposed via `window.__STORES__`.
 * Returns true if the store was found and state was set.
 *
 * If the store was not found on __STORES__, attempts to find it by
 * scanning React fiber tree for Zustand hooks (fallback).
 */
export async function setStoreState(
  page: Page,
  storeName: string,
  state: Record<string, unknown>,
): Promise<boolean> {
  return page.evaluate(
    ({ name, newState }) => {
      const stores = (window as any).__STORES__;
      if (stores?.[name]?.setState) {
        stores[name].setState(newState);
        return true;
      }
      return false;
    },
    { name: storeName, newState: state },
  );
}

/**
 * Get the current state from a Zustand store.
 */
export async function getStoreState(
  page: Page,
  storeName: string,
): Promise<Record<string, unknown> | null> {
  return page.evaluate((name) => {
    const stores = (window as any).__STORES__;
    if (stores?.[name]?.getState) {
      return stores[name].getState();
    }
    return null;
  }, storeName);
}

// ---------------------------------------------------------------------------
// FINISH.md P3-21 — a transcript, without sending a transcript.
// ---------------------------------------------------------------------------
//
// WHY __ZUSTAND_STORES__ AND NOT __STORES__
// -----------------------------------------
// `setStoreState` above writes to `window.__STORES__`, which `exposeStores`
// populates by intercepting `Object.defineProperty` and waiting for a Zustand
// devtools global this app does not set — its own comments admit the
// interception "cannot easily" work through a Next bundle. It returns false and
// callers that ignore the return value silently seed nothing.
//
// `window.__ZUSTAND_STORES__` is the one that works, and it is not a test hack:
// lib/store-registry.ts's `registerStoreRef` populates it deliberately, from
// every store, under `process.env.NODE_ENV === 'development'` — which is what
// playwright.config.ts's `next dev` webServer runs. Production builds
// tree-shake the assignment away.
//
// WHY SEEDING AT ALL, WHEN chat-backend.ts CAN DRIVE REAL SENDS
// -------------------------------------------------------------
// For a handful of turns, drive them. For a transcript long enough to SCROLL,
// do not: MessageList is virtualised, so once the list overflows it mounts only
// a window of rows, and a send whose row is outside that window never appears
// in the DOM at all. A fixture built from ten UI sends then fails at turn seven
// with "element not found" — a setup failure that looks exactly like a product
// defect and is neither. Height is what the scroll tests need; this produces
// height directly, and the components under test still render it for real.

/** One synthetic message in the shape conversationStore holds. */
export interface SeedMessage {
  role: 'user' | 'assistant';
  text: string;
  /** Merged into `metadata`, e.g. `{ sandbox: {...} }` or `{ imagegen: {...} }`. */
  metadata?: Record<string, unknown>;
}

/**
 * Replace the active conversation's messages with `messages`.
 *
 * Requires an active conversation — create one first (a single real send via
 * helpers/chat-backend.ts is the cheapest way), because chat-layout renders the
 * empty state, not MessageList, while `messages` is empty.
 *
 * Throws rather than returning false. A seeding helper that fails quietly
 * produces an empty state indistinguishable from a seed that worked, which is
 * the failure helpers/seed.ts is built around avoiding.
 */
export async function seedMessages(
  page: import('@playwright/test').Page,
  messages: SeedMessage[],
): Promise<void> {
  await page.evaluate((msgs) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const store = (window as any).__ZUSTAND_STORES__?.conversationStore;
    if (!store) {
      throw new Error(
        'conversationStore is not on window.__ZUSTAND_STORES__. registerStoreRef only ' +
          'publishes in development; is this running against a production build?',
      );
    }
    const convId = store.getState().activeConversationId;
    if (!convId) {
      throw new Error('seedMessages needs an active conversation; send one message first.');
    }
    const base = Date.now() - msgs.length * 1000;
    const seeded = msgs.map((m, i) => ({
      id: `seed-msg-${i}`,
      conversation_id: convId,
      parent_id: i === 0 ? null : `seed-msg-${i - 1}`,
      active_child_id: i === msgs.length - 1 ? null : `seed-msg-${i + 1}`,
      role: m.role,
      content: { type: 'text', text: m.text },
      model: m.role === 'assistant' ? 'auto' : null,
      tier: null,
      tokens_input: null,
      tokens_output: null,
      cost: null,
      created_at: new Date(base + i * 1000).toISOString(),
      edited_at: null,
      status: 'delivered',
      metadata: m.metadata ?? null,
    }));
    store.setState({ messages: seeded });
  }, messages);
}

/** `count` alternating user/assistant turns, long enough to be measurable. */
export function alternatingTurns(count: number, label: string): SeedMessage[] {
  return Array.from({ length: count }, (_, i) => ({
    role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
    text: `${label} ${i + 1}. ${'Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(3)}`,
  }));
}

/**
 * Wait until the app is usable, rather than until the network goes quiet.
 *
 * Every spec in this directory used `waitForLoadState('networkidle')`, and it
 * cannot work here: this app polls health, local models, cloud models and
 * folders on a timer, so the network is NEVER idle and the wait runs to the
 * 30-second test timeout. That single line accounted for most of the failures
 * the first time this suite was ever executed — 32 of them — and none of those
 * failures were about the features under test.
 *
 * Playwright's own documentation discourages networkidle for this reason. The
 * honest question is "has the app rendered", so ask that.
 *
 * ASK IT ABOUT THE APP, AND FAIL WHEN THE ANSWER IS NO -- FINISH.md P0-287.
 * ------------------------------------------------------------------------
 * Two defects, and the second is what made every spec that trusts this helper
 * a race:
 *
 * 1. THE ANCHOR WAS `document.querySelectorAll('button').length > 0` -- ANY
 *    button anywhere in the document. Under `next dev` the page carries
 *    furniture the app does not own (the dev-tools indicator, and an error
 *    overlay's own controls), so 'a button exists' is not 'the app rendered'.
 *    The anchor is the app's OWN root now: `main#main-content`, which
 *    src/app/page.tsx renders, or any `[data-testid]`, which only product code
 *    writes. Neither can be satisfied by dev-server furniture.
 *
 * 2. IT SWALLOWED ITS OWN TIMEOUT. A `.catch(() => {})` on a twenty-second
 *    wait means the helper RESOLVES when the app never appeared, and the
 *    caller proceeds against a blank page. The spec then fails later, at a
 *    locator, with a message about the feature under test rather than about
 *    the app not being there -- which is how this stayed invisible. It throws
 *    now, and names what WAS on screen, because 'the app did not render' and
 *    'the app rendered and the control is missing' are different defects and
 *    only one of them is the spec's business.
 *
 * `waitForLoadState` keeps its catch deliberately: a navigation that has
 * already settled rejects there, and that is not a failure.
 */
export async function waitForAppReady(
  page: import('@playwright/test').Page,
  // The real budget, and a seam. The falsification for defect 2 has to
  // OBSERVE the throw, and waiting twenty seconds to do it would put that
  // cost on every run of the suite forever.
  timeoutMs = 20_000,
): Promise<void> {
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  try {
    await page.waitForFunction(
      () => Boolean(document.querySelector('main#main-content, [data-testid]')),
      null,
      { timeout: timeoutMs },
    );
  } catch {
    const seen = await page
      .evaluate(() => ({
        url: location.href,
        buttons: document.querySelectorAll('button').length,
        testids: document.querySelectorAll('[data-testid]').length,
        main: Boolean(document.querySelector('main#main-content')),
        bodyHead: (document.body ? document.body.innerText : '').slice(0, 200),
      }))
      .catch(() => null);
    throw new Error(
      [
        `waitForAppReady: the app never rendered within ${timeoutMs}ms.`,
        'This is NOT a failure of the feature under test.',
        'On screen: ' + JSON.stringify(seen),
        'A non-zero `buttons` count with no `main` and no `testids` is dev-server',
        'furniture (the Next.js dev-tools indicator, or an error overlay) and means',
        'the route did not compile in time -- check tools/qa/warm-e2e.mjs and the',
        'dev server log, not this spec.',
      ].join(' '),
    );
  }
}
