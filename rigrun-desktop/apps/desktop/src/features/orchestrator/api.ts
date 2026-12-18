// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Client for the orchestrator endpoints: a cloud architect decomposing goals
 * into acceptance criteria, and the local coder/verifier/breaker stack
 * carrying them out.
 */

import { apiFetch, getApiBaseLive, getToken } from '@/lib/api';
import { useConversationStore } from '@/stores/conversationStore';
import { SSE_EVENT, reportUnhandledSSEEvent } from '@rigrun/network';

// ---------------------------------------------------------------------------
// authHeaders (FINISH.md P0-114)
//
// The SSE paths in this module cannot go through `apiFetch` -- they need the
// raw ReadableStream -- so they were left on bare `fetch`, which meant no
// Authorization header while every sibling call carried one. That was
// survivable only while the desktop ran with `-no-auth`. Wave 32 removed that
// flag (P0-112) and added build ownership (P0-79) in the same wave, so
// `startBuild` began creating builds as `local-owner` while `streamBuild`
// arrived as `anonymous` and was refused by its own build's ownership gate.
//
// Same accessor `apiFetch` uses, and the same rule as classificationHeaders
// below: when there is no token, send no header. A fabricated identity is
// worse than an absent one.
// ---------------------------------------------------------------------------
function authHeaders(): Record<string, string> {
  const token = getToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

// ---------------------------------------------------------------------------
// classificationHeaders (FINISH.md P3-164)
//
// `lib/api.ts`'s apiFetch attaches Authorization and nothing else, so until
// now every orchestrator and build call in this module arrived unmarked --
// and 31B's host-execution gate cannot refuse a classification it is never
// told. The chat path has set X-Classification since CHAT-H01; this is the
// same header from the same store, for the other half of the product.
//
// NO `?? 'UNCLASSIFIED'` FALLBACK, and that is a requirement rather than a
// style preference (31B's, kept verbatim in the row):
//
//   Omitting the header and sending a fabricated marking are not the same
//   thing, and the second is worse.
//
// The server documents an absent X-Classification as UNCLASSIFIED for exactly
// the callers that have no conversation to read -- the TUI, the local CLI, a
// build resumed from a script (see TestBuildTestRouteProceedsUnmarked). A
// desktop that fills the gap in with a literal turns "nobody said" into "the
// app said UNCLASSIFIED", which is P0-99's defect (FOUO stamped CONFIDENTIAL)
// reached by a different route. When there is no active conversation there is
// no marking, and the honest wire representation of no marking is no header.
// ---------------------------------------------------------------------------
function classificationHeaders(): Record<string, string> {
  const marking = useConversationStore.getState().activeConversation?.classification;
  return marking ? { 'X-Classification': marking } : {};
}

export type RoleName = 'coder' | 'verifier' | 'breaker';

export interface RoleStatus {
  role: RoleName;
  model: string;
  base_url: string;
  reachable: boolean;
  error?: string;
}

export interface StackStatus {
  roles: RoleStatus[];
  /** All three roles are configured. */
  complete: boolean;
  /** All three are configured AND answered with the model they claim to serve. */
  ready: boolean;
  architect_configured: boolean;
}

export interface Criterion {
  id: string;
  text: string;
}

export interface Task {
  id: string;
  title: string;
  detail: string;
  files?: string[];
  criteria: Criterion[];
}

export interface Plan {
  goal: string;
  notes?: string;
  tasks: Task[];
}

export interface CriterionVerdict {
  id: string;
  met: boolean;
  why: string;
}

export interface Verdict {
  criteria: CriterionVerdict[];
  summary: string;
}

export interface Attack {
  input: string;
  expected: string;
  actual: string;
  severity: 'high' | 'medium' | 'low' | string;
  criterion?: string;
  /**
   * Test output from running this claim against the implementation, present
   * only when it REPRODUCED.
   *
   * Its presence is the whole distinction between a defect and an allegation:
   * the breaker asserts, and this is filled in by execution or not at all.
   * Anything acting on a finding — the coder, the reader — has to be able to
   * tell those apart.
   */
  evidence?: string;
}

export interface AttackReport {
  attacks: Attack[];
  notes?: string;
}

export interface Attempt {
  n: number;
  code: string;
  verdict?: Verdict;
  attacks?: AttackReport;
  error?: string;
  duration_ns: number;
}

export type TaskStatus = 'verified' | 'unverified' | 'failed';

export interface GeneratedFile {
  path: string;
  language?: string;
  content: string;
  lines: number;
}

export interface TaskResult {
  task: Task;
  status: TaskStatus;
  attempts: Attempt[];
  final: string;
  /** Parsed files. The UI renders these instead of the raw blob. */
  files?: GeneratedFile[];
  /**
   * Whether a real compiler judged this task. Undefined means no toolchain
   * could — which makes the badge a materially weaker claim.
   */
  compiled?: boolean;
  /**
   * Whether tests written WITHOUT sight of this code were executed against it:
   * true (they ran and passed), false (they ran and failed), undefined (they
   * never ran). Undefined must never be shown as false — across a thirteen-run
   * series the spec file failed to compile on roughly half of all tasks, and
   * those tasks still finish verified on the compiler plus two model opinions.
   * That is the chain that once passed a parser with every let-statement
   * broken, so the badge has to say which of the two claims it is making.
   */
  spec_tested?: boolean;
  error?: string;
}

/**
 * The assembled project's own test result.
 *
 * Distinct from every task badge: those judge a task against the project as it
 * stood when the task ran, and none of them can see a later task breaking an
 * earlier one. `ran: false` means no toolchain judged it — unknown, not green.
 */
export interface SuiteState {
  ran: boolean;
  ok: boolean;
  command?: string;
  output?: string;
  /** Test files that passed after an earlier wave and fail now. */
  regressions?: string[];
}

/**
 * The end-to-end check of the finished project against the user's own words.
 *
 * The only judgement in a run that is not downstream of the architect: the
 * criteria are its words, the verifier grades against those criteria, the blind
 * author writes from them, and the breaker attacks what they produced. This one
 * reads the request. `ran: false` means it did not happen — unknown, not green.
 */
export interface Acceptance {
  ran: boolean;
  ok: boolean;
  skipped?: string;
  command?: string;
  output?: string;
  /** The acceptance test itself, so a human can read what the request was taken to mean. */
  test?: string;
  /**
   * True when this was the ONLY failing check: every task verified, the blind
   * specification tests passed, and the assembled project's suite is green.
   * It does not soften `ok` — it distinguishes two situations that read
   * identically without it.
   */
  only_gate_failed?: boolean;
}

/**
 * The interface review that runs at the end of every build.
 *
 * FINISH.md P4-1. Distinct from the suite and the acceptance check because it
 * is the only one that looks at what a user touches: a build can compile, pass
 * its tests and satisfy every acceptance criterion while shipping a control
 * that renders perfectly and does nothing.
 *
 * `state` is never absent on a build that finished. `pending` and `running`
 * mean the answer is still owed; `skipped` means it could not run and `skipped`
 * says why; `ran` is the only value that means somebody looked. Reading `!ran`
 * as "no problems found" is the mistake this shape exists to make hard.
 */
export interface QAPass {
  state: 'pending' | 'running' | 'ran' | 'skipped' | 'failed';
  /** True only when the pass completed AND wrote a report. */
  ran: boolean;
  /** Why there is no report. Always set when `ran` is false. */
  skipped?: string;
  /** The QA run, whose per-phase detail lives at /v1/qa/runs/{id}. */
  run_id?: string;
  /** The finished report, in markdown. */
  report?: string;
  phases?: QAPhaseResult[];
  started_at?: string;
  ended_at?: string;
}

export interface QAPhaseResult {
  name: string;
  explains?: string;
  ok: boolean;
  done: boolean;
  /** The tail of the step's output. Present only when the step failed. */
  output?: string;
}

export interface RunResult {
  plan: Plan;
  results: TaskResult[];
  duration_ns: number;
  suite?: SuiteState;
  acceptance?: Acceptance;
}

export interface ProgressEvent {
  kind:
    | 'plan'
    | 'task_start'
    | 'coder'
    | 'compile'
    | 'escalate'
    | 'verifier'
    | 'tester'
    | 'breaker'
    | 'suite'
    | 'acceptance'
    | 'task_done'
    /** One generation delta. Live only — never present in a stored run. */
    | 'token';
  task_id?: string;
  attempt?: number;
  status?: TaskStatus;
  message?: string;
  /** A short rendering of what this role was ASKED, so each step reads as an exchange. */
  ask?: string;
  /** What the role actually said — verdict reasons, attacks, compiler errors. */
  detail?: string[];
  latency_ns?: number;
  /** Which model produced a token delta. Only set on kind 'token'. */
  role?: string;
}

/**
 * Reports which roles are configured and whether they actually answer.
 *
 * Normalises `roles` before returning it. Go marshals a nil slice as JSON
 * `null`, not `[]`, so an unconfigured stack answers
 * `{"roles":null,"complete":false,"ready":false,"architect_configured":false}`
 * — while StackStatus declares roles as a non-optional array, so consumers
 * reasonably indexed it. OrchestratorPanel did `status.roles.length === 0` and
 * threw "Cannot read properties of null (reading 'length')" straight into the
 * app-level error boundary. Every fresh install is in exactly that state, so
 * Settings → Agentic crashed the app the first time it was opened.
 *
 * Fixed at the boundary rather than per call site: three other places read
 * `.roles`, and the next one written would have had the same hole.
 */
export async function fetchStackStatus(): Promise<StackStatus> {
  // FINISH.md P0-362, found by the general gate that P0-360 owed. This is the
  // SAME defect as fetchAgenticGate's, in this same file, 330 lines above the
  // fix — and `handleOrchestratorStack` names the consequence in its own
  // comment: "The round-trip costs a completion per role ... 90s is the gate's
  // budget for the same reason: a cold 30B model takes appreciably longer to
  // answer than to list itself, and cutting it short reports a working model as
  // dead." Inheriting 30 s here is what does the cutting short. 120 s clears
  // the server's 90 s rather than tying it.
  const s = await apiFetch<StackStatus>('/orchestrator/stack', {
    headers: classificationHeaders(),
    timeoutMs: 120_000,
  });
  return { ...s, roles: s?.roles ?? [] };
}

/** One endpoint in the agentic stack. */
export interface RoleEndpointInput {
  base_url: string;
  model: string;
}

/**
 * Configures the agentic stack at runtime.
 *
 * Every field is optional and omissions are kept, so raising the architect does
 * not mean restating the three local roles.
 *
 * This is the write half of Settings → Agentic, and until now it did not exist:
 * the panel could show the stack and never change it, so a fresh install
 * answered "no roles configured — set RIGRUN_ROLE_CODER_URL" and offered no way
 * to do so. The server-side setters were fully written with no callers.
 */
export async function setStack(input: {
  roles?: Record<string, RoleEndpointInput>;
  architect?: { base_url?: string; model?: string; api_key?: string };
}): Promise<StackStatus> {
  return apiFetch<StackStatus>('/orchestrator/stack', {
    method: 'POST',
    headers: classificationHeaders(),
    body: JSON.stringify(input),
  });
}

/**
 * Asks the architect to decompose a goal without running it.
 *
 * Kept separate from runGoal because reading the plan first is the cheapest
 * way to avoid wasting minutes of GPU time on a misunderstood goal.
 */
export async function planGoal(goal: string, context?: string, repoRoot?: string): Promise<Plan> {
  return apiFetch<Plan>('/orchestrator/plan', {
    method: 'POST',
    headers: classificationHeaders(),
    body: JSON.stringify({ goal, context, repo_root: repoRoot || undefined }),
    // Five minutes, against the default thirty seconds.
    //
    // Planning is one call to a reasoning model that has to decompose a whole
    // project into tasks, contracts and acceptance criteria, and it takes 20-40
    // seconds on a good day — longer when the plan is rejected and the architect
    // is asked to correct it, which is a normal part of the flow. The default
    // timeout aborted it and the panel said "The architect could not produce a
    // usable plan: the request timed out", which reads as the model failing.
    // The model was working; the client stopped listening.
    timeoutMs: 5 * 60_000,
  });
}

/**
 * Asks the architect to revise a plan against the engineer's own words.
 *
 * This is the cheapest steering point in the system: one architect call, versus
 * discovering after a multi-minute run that the plan was wrong.
 */
export async function refinePlan(plan: Plan, feedback: string): Promise<Plan> {
  return apiFetch<Plan>('/orchestrator/plan/refine', {
    method: 'POST',
    headers: classificationHeaders(),
    body: JSON.stringify({ plan, feedback }),
    // Same shape of work as planning, so the same allowance.
    timeoutMs: 5 * 60_000,
  });
}

// ---------------------------------------------------------------------------
// Durable builds
//
// A build runs on the server, independent of this page. Starting one returns an
// id; the stream is a *view* of it. Closing the tab, refreshing, or losing the
// connection stops the view, not the build — and the record lives until the
// user deletes it.
// ---------------------------------------------------------------------------

export type BuildState = 'running' | 'completed' | 'failed' | 'cancelled';

export interface BuildSummary {
  id: string;
  conversation_id?: string;
  goal: string;
  state: BuildState;
  started_at: string;
  ended_at?: string;
  tasks: number;
  verified: number;
  error?: string;
}

/** The full stored build, including every task's generated code. */
export interface StoredBuild {
  id: string;
  conversation_id?: string;
  goal: string;
  context?: string;
  state: BuildState;
  plan: Plan;
  started_at: string;
  /**
   * Null while the build is running.
   *
   * FINISH.md P0-982. The Go field was a non-pointer time.Time tagged
   * `,omitempty`, which never omits, so a RUNNING build sent
   * "0001-01-01T00:00:00Z" here. build-message-card's elapsedOf reads
   * `ended_at ? ... : Date.now()`, took that as a real end, and computed an
   * elapsed time of roughly minus 2022 years -- which formatDuration
   * rendered as nothing at all, leaving "running - 0/5 verified - 0/0
   * tested - " with a dangling separator and no live timer.
   */
  ended_at: string | null;
  results: TaskResult[];
  suite?: SuiteState;
  acceptance?: Acceptance;
  /**
   * The interface review. Absent only on builds that predate it.
   *
   * Written the moment the build finishes, so a completed build is never
   * silent about whether its screens were looked at.
   */
  qa?: QAPass;
  events: ProgressEvent[];
  error?: string;
}

export interface StartBuildOptions {
  /** The conversation this build belongs to. It renders inline there. */
  conversationId?: string;
  context?: string;
  maxAttempts?: number;
  skipBreaker?: boolean;
  /**
   * An existing project to change rather than replace, as an absolute path.
   *
   * Must be the same one the plan was made against: the plan assigns real paths
   * from that repository, and running it against a different tree would write
   * those paths into a project that never had them.
   */
  repoRoot?: string;
}

/** Starts a build and returns its id. Returns as soon as the run is recorded. */
export async function startBuild(plan: Plan, options: StartBuildOptions = {}): Promise<string> {
  const res = await apiFetch<{ id: string }>('/orchestrator/builds', {
    method: 'POST',
    headers: classificationHeaders(),
    body: JSON.stringify({
      goal: plan.goal,
      conversation_id: options.conversationId,
      context: options.context,
      plan,
      repo_root: options.repoRoot || undefined,
      max_attempts: options.maxAttempts,
      skip_breaker: options.skipBreaker,
    }),
  });
  return res.id;
}

/**
 * Continue a build that did not finish, keeping the work that passed.
 *
 * Takes an id and nothing else. The server reads the plan, the goal, the
 * repository and the verified tasks from that build, so continuing is one
 * button rather than a thing to configure — a user should never have to know
 * what is carried forward, only that finished work is not thrown away.
 *
 * Why it exists: quality falls off sharply with task count. Five of five
 * single-task builds verified completely, while two eight-task builds managed
 * four of sixteen between them, and the failures were integration rather than
 * bad code. Continuing turns one impossible eight-task question into several
 * answerable ones.
 */
export async function continueBuild(buildId: string): Promise<string> {
  const res = await apiFetch<{ id: string }>('/orchestrator/builds', {
    method: 'POST',
    headers: classificationHeaders(),
    body: JSON.stringify({ resume_from: buildId }),
  });
  return res.id;
}

/** One thing this machine can or cannot check, and what the gap costs. */
export interface Capability {
  name: string;
  available: boolean;
  detail?: string;
  /** What goes unchecked without it, in plain language. */
  cost?: string;
  fix?: string;
  blocking: boolean;
}

export interface Readiness {
  capabilities: Capability[];
  /** Languages this machine can build AND check end to end. */
  languages: string[];
  /** Gaps that weaken a gate without stopping the run — the dangerous kind. */
  silently_degraded: number;
}

/**
 * What this machine can actually check.
 *
 * Separate from the stack status, which reports whether the MODELS answer. A
 * user can have four healthy endpoints and still get green badges over code
 * that was never compiled or tested — that is what happened here with Python
 * (no gates at all, "14/14 criteria" reported), the race detector, and
 * TypeScript. Setup fails quietly, so it has to be asked about out loud.
 */
export async function fetchReadiness(repoRoot?: string): Promise<Readiness> {
  const q = repoRoot ? `?repo=${encodeURIComponent(repoRoot)}` : '';
  return apiFetch<Readiness>(`/orchestrator/readiness${q}`, { headers: classificationHeaders() });
}

export interface DiscoveredEndpoint {
  base_url: string;
  models: string[];
  kind?: string;
  host: string;
}

export interface SuggestedRole {
  role: string;
  base_url: string;
  model: string;
  /** Why this model got this role, so a user can disagree knowingly. */
  why: string;
}

/**
 * Find the model servers already running and propose a role for each.
 *
 * Replaces eleven hand-typed fields. A mistyped port does not announce itself —
 * the run reports "unreachable", which reads identically to a server that is
 * simply not started — so asking the machine is both faster and unable to typo.
 */
export async function discoverModels(
  host?: string,
): Promise<{ found: DiscoveredEndpoint[]; assign: SuggestedRole[]; searched: string[] }> {
  const q = host ? `?host=${encodeURIComponent(host)}` : '';
  // FINISH.md P0-362. `handleOrchestratorDiscover` budgets 90 s for the sweep;
  // this inherited 30 s, so a sweep that found anything slowly reported nothing
  // at all. 120 s clears the server's budget rather than tying it.
  return apiFetch(`/orchestrator/discover${q}`, {
    headers: classificationHeaders(),
    timeoutMs: 120_000,
  });
}

// ---------------------------------------------------------------------------
// The agentic gate (INFERENCE-DISCOVERY-DESIGN.md §4)
//
// Agentic build needs THREE DISTINCT models — a coder, a verifier that did not
// write the code, and a breaker that attacks it — and the product never said
// so. A user with one local model met "Build (agentic)" as a checkbox that
// turned on and mysteriously did not work.
//
// Everything below is a RESULT, never a claim. `answered` means a completion
// round-trip returned text; `ready` is a conclusion the server draws from
// counting distinct answering models. Nothing here asserts availability, which
// is the difference between this and the A/B panel 35B deleted for painting a
// winner green at zero requests (P3-127).
// ---------------------------------------------------------------------------

/** Remedy kinds. Rendered through t(), never by echoing a server string. */
export const GATE_REMEDY = {
  /** Point RigRun at a machine already serving several models. Local-first. */
  MULTI_MODEL_SERVER: 'multi_model_server',
  /** Add an API key — each role can then be a different cloud model. */
  CLOUD_ROLES: 'cloud_roles',
  /** A key exists but cloud build roles are off; offer the switch (P0-105). */
  ENABLE_CLOUD_ROLES: 'enable_cloud_roles',
  /**
   * Name a planning model for the architect (P0-407).
   *
   * Its own remedy, not a flavour of CLOUD_ROLES: cloud build roles send the
   * user's CODE to a third party and are an explicit opt-in, while the
   * architect only ever sees the goal and the plan. Collapsing them would make
   * configuring a planner look like consenting to upload an implementation.
   */
  CONFIGURE_ARCHITECT: 'configure_architect',
} as const;

// ---------------------------------------------------------------------------
// FINISH.md P0-407 — the verdict carries its own working.
//
// The gate used to return `ready` and nothing about how it got there, and it
// got there by counting models — one of the feature's TWO dependencies. The
// architect was never checked, so a machine with three models said READY and
// the next click returned 412.
//
// `dependencies` is now the contract. `ready` is derived from it, and a client
// that finds the array absent must treat the verdict as UNCHECKED rather than
// trusting `ready` — that is the case an older backend produces, and reading
// absence as "satisfied" would re-create the whole defect one layer up.
// ---------------------------------------------------------------------------

/** Three-valued, because "could not determine" is not "missing". */
export type DepState = 'satisfied' | 'missing' | 'unknown';

export interface GateDependency {
  /** 'models' | 'architect' — rendered through t() by name, never echoed. */
  name: string;
  state: DepState;
  /** Data for the UI's own sentence: a count, a model id. */
  detail?: string;
  /** The remedy kind that fixes this dependency. Absent when satisfied, and
   *  absent when the state is `unknown` — there is no honest fix to name for
   *  something that was not determined. */
  remedy?: string;
}

/**
 * Re-derive readiness on the client, from the dependency list alone.
 *
 * THE POINT OF THIS FUNCTION IS THAT IT DOES NOT TRUST `gate.ready`. P0-407 and
 * P0-410 are the same defect at two altitudes — something asserting a state it
 * did not verify — and the general repair is that a consumer decides from the
 * evidence carried with the claim, not from the claim.
 *
 * Three refusals, each a real case:
 *
 *   - NO VERDICT AT ALL      → not ready. Nothing has been measured.
 *   - NO `dependencies`      → not ready. An older backend answers `ready`
 *                              without the list; believing it is exactly the
 *                              412 this row is about.
 *   - AN UNRECOGNISED NAME   → not ready, when it is not satisfied. A
 *                              dependency this build has never heard of is
 *                              still a dependency.
 */
export function gateIsReady(gate: AgenticGate | null | undefined): boolean {
  if (!gate) return false;
  if (!Array.isArray(gate.dependencies) || gate.dependencies.length === 0) return false;
  return gate.dependencies.every((d) => d.state === 'satisfied');
}

/**
 * True when the gate could not determine at least one dependency.
 *
 * Separate from `!gateIsReady` so the UI can say "we could not find out"
 * instead of "you are missing something" — advice invented about an unknown is
 * worse than none.
 */
export function gateCouldNotCheck(gate: AgenticGate | null | undefined): boolean {
  if (!gate) return false;
  if (!Array.isArray(gate.dependencies) || gate.dependencies.length === 0) return true;
  return gate.dependencies.some((d) => d.state === 'unknown');
}

export interface GateGroup {
  /** Where these models are: a peer hostname, or "this machine". */
  label: string;
  /** local | tailscale | lan | cloud | configured */
  source: string;
  count: number;
  models: string[];
}

export interface GateRemedy {
  kind: string;
  /** Data for the UI's own sentence, e.g. how many more models are wanted. */
  detail?: string;
}

export interface ProbedModel {
  endpoint: string;
  source: string;
  peer?: string;
  id: string;
  /** True only when a completion round-trip returned usable text. */
  answered: boolean;
  /** Where the text arrived: content | reasoning | none. */
  content_field: string;
  /** True when the answer came back under `reasoning` rather than `content`. */
  reasoning_model: boolean;
  completion_ms: number;
  probe_tokens: number;
  /** Why it is not usable. Present when `answered` is false. */
  reason?: string;
}

export interface AgenticGate {
  /** How many distinct models the feature needs. Three. */
  required: number;
  /** How many distinct models actually answered and are eligible. */
  distinct: number;
  /**
   * The server's conclusion.
   *
   * NOT read directly by the UI any more. `gateIsReady()` re-derives it from
   * `dependencies`, so a backend that predates the dependency list — and
   * therefore predates the architect check — cannot hand this client a `true`
   * it has no evidence for. P0-407.
   */
  ready: boolean;
  /**
   * Every dependency the feature needs, with the state it was found in.
   *
   * Optional in the TYPE and mandatory in practice: an older backend omits it,
   * and `gateIsReady` treats that absence as NOT READY rather than pretending
   * the field was there.
   */
  dependencies?: GateDependency[];
  /** At least one dependency could not be determined. */
  unknown?: boolean;
  have: GateGroup[];
  /** Present only when ready. There is no partial stack. */
  roles?: SuggestedRole[];
  /** Named ways forward. Present only when NOT ready. */
  remedies?: GateRemedy[];
  /**
   * Found and not usable, each with its reason.
   *
   * "0 models found" and "3 found, none answered" are different problems with
   * different fixes. The pyros proxy on the reference rig advertises three
   * models and answers 502 for all of them; without this field the UI cannot
   * say so, and the user is left to conclude the feature is broken.
   */
  not_offered?: ProbedModel[];
  cloud: { key_configured: boolean; roles_enabled: boolean };
  /** When the round-trips happened. A stale verdict is never shown as live. */
  probed_at: string;
}

/**
 * Ask whether agentic build can run at all.
 *
 * SLOW ON PURPOSE — it issues a real completion against every advertised model
 * rather than trusting `/v1/models`. That distinction is the entire point: the
 * reference rig has an endpoint advertising three models that serves none of
 * them, and a gate built on the model list would say READY over a stack that
 * cannot run. Call it explicitly, cache the verdict, and show its timestamp.
 */
export async function fetchAgenticGate(host?: string, fast = false): Promise<AgenticGate> {
  /*
    P0-1047. `fast` asks the server to answer from the architect alone when the
    architect alone already settles it -- an in-memory config read rather than a
    90-second sweep that issues a real completion against every model it can
    find. The verdict is identical; only the wait changes.

    Sent ONLY by the composer's ＋ menu, whose whole interaction is shorter than
    the sweep. Settings → Agentic renders the full dependency list and asks the
    full question, because a user on that screen came to see the models.
  */
  const params = new URLSearchParams();
  if (host) params.set('host', host);
  if (fast) params.set('fast', '1');
  const q = params.toString() ? `?${params.toString()}` : '';
  // FINISH.md P0-360. This inherited apiFetch's DEFAULT_TIMEOUT_MS of 30 s
  // against an endpoint that probes engines and runs a completion against each
  // -- work the server itself budgets 90 s for. 51A measured the differential
  // in a packaged build: at a 30 s budget it threw TimeoutError at 30,014 ms;
  // at 120 s it answered 200 `ready:true` at 60,031 ms. So the gate never
  // opened, and Build (agentic), the review gate, the orchestrator run and
  // `content-panel-build` were ALL unreachable behind one missing argument.
  //
  // 120 s, not 90: the server's budget is for its own inner work, and a client
  // deadline equal to the server's is a race the client loses.
  const g = await apiFetch<AgenticGate>(`/orchestrator/agentic-gate${q}`, {
    headers: classificationHeaders(),
    timeoutMs: 120_000,
  });
  return { ...g, have: g?.have ?? [] };
}

export interface QAPhase {
  name: string;
  /** What this step does, in words a person who did not write it understands. */
  explains: string;
  ok: boolean;
  done: boolean;
  output?: string;
}

export interface QARun {
  id: string;
  repo_root: string;
  state: 'running' | 'completed' | 'failed' | 'cancelled';
  phases: QAPhase[];
  /** The finished markdown report, once there is one. */
  report?: string;
  /** Why nothing was produced, when nothing was. Never confused with "clean". */
  skipped?: string;
}

/**
 * Check the interface: photograph it, click everything, and have the local
 * models write up what is wrong.
 *
 * Shaped like a build because it is one — minutes long, watched while it runs.
 * It existed as an npm script first, which meant it existed for whoever wrote
 * it and nobody else.
 */
export async function startQARun(repoRoot: string): Promise<QARun> {
  return apiFetch<QARun>('/qa/runs', {
    method: 'POST',
    headers: classificationHeaders(),
    body: JSON.stringify({ repo_root: repoRoot }),
  });
}

export async function getQARun(id: string): Promise<QARun> {
  return apiFetch<QARun>(`/qa/runs/${id}`, { headers: classificationHeaders() });
}

export async function listBuilds(): Promise<BuildSummary[]> {
  const res = await apiFetch<{ builds: BuildSummary[] }>('/orchestrator/builds', { headers: classificationHeaders() });
  return res.builds ?? [];
}

export async function getBuild(id: string): Promise<StoredBuild> {
  return apiFetch<StoredBuild>(`/orchestrator/builds/${encodeURIComponent(id)}`, { headers: classificationHeaders() });
}

export async function deleteBuild(id: string): Promise<void> {
  await apiFetch(`/orchestrator/builds/${encodeURIComponent(id)}`, { method: 'DELETE', headers: classificationHeaders() });
}

export async function cancelBuild(id: string): Promise<void> {
  await apiFetch(`/orchestrator/builds/${encodeURIComponent(id)}/cancel`, { method: 'POST', headers: classificationHeaders() });
}

export interface BuildStreamCallbacks {
  /** Full state, sent on attach and again when the build ends. */
  onSnapshot?: (b: StoredBuild) => void;
  onProgress?: (e: ProgressEvent) => void;
  onDone?: (state: BuildState) => void;
  onError?: (message: string) => void;
}

/**
 * Attaches to a build's event stream, live or after the fact.
 *
 * The server sends a snapshot first, so a client that attaches late — after a
 * refresh, or hours later — renders the full history instead of joining blind.
 */
export async function streamBuild(
  id: string,
  callbacks: BuildStreamCallbacks,
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetch(
    `${getApiBaseLive()}/orchestrator/builds/${encodeURIComponent(id)}/stream`,
    { signal, headers: { ...authHeaders(), ...classificationHeaders() } },
  );
  if (!response.ok || !response.body) {
    callbacks.onError?.(`could not attach to build (HTTP ${response.status})`);
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sep = buffer.indexOf('\n\n');
      while (sep !== -1) {
        const frame = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        handleBuildFrame(frame, callbacks);
        sep = buffer.indexOf('\n\n');
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function handleBuildFrame(frame: string, callbacks: BuildStreamCallbacks): void {
  let event = 'message';
  const dataLines: string[] = [];
  for (const line of frame.split('\n')) {
    if (line.startsWith(':')) continue;
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  }
  if (dataLines.length === 0) return;

  let payload: unknown;
  try {
    payload = JSON.parse(dataLines.join('\n'));
  } catch {
    return;
  }

  // [[P3-226]]: see the note on the run-stream switch below. Same change,
  // same reason -- these three were raw string arms and RULE 1 could not
  // resolve them, so the declared vocabulary and the handled vocabulary had no
  // reader in common.
  switch (event) {
    case SSE_EVENT.ORCH_SNAPSHOT:
      callbacks.onSnapshot?.(payload as StoredBuild);
      break;
    case SSE_EVENT.ORCH_PROGRESS:
      callbacks.onProgress?.(payload as ProgressEvent);
      break;
    case SSE_EVENT.ORCH_DONE:
      callbacks.onDone?.((payload as { state: BuildState }).state);
      break;
    default:
      reportUnhandledSSEEvent('orchestrator/stream', String(event));
      break;
  }
}

export interface RunCallbacks {
  onProgress?: (e: ProgressEvent) => void;
  /**
   * One task finished, with its code. Arrives as the run proceeds so a dropped
   * connection costs only the task in flight rather than everything completed.
   */
  onTaskResult?: (t: TaskResult) => void;
  onResult?: (r: RunResult) => void;
  onError?: (message: string) => void;
}

export interface RunOptions {
  context?: string;
  maxAttempts?: number;
  skipBreaker?: boolean;
  /**
   * An approved (possibly hand-edited) plan. When present the server skips the
   * architect and executes this verbatim, so edits are not silently discarded
   * by a re-plan.
   */
  plan?: Plan;
  signal?: AbortSignal;
}

/**
 * Streams a full run.
 *
 * Uses fetch + a manual SSE reader rather than EventSource because EventSource
 * cannot issue a POST, and the goal does not belong in a query string — it is
 * long, multi-line, and would end up in proxy logs.
 */
export async function runGoal(
  goal: string,
  callbacks: RunCallbacks,
  options: RunOptions = {},
): Promise<void> {
  const response = await fetch(`${getApiBaseLive()}/orchestrator/run`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders(),
      ...classificationHeaders(),
    },
    body: JSON.stringify({
      goal,
      context: options.context,
      plan: options.plan,
      max_attempts: options.maxAttempts,
      skip_breaker: options.skipBreaker,
    }),
    signal: options.signal,
  });

  if (!response.ok) {
    // A non-2xx here is a precondition failure (no architect, incomplete
    // stack) whose body explains what to fix. Surface it verbatim.
    let detail = `HTTP ${response.status}`;
    try {
      const body = await response.json();
      if (body?.error) detail = body.error;
      else if (body?.message) detail = body.message;
    } catch {
      // Body was not JSON; the status line is all we have.
    }
    callbacks.onError?.(detail);
    return;
  }
  if (!response.body) {
    callbacks.onError?.('server returned no response body');
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // SSE frames are separated by a blank line. A frame can straddle chunk
      // boundaries, so only complete frames are consumed and the remainder
      // stays buffered.
      let sep = buffer.indexOf('\n\n');
      while (sep !== -1) {
        const frame = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        handleFrame(frame, callbacks);
        sep = buffer.indexOf('\n\n');
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function handleFrame(frame: string, callbacks: RunCallbacks): void {
  let event = 'message';
  const dataLines: string[] = [];

  for (const line of frame.split('\n')) {
    // Comment lines are keepalives and carry no payload.
    if (line.startsWith(':')) continue;
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  }
  if (dataLines.length === 0) return;

  let payload: unknown;
  try {
    payload = JSON.parse(dataLines.join('\n'));
  } catch {
    // A frame we cannot parse is dropped rather than guessed at. Inventing a
    // shape here would put fabricated progress in front of the user.
    return;
  }

  // [[P3-226]]: arms take their name from `SSE_EVENT` rather than from a
  // string literal, so scripts/wiring-gate.mjs RULES 1 and 2 can see them. The
  // wire values are unchanged; only the declaration moved.
  switch (event) {
    case SSE_EVENT.ORCH_PROGRESS:
      callbacks.onProgress?.(payload as ProgressEvent);
      break;
    case SSE_EVENT.ORCH_TASK_RESULT:
      callbacks.onTaskResult?.(payload as TaskResult);
      break;
    case SSE_EVENT.ORCH_RESULT:
      callbacks.onResult?.(payload as RunResult);
      break;
    case SSE_EVENT.ERROR:
      callbacks.onError?.((payload as { error?: string })?.error ?? 'run failed');
      break;
    default:
      reportUnhandledSSEEvent('orchestrator/run', String(event));
      break;
  }
}

/** Formats a Go nanosecond duration for display. */
export function formatDuration(ns?: number): string {
  if (!ns || ns <= 0) return '';
  const seconds = ns / 1e9;
  if (seconds < 1) return `${Math.round(ns / 1e6)}ms`;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  return `${m}m ${s}s`;
}

// ---------------------------------------------------------------------------
// Workbench: run what was built, and review it with a model.
// ---------------------------------------------------------------------------

export interface ToolchainRun {
  command: string;
  exit_code: number;
  output: string;
  duration_ns: number;
  timed_out: boolean;
}

export interface TestReport {
  dir: string;
  toolchain: string;
  runs: ToolchainRun[];
  skipped?: string;
}

/**
 * Materialises the build's files and runs its real toolchain.
 *
 * This EXECUTES generated code on the machine running the server. It is never
 * automatic — the user asks for it per build — and the server confines it to
 * the build's own directory with per-command timeouts.
 */
export async function testBuild(id: string): Promise<TestReport> {
  // FINISH.md P0-362. `handleTestBuild` materialises the files and runs the
  // real toolchain under `context.WithTimeout(..., 4*time.Minute)`; this
  // inherited 30 s, so any build whose test run took longer than half a minute
  // reported a timeout to the user while the server kept going and finished.
  // 300 s clears the server's 240 s rather than tying it.
  return apiFetch<TestReport>(`/orchestrator/builds/${encodeURIComponent(id)}/test`, {
    method: 'POST',
    headers: classificationHeaders(),
    body: '{}',
    timeoutMs: 300_000,
  });
}

export interface ReviewTurn {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * Asks a model about the build, grounded in its files, verdicts, and — if the
 * build has been run — the actual compiler and test output.
 */
export async function reviewBuild(
  id: string,
  question: string,
  history: ReviewTurn[] = [],
  useArchitect = false,
): Promise<string> {
  const res = await apiFetch<{ answer: string }>(
    `/orchestrator/builds/${encodeURIComponent(id)}/review`,
    {
      method: 'POST',
      headers: classificationHeaders(),
      body: JSON.stringify({ question, history, use_architect: useArchitect }),
    },
  );
  return res.answer;
}
