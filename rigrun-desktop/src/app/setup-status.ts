// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-39 — "setup was skipped before it worked" has to survive the
 * wizard closing.
 *
 * THE DEFECT
 * ----------
 * `ReadyStep`'s own "Skip — finish setup later" button and the onboarding
 * error boundary's "Skip Setup" both did exactly what "Get Started" does: mark
 * onboarding complete and drop the user into the chat view. The chat view then
 * rendered a greeting, five suggestion chips, an Auto model selector and "How
 * can I help you today?" — a screen that is indistinguishable from a working
 * install. The only trace was a 6px amber dot in the sidebar footer, and the
 * first real feedback was a toast when a message failed to send.
 *
 * A wizard that ends in a known-bad state has to say so, and the saying has to
 * outlive the component that knew it. Hence a marker on disk.
 *
 * WHY PLAIN localStorage AND NOT `prefSet`
 * ----------------------------------------
 * `prefSet` targets the encrypted Electron store, whose key allowlist lives in
 * `electron/main/ipc/preferences.ts`. A key that is not on that list throws,
 * lands in prefSet's catch, and silently degrades to localStorage — which is
 * exactly the P3-162 shape (a writer naming a key the reader's allowlist
 * rejects, failing into a catch nobody surfaces). This value is not a secret
 * and does not need the keychain, so it uses the mechanism the other
 * non-secret preferences already use directly: a plain `rigrun:`-prefixed
 * localStorage key, the same as `rigrun:i18n:language`, `rigrun:font` and
 * `rigrun:chat-width`.
 *
 * WHY A REASON AND NOT A BOOLEAN
 * ------------------------------
 * P3-43's complaint about the wizard applies just as much to the notice that
 * replaces it: "setup incomplete" with no cause is the same unactionable
 * message in a different place. The reason recorded here is what lets the
 * banner say which thing is missing.
 */

/** localStorage key. `rigrun:` prefix = a non-secret app preference. */
export const SETUP_INCOMPLETE_KEY = 'rigrun:setup:incomplete';

/**
 * Why setup did not finish. Each value maps to one sentence naming a cause and
 * one naming a remedy; see the `setup.incomplete.` keys in each locale's
 * common.json.
 */
export type SetupIncompleteReason =
  /** /health did not answer at all. */
  | 'backend-unreachable'
  /**
   * /health ANSWERED and reported its own model engine unavailable.
   *
   * FINISH.md P0-1648. This state used to arrive here as
   * `backend-unreachable`, because the wizard handed this function a boolean
   * that collapsed "nothing answered" into "answered `degraded`". The banner
   * then told the user "RigRun cannot reach its own server right now" about a
   * server that had answered `200 OK` a second earlier.
   *
   * The sentence it renders (`setup.incomplete.noModelServer`) was already
   * written, in both shipped locales, for the live-state path in
   * setup-incomplete-banner.tsx; this adds the marker that can reach it.
   */
  | 'no-model-server'
  /** The backend answered but serves no chat model. */
  | 'no-chat-model'
  /** A chat model is listed but a one-token completion failed. */
  | 'model-not-responding'
  /** The wizard itself threw and the user chose to skip past it. */
  | 'setup-crashed';

const REASONS: readonly SetupIncompleteReason[] = [
  'backend-unreachable',
  'no-model-server',
  'no-chat-model',
  'model-not-responding',
  'setup-crashed',
];

function isReason(value: unknown): value is SetupIncompleteReason {
  return typeof value === 'string' && (REASONS as readonly string[]).includes(value);
}

/** Record that setup ended without working. Safe outside a browser. */
export function markSetupIncomplete(reason: SetupIncompleteReason): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(SETUP_INCOMPLETE_KEY, reason);
  } catch {
    // A locked-down profile can refuse localStorage. Losing the reminder is
    // survivable; refusing to finish the wizard is not.
  }
}

/** Record that setup ended working. Clears any earlier marker. */
export function clearSetupIncomplete(): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.removeItem(SETUP_INCOMPLETE_KEY);
  } catch {
    // As above.
  }
}

/**
 * The recorded reason, or null when setup finished (or was never marked).
 *
 * An unrecognised value reads as null rather than as some default reason: a
 * marker this build does not understand is not evidence about the install, and
 * inventing a cause is the defect this whole row is about.
 */
export function readSetupIncomplete(): SetupIncompleteReason | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(SETUP_INCOMPLETE_KEY);
    return isReason(raw) ? raw : null;
  } catch {
    return null;
  }
}

/**
 * FINISH.md P0-193 — what the wizard MEASURED, in the shape the marker needs.
 *
 * `ReadyStep` builds one of these from its own probe; `setupReasonFor` below
 * turns it into a marker. It is deliberately not the wizard's whole `caps`
 * object: the two fields that were missing are the ones this decision turns
 * on, and naming them here is what stops the next reader deriving the reason
 * from `hasChat` again.
 */
/**
 * What the wizard's `/health` probe actually established — FINISH.md P0-1648.
 *
 *   unreachable  nothing answered. The request threw.
 *   degraded     it answered, and reported a dependency of its own broken.
 *                The backend sets this when its MODEL ENGINE check fails; it
 *                still returns HTTP 200.
 *   ok           it answered `ok`.
 *
 * A boolean cannot carry the middle value, and the middle value is the one
 * this product's own default configuration produces most often.
 */
export type BackendReach = 'unreachable' | 'degraded' | 'ok';

export interface MeasuredReadiness {
  /**
   * Did GET /v1/models ANSWER? Not "did it list anything" — whether the
   * request completed at all. A 401, a timeout or a dead socket makes this
   * false, and nothing about installed models is known in that case.
   */
  modelsAnswered: boolean;
  /** A non-embedding model appeared in /v1/models' list. */
  hasChat: boolean;
  /**
   * How many models Ollama itself listed, or 0 when Ollama could not be asked
   * (no preload bridge, browser mode, listing threw). This is the only
   * evidence the wizard has about what is INSTALLED as opposed to what the
   * backend will SERVE.
   */
  ollamaModelCount: number;
  /** A one-token completion came back from /v1/chat/completions. */
  testPassed: boolean;
}

/**
 * FINISH.md P0-193 — the marker the wizard should write.
 *
 * THE DEFECT THIS REPLACES
 * ------------------------
 * `handleGetStarted` derived `no-chat-model` from `caps.hasChat` alone, and
 * `hasChat` cannot tell "/v1/models answered and listed nothing" from
 * "/v1/models did not answer". A 401 or a 5s timeout on that one call, on a
 * machine with three models on disk, wrote "No chat model is installed" —
 * a claim about the disk derived from a failed HTTP request. The wizard's own
 * status card already made the distinction (`ready.modelsUnreachable`,
 * `ready.modelsPresentUnservable`); only this derivation threw it away.
 *
 * It lives here, as a pure function, rather than inline in the callback,
 * because the callback also writes four preferences, resets two Electron
 * flags and navigates — so the one fact worth testing was reachable only by
 * driving the entire wizard. `__tests__/setup-reason-for.test.ts` is the gate.
 *
 * WHY EACH BRANCH IS THE STRING IT IS (see setup.incomplete.* in
 * locales/en/common.json — the marker is only ever read to pick one of those
 * sentences, so the test is whether the sentence is TRUE):
 *
 *   backend-unreachable  "RigRun cannot reach its own server right now."
 *     /health did not answer, OR the models call did not answer. A 401 is not
 *     literally unreachable, but the wizard's card reports that detail live
 *     and this marker is consulted only when nothing at all is measurable —
 *     where "could not reach the server" is true and "no model is installed"
 *     is a fabrication.
 *
 *   model-not-responding "Models are installed, but nothing is serving them."
 *     Either a listed model failed its one-token ping, or the models call
 *     answered with nothing while Ollama listed models. Both are literally
 *     this sentence.
 *
 *   no-chat-model        "No chat model is installed."
 *     The narrow case that is left: the models call answered, listed no chat
 *     model, and Ollama listed nothing either. Only here is the claim earned.
 */
export function setupReasonFor(
  reach: BackendReach,
  measured: MeasuredReadiness | null,
): SetupIncompleteReason {
  if (reach === 'unreachable') return 'backend-unreachable';
  // FINISH.md P0-1648. The backend answered and said its own model engine is
  // not available. That is a DIFFERENT fact from any of the three below, all
  // of which are inferences from what /v1/models did; here the server has
  // told us directly, and nothing the model probe finds can improve on it.
  // The first parameter was a `boolean` until this row, which is exactly how
  // this state came to be reported as "cannot reach its own server".
  if (reach === 'degraded') return 'no-model-server';
  // Null means the probe never produced a result — the same state of
  // knowledge as a models call that did not answer, and treated the same way
  // rather than defaulting into a claim about the disk.
  if (!measured || !measured.modelsAnswered) return 'backend-unreachable';
  if (measured.hasChat) {
    // A chat model is listed. The only way to be here is a failed ping.
    return 'model-not-responding';
  }
  // GET /v1/models answered and listed no chat model. Since P0-186 that also
  // happens when the backend could not probe its own default, so an empty
  // list is not by itself evidence that nothing is installed. Ollama's count
  // is.
  if (measured.ollamaModelCount > 0) return 'model-not-responding';
  return 'no-chat-model';
}
