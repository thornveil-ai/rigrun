// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-185 and P0-184 — the two sentences a stranger reads at the
 * moment the product stops working, and the one set of facts both of them owe
 * their wording to.
 *
 * WHAT WAS BROKEN
 * ---------------
 * P0-174 built a four-state chat-backend search in the Go server and reported
 * it on `/health` as `chat_backend`:
 *
 *   ready      the configured model server answered at startup.
 *   searching  it did not, and a local sweep is running right now.
 *   adopted    the sweep found one and chat was retargeted at it.
 *   none       the sweep finished and NOTHING answered at any address.
 *
 * Every layer carried it and nothing read it. `git grep chatBackend` over the
 * renderer returned the preload declaration, the IPC sanitiser, and two test
 * fixtures — no product code. So a user whose machine had no model server saw
 * `Request failed. Please try again.` and a Retry button that could not ever
 * succeed, while `/health` two inches away was saying
 * `{state:"none", detail:"no model server answered; still checking every 30s"}`.
 * (The `detail` string did not even survive the IPC projection; see the note in
 * electron/main/ipc/backend.ts.)
 *
 * WHAT THIS MODULE IS
 * -------------------
 * One place that (a) gathers the facts anybody is entitled to state about
 * whether a reply is possible, and (b) turns those facts into a sentence. Two
 * callers: the chat error surface (P0-185) and the setup banner (P0-184). They
 * were wrong in complementary directions — the banner told a user with no model
 * that a model WAS installed, at the same moment chat said only that a request
 * had "failed" — and they were wrong separately because each was guessing from
 * its own private evidence. Neither guesses now.
 *
 * THE RULE THIS FILE EXISTS TO ENFORCE
 * ------------------------------------
 * A sentence may only name a cause something actually measured.
 *
 *   - "nothing is listening" needs a REFUSED DIAL. `chat_backend: none` is one:
 *     the server asked the configured address and swept four local ports and
 *     every one of them failed. Nothing weaker licenses it.
 *   - "Ollama is not installed" needs a MISSING BINARY. Only
 *     `setup.checkOllama()` measures that (it stats the install locations and
 *     then asks PATH). A model list that came back empty does NOT license it —
 *     `listModels()` returns `[]` both for "running, no models" and for "could
 *     not reach Ollama at all", which is exactly the conflation that produced
 *     P0-184's inverted banner.
 *   - "you have no models" needs Ollama to have ANSWERED and listed none, which
 *     is `ollamaRunning === true && installedModelCount === 0`.
 *
 * Anything not measured is `null`, and a `null` makes the sentence say LESS. It
 * never makes it say something plausible instead.
 *
 * THIS MODULE NEVER CALLS `fetch`
 * ------------------------------
 * Every probe goes through the preload bridge, so the socket is opened by the
 * main process, not the renderer. In a browser (no bridge) every field is
 * `null` and the classifier says so. That is also what makes it safe to run in
 * jsdom against a stubbed bridge: there is no code path here that can reach
 * :8787 even if the stub forgets to intercept something.
 */

/** The four states the Go server's chat-backend search reports. */
export type ChatBackendState = 'ready' | 'searching' | 'adopted' | 'none';

/** `chat_backend` from GET /health, as the preload bridge hands it over. */
export interface ChatBackendHealth {
  state: ChatBackendState;
  baseUrl?: string;
  model?: string;
  elapsedMs?: number;
  /** The server's own sentence for a human. */
  detail?: string;
}

/**
 * What was actually measured about whether a reply is possible.
 *
 * `null` means NOT MEASURED and is a first-class value here: it is the
 * difference between "Ollama has no models" and "we never got to ask Ollama".
 * Collapsing those two is the defect this whole file is about.
 */
export interface ModelReadiness {
  /** Did RigRun's own backend answer /health? `null` = never asked. */
  backendAnswered: boolean | null;
  /** The four-state search, verbatim. `null` = the backend did not report it. */
  chatBackend: ChatBackendHealth | null;
  /** Is the Ollama BINARY on disk? The only thing that licenses "not installed". */
  ollamaInstalled: boolean | null;
  /** Did Ollama's HTTP API answer? The only thing that licenses "not running". */
  ollamaRunning: boolean | null;
  /** How many models Ollama listed. Only meaningful when `ollamaRunning`. */
  installedModelCount: number | null;
}

/** Nothing measured. The honest starting point, and what a browser gets. */
export const NOTHING_MEASURED: ModelReadiness = {
  backendAnswered: null,
  chatBackend: null,
  ollamaInstalled: null,
  ollamaRunning: null,
  installedModelCount: null,
};

// ---------------------------------------------------------------------------
// The last /health this process saw.
//
// `use-backend-status.ts` already polls /health every 30s for the sidebar and
// threw `chatBackend` away on arrival. It publishes it here instead, so the
// chat error path has an answer the instant a send fails rather than having to
// wait for a fresh round trip before it can say anything. `probeModelReadiness`
// then confirms with a live read and the surface updates if the two disagree.
//
// Deliberately a module-level cache and not a store: `setRollingMemoryHealth`
// in lib/api.ts is the same pattern for the same reason — a plain function that
// needs a React hook's measurement.
// ---------------------------------------------------------------------------
let lastChatBackend: ChatBackendHealth | null = null;
let lastBackendAnswered: boolean | null = null;

/** Called by the health poll on every cycle, including failures. */
export function publishBackendHealth(
  backendAnswered: boolean,
  chatBackend: ChatBackendHealth | null,
): void {
  lastBackendAnswered = backendAnswered;
  lastChatBackend = chatBackend;
}

/** The most recent poll's answer, with everything it did not measure as null. */
export function cachedReadiness(): ModelReadiness {
  return {
    ...NOTHING_MEASURED,
    backendAnswered: lastBackendAnswered,
    chatBackend: lastChatBackend,
  };
}

/** Test seam. Production never calls this. */
export function resetReadinessCacheForTests(): void {
  lastChatBackend = null;
  lastBackendAnswered = null;
}

// ---------------------------------------------------------------------------
// Probing
// ---------------------------------------------------------------------------

function parseChatBackend(raw: unknown): ChatBackendHealth | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const state = o.state;
  if (state !== 'ready' && state !== 'searching' && state !== 'adopted' && state !== 'none') {
    // A state this build does not understand is not evidence. Same rule as
    // readSetupIncomplete: inventing a cause is the defect, not the cure.
    return null;
  }
  return {
    state,
    baseUrl: typeof o.baseUrl === 'string' ? o.baseUrl : undefined,
    model: typeof o.model === 'string' ? o.model : undefined,
    elapsedMs: typeof o.elapsedMs === 'number' ? o.elapsedMs : undefined,
    detail: typeof o.detail === 'string' ? o.detail : undefined,
  };
}

/**
 * Measure everything, now.
 *
 * Each probe is independently guarded: one that throws records `null` for its
 * own field and leaves the others alone, because a failed Ollama lookup is not
 * evidence about the backend and vice versa. Nothing here throws.
 */
export async function probeModelReadiness(): Promise<ModelReadiness> {
  const bridge =
    typeof window !== 'undefined' && 'rigrun' in window ? window.rigrun : undefined;
  if (!bridge) return { ...NOTHING_MEASURED };

  const out: ModelReadiness = { ...NOTHING_MEASURED };

  try {
    const health = await bridge.backend?.getHealth?.();
    if (health) {
      // `status: 'unreachable'` is what the main process returns when its own
      // fetch to the backend failed — a positive claim, not an absence.
      out.backendAnswered = health.status !== 'unreachable';
      out.chatBackend = parseChatBackend(
        (health as unknown as Record<string, unknown>).chatBackend,
      );
    }
  } catch {
    // The bridge itself failed. We know the renderer could not get an answer
    // out of the main process; we do NOT know the backend is down, so this
    // stays null rather than becoming `false`.
  }

  try {
    const o = await bridge.setup?.checkOllama?.();
    if (o && typeof o.installed === 'boolean') out.ollamaInstalled = o.installed;
  } catch {
    /* not measured */
  }

  try {
    const s = await bridge.setup?.ollamaStatus?.();
    if (s && typeof s.running === 'boolean') out.ollamaRunning = s.running;
  } catch {
    /* not measured */
  }

  // Only ask for the list when Ollama answered. `listModels()` swallows its own
  // failure and returns `[]`, so asking a dead Ollama yields a zero that reads
  // exactly like "you have installed nothing" — the conflation that put "No
  // chat model was installed" on a machine with three of them.
  if (out.ollamaRunning === true) {
    try {
      const m = await bridge.setup?.listModels?.();
      if (m && Array.isArray(m.models)) out.installedModelCount = m.models.length;
    } catch {
      /* not measured */
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

/**
 * Which of the mutually exclusive situations a failed reply is in.
 *
 * These are not severities and not a fallback chain — each one is a different
 * fact about the machine, and each one implies a different action.
 */
export type ReadinessFailureKind =
  /** RigRun's own server did not answer. The message never left the app. */
  | 'backend-down'
  /** The server looked everywhere and nothing answered. */
  | 'no-model-server'
  /** The server is mid-sweep. This one resolves itself. */
  | 'searching'
  /** A model server IS connected, so the failure is downstream of it. */
  | 'model-server-up'
  /** Nothing was measured. Say that, rather than pick one of the above. */
  | 'unknown';

/**
 * Every situation a failed reply can be in.
 *
 * P0-197 adds `'server-refused'`, which is NOT a readiness state and is
 * deliberately outside `ReadinessFailureKind`: the readiness probe measures
 * this machine, and a refusal is the SERVER reporting a decision it already
 * made. Keeping them in separate unions is what keeps `liveSetupState`'s
 * switch exhaustive over exactly the states a probe can produce.
 */
export type ChatFailureKind =
  | ReadinessFailureKind
  /** The server refused the turn before it started, and said why. */
  | 'server-refused';

export function classifyReadiness(r: ModelReadiness): ReadinessFailureKind {
  if (r.backendAnswered === false) return 'backend-down';
  if (!r.chatBackend) return 'unknown';
  switch (r.chatBackend.state) {
    case 'none':
      return 'no-model-server';
    case 'searching':
      return 'searching';
    case 'ready':
    case 'adopted':
      return 'model-server-up';
  }
}

// ---------------------------------------------------------------------------
// FINISH.md P0-194 — what RigRun will DO about it.
//
// THE OWNER'S PRINCIPLE, 2026-09-11
// ---------------------------------
// "I don't like forcing the user to do more things in other applications — it
// should all be handled by RigRun after they install, and set up the needed app
// like Ollama."
//
// The four sentences that used to live in `ollamaRemedy` were a correct
// diagnosis attached to a homework assignment:
//
//   :289  "Install Ollama from ollama.com and run `ollama pull gemma3:4b`"
//   :292  "Start it (`ollama serve`)"
//   :295  "Run `ollama pull gemma3:4b` in a terminal"
//   :297  "Start a local model server (`ollama serve`)"
//
// Every one of them names a capability RigRun already has and declined to use.
// `setup:install-ollama` downloads and runs the signed installer (and uses a
// bundled copy when the machine is air-gapped); `setup:start-ollama` is what
// the packaged app already calls to start Ollama on launch; the Models tab
// downloads a model with a confirmation, a cancel and real progress (P0-188).
//
// So the remedy is no longer a sentence. It is an OFFER — a token the surface
// turns into a button — and the sentence's only job is to say what RigRun is
// about to do.
//
// THE ONE LEGITIMATE EXCEPTION IS CONFIGURATION, NOT HOMEWORK. Pointing RigRun
// at a server the user already runs is a real choice that only they can make,
// and Settings -> Backend is an in-app destination. "Go and install something"
// is not, and `connect-server` is the only offer here that leads to a screen
// rather than to RigRun doing the work.
// ---------------------------------------------------------------------------

/**
 * An action RigRun can take, or a screen inside RigRun it can open.
 *
 * Deliberately a token and not a label: this value crosses the message envelope
 * and is persisted with the conversation, so it must not carry English. The
 * bubble renders it through `t()`.
 */
export type ChatFailureOffer =
  /** RigRun downloads and runs the signed Ollama installer itself. */
  | 'install-ollama'
  /** RigRun starts the Ollama it already found on disk. */
  | 'start-ollama'
  /** RigRun opens its own model browser, which downloads with a confirmation. */
  | 'download-model'
  /** Settings -> Backend. Configuration the user owns, not homework. */
  | 'connect-server'
  /**
   * P0-197. Settings -> Models, where the OpenRouter key field lives.
   *
   * This is the SECOND of the two fixes `no_provider_available` names, and
   * before this row there was no token for it at all -- so a refusal that said
   * "two different things fix this" could only ever offer one of them. It
   * shares a destination with `download-model` because the key field and the
   * model browser are on the same tab; the label is what tells the user which
   * of the two things on that screen they came for.
   */
  | 'add-cloud-key'
  /**
   * P0-197. Settings -> Routing: the tiers, the latency budget, the daily and
   * session cloud budgets, and provider health. Every routing refusal the
   * server can raise names one of those controls in its own `detail`, and
   * every one of them was unreachable from the failure that named it.
   */
  | 'open-routing-settings'
  /**
   * P3-320. Settings -> Account: the signed-in identity, the active sessions and
   * the way out of a stale one.
   *
   * Every `authentication:*` and every account-shaped `authorization:*` refusal
   * lands here, and before this token there was nowhere for them to land at all:
   * a session that expired while the chat window was open produced a 401, which
   * `humanizeStreamError` rendered as a status-code guess under a Retry button
   * that could only ever re-send the same dead token. That is the exact shape of
   * P0-197 -- a server that said precisely what was wrong, and a screen that
   * said "something went wrong" -- in the family a user hits most after routing.
   */
  | 'open-account-settings'
  /**
   * P3-320. Settings -> Privacy: default classification and the air-gapped /
   * paranoid posture.
   *
   * `routing:paranoid_mode` and `authorization:classification_block` are the
   * user's own POSTURE refusing, not a fault. Both name a control the user set
   * deliberately, and neither was reachable from the failure that cited it.
   * `paranoid_mode` in particular was invisible to the old gate, which read
   * server.go and not routingapi/service.go, so the renderer had no answer for a
   * type the server had been writing all along.
   */
  | 'open-privacy-settings'
  /**
   * FINISH.md P0-542. A model picker filtered to models that can read images,
   * for THIS conversation, offered on the refusal that says the current one
   * cannot.
   *
   * THIS IS THE OFFER THE VISION ROW BELOW SAID DID NOT EXIST. Its comment read
   * in full: "The control this wants is a model picker filtered to
   * vision-capable models, and no such offer kind exists -- the seven that do
   * are settings links, a key prompt, a server prompt and a download. Using
   * `open-routing-settings` because it is nearest would send somebody to a page
   * that does not answer their question. The missing offer is filed, not
   * faked." It is no longer missing.
   *
   * IT IS THE FIRST OFFER THAT IS NOT A DESTINATION. The other eight open a
   * screen or run an installer; this one changes the conversation's model and
   * re-sends, because that is the single action that turns this refusal into an
   * answer. Sending the user to Settings -> Models would be the errand the
   * sentence this URN replaced was rejected for.
   *
   * ITS OPERANDS COME FROM THE SERVER, NOT FROM A GUESS. `model` names what
   * would actually have answered and `requested_model` the hint the caller gave
   * -- and the composer deliberately answers `'unknown'` for `'auto'` because
   * `modelStore` fetches `/models/local` and never the route that reports the
   * resolved default, so NOTHING the renderer holds names the model Auto
   * becomes. This offer does not re-invent that guess: it acts on what the
   * refusal told it, after the fact.
   */
  | 'pick-vision-model';

/** Every offer this module can emit. Used by the surface and by the gate. */
export const ALL_CHAT_FAILURE_OFFERS: readonly ChatFailureOffer[] = [
  'install-ollama',
  'start-ollama',
  'download-model',
  'connect-server',
  'add-cloud-key',
  'open-routing-settings',
  'open-account-settings',
  'open-privacy-settings',
  'pick-vision-model',
];

/** Narrow an envelope's persisted strings back to offers, dropping anything else. */
export function parseChatFailureOffers(raw: unknown): ChatFailureOffer[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((x): x is ChatFailureOffer =>
    (ALL_CHAT_FAILURE_OFFERS as readonly unknown[]).includes(x),
  );
}

/**
 * The operands an offer needs, travelling on the error envelope beside the
 * offer tokens themselves.
 *
 * FINISH.md P0-542. `offers` is a list of TOKENS on purpose (P0-194: the label
 * is resolved at render time so an Arabic build renders Arabic). A token
 * carries no operand, and `pick-vision-model` has two: the model that could not
 * see, and the routing hint the caller named if they named one.
 *
 * They are PERSISTED for exactly the reason the tokens are. A reloaded
 * conversation has to render the same control it rendered before, and deriving
 * the operands at render time would be worse than not having them: the model
 * the conversation is set to has probably CHANGED by then -- possibly by this
 * very offer -- so a re-derivation would exclude the wrong model from the list.
 */
export interface ChatOfferContext {
  /** The model that would actually have answered, per the server. */
  model?: string;
  /** The routing hint the caller named. Absent when they named the model itself. */
  requested_model?: string;
}

/**
 * Narrow a persisted offer context, dropping anything that is not a usable
 * string. An envelope written by a newer build degrades to fewer facts rather
 * than to a crash or to `[object Object]` inside a sentence.
 */
export function parseChatOfferContext(raw: unknown): ChatOfferContext | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const o = raw as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const model = str(o.model);
  const requested = str(o.requested_model);
  if (!model && !requested) return undefined;
  return { model, requested_model: requested };
}

/** The part of the sentence that names what is wrong with the model path. */
function ollamaClause(r: ModelReadiness): string {
  if (r.ollamaInstalled === false) {
    return 'Ollama is not installed on this machine, so there is nothing local to answer with.';
  }
  if (r.ollamaRunning === false) {
    return r.ollamaInstalled === true
      ? 'Ollama is installed but is not running.'
      : 'Ollama did not answer.';
  }
  if (r.ollamaRunning === true && r.installedModelCount === 0) {
    return 'Ollama is running but has no models installed.';
  }
  if (r.ollamaRunning === true && (r.installedModelCount ?? 0) > 0) {
    const n = r.installedModelCount as number;
    return `Ollama is running with ${n} model${n === 1 ? '' : 's'} installed, but RigRun's backend could not reach it.`;
  }
  return '';
}

/**
 * What RigRun will do about it, given only what was measured.
 *
 * Same evidence rules as `ollamaClause` — an offer is only made when something
 * established that it is the right one. The default branch is the case where
 * nothing answered and nothing established what is on disk; it offers to start
 * a local server rather than to install one, because "install" is a claim about
 * the disk and nothing measured the disk.
 */
function ollamaOffers(r: ModelReadiness): ChatFailureOffer[] {
  if (r.ollamaInstalled === false) return ['install-ollama', 'connect-server'];
  if (r.ollamaRunning === false) return ['start-ollama', 'connect-server'];
  if (r.ollamaRunning === true && r.installedModelCount === 0) {
    return ['download-model', 'connect-server'];
  }
  return ['start-ollama', 'connect-server'];
}

/** The sentence that names what RigRun is about to do. No commands, no sites. */
function ollamaRemedy(r: ModelReadiness): string {
  if (r.ollamaInstalled === false) {
    return 'RigRun can install Ollama and download a model for you, here, without leaving this window. You can also point it at a model server you already run.';
  }
  if (r.ollamaRunning === false) {
    return 'RigRun can start it for you. You can also point RigRun at a model server you already run.';
  }
  if (r.ollamaRunning === true && r.installedModelCount === 0) {
    return "RigRun can download one for you — it names the size and where it goes before anything is fetched, and you can stop it. You can also point RigRun at a model server you already run.";
  }
  return 'RigRun can start a local model server for you. You can also point it at one you already run.';
}

/**
 * The sentence the user reads, and whether pressing Retry can change anything.
 *
 * `underlying` is the error the transport produced. It is kept whenever it
 * still carries information — when a model server IS up, the transport error is
 * the ONLY thing that says what went wrong, and replacing it with a cheerful
 * guess about models would be P0-184 all over again.
 */
export interface ChatFailureMessage {
  /** The whole sentence, ready to render. */
  text: string;
  /** False when nothing the user can press will help until the machine changes. */
  retryWillHelp: boolean;
  /** Which situation this describes. Exposed for tests and telemetry, not UI. */
  kind: ChatFailureKind;
  /**
   * P0-194. What RigRun offers to DO, in the order it should be offered.
   *
   * Empty is a real answer and the common one: when a model server IS up, or
   * when RigRun's own backend is restarting, there is nothing for RigRun to
   * install or start and Retry is the honest control.
   */
  offers: ChatFailureOffer[];
  /**
   * P0-542. The operands those offers need, when the server supplied any.
   *
   * Undefined for every failure this module classifies for itself: a readiness
   * measurement produces no operands, and manufacturing some would be the
   * `?? false` habit in a new field.
   */
  offerContext?: ChatOfferContext;
}

// ---------------------------------------------------------------------------
// FINISH.md P0-197 -- the server's own reason, joined all the way to a button.
//
// THE GENERAL RULE
// ----------------
// A PROBLEM TYPE NO RENDERER READS IS NOT AN API, IT IS A COMMENT.
//
// The Go server distinguishes seven routing refusals and writes, for each, an
// RFC 7807 body naming the exact screen that fixes it
// (`routingRefusalProblem` in internal/server/server.go). Before this row,
// grepping urn:rigrun:error over the whole renderer returned ONE file:
// generated/api-types.ts. Not a caller -- a generated declaration. So the
// distinction existed in the wire format, in the Go tests, and in the
// changelog, and nowhere a person could see it.
//
// It died twice on the way here, and both deaths were one layer discarding a
// fact the layer below had gone to trouble to establish:
//
//   1. packages/network/sse-client.ts threw away the response BODY, keeping
//      only `${status} ${statusText}`.
//   2. useStreamingChat.humanizeStreamError then mapped /\b503\b/ to
//      "The chat service is overloaded. Try again in a moment." -- a sentence
//      that is not merely vague but WRONG for all six: nothing was overloaded,
//      and trying again in a moment cannot work, because the server refused on
//      a configuration that a moment does not change.
//
// Third wave in a row where a correct reason died at a different boundary --
// at the screen (P0-185), at the IPC (P0-184's dropped `detail`), and now in a
// catch block. The pattern is identical every time: the layer that drops the
// fact is not the layer that produced it, so nothing in the producing layer's
// tests can notice.
//
// So the table below is not a convenience. It is the renderer's READING of the
// server's vocabulary, in one place, and
// __tests__/p0-197-problem-type-reaches-the-screen.test.ts reads the Go source
// and fails when the server grows a routing type this file does not answer.
// ---------------------------------------------------------------------------

/**
 * An RFC 7807 problem body the server sent, as the transport recovered it.
 *
 * Structurally identical to `SSEProblem` in @rigrun/network and deliberately
 * re-declared rather than imported: this module is the one that decides what a
 * refusal MEANS, and the transport's job is to carry it, not to interpret it.
 */
export interface ServerRefusal {
  /** The RFC 7807 `type` URN. */
  type: string;
  title?: string;
  detail?: string;
  status: number;
  /**
   * RFC 7807 section 3.2 extension members -- the OPERANDS of the URN.
   *
   * FINISH.md P0-542. A URN says WHICH decision the server took; an extension
   * member says WHAT IT TOOK IT ABOUT. Without them the only route to the
   * operand is parsing the Detail prose, which is exactly the defect the typed
   * URN was introduced to remove -- P0-341's words for it: "a stable
   * machine-readable CODE with no machine-readable OPERAND".
   *
   * `undefined` means the document carried none. Individual members are
   * `unknown` because they arrive off the wire; `refusalString` is the only
   * thing that narrows one, and it never invents a value.
   */
  extensions?: Record<string, unknown>;
}

/**
 * Read one extension member as a non-empty string, or undefined.
 *
 * A number, an object, an empty string and an absent member all yield
 * undefined, because a renderer that renders `[object Object]` into a sentence
 * about which model to pick is worse than one that says nothing. Absence is
 * the honest report of a value that was not carried (P3-297).
 */
export function refusalString(
  refusal: ServerRefusal | null | undefined,
  member: string,
): string | undefined {
  const v = refusal?.extensions?.[member];
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/**
 * WHAT THE RENDERER CAN DO ABOUT ONE REFUSAL.
 *
 * FINISH.md P3-320. This used to be a flat list of seven routing URNs plus a
 * switch returning offers, with `retryWillHelp` hardcoded `false` for all of
 * them — correct for routing, where the server declines on configuration a
 * moment does not change, and WRONG the instant the vocabulary widened past
 * routing. `rate_limit:exceeded` and `model:not_ready` are refusals a person
 * SHOULD retry, and withholding Retry from them is P0-192 inverted: a control
 * removed from the one case where pressing it works.
 *
 * So each type declares BOTH halves in one row, beside its reason. `offers` may
 * be a function when the offer depends on what the machine measured — a refusal
 * does not license a claim about the user's disk that nothing looked at.
 */
interface RefusalAnswer {
  /** What RigRun offers to DO. A token; ChatErrorOffers resolves label and action. */
  offers: readonly ChatFailureOffer[] | ((r: ModelReadiness) => ChatFailureOffer[]);
  /**
   * Can pressing Retry, unchanged, succeed?
   *
   * `false` withholds the button (P0-192). Declared per type rather than
   * assumed: the old blanket `false` was right by accident, because routing was
   * the only family in the table.
   */
  retry: boolean;
  /** Why these offers and this retryability. For a maintainer, not for code. */
  why: string;
}

// ---------------------------------------------------------------------------
// THE REFUSAL VOCABULARY — FINISH.md P3-320.
//
// WHY THIS IS THE FIX AND "TRANSLATE THE SENTENCES" IS NOT
// --------------------------------------------------------
// A census counted 1,275 user-facing sentence sites in the Go server, 840
// distinct, across 109 of 519 non-test files — the same order of magnitude as
// the entire renderer (1,547). The obvious response is to translate them, and
// it is the wrong one for a structural reason rather than a matter of effort:
// the locale files live in apps/desktop/src/locales and THE GO SERVER CANNOT
// READ THEM. Translating 840 strings means translating the FALLBACK into a
// directory the party that emits it has no access to, while the
// machine-readable half — the only part a renderer can act on — stays absent.
//
// P0-197 already built the other answer for seven routing URNs: the server
// sends a stable `type`, the renderer turns it into an in-app ACTION, and the
// server's English `title`/`detail` is the fallback for a build that meets a
// URN it does not know. This is that pattern extended.
//
// THE PRIORITISATION, AND THE ARGUMENT FOR IT
// -------------------------------------------
// Not by file size. `authapi/service.go` has 155 sentence sites and
// `security/wipe_manifest.go` 62, and almost none of either is text a person
// reading a chat bubble will ever see. The ordering is BY WHAT A USER HITS ON
// A CHAT TURN:
//
//   1. THE 21 CANONICAL `httputil` CONSTRUCTORS (internal/httputil/problems.go).
//      These are what a handler reaches for by default, so they are what a user
//      meets most: a session expiring mid-conversation, a conversation deleted
//      in another window, a model still loading, a body the server would not
//      parse. They are also a CLOSED, NAMED set in ONE file, which is what makes
//      them gateable in both directions rather than approximately.
//   2. EVERY URN `internal/server/server.go` CAN WRITE. That file is the chat
//      request path, so a URN it emits is one a chat turn can receive by
//      construction.
//   3. EVERY `routing:*` URN ANYWHERE. Where P0-197 started, and it now includes
//      `paranoid_mode` from routingapi/service.go — a type the renderer had no
//      answer for purely because the old gate read server.go and nothing else.
//
// WHAT IS DELIBERATELY NOT HERE, measured rather than promised: the remaining
// ad-hoc URNs (sandbox, oauth, memory, mfa, file, skills — surfaces a chat
// bubble does not render) and the 163 `Type: "about:blank"` problems the Go
// server still writes, 38 of them in conversation_handlers.go alone. That last
// number is the sharper one: `about:blank` is RFC 7807 for "no machine-readable
// type", so those are English sentences that OPTED OUT of this pattern rather
// than ones that have not reached it yet. Both counts are asserted in
// __tests__/p0-197-problem-type-reaches-the-screen.test.tsx, so they are numbers
// somebody can watch move instead of a promise.
// ---------------------------------------------------------------------------

const REFUSAL_VOCABULARY = {
  // -- 1. ROUTING (P0-197). The server declined BEFORE the stream opened, on
  //       the configuration as it stands, so none of these is retryable.
  'urn:rigrun:error:routing:no_provider_available': {
    // P0-186's whole point: TWO facts, TWO fixes, and the user has to be told
    // which is which. Offering only one would rebuild the defect one level
    // above where it was fixed.
    offers: (r: ModelReadiness): ChatFailureOffer[] => [
      ...ollamaOffers(r).filter((o) => o !== 'connect-server'),
      'add-cloud-key',
      'connect-server',
    ],
    retry: false,
    why: 'no tier had a usable provider. Local and cloud both fix it; the server named both.',
  },
  'urn:rigrun:error:routing:cloud_not_configured': {
    offers: ['add-cloud-key', 'connect-server'],
    retry: false,
    why: 'the user asked for a CLOUD model and nothing was substituted. A local model does not grant the request they made.',
  },
  'urn:rigrun:error:routing:no_eligible_tier': {
    offers: ['open-routing-settings'],
    retry: false,
    why: "the user's own tier configuration excluded every candidate.",
  },
  'urn:rigrun:error:routing:budget_exceeded': {
    offers: ['open-routing-settings'],
    retry: false,
    why: 'the daily cloud budget is spent. The control is on the routing tab.',
  },
  'urn:rigrun:error:routing:session_budget_exceeded': {
    offers: ['open-routing-settings'],
    retry: false,
    why: 'the session cloud budget is spent. Same tab, different control.',
  },
  'urn:rigrun:error:routing:circuit_open': {
    offers: ['open-routing-settings'],
    retry: false,
    why: 'a provider was tripped out by repeated failures; provider health is on the routing tab.',
  },
  'urn:rigrun:error:routing:paranoid_mode': {
    // P3-320 / B43. routingapi/service.go writes this and the old gate read
    // only server.go. Routing, not privacy: the Air-gapped switch lives on
    // Settings -> Routing (and the sidebar shield), not on the Privacy tab.
    offers: ['open-routing-settings'],
    retry: false,
    why: 'air-gapped/paranoid posture forbids the route. Retrying cannot change a posture.',
  },
  'urn:rigrun:error:routing:failed': {
    // The catch-all the server itself could not classify. It has a detail and
    // nothing else, so guessing at a screen would be inventing a remedy.
    offers: [],
    retry: false,
    why: 'the server could not classify its own refusal. Offering a screen would be a guess.',
  },

  // -- 2. INFERENCE. server.go's chat path, plus the two httputil constructors.
  'urn:rigrun:error:inference:tier_failed': {
    offers: ['open-routing-settings'],
    retry: true,
    why: 'one tier was tried and failed. Another may serve, and the tier order is a control.',
  },
  'urn:rigrun:error:inference:model_not_installed': {
    // FINISH.md P3-2710. `tier_failed` above is the RIGHT answer when a tier
    // really failed, and the WRONG one when the engine answered and simply
    // does not have the model: it sends the reader to provider health for a
    // provider that is healthy, and offers Retry, which re-asks a question
    // already answered. The server now separates the two, and this row is
    // what makes the separation reach a button.
    offers: ['download-model'],
    retry: false,
    why: 'the engine answered and does not have that model. Retrying asks the same '
      + 'question; installing it is what changes the answer, and RigRun does that itself.',
  },
  'urn:rigrun:error:inference:timeout': {
    offers: [],
    retry: true,
    why: 'the model did not answer in time. Load is a property of the moment, so Retry is honest.',
  },
  'urn:rigrun:error:inference:context_exceeded': {
    offers: [],
    retry: false,
    why: 'the conversation is longer than the model can hold. Resending sends the same tokens.',
  },

  // -- 3. AUTHENTICATION. The most common non-routing failure a chat turn meets:
  //       a session that expired while the window was open. Before this row it
  //       flattened into a 401 status guess with nothing to press.
  'urn:rigrun:error:authentication:missing': {
    offers: ['open-account-settings'],
    retry: false,
    why: 'no credentials were sent. Account is where a session is established.',
  },
  'urn:rigrun:error:authentication:invalid': {
    offers: ['open-account-settings'],
    retry: false,
    why: 'the credentials were rejected. Resending them unchanged gets the same answer.',
  },
  'urn:rigrun:error:authentication:token_expired': {
    offers: ['open-account-settings'],
    retry: false,
    why: 'the access token expired and the silent refresh did not save it, or this would not have surfaced.',
  },
  'urn:rigrun:error:authentication:refresh_expired': {
    offers: ['open-account-settings'],
    retry: false,
    why: 'the refresh token expired. Only signing in again fixes it.',
  },

  // -- 4. AUTHORIZATION AND POSTURE.
  'urn:rigrun:error:authorization:insufficient_scope': {
    offers: ['open-account-settings'],
    retry: false,
    why: 'the session lacks the scope. Account shows which session is in use and lets it be replaced.',
  },
  'urn:rigrun:error:authorization:lockout': {
    offers: ['open-account-settings'],
    retry: false,
    why: 'the account is locked after failed attempts. Retrying extends the lockout rather than lifting it.',
  },
  'urn:rigrun:error:authorization:classification_block': {
    offers: ['open-privacy-settings'],
    retry: false,
    why: "this conversation's classification forbids the route. The default-classification control is on privacy.",
  },

  // -- 5. VALIDATION. The client sent something the server would not take. None
  //       is retryable: the same request produces the same refusal.
  'urn:rigrun:error:validation:invalid_body': {
    offers: [],
    retry: false,
    why: "the body did not parse. That is this app's bug, not the user's, and no screen fixes it.",
  },
  'urn:rigrun:error:validation:invalid_parameter': {
    offers: [],
    retry: false,
    why: 'a parameter was refused; the server names which one and why in its own detail.',
  },
  'urn:rigrun:error:validation:body_too_large': {
    offers: [],
    retry: false,
    why: 'the request exceeded the size limit. Resending it sends the same bytes.',
  },
  'urn:rigrun:error:validation:message_too_long': {
    offers: [],
    retry: false,
    why: 'the message exceeded the length limit. Shortening it is the only fix and only the user can do it.',
  },

  // -- 6. THE CONVERSATION ITSELF.
  'urn:rigrun:error:resource:not_found': {
    offers: [],
    retry: false,
    why: 'the conversation or message this turn targets is not there. A second identical request finds it no better.',
  },
  'urn:rigrun:error:resource:gone': {
    offers: [],
    retry: false,
    why: 'it was permanently deleted. Saying so is more use than a Retry that cannot succeed.',
  },
  'urn:rigrun:error:resource:conflict': {
    offers: [],
    retry: true,
    why: 'a competing write won. Once it has landed the same request can succeed, so Retry is honest.',
  },

  // -- 7. MODELS.
  'urn:rigrun:error:model:not_found': {
    offers: ['download-model'],
    retry: false,
    why: 'the named model is not installed. The model browser is where that is fixed, with the size shown.',
  },
  'urn:rigrun:error:model:not_ready': {
    offers: ['download-model'],
    retry: true,
    why: 'the model is loading. Retry genuinely helps, and the browser shows what is installed.',
  },
  'urn:rigrun:error:tools:model_cannot_call_tools': {
    offers: [],
    retry: false,
    why: 'the selected model has no tool-calling capability, so resending with tools on fails identically.',
  },

  // -- 8. CAPACITY AND THE SERVER ITSELF. Retryable, and no screen: naming one
  //       would send the user somewhere that changes nothing.
  'urn:rigrun:error:rate_limit:exceeded': {
    offers: [],
    retry: true,
    why: 'a rate limit. It expires by the clock, which is exactly what Retry is for.',
  },
  'urn:rigrun:error:server:internal': {
    offers: [],
    retry: true,
    why: 'an unexpected server-side failure. It may not recur, and no setting the user owns caused it.',
  },
  'urn:rigrun:error:server:unavailable': {
    offers: [],
    retry: true,
    why: 'a dependency is temporarily down. The server says which in its own detail.',
  },
  'urn:rigrun:error:vision:model_cannot_see': {
    // THE SAME CROSS-LANE CONNECTOR AS THE ENTRY BELOW, one wave later, and
    // this time the lead caused it: 49B wrote the refusal as a SENTENCE that
    // told the reader to go and look in Settings and to "configure a vision
    // backend" — homework, in a refusal, on the surface no locale file can
    // reach (P0-194). i18n-gate refused it. The lead replaced it with this URN
    // at Wave 49 close, and THIS gate immediately went red, correctly: a
    // problem type no renderer reads is not an API, it is a comment.
    //
    // WHAT THIS COMMENT USED TO SAY, AND WHY IT IS NOW WRONG. It read:
    // "`offers` is EMPTY, and that is a deliberate refusal rather than an
    // oversight. The control this wants is a model picker filtered to
    // vision-capable models, and no such offer kind exists -- the seven that do
    // are settings links, a key prompt, a server prompt and a download... The
    // missing offer is filed, not faked."
    //
    // FINISH.md P0-542 built it. The offer exists, and two waves of server work
    // exist so that it could: P0-341 gave ProblemDetails extension members and
    // this refusal has shipped `model` and `requested_model` ever since,
    // precisely so a client could open a filtered picker "instead of reading a
    // sentence" (httputil/problems.go says so in as many words). Nobody had
    // read them. Now something does.
    //
    // STILL NOT retryable, and that is unchanged: the same request with the
    // same model refuses again, by construction, so a Retry button would be a
    // control that cannot work. The picker is not a retry -- it CHANGES the
    // request, which is the only thing that changes the outcome.
    offers: ['pick-vision-model'],
    retry: false,
    why: 'this model has no vision capability, so the images were not sent. Choosing a model that can see is the only thing that changes the outcome — the same request will refuse again.',
  },
  'urn:rigrun:error:server:entropy': {
    // A CROSS-LANE CONNECTOR, and it is the Wave 32 lesson again: the Go side
    // added this refusal (P0-260, `httputil.ProblemEntropyUnavailable`) and the
    // renderer had no answer for it, so this gate went red the moment it
    // landed. Both ends of one path, one wave.
    //
    // Nothing is offered because nothing the user owns is the cause: no key, no
    // server URL and no model fixes a failed `crypto/rand`. Retryable because
    // the Go helper says so in the same words — "503 and not 500: the machine
    // is expected to recover" — so a Retry button is the honest control and a
    // settings link would be a wrong turn dressed as help.
    offers: [],
    retry: true,
    why: 'the system entropy source failed, so no secure identifier could be minted. Transient by construction; no user setting causes it.',
  },
} as const satisfies Record<string, RefusalAnswer>;

export type KnownRefusalType = keyof typeof REFUSAL_VOCABULARY;

/** Every refusal type this renderer reads. The gate compares it to the Go source. */
export const KNOWN_REFUSAL_TYPES: readonly KnownRefusalType[] = Object.keys(
  REFUSAL_VOCABULARY,
) as KnownRefusalType[];

/** The declared answer for one type. Exported so the gate can assert on it directly. */
export function refusalAnswer(t: KnownRefusalType): RefusalAnswer {
  return REFUSAL_VOCABULARY[t] as RefusalAnswer;
}

export function isKnownRefusalType(t: string): t is KnownRefusalType {
  return (KNOWN_REFUSAL_TYPES as readonly string[]).includes(t);
}

/** Narrow an arbitrary value into a refusal, or null. Invents nothing. */
export function parseServerRefusal(raw: unknown): ServerRefusal | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.type !== 'string' || o.type === '') return null;
  if (typeof o.status !== 'number') return null;
  return {
    type: o.type,
    title: typeof o.title === 'string' ? o.title : undefined,
    detail: typeof o.detail === 'string' ? o.detail : undefined,
    status: o.status,
    // P0-542. The transport flattens the non-core members into `extensions`
    // (packages/network/src/sse-client.ts). Carried through unchanged: this
    // function narrows an envelope into a refusal, and re-deciding which
    // members are meaningful would put that judgement in two places.
    extensions:
      typeof o.extensions === 'object' && o.extensions !== null
        ? (o.extensions as Record<string, unknown>)
        : undefined,
  };
}

/**
 * What RigRun offers to DO about a refusal it recognises.
 *
 * The local half comes from `ollamaOffers`, i.e. from the SAME evidence rules
 * as every other offer on this surface -- a refusal does not license a claim
 * about the user's disk that nothing measured. The cloud half comes from the
 * refusal itself, which is the only party that knows a cloud provider was
 * eligible and absent.
 *
 * P3-320: the switch this replaced had to grow an arm per type, which is what
 * made a 7-entry vocabulary feel like the natural size. A table does not.
 */
function refusalOffers(t: KnownRefusalType, r: ModelReadiness): ChatFailureOffer[] {
  const { offers } = refusalAnswer(t);
  return typeof offers === 'function' ? offers(r) : [...offers];
}

/**
 * The sentence for a refusal.
 *
 * The server's own `title` and `detail` are used VERBATIM and never
 * paraphrased, for the same reason `serverSays` quotes rather than summarises:
 * the server is the only party that knows which of six decisions it made, and
 * a renderer that rewords it is one release from rewording it wrongly. When
 * the body carried no detail -- a proxy stripped it, an older server -- the
 * type is named instead, because an unfamiliar URN a user can paste into an
 * issue is still more than "something went wrong".
 */
function refusalText(refusal: ServerRefusal): string {
  const title = refusal.title?.trim();
  const detail = refusal.detail?.trim();
  if (detail) return title ? title + '. ' + detail : detail;
  if (title) return title;
  return 'The server refused this request (' + refusal.type + ').';
}

export function describeChatFailure(
  r: ModelReadiness,
  underlying?: string,
  refusal?: ServerRefusal | null,
): ChatFailureMessage {
  // P0-197. A refusal OUTRANKS the readiness classification, and that ordering
  // is the substance of the fix rather than a precedence detail.
  //
  // The case that motivated it: the backend answers /health, `chat_backend` is
  // `ready`, so `classifyReadiness` correctly says `model-server-up` and this
  // function says "the model server is connected, so this is not a
  // missing-model problem" with offers: []. Meanwhile the server refused the
  // turn with `no_provider_available` because the tier the router needed had no
  // usable provider. Both statements are true; only one of them is about why
  // THIS turn failed, and it is the one the server made.
  //
  // An UNRECOGNISED type deliberately falls through to the readiness path
  // rather than being rendered raw. A build meeting a newer server says what it
  // can still measure for itself -- the same rule `parseChatBackend` and
  // `parseChatFailureOffers` already follow.
  if (refusal && isKnownRefusalType(refusal.type)) {
    return {
      kind: 'server-refused',
      // P3-320. This was a hardcoded `false`, which was right for all seven
      // routing types and wrong for the family the vocabulary grew into: a rate
      // limit expires by the clock and a loading model finishes loading, so
      // withholding Retry there removes the one control that would have worked.
      // Each type now DECLARES it (P0-192 is what makes `false` actually
      // withhold the button).
      retryWillHelp: refusalAnswer(refusal.type).retry,
      offers: refusalOffers(refusal.type, r),
      // P0-542. The server's own operands, carried verbatim from the RFC 7807
      // extension members. `parseChatOfferContext` returns undefined when the
      // document carried none, and undefined is rendered as "we were not told"
      // rather than filled in from the machine.
      offerContext: parseChatOfferContext(refusal.extensions),
      text: refusalText(refusal),
    };
  }

  // U8: When a turn stopped because WebSearch / WebFetch detected no internet
  // connection, surface that plain sentence directly with Retry rather than
  // wrapping it in model-server readiness prose ("lists N models, so this is
  // not a missing-model problem").
  if (underlying && /no internet connection/i.test(underlying)) {
    return {
      kind: 'model-server-up',
      retryWillHelp: true,
      offers: [],
      text: underlying,
    };
  }

  const kind = classifyReadiness(r);
  const detail = r.chatBackend?.detail?.trim();
  // The readiness probe's own words, appended ONLY where they are about the
  // failure, and labelled as what they are.
  //
  // This used to read `The server reports: ${detail}.` on every branch. The
  // detail is a polled HEALTH note, not something this turn produced -- the
  // header above quotes its natural shape, `{state:"none", detail:"no model
  // server answered; still checking every 30s"}` -- so on a healthy backend it
  // reached the user as "The server reports: the configured model server
  // answered" beside a request that had just died. Measured on a truncated
  // stream in the packaged build.
  //
  // Where readiness is BAD the note explains the failure and is kept. Where
  // readiness is GOOD it describes something that is not the problem, and the
  // honest thing is silence: the branches below already say what they know.
  const readinessIsTheProblem = kind !== 'model-server-up';
  const serverSays =
    detail && readinessIsTheProblem ? ` The readiness check says: ${detail}.` : '';

  switch (kind) {
    case 'backend-down':
      return {
        kind,
        retryWillHelp: true,
        offers: [],
        text:
          "RigRun's own server is not answering, so the message was never sent. " +
          'It usually restarts itself within a few seconds — wait, then send again. ' +
          'If it keeps failing, quit RigRun and reopen it.',
      };

    case 'no-model-server': {
      const where = r.chatBackend?.baseUrl ? ` (last tried ${r.chatBackend.baseUrl})` : '';
      return {
        kind,
        // A refused dial at every address is the one thing that makes Retry
        // pointless: nothing about pressing it changes what is listening.
        // P0-192 is what finally made that `false` mean something on screen.
        retryWillHelp: false,
        offers: ollamaOffers(r),
        text:
          `No model server answered at any address RigRun checked${where}, so there is nothing ` +
          `to generate a reply. ${ollamaClause(r)} ${ollamaRemedy(r)} ` +
          'RigRun re-checks every 30 seconds and picks one up without a restart.' +
          serverSays,
      };
    }

    case 'searching': {
      const secs = r.chatBackend?.elapsedMs ? Math.round(r.chatBackend.elapsedMs / 1000) : null;
      return {
        kind,
        retryWillHelp: true,
        offers: [],
        text:
          `RigRun is still looking for a model server${secs === null ? '' : ` (${secs}s so far)`}. ` +
          'Nothing is wrong with the message — send it again in a moment. ' +
          'RigRun adopts the first server that answers, without a restart.' +
          serverSays,
      };
    }

    case 'model-server-up': {
      // FINISH.md P0-1646. THIS BRANCH USED TO RULE OUT A CAUSE IT HAD NEVER
      // LOOKED AT.
      //
      // It was one sentence with no conditions on it:
      //
      //   "The model server at X (Y) is connected, so this is not a
      //    missing-model problem. The request itself failed: ..."
      //
      // shipped with `retryWillHelp: true` and `offers: []`. Driven against an
      // engine answering `/api/tags -> {"models":[]}` -- a freshly-installed
      // Ollama with nothing pulled -- it told the user the one cause that was
      // actually present could not be the cause, named a model that was not on
      // that server, and gave them nothing to press.
      //
      // `chatBackend.state` says a server ANSWERED. It says nothing about what
      // that server serves. Those are different facts and this branch was
      // deriving the second from the first.
      //
      // The measurement was already in the argument. `installedModelCount` has
      // been on `ModelReadiness` since P0-194 and `probeModelReadiness` fills
      // it in whenever Ollama answered. This branch simply never read it.
      //
      // Three cases now, which is this file's own rule applied to its own
      // worst sentence:
      //
      //   measured, zero      say so, withhold Retry, offer the download.
      //   measured, positive  the original sentence, now licensed.
      //   not measured        say LESS: report the failure and rule nothing
      //                       out in either direction.
      const at = r.chatBackend?.baseUrl ? ` at ${r.chatBackend.baseUrl}` : '';
      const failed = `The request failed: ${underlying || 'no reason was reported'}.`;

      // MEASURED AND EMPTY. A server that serves nothing cannot answer, and it
      // will answer identically every time, so Retry is withheld (P0-192 is
      // what makes `false` actually remove the button) and the control that
      // CAN change the outcome is offered instead.
      if (r.ollamaRunning === true && r.installedModelCount === 0) {
        return {
          kind,
          retryWillHelp: false,
          offers: ollamaOffers(r),
          text:
            `The model server${at} answered, but it has no models, so there is nothing ` +
            `for it to reply with. ${ollamaRemedy(r)} ${failed}` +
            serverSays,
        };
      }

      // MEASURED AND STOCKED. Only here has anything established that a
      // missing model is not the explanation.
      if (r.ollamaRunning === true && (r.installedModelCount ?? 0) > 0) {
        const using = r.chatBackend?.model ? ` (${r.chatBackend.model})` : '';
        const n = r.installedModelCount as number;
        return {
          kind,
          retryWillHelp: true,
          offers: [],
          text:
            `The model server${at}${using} is connected and lists ${n} ` +
            `model${n === 1 ? '' : 's'}, so this is not a missing-model problem. ` +
            failed +
            serverSays,
        };
      }

      // NOT MEASURED. The model name is deliberately NOT repeated here: it is
      // what the server REPORTED it adopted, and repeating it beside "is
      // connected" reads as RigRun confirming the model exists -- which is the
      // half of the original sentence that was a fabrication rather than an
      // overreach.
      return {
        kind,
        retryWillHelp: true,
        offers: ['connect-server'],
        text:
          `A model server${at} answered, so the message reached one. ${failed} ` +
          'RigRun could not check which models that server has, so it cannot say ' +
          'whether a missing model explains this.' +
          serverSays,
      };
    }

    case 'unknown':
      return {
        kind,
        retryWillHelp: true,
        // The sentence used to end by naming a screen. Naming it is fine —
        // it is configuration — but a named screen with no way to reach it is
        // still an errand, so the screen comes with the button that opens it.
        offers: ['connect-server'],
        text:
          `${underlying || 'The request failed'}. RigRun could not determine whether a model ` +
          'server is running, so it cannot say whether sending again will help. ' +
          'Settings → Backend shows what it can reach.',
      };
  }
}

/**
 * The error envelope the chat transcript stores for a failed reply.
 *
 * Built here rather than inline in `useSendMessage` so the test can render the
 * REAL MessageBubble over the REAL envelope and assert the sentence a person
 * would read. A test that asserted the store held the right string would be the
 * P0-185 defect itself: the store held the right thing all along.
 */
export function chatErrorEnvelope(
  r: ModelReadiness,
  underlying?: string,
  refusal?: ServerRefusal | null,
): {
  type: 'error';
  error_type: string;
  message: string;
  retryable: boolean;
  offers: ChatFailureOffer[];
  offer_context?: ChatOfferContext;
} {
  const described = describeChatFailure(r, underlying, refusal);
  return {
    type: 'error',
    // The kind travels with the envelope so a reload renders the same
    // classification rather than re-deriving it from a machine that has since
    // changed. `stream_error` is kept for the cases that are genuinely just a
    // transport failure.
    error_type: described.kind === 'model-server-up' ? 'stream_error' : described.kind,
    message: described.text,
    retryable: described.retryWillHelp,
    // P0-194. The offers travel with the envelope for the same reason the kind
    // does: a reloaded conversation must render the same three buttons it
    // rendered before, and deriving them from the machine at render time would
    // make an old failure silently change what it offers.
    offers: described.offers,
    // P0-542. Snake_case because it is a PERSISTED wire field beside
    // `error_type` and `offers`, not a renderer-side property. Omitted rather
    // than written as an empty object when the server supplied nothing, so
    // "the server sent no operands" and "the server sent empty operands" stay
    // distinguishable on reload.
    ...(described.offerContext ? { offer_context: described.offerContext } : {}),
  };
}

// ---------------------------------------------------------------------------
// P0-184: the same facts, as the setup banner's four reasons
// ---------------------------------------------------------------------------

/**
 * The banner's own vocabulary. Identical to `SetupIncompleteReason` in
 * src/app/setup-status.ts — deliberately re-declared rather than imported,
 * because apps/desktop/src may not import from src/ (source-roots.test.ts pins
 * that at zero) and this module is the one under apps/.
 *
 * `'ok'` means the live machine can answer right now, whatever a marker written
 * during some past setup claims. `'pending'` means the server is mid-sweep and
 * nothing is settled either way. `'unknown'` means nothing was measured and the
 * caller should fall back to what the wizard recorded — the only circumstance
 * in which a historical claim is the best evidence available.
 *
 * `'ok'` and `'pending'` both mean "say nothing", and they are still separate,
 * because only `'ok'` is grounds to ERASE a recorded reason. A sweep that is
 * still running is not evidence the install works, and a caller that treated it
 * as such would delete a true complaint every time the backend restarted.
 */
export type LiveSetupState =
  | 'ok'
  | 'pending'
  | 'backend-unreachable'
  | 'no-chat-model'
  | 'model-not-responding'
  | 'no-model-server'
  | 'unknown';

/**
 * What the setup banner should say RIGHT NOW.
 *
 * P0-184. The banner used to render a marker the wizard wrote once and nothing
 * ever revisited, and the marker was derived from `/v1/models` — which the Go
 * handler answers with the CONFIGURED default model name whether or not that
 * model exists (`handleModels` in internal/server/server.go: "Advertise the
 * single model this server is actually configured to serve"). So:
 *
 *   - with nothing installed, /v1/models still named a model, `hasChat` was
 *     true, the one-token ping failed, and the wizard recorded
 *     `model-not-responding` → "A chat model is installed but did not answer
 *     a test message." A statement about INSTALLATION derived from a statement
 *     about CONFIGURATION.
 *   - with models installed but that one call failing for its own reasons (401,
 *     timeout), `hasChat` went false and the wizard recorded `no-chat-model`
 *     → "No chat model was installed during setup." The wizard's own status
 *     card distinguishes those cases (`ready.modelsUnreachable`,
 *     `ready.modelsPresentUnservable`); `handleGetStarted` re-derived a coarser
 *     reason from `caps.hasChat` alone and threw the distinction away.
 *
 * Two independent bugs whose wrong answers happened to be each other's right
 * answer. Not a sign flip — inverting either one would have produced a banner
 * that is wrong in a new way. The fix is to stop deriving installation from
 * configuration and to stop reporting a frozen snapshot.
 *
 * THE INSTALLATION CLAIM IS THE ONE TO BE CAREFUL WITH. Three of the five
 * results below say something about what is on the user's disk, and each is
 * returned only from a measurement that establishes it:
 *
 *   no-chat-model         the binary is absent, or Ollama ANSWERED and listed
 *                         nothing. Both are positive findings.
 *   model-not-responding  Ollama answered and listed models, and the chat path
 *                         still cannot use them. This is the case that used to
 *                         read "No chat model was installed".
 *   no-model-server       nothing answered and nothing established what is
 *                         installed. Says only what was seen.
 */
export function liveSetupState(r: ModelReadiness): LiveSetupState {
  switch (classifyReadiness(r)) {
    case 'backend-down':
      return 'backend-unreachable';
    case 'model-server-up':
      // Something is answering chat. Whatever setup recorded, it is stale.
      return 'ok';
    case 'searching':
      // Mid-sweep is not a finding. Saying nothing beats saying something that
      // stops being true in 30 seconds -- but it is not a clean bill of health
      // either, so it does not license erasing what setup recorded.
      return 'pending';
    case 'no-model-server':
      if (r.ollamaInstalled === false) return 'no-chat-model';
      if (r.ollamaRunning === true && r.installedModelCount === 0) return 'no-chat-model';
      if (r.ollamaRunning === true && (r.installedModelCount ?? 0) > 0) {
        return 'model-not-responding';
      }
      // Ollama unreachable, or its binary's presence unknown. Nothing here
      // licenses a claim about what is installed, in either direction — so
      // the banner makes none.
      return 'no-model-server';
    case 'unknown':
      return 'unknown';
  }
}
