// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-146 — the mock that hid a defect.
 *
 * WHAT THIS FILE USED TO BE ASSERTING
 * -----------------------------------
 * It stubbed the transport with a hand-written apiFetch that resolved whatever
 * `mockStatusResponse()` produced, and `mockStatusResponse()` produced ONE
 * shape for every command: `{state, active, summary, ...overrides}`. The
 * `approve` case then passed `{ plan }` in the overrides and asserted the store
 * had stored it.
 *
 * The real endpoint does not answer `approve` with a plan. `internal/server`
 * has two response types on this one path:
 *
 *   CodeModeStatusResponse {state, active, summary}
 *     GET /v1/code/mode, and toggle / on / off / status / approve / resume
 *   CodeModePlanResponse   {state, active, summary, plan?, formatted_plan?}
 *     task / plan / reject / pause / cancel
 *
 * and handleCodeModeAction says out loud why approve is in the first group:
 * it answers status-only "to avoid reading plan fields concurrently with the
 * executor".
 *
 * So the green on "should transition to Executing state and update plan" was a
 * statement about the fixture, not about the product.
 *
 * THE DEFECT IT CONCEALED — AND IT WAS STILL THERE
 * ------------------------------------------------
 * `applyStatus` applied `plan: status.plan ?? null` to every response,
 * including the four that never carry `plan`. Against the real server:
 *
 *   approve      → status-only → the plan the user just approved is wiped
 *   poll (GET)   → status-only → it stays wiped for every 2s tick of the
 *                  execution the poller exists to display
 *   fetchStatus  → status-only → same on mount
 *
 * i.e. the Code Mode plan panel is blank for exactly the period it exists to
 * cover. The store now distinguishes the two shapes; the two cases under
 * "the real contract" below are the ones that go red if that is undone.
 *
 * No network: `@/lib/api` is spread from the real module with both fetching
 * functions replaced, so nothing here can reach a socket.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks — vi.hoisted ensures variables are available when vi.mock factories
// are hoisted to the top of the file by vitest's transform.
// ---------------------------------------------------------------------------

const { apiFetchMock } = vi.hoisted(() => ({ apiFetchMock: vi.fn() }));

// FINISH.md P0-218. Spread the real module, then override only the network.
//
// The hand-listed version of this mock is what P0-218 is about: an export added
// to lib/api.ts silently vanishes from the double, and the resulting TypeError
// arrives as an unhandled rejection under a green summary rather than as a
// failure.
//
// P0-146 is the OTHER half of the same mistake, one level down: the transport
// was not merely stubbed, it was REIMPLEMENTED here — a local copy of apiFetch
// that wrapped a stubbed global fetch, unwrapped `res.json()`, and rebuilt the
// error sanitisation. A copy of the thing under test cannot disagree with the
// thing under test. apiFetch is now a plain vi.fn answering with the bodies the
// Go handlers actually write; the proof that the store reaches the backend
// THROUGH this layer (bearer header, late base resolution) is
// p3-66-code-mode-uses-the-http-layer.test.ts, which mocks nothing.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    // Not used by this store, and explicitly replaced anyway: under `...actual`
    // an export nobody names is the LIVE one, and this is the other function in
    // lib/api.ts that calls fetch().
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-146: apiFetchRaw reached the network in a test that never stubbed it');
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

import { useCodeModeStore, type CodeModeState, type CodeModePlan } from '../codeModeStore';

// ---------------------------------------------------------------------------
// The two response shapes, named after the Go types that produce them.
// A helper that can only build the right shape for the right command is the
// point of the row: the previous one could build any shape for any command.
// ---------------------------------------------------------------------------

/** internal/server.CodeModeStatusResponse — GET, toggle/on/off/status/approve/resume. */
function statusResponse(state: CodeModeState) {
  return { state, active: state !== 'Off', summary: `State is ${state}` };
}

/** internal/server.CodeModePlanResponse — task/plan/reject/pause/cancel. */
function planResponse(
  state: CodeModeState,
  extra: { plan?: CodeModePlan; formatted_plan?: string } = {},
) {
  return { ...statusResponse(state), ...extra };
}

/** The sanitised error `apiFetch` rejects with on a non-2xx. */
function httpError(status: number, detail: string) {
  const err = new Error(detail) as Error & { status?: number };
  err.status = status;
  return err;
}

/** The `command` field of the Nth POST the store made. */
function commandAt(n: number): string | undefined {
  const init = apiFetchMock.mock.calls[n]?.[1] as { body?: string } | undefined;
  return init?.body ? (JSON.parse(init.body) as { command?: string }).command : undefined;
}

const SAMPLE_PLAN: CodeModePlan = {
  id: 'plan-1',
  description: 'Build API',
  status: 'approved',
  progress: '0/3',
  steps: [],
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('codeModeStore — Zustand store for Code Mode feature', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useCodeModeStore.getState().reset();
    apiFetchMock.mockReset();
  });

  afterEach(() => {
    useCodeModeStore.getState().stopPolling();
    vi.useRealTimers();
  });

  // --------------------------------------------------------------------------
  // Initial state
  // --------------------------------------------------------------------------

  describe('initial state', () => {
    it('should start in Off state with all fields at defaults', () => {
      const state = useCodeModeStore.getState();
      expect(state.state).toBe('Off');
      expect(state.active).toBe(false);
      expect(state.summary).toBe('');
      expect(state.plan).toBeNull();
      expect(state.formattedPlan).toBe('');
      expect(state.loading).toBe(false);
      expect(state.error).toBeNull();
      expect(state.pollIntervalId).toBeNull();
    });

    it('should have all expected actions defined', () => {
      const state = useCodeModeStore.getState();
      expect(typeof state.toggle).toBe('function');
      expect(typeof state.submitTask).toBe('function');
      expect(typeof state.approve).toBe('function');
      expect(typeof state.reject).toBe('function');
      expect(typeof state.pause).toBe('function');
      expect(typeof state.resume).toBe('function');
      expect(typeof state.cancel).toBe('function');
      expect(typeof state.fetchStatus).toBe('function');
      expect(typeof state.startPolling).toBe('function');
      expect(typeof state.stopPolling).toBe('function');
      expect(typeof state.reset).toBe('function');
    });
  });

  // --------------------------------------------------------------------------
  // P0-146 — the real contract
  //
  // These are the two the old fixture could not express, because it answered
  // every command with the same shape.
  // --------------------------------------------------------------------------

  describe('the real contract: a status-only answer is silence, not "no plan"', () => {
    it('keeps the approved plan when approve answers status-only, as the server does', async () => {
      // Review, with a plan on screen: exactly what `task` returns.
      apiFetchMock.mockResolvedValueOnce(
        planResponse('Review', { plan: SAMPLE_PLAN, formatted_plan: '1. Read files' }),
      );
      await useCodeModeStore.getState().submitTask('Build a REST API');
      expect(useCodeModeStore.getState().plan).toEqual(SAMPLE_PLAN);

      // The user approves. handleCodeModeAction answers with
      // CodeModeStatusResponse and NOTHING else — no plan, no formatted_plan.
      apiFetchMock.mockResolvedValueOnce(statusResponse('Executing'));
      await useCodeModeStore.getState().approve();

      const s = useCodeModeStore.getState();
      expect(commandAt(1)).toBe('approve');
      expect(s.state).toBe('Executing');
      expect(
        s.plan,
        'approve answers status-only by design, so the plan must survive it. Erasing it here ' +
          'empties the plan panel at the instant execution starts.',
      ).toEqual(SAMPLE_PLAN);
      expect(s.formattedPlan).toBe('1. Read files');
    });

    it('keeps the plan across every poll tick, which reads the status-only GET', async () => {
      apiFetchMock.mockResolvedValueOnce(
        planResponse('Review', { plan: SAMPLE_PLAN, formatted_plan: '1. Read files' }),
      );
      await useCodeModeStore.getState().submitTask('Build a REST API');

      apiFetchMock.mockResolvedValueOnce(statusResponse('Executing'));
      await useCodeModeStore.getState().approve();
      expect(useCodeModeStore.getState().pollIntervalId).not.toBeNull();

      // Three ticks of GET /v1/code/mode, which is CodeModeStatusResponse.
      for (let i = 0; i < 3; i++) {
        apiFetchMock.mockResolvedValueOnce(statusResponse('Executing'));
        await vi.advanceTimersByTimeAsync(2000);
      }

      const s = useCodeModeStore.getState();
      expect(s.state).toBe('Executing');
      expect(
        s.plan,
        'the poller exists to show execution progress; it must not blank the plan it is polling for',
      ).toEqual(SAMPLE_PLAN);
      expect(s.formattedPlan).toBe('1. Read files');
    });

    it('does clear the plan when a plan-bearing response omits it', async () => {
      // The other half, and why "never clear" would be the wrong fix: cancel
      // answers with CodeModePlanResponse, and an omitted `plan` there really
      // does mean ctrl.CurrentPlan() == nil.
      apiFetchMock.mockResolvedValueOnce(
        planResponse('Review', { plan: SAMPLE_PLAN, formatted_plan: '1. Read files' }),
      );
      await useCodeModeStore.getState().submitTask('Build a REST API');

      apiFetchMock.mockResolvedValueOnce(planResponse('Idle'));
      await useCodeModeStore.getState().cancel();

      expect(commandAt(1)).toBe('cancel');
      expect(useCodeModeStore.getState().plan).toBeNull();
      expect(useCodeModeStore.getState().formattedPlan).toBe('');
    });

    it('clears the plan when toggling off, which is a positive statement', async () => {
      apiFetchMock.mockResolvedValueOnce(
        planResponse('Review', { plan: SAMPLE_PLAN, formatted_plan: '1. Read files' }),
      );
      await useCodeModeStore.getState().submitTask('Build a REST API');

      apiFetchMock.mockResolvedValueOnce(statusResponse('Off'));
      await useCodeModeStore.getState().toggle();

      const s = useCodeModeStore.getState();
      expect(s.state).toBe('Off');
      expect(s.plan).toBeNull();
      expect(s.formattedPlan).toBe('');
      expect(s.pollIntervalId).toBeNull();
    });
  });

  // --------------------------------------------------------------------------
  // toggle
  // --------------------------------------------------------------------------

  describe('toggle', () => {
    it('should set state to Idle when toggling on', async () => {
      apiFetchMock.mockResolvedValueOnce(statusResponse('Idle'));

      await useCodeModeStore.getState().toggle();

      const state = useCodeModeStore.getState();
      expect(commandAt(0)).toBe('toggle');
      expect(state.state).toBe('Idle');
      expect(state.active).toBe(true);
      expect(state.loading).toBe(false);
    });

    it('should set state to Off when toggling off', async () => {
      apiFetchMock.mockResolvedValueOnce(statusResponse('Idle'));
      await useCodeModeStore.getState().toggle();

      apiFetchMock.mockResolvedValueOnce(statusResponse('Off'));
      await useCodeModeStore.getState().toggle();

      expect(useCodeModeStore.getState().state).toBe('Off');
      expect(useCodeModeStore.getState().active).toBe(false);
    });

    it('should set error on toggle failure', async () => {
      apiFetchMock.mockRejectedValueOnce(httpError(500, 'Server error'));

      await useCodeModeStore.getState().toggle();

      expect(useCodeModeStore.getState().error).toBe('Server error');
      expect(useCodeModeStore.getState().loading).toBe(false);
    });

    it('should set loading to true during toggle', async () => {
      let capturedLoading = false;
      apiFetchMock.mockImplementationOnce(() => {
        capturedLoading = useCodeModeStore.getState().loading;
        return Promise.resolve(statusResponse('Idle'));
      });

      await useCodeModeStore.getState().toggle();

      expect(capturedLoading).toBe(true);
    });
  });

  // --------------------------------------------------------------------------
  // submitTask
  // --------------------------------------------------------------------------

  describe('submitTask', () => {
    it('should transition to Planning state', async () => {
      apiFetchMock.mockResolvedValueOnce(planResponse('Planning'));

      await useCodeModeStore.getState().submitTask('Build a REST API');

      expect(useCodeModeStore.getState().state).toBe('Planning');
      expect(useCodeModeStore.getState().active).toBe(true);
    });

    it('carries the plan and its formatted rendering, which is where they arrive', async () => {
      apiFetchMock.mockResolvedValueOnce(
        planResponse('Review', { plan: SAMPLE_PLAN, formatted_plan: '1. Read files\n2. Write code' }),
      );

      await useCodeModeStore.getState().submitTask('Build a REST API');

      const s = useCodeModeStore.getState();
      expect(s.state).toBe('Review');
      expect(s.plan).toEqual(SAMPLE_PLAN);
      expect(s.formattedPlan).toBe('1. Read files\n2. Write code');
    });

    it('should set error on submitTask failure', async () => {
      apiFetchMock.mockRejectedValueOnce(httpError(400, 'Invalid task'));

      await useCodeModeStore.getState().submitTask('');

      expect(useCodeModeStore.getState().error).toBe('Invalid task');
    });
  });

  // --------------------------------------------------------------------------
  // approve / reject
  // --------------------------------------------------------------------------

  describe('approve', () => {
    it('should transition to Executing state and start polling', async () => {
      apiFetchMock.mockResolvedValueOnce(statusResponse('Executing'));

      await useCodeModeStore.getState().approve();

      const state = useCodeModeStore.getState();
      expect(state.state).toBe('Executing');
      expect(state.pollIntervalId).not.toBeNull();
    });
  });

  describe('reject', () => {
    it('should transition back to Idle state', async () => {
      apiFetchMock.mockResolvedValueOnce(planResponse('Idle'));

      await useCodeModeStore.getState().reject();

      expect(useCodeModeStore.getState().state).toBe('Idle');
    });
  });

  // --------------------------------------------------------------------------
  // pause / resume
  // --------------------------------------------------------------------------

  describe('pause', () => {
    it('should transition to Paused state', async () => {
      apiFetchMock.mockResolvedValueOnce(planResponse('Paused'));

      await useCodeModeStore.getState().pause();

      expect(useCodeModeStore.getState().state).toBe('Paused');
    });
  });

  describe('resume', () => {
    it('should transition back to Executing state', async () => {
      apiFetchMock.mockResolvedValueOnce(statusResponse('Executing'));

      await useCodeModeStore.getState().resume();

      expect(useCodeModeStore.getState().state).toBe('Executing');
    });
  });

  // --------------------------------------------------------------------------
  // cancel
  // --------------------------------------------------------------------------

  describe('cancel', () => {
    it('should transition to Idle state', async () => {
      apiFetchMock.mockResolvedValueOnce(planResponse('Idle'));

      await useCodeModeStore.getState().cancel();

      expect(useCodeModeStore.getState().state).toBe('Idle');
    });
  });

  // --------------------------------------------------------------------------
  // fetchStatus
  // --------------------------------------------------------------------------

  describe('fetchStatus', () => {
    it('should update state from the status-only GET', async () => {
      apiFetchMock.mockResolvedValueOnce(statusResponse('Executing'));

      await useCodeModeStore.getState().fetchStatus();

      const state = useCodeModeStore.getState();
      expect(state.state).toBe('Executing');
      expect(state.summary).toBe('State is Executing');
      // The GET is CodeModeStatusResponse. It has never carried formatted_plan,
      // and the old fixture asserting that it did is the row's whole subject.
      expect(
        (apiFetchMock.mock.calls[0]?.[1] as { method?: string } | undefined)?.method,
      ).toBe('GET');
    });

    it('maps an unrecognised state to Unknown rather than Off', async () => {
      // plan.CodeModeState.String() really does return "Unknown"; Off is a
      // claim and this is the absence of one.
      apiFetchMock.mockResolvedValueOnce({ state: 'Reticulating', active: true, summary: '?' });

      await useCodeModeStore.getState().fetchStatus();

      expect(useCodeModeStore.getState().state).toBe('Unknown');
    });

    it('should set error on fetchStatus failure', async () => {
      apiFetchMock.mockRejectedValueOnce(new Error('Network failure'));

      await useCodeModeStore.getState().fetchStatus();

      expect(useCodeModeStore.getState().error).toBe('Network failure');
    });
  });

  // --------------------------------------------------------------------------
  // reset
  // --------------------------------------------------------------------------

  describe('reset', () => {
    it('should restore the store to initial state', async () => {
      apiFetchMock.mockResolvedValueOnce(
        planResponse('Executing', { plan: SAMPLE_PLAN, formatted_plan: 'Step 1' }),
      );
      await useCodeModeStore.getState().submitTask('Build a REST API');

      useCodeModeStore.getState().reset();

      const state = useCodeModeStore.getState();
      expect(state.state).toBe('Off');
      expect(state.active).toBe(false);
      expect(state.plan).toBeNull();
      expect(state.formattedPlan).toBe('');
      expect(state.loading).toBe(false);
      expect(state.error).toBeNull();
    });

    it('should clear pollIntervalId on reset', () => {
      useCodeModeStore.setState({ pollIntervalId: setInterval(() => {}, 1000) });
      expect(useCodeModeStore.getState().pollIntervalId).not.toBeNull();

      useCodeModeStore.getState().reset();

      expect(useCodeModeStore.getState().pollIntervalId).toBeNull();
    });
  });

  // --------------------------------------------------------------------------
  // startPolling / stopPolling
  // --------------------------------------------------------------------------

  describe('polling', () => {
    it('startPolling should set pollIntervalId', () => {
      apiFetchMock.mockResolvedValue(statusResponse('Executing'));

      useCodeModeStore.getState().startPolling();

      expect(useCodeModeStore.getState().pollIntervalId).not.toBeNull();

      useCodeModeStore.getState().stopPolling();
    });

    it('stopPolling should clear pollIntervalId', () => {
      apiFetchMock.mockResolvedValue(statusResponse('Executing'));

      useCodeModeStore.getState().startPolling();
      useCodeModeStore.getState().stopPolling();

      expect(useCodeModeStore.getState().pollIntervalId).toBeNull();
    });

    it('startPolling should not create multiple intervals', () => {
      apiFetchMock.mockResolvedValue(statusResponse('Executing'));

      useCodeModeStore.getState().startPolling();
      const firstId = useCodeModeStore.getState().pollIntervalId;

      useCodeModeStore.getState().startPolling();
      const secondId = useCodeModeStore.getState().pollIntervalId;

      expect(firstId).toBe(secondId);

      useCodeModeStore.getState().stopPolling();
    });

    it('stops polling when the state leaves Executing', async () => {
      apiFetchMock.mockResolvedValueOnce(statusResponse('Executing'));
      await useCodeModeStore.getState().approve();
      expect(useCodeModeStore.getState().pollIntervalId).not.toBeNull();

      apiFetchMock.mockResolvedValueOnce(statusResponse('Idle'));
      await vi.advanceTimersByTimeAsync(2000);

      expect(useCodeModeStore.getState().pollIntervalId).toBeNull();
    });

    it('a status answer that predates a toggle does not overwrite it', async () => {
      // Case 1: toggle() starts first, fetchStatus() starts while toggle() is in flight.
      let resolvePost1!: (v: unknown) => void;
      let resolveGet1!: (v: unknown) => void;
      apiFetchMock
        .mockImplementationOnce(() => new Promise((r) => { resolvePost1 = r; }))
        .mockImplementationOnce(() => new Promise((r) => { resolveGet1 = r; }));

      const pToggle1 = useCodeModeStore.getState().toggle();
      const pFetch1 = useCodeModeStore.getState().fetchStatus();

      resolvePost1(statusResponse('Idle'));
      await pToggle1;
      resolveGet1(statusResponse('Off'));
      await pFetch1;

      expect(useCodeModeStore.getState().state).toBe('Idle');
      expect(useCodeModeStore.getState().active).toBe(true);

      // Case 2: fetchStatus() starts first, toggle() runs second and finishes first.
      useCodeModeStore.getState().reset();
      let resolveGet2!: (v: unknown) => void;
      let resolvePost2!: (v: unknown) => void;
      apiFetchMock
        .mockImplementationOnce(() => new Promise((r) => { resolveGet2 = r; }))
        .mockImplementationOnce(() => new Promise((r) => { resolvePost2 = r; }));

      const pFetch2 = useCodeModeStore.getState().fetchStatus();
      const pToggle2 = useCodeModeStore.getState().toggle();

      resolvePost2(statusResponse('Idle'));
      await pToggle2;
      resolveGet2(statusResponse('Off'));
      await pFetch2;

      expect(useCodeModeStore.getState().state).toBe('Idle');
      expect(useCodeModeStore.getState().active).toBe(true);
    });
  });
});
