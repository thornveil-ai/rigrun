// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { create } from 'zustand';
import { registerStoreReset } from '@/lib/store-registry';
import {
  planGoal,
  refinePlan,
  fetchStackStatus,
  startBuild,
  streamBuild,
  listBuilds,
  getBuild,
  deleteBuild,
  cancelBuild,
  reviewBuild,
  fetchAgenticGate,
  type AgenticGate,
  type BuildState,
  type BuildSummary,
  type Plan,
  type ProgressEvent,
  type RunResult,
  type StackStatus,
  type TaskResult,
  type ReviewTurn,
  type TaskStatus,
} from '@/features/orchestrator/api';

/**
 * The last build this browser started.
 *
 * Persisted so a refresh reattaches instead of losing the view. Only the id is
 * stored — the build itself lives on the server, which is what makes it
 * survive a cleared cache or a different window.
 */
const LAST_BUILD_KEY = 'rigrun:build:last';

function rememberBuildId(id: string): void {
  try {
    localStorage.setItem(LAST_BUILD_KEY, id);
  } catch {
    // Private mode or disabled storage: reattachment is a convenience, and the
    // build is still listed in history.
  }
}

function readBuildId(): string | null {
  try {
    return localStorage.getItem(LAST_BUILD_KEY);
  } catch {
    return null;
  }
}

function forgetBuildId(): void {
  try {
    localStorage.removeItem(LAST_BUILD_KEY);
  } catch {
    /* nothing to clean up */
  }
}

// ---------------------------------------------------------------------------
// buildRunStore
//
// State for an agentic build run started from the chat composer.
//
// Run state lives here rather than in the composer because the run outlives the
// keystroke that started it: it renders in the message area, survives the
// composer re-rendering, and has to stay cancellable from a different component
// than the one that kicked it off.
// ---------------------------------------------------------------------------

/**
 * Live per-task view assembled from the progress stream.
 *
 * The point of tracking this separately from the final RunResult is
 * transparency: the user should be able to see WHICH model is working and on
 * WHAT, while it happens, rather than staring at a spinner and being handed a
 * verdict at the end. A run takes minutes; hiding the middle of it is what
 * makes local-model agentic work feel untrustworthy.
 */
export interface LiveTask {
  id: string;
  title: string;
  /** Which role is working right now, or null between steps. */
  activeRole: 'coder' | 'verifier' | 'breaker' | null;
  attempt: number;
  /** Latest one-line note from a role, e.g. "3/4 criteria met". */
  note: string;
  status: TaskStatus | 'running';
  /** Non-role phase currently in play, for a truthful live label. */
  stage?: 'compiling' | 'escalated';
  /** Whether the compile gate accepted this task. */
  compiled?: boolean;
  /** Per-role wall time, so a slow role is visible rather than inferred. */
  timings: Partial<Record<'coder' | 'verifier' | 'breaker', number>>;
}

/**
 * Where a build is in its lifecycle.
 *
 * `review` is the phase that matters. The architect's plan is shown and nothing
 * executes until the engineer approves it — because a wrong plan costs the
 * entire run, and correcting one costs twenty seconds of reading.
 */
export type BuildPhase = 'idle' | 'planning' | 'review' | 'running' | 'done';

interface BuildRunState {
  phase: BuildPhase;
  goal: string;
  context: string;
  /**
   * The existing project this build changes, or '' for a greenfield build.
   *
   * Held for the whole build because the run must use the SAME repository the
   * plan was made against — the plan assigns real paths out of it, and running
   * those against a different tree would write them into a project that never
   * had them.
   */
  repoRoot: string;
  /** The plan under review. Editable in place before it runs. */
  plan: Plan | null;
  /** True while the architect is revising, so the UI can disable Run. */
  refining: boolean;

  // Efficiency knobs, chosen before the run because they set its cost.
  maxAttempts: number;
  skipBreaker: boolean;

  /** Ordered live view of tasks, built from progress events. */
  tasks: LiveTask[];
  /** Raw event log, shown behind a disclosure for people who want it. */
  events: ProgressEvent[];
  /** What each role is generating right now, keyed `${task_id}:${role}`. */
  streaming: Record<string, string>;
  result: RunResult | null;
  /**
   * Tasks that finished before the run ended, with their code.
   *
   * Kept separate from `result` so that a run killed mid-flight still shows the
   * work that completed. A dropped stream used to discard a verified task's
   * output entirely and leave only "network error".
   */
  completed: TaskResult[];
  error: string | null;
  stack: StackStatus | null;

  /**
   * Whether agentic build can run at all, from the last round-trip probe.
   *
   * null means UNKNOWN — never "yes". A capability is proven by a completed
   * round-trip or it is not offered (§2), so the composer treats null exactly
   * as it treats not-ready: the control is not presented as available.
   */
  agenticGate: AgenticGate | null;
  /** True while a probe is in flight, so the menu can say "checking" not "no". */
  agenticGateChecking: boolean;
  /** Why the last probe failed, when it did. */
  agenticGateError: string | null;
  /**
   * Client clock reading of the last probe ATTEMPT, successful or not.
   *
   * Attempt rather than success, so a machine with nothing to find backs off
   * instead of re-probing on every open of the + menu. See GATE_RETRY_MS.
   */
  agenticGateAt: number | null;

  /** Server-side id of the build being viewed. */
  buildId: string | null;
  /**
   * The conversation this build belongs to.
   *
   * A build renders inline in its own conversation and nowhere else — so the
   * card checks this before drawing. Without it a single global card would
   * follow you into unrelated chats, which is the tool-window behaviour.
   */
  conversationId: string | null;
  /**
   * Terminal state reported by the server.
   *
   * The card must key completion off THIS, not off a client-side result
   * object: the durable path never produces one, so deriving "finished" from
   * its absence made a fully successful build report that it ended early.
   */
  buildState: BuildState | null;
  /** Every stored build, for the history list. */
  history: BuildSummary[];

  /**
   * The conversation ABOUT the build.
   *
   * It lives in the store, not in the workbench, because the input is the
   * app&#39;s own composer — a panel that owns both the input and the transcript
   * would be a second chat, which is the redundancy this layout removes.
   */
  reviewTurns: ReviewTurn[];
  reviewPending: boolean;
  /** Route review questions to the cloud architect instead of the local coder. */
  reviewUsesArchitect: boolean;
  setReviewUsesArchitect: (v: boolean) => void;
  /**
   * Ask the reviewer about the build currently in view.
   *
   * Returns the answer so the caller can put it in the conversation. The
   * answer does NOT belong to the build card: a transcript inside the card
   * would be a second chat log next to the app&#39;s own.
   */
  askReviewer: (question: string) => Promise<string | null>;

  /**
   * Called with a started build's id so the caller can put it in the
   * transcript. The store cannot do this itself without importing the
   * conversation store and creating a cycle.
   */
  onBuildStarted: ((id: string, goal: string) => void) | null;
  /**
   * Called when planning fails, so the transcript can say so.
   *
   * Without it a failed plan leaves the user's message in the conversation with
   * no reply under it — a dead branch. Four failed attempts in a row produced
   * "Branch 2 of 4" over three empty forks, and the one branch that had a build
   * on it was not the one being displayed. The user's screen was blank and the
   * build was running fine.
   */
  onPlanFailed: ((goal: string, error: string) => void) | null;
  setOnBuildStarted: (fn: ((id: string, goal: string) => void) | null) => void;
  setOnPlanFailed: (fn: ((goal: string, error: string) => void) | null) => void;

  attach: (id: string) => Promise<void>;
  restoreLastBuild: () => Promise<void>;
  loadHistory: () => Promise<void>;
  openBuild: (id: string) => Promise<void>;
  removeBuild: (id: string) => Promise<void>;

  /** Plan a goal and stop at review. */
  startPlan: (
    goal: string,
    conversationId?: string,
    context?: string,
    repoRoot?: string,
  ) => Promise<void>;
  /** Ask the architect to revise the current plan in the engineer's words. */
  refine: (feedback: string) => Promise<void>;
  /** Replace the plan with a hand-edited version. */
  setPlan: (plan: Plan) => void;
  setKnobs: (knobs: { maxAttempts?: number; skipBreaker?: boolean }) => void;
  /** Execute the approved plan. */
  approveAndRun: () => Promise<void>;
  cancelRun: () => void;
  clearRun: () => void;
  refreshStack: () => Promise<void>;
  /**
   * Re-probe whether agentic build can run, and cache the verdict.
   *
   * `force` skips the freshness check. Without it, repeated calls inside
   * GATE_FRESH_MS are no-ops — the probe issues a real completion against every
   * model it finds and takes tens of seconds, so calling it on every render of
   * the + menu would make opening the menu wait on a cold 30B model.
   */
  refreshAgenticGate: (force?: boolean, fast?: boolean) => Promise<void>;
}

/**
 * How long a gate verdict is treated as current.
 *
 * A verdict is a statement about model servers that can stop at any moment, so
 * it expires. Ten minutes is long enough that opening the + menu repeatedly
 * costs nothing, and short enough that a rig taken down mid-session stops being
 * reported as up. §2 rule 4 — a stale answer is never presented as a live one —
 * which is also why `probed_at` travels with the verdict and the panel shows it.
 */
export const GATE_FRESH_MS = 10 * 60 * 1000;

/**
 * How long to wait after a FAILED probe before trying again on its own.
 *
 * Much shorter than GATE_FRESH_MS: a failure is usually the backend still
 * starting, and holding the answer "unknown" for ten minutes over a blip would
 * hide a feature that came back thirty seconds later. But it is not zero
 * either, because without any backoff a machine with no model server re-probes
 * on every single open of the + menu.
 *
 * Settings → Agentic has a Check now button that passes `force` and ignores
 * both windows, which is the escape hatch for anyone who does not want to wait.
 */
export const GATE_RETRY_MS = 30 * 1000;

/**
 * The parts of the store that describe the MACHINE rather than a build.
 *
 * Clearing a run must not clear them. `stack` was already carried through the
 * three `...initialState` resets by hand, one property at a time, and the gate
 * being added beside it is exactly the kind of thing that gets missed in the
 * fourth — with a symptom that looks like the feature turning itself off after
 * a build finishes. Naming the set once means the next machine-scoped field is
 * added in one place.
 */
function machineFacts(s: {
  stack: StackStatus | null;
  agenticGate: AgenticGate | null;
  agenticGateAt: number | null;
  agenticGateError: string | null;
}) {
  return {
    stack: s.stack,
    agenticGate: s.agenticGate,
    agenticGateAt: s.agenticGateAt,
    agenticGateError: s.agenticGateError,
  };
}

const initialState = {
  phase: 'idle' as BuildPhase,
  goal: '',
  context: '',
  repoRoot: '',
  plan: null as Plan | null,
  refining: false,
  maxAttempts: 3,
  skipBreaker: false,
  tasks: [] as LiveTask[],
  events: [] as ProgressEvent[],
  /**
   * Live generation buffers, keyed `${task_id}:${role}`.
   *
   * Deliberately not part of `events` and never persisted — this is what the
   * model is typing right now, and it is replaced by the summary event the
   * moment that role finishes.
   */
  streaming: {} as Record<string, string>,
  result: null as RunResult | null,
  completed: [] as TaskResult[],
  buildId: null as string | null,
  conversationId: null as string | null,
  buildState: null as BuildState | null,
  history: [] as BuildSummary[],
  reviewTurns: [] as ReviewTurn[],
  reviewPending: false,
  reviewUsesArchitect: false,
  error: null as string | null,
  stack: null as StackStatus | null,
  agenticGate: null as AgenticGate | null,
  agenticGateChecking: false,
  agenticGateError: null as string | null,
  agenticGateAt: null as number | null,
};

/**
 * Whether the build in the store is on screen for this conversation, and so
 * owns the composer.
 *
 * Exported and shared deliberately. The composer used to decide this one way
 * (any build with results) and the send handler another (same build AND same
 * conversation), so the chip said "replying to this build" while the message
 * went to the ordinary chat model — the user got an answer about the wrong
 * subject entirely, with nothing on screen admitting it. One predicate, one
 * behaviour.
 */
export function isBuildInView(
  s: Pick<BuildRunState, 'buildId' | 'phase' | 'completed' | 'conversationId'>,
  activeConversationId?: string,
): boolean {
  if (s.buildId === null) return false;
  if (s.phase !== 'done' && s.completed.length === 0) return false;
  // A build with no recorded conversation predates the binding; let it scope
  // wherever it is shown rather than becoming unusable.
  if (!s.conversationId) return true;
  return s.conversationId === activeConversationId;
}

/**
 * Held outside the store because an AbortController is not state the UI renders
 * and putting it in the store would make every render see a new object.
 */
let controller: AbortController | null = null;

/** Folds one progress event into the live task list. */
/**
 * Key for a live generation buffer.
 *
 * Token events carry the role in `role`; the summary events that clear them
 * carry it in `kind`. Both sides must agree on this string or a buffer is never
 * cleared and the model appears to keep typing after it has finished.
 */
export function streamKey(e: ProgressEvent): string {
  return `${e.task_id ?? ''}:${e.role ?? e.kind}`;
}

function applyEvent(tasks: LiveTask[], e: ProgressEvent): LiveTask[] {
  if (e.kind === 'task_start') {
    // A task_start for a task we already have means a replayed or duplicated
    // event; update in place rather than showing the task twice.
    const existing = tasks.findIndex((t) => t.id === e.task_id);
    const fresh: LiveTask = {
      id: e.task_id ?? '?',
      title: e.message ?? '',
      activeRole: null,
      attempt: 1,
      note: '',
      status: 'running',
      stage: undefined,
      compiled: undefined,
      timings: {},
    };
    if (existing >= 0) {
      const next = [...tasks];
      next[existing] = fresh;
      return next;
    }
    return [...tasks, fresh];
  }

  const idx = tasks.findIndex((t) => t.id === e.task_id);
  if (idx < 0) return tasks;
  const next = [...tasks];
  const task = { ...next[idx], timings: { ...next[idx].timings } };

  if (e.kind === 'coder' || e.kind === 'verifier' || e.kind === 'breaker') {
    task.activeRole = e.kind;
    task.attempt = e.attempt ?? task.attempt;
    if (e.message) task.note = e.message;
    if (e.latency_ns) task.timings[e.kind] = e.latency_ns;
  } else if (e.kind === 'compile') {
    // The compile gate is not a role, but it is the most informative thing
    // happening at that moment — a build failure here is why the task is about
    // to retry, and hiding it makes the retry look unmotivated.
    task.activeRole = null;
    task.stage = 'compiling';
    if (e.message) task.note = e.message;
    task.compiled = e.status === 'verified';
  } else if (e.kind === 'escalate') {
    task.activeRole = null;
    task.stage = 'escalated';
    if (e.message) task.note = e.message;
  } else if (e.kind === 'task_done') {
    task.activeRole = null;
    task.stage = undefined;
    task.status = e.status ?? 'unverified';
  }

  next[idx] = task;
  return next;
}

export const useBuildRunStore = create<BuildRunState>((set, get) => ({
  ...initialState,

  // Registered once at mount and deliberately NOT part of initialState: a
  // reset clears the run, not the app's wiring.
  onBuildStarted: null,
  onPlanFailed: null,

  refreshStack: async () => {
    try {
      set({ stack: await fetchStackStatus() });
    } catch (e) {
      // A failed probe is reported as an unknown stack, not a fabricated
      // healthy one.
      //
      // This comment used to end "— the Build button reads this to decide
      // whether to offer itself at all", and nothing read it. `onToggleBuild`
      // was passed unconditionally, so "Build (agentic)" appeared and turned on
      // whatever the stack said. What the button reads now is `agenticGate`
      // below, which is a conclusion from completed round-trips rather than
      // from a model list.
      set({ stack: null, error: e instanceof Error ? e.message : String(e) });
    }
  },

  refreshAgenticGate: async (force = false, fast = false) => {
    const s = get();
    if (s.agenticGateChecking) return;
    if (!force && s.agenticGateAt !== null) {
      const window = s.agenticGate ? GATE_FRESH_MS : GATE_RETRY_MS;
      if (Date.now() - s.agenticGateAt < window) return;
    }
    set({ agenticGateChecking: true, agenticGateError: null });
    try {
      // P0-1047: `fast` is the caller saying its interaction is shorter than a
      // model sweep. See fetchAgenticGate.
      const gate = await fetchAgenticGate(undefined, fast);
      set({ agenticGate: gate, agenticGateAt: Date.now(), agenticGateChecking: false });
    } catch (e) {
      // A failed probe clears the verdict rather than keeping the last one.
      //
      // Keeping a stale READY through a failed re-probe is how a feature comes
      // to be offered against a rig that went down ten minutes ago — the same
      // shape as the A/B panel that declared a winner from no data (P3-127).
      // Unknown is rendered as not-offered, so clearing it is safe and honest.
      set({
        agenticGate: null,
        // Records the last ATTEMPT, not the last success — which is what makes
        // GATE_RETRY_MS above a backoff rather than a suggestion. Leaving it
        // null re-probed on every open of the + menu against a machine with no
        // model server running.
        agenticGateAt: Date.now(),
        agenticGateChecking: false,
        agenticGateError: e instanceof Error ? e.message : String(e),
      });
    }
  },

  startPlan: async (goal, conversationId, context, repoRoot) => {
    const s = get();
    if (s.phase === 'planning' || s.phase === 'running') return;
    // Preserve the knobs across runs — they are a working preference, not part
    // of any single build.
    set({
      ...initialState,
      ...machineFacts(s),
      maxAttempts: s.maxAttempts,
      skipBreaker: s.skipBreaker,
      phase: 'planning',
      goal,
      conversationId: conversationId ?? null,
      context: context ?? '',
      repoRoot: repoRoot ?? '',
    });
    // Load the stack alongside planning. Without it the run card has no model
    // names and falls back to printing the role twice ("Coder coder working"),
    // which defeats the point: the user is supposed to see that a DIFFERENT
    // model checked the work.
    void get().refreshStack();
    try {
      const plan = await planGoal(goal, context, repoRoot);
      set({ plan, phase: 'review' });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      set({ error: message, phase: 'idle' });
      // Say so in the transcript, not only in the panel. A branch with nothing
      // under it is indistinguishable from one whose reply has not arrived yet.
      get().onPlanFailed?.(goal, message);
    }
  },

  refine: async (feedback) => {
    const { plan } = get();
    if (!plan || !feedback.trim()) return;
    set({ refining: true, error: null });
    try {
      set({ plan: await refinePlan(plan, feedback.trim()) });
    } catch (e) {
      // A failed refine leaves the ORIGINAL plan in place. Clearing it on
      // failure would throw away work the engineer may have already edited.
      set({ error: e instanceof Error ? e.message : String(e) });
    } finally {
      set({ refining: false });
    }
  },

  setPlan: (plan) => set({ plan }),

  setOnBuildStarted: (fn) => set({ onBuildStarted: fn }),
  setOnPlanFailed: (fn) => set({ onPlanFailed: fn }),

  setReviewUsesArchitect: (v) => set({ reviewUsesArchitect: v }),

  askReviewer: async (question) => {
    const { buildId, reviewTurns, reviewUsesArchitect, reviewPending } = get();
    if (!buildId || !question.trim() || reviewPending) return null;
    // Echo the question immediately: a multi-second wait with no sign of the
    // message reads as a dropped input.
    set({ reviewPending: true });
    try {
      const answer = await reviewBuild(buildId, question.trim(), reviewTurns, reviewUsesArchitect);
      // Kept only as conversational memory for the NEXT question, so a
      // follow-up does not re-explain itself. It is never rendered here.
      set((s2) => ({
        reviewTurns: [
          ...s2.reviewTurns,
          { role: 'user', content: question.trim() },
          { role: 'assistant', content: answer },
        ],
      }));
      return answer;
    } catch (e) {
      return 'Could not reach the reviewer: ' + (e instanceof Error ? e.message : String(e));
    } finally {
      set({ reviewPending: false });
    }
  },

  setKnobs: (knobs) => set((s) => ({ ...s, ...knobs })),

  approveAndRun: async () => {
    const { plan, context, repoRoot, maxAttempts, skipBreaker, phase, conversationId } = get();
    if (!plan || phase === 'running') return;
    set({ phase: 'running', tasks: [], events: [], result: null, completed: [], error: null });

    try {
      const id = await startBuild(plan, {
        conversationId: conversationId ?? undefined,
        context,
        repoRoot: repoRoot || undefined,
        maxAttempts,
        skipBreaker,
      });
      // Remember it before attaching. If the page reloads a millisecond later,
      // the build is still findable — that is the whole point.
      rememberBuildId(id);
      set({ buildId: id });
      get().onBuildStarted?.(id, get().goal);
      await get().attach(id);
    } catch (e) {
      set({ error: e instanceof Error ? e.message : String(e), phase: 'done' });
    }
  },

  /**
   * Attaches (or re-attaches) to a server-side build.
   *
   * Safe to call on page load: the server replays a snapshot first, so a
   * refresh mid-build resumes the view rather than losing it.
   */
  attach: async (id) => {
    controller?.abort();
    controller = new AbortController();
    set({ buildId: id, error: null });
    rememberBuildId(id);

    try {
      await streamBuild(
        id,
        {
          onSnapshot: (b) => {
            set({
              goal: b.goal,
              plan: b.plan,
              completed: b.results ?? [],
              // Rebuild the live rows from the recorded event log so a
              // reattached view shows the same per-task detail as a live one.
              tasks: (b.events ?? []).reduce<LiveTask[]>((acc, e) => applyEvent(acc, e), []),
              events: b.events ?? [],
              phase: b.state === 'running' ? 'running' : 'done',
              buildState: b.state,
              conversationId: b.conversation_id ?? null,
              error: b.error || null,
            });
          },
          onProgress: (e) => {
            // Token deltas are a live view of one model generating, not another
            // entry in the log. Appending them would push thousands of items
            // through every subscriber and bury the exchange they belong to.
            if (e.kind === 'token') {
              set((s) => {
                const key = streamKey(e);
                return { streaming: { ...s.streaming, [key]: (s.streaming[key] ?? '') + (e.message ?? '') } };
              });
              return;
            }
            // A role finishing clears its buffer: the summary event that
            // follows carries the outcome, and leaving the raw generation on
            // screen next to it shows the same work twice.
            //
            // task_done clears the whole task, because a role that ERRORS never
            // emits its own summary — a breaker that was cut off mid-JSON left
            // 16,000 characters of dead output pinned under a task that had
            // already finished and moved on.
            set((s) => {
              const streaming = { ...s.streaming };
              if (e.kind === 'task_done') {
                for (const k of Object.keys(streaming)) {
                  if (k.startsWith(`${e.task_id ?? ''}:`)) delete streaming[k];
                }
              } else {
                delete streaming[`${e.task_id ?? ''}:${e.kind}`];
              }
              return { events: [...s.events, e], tasks: applyEvent(s.tasks, e), streaming };
            });
          },
          onDone: (state) => set({ phase: 'done', buildState: state }),
          onError: (message) => set({ error: message, phase: 'done' }),
        },
        controller.signal,
      );
    } catch (e) {
      // An abort is this view detaching, not a build failure.
      if (!(e instanceof DOMException && e.name === 'AbortError')) {
        set({ error: e instanceof Error ? e.message : String(e) });
      }
    } finally {
      controller = null;
    }
  },

  /** Reattaches to the last build this browser started, if it still exists. */
  restoreLastBuild: async () => {
    const id = readBuildId();
    if (!id) return;
    // Only restore into a genuinely idle store.
    //
    // The card remounts whenever the route changes — including the navigation
    // that happens when a build creates its own conversation. Guarding only on
    // phase 'running' let that remount overwrite a plan that was mid-review,
    // and with it the conversation the build had just been bound to: the build
    // then recorded an OLD conversation id and rendered in the wrong chat.
    const s = get();
    if (s.phase !== 'idle' || s.buildId !== null || s.plan !== null) return;
    try {
      const build = await getBuild(id);
      // Finished builds do not follow you around. Restoring one onto the home
      // screen put a context-free "BUILDS + REVIEWED · 4 of 4 tasks" bar above
      // the greeting, belonging to nothing the user could see.
      if (build.state !== 'running') {
        forgetBuildId();
        return;
      }
      set({
        buildId: id,
        goal: build.goal,
        plan: build.plan,
        completed: build.results ?? [],
        events: build.events ?? [],
        tasks: (build.events ?? []).reduce<LiveTask[]>((acc, e) => applyEvent(acc, e), []),
        phase: build.state === 'running' ? 'running' : 'done',
        buildState: build.state,
        conversationId: build.conversation_id ?? null,
        error: build.error || null,
      });
      if (build.state === 'running') void get().attach(id);
    } catch {
      // The build was deleted or the server moved on. Forget it rather than
      // showing an error for something the user never asked to see.
      forgetBuildId();
    }
  },

  loadHistory: async () => {
    try {
      set({ history: await listBuilds() });
    } catch {
      set({ history: [] });
    }
  },

  openBuild: async (id) => {
    const build = await getBuild(id);
    set({
      buildId: id,
      goal: build.goal,
      plan: build.plan,
      completed: build.results ?? [],
      events: build.events ?? [],
      tasks: (build.events ?? []).reduce<LiveTask[]>((acc, e) => applyEvent(acc, e), []),
      phase: build.state === 'running' ? 'running' : 'done',
      buildState: build.state,
        conversationId: build.conversation_id ?? null,
      error: build.error || null,
    });
    rememberBuildId(id);
    if (build.state === 'running') void get().attach(id);
  },

  removeBuild: async (id) => {
    await deleteBuild(id);
    if (get().buildId === id) {
      forgetBuildId();
      set({ ...initialState, ...machineFacts(get()) });
    }
    await get().loadHistory();
  },

  cancelRun: () => {
    const { buildId } = get();
    // Cancel the BUILD, not just this view. Detaching alone would leave the
    // stack working on something the user stopped watching.
    if (buildId) void cancelBuild(buildId).catch(() => {});
    controller?.abort();
    controller = null;
    set({ phase: 'done' });
  },

  clearRun: () => {
    controller?.abort();
    controller = null;
    set({ ...initialState, ...machineFacts(get()) });
  },
}));

registerStoreReset('buildRun', () => {
  controller?.abort();
  controller = null;
  useBuildRunStore.setState({ ...initialState });
});
