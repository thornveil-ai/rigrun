// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * "Build (agentic)" is never offered as available when it cannot run.
 * INFERENCE-DISCOVERY-DESIGN.md §4.
 *
 * WHAT WAS WRONG
 * --------------
 * Agentic build needs THREE DISTINCT models — a coder, a verifier that did not
 * write the code, and a breaker that attacks it — and the product stated that
 * nowhere. `rich-input-container.tsx` passed `onToggleBuild={setBuildMode}`
 * unconditionally, so the row rendered as an ordinary checkbox on any machine
 * whatever. A user with one local model turned it on, sent a goal, and met a
 * feature that mysteriously did not work, with no path to finding out why.
 *
 * Worse, when it DID assemble a stack from one model it ran, and reported the
 * same green criteria-met badges as a real three-model stack — so the weakness
 * was invisible at the only moment it mattered.
 *
 * This is the shape 35B deleted the A/B panel for: a feature asserting a
 * capability it did not have (P3-127, "Win Rate: 0.0%" and a green winner at
 * zero requests). Asserted here BEFORE shipping rather than after.
 *
 * WHAT THESE DRIVE
 * ----------------
 * The REAL RichInputContainer — the actual + menu, the actual Build row, the
 * actual send handler — with real clicks, exactly as
 * web-search-egress-visibility.test.tsx does for egress. Two seams:
 * SendMessageContext and apiFetch. Everything else is the shipping component.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react';

const apiFetchMock = vi.fn().mockResolvedValue({ paranoid_mode: false });
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    // P0-218: `...actual` means an export nobody names here is the LIVE one, and
    // apiFetchRaw is the other function in lib/api.ts that calls fetch(). Naming
    // it is what keeps the spread from trading a drift bug for a network bug.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});
vi.mock('@/hooks/SendMessageContext', () => ({
  useSendMessageContext: () => ({ streamingModel: null }),
}));

import { RichInputContainer } from '../components/rich-input-container';
import { useAttachmentStore } from '../stores/attachmentStore';
import { useBuildRunStore } from '@/stores/buildRunStore';
import type { AgenticGate } from '@/features/orchestrator/api';
import type { SendMetadata } from '../types';

/**
 * The only way to reach handleSend in jsdom: Tiptap's ProseMirror view ignores
 * synthetic key events, so typed text never sets hasContent. The metadata the
 * send path builds is identical either way.
 */
function seedSendableAttachment(): void {
  useAttachmentStore.setState({
    attachments: [
      {
        id: 'att-1',
        file: null,
        name: 'note.txt',
        mimeType: 'text/plain',
        sizeBytes: 10,
        status: 'ready',
        progress: 100,
        previewUrl: null,
        serverFileId: 'file-1',
        thumbnailUrl: null,
      },
    ],
    isUploading: false,
    error: null,
  });
}

/**
 * The reference rig: three distinct models, each proven by a round-trip, AND a
 * planning model for the architect.
 *
 * FINISH.md P0-407. `dependencies` is not decoration here: the composer no
 * longer reads `ready`, it re-derives the verdict from this list, so a fixture
 * that omits it describes a backend older than the architect check and is
 * correctly refused. That is what these two fields being present MEANS -- and
 * "a gate with no dependency list is not ready" has its own case at the bottom
 * of this file rather than being left implied by a fixture.
 */
const READY_GATE: AgenticGate = {
  required: 3,
  distinct: 3,
  ready: true,
  dependencies: [
    { name: 'models', state: 'satisfied', detail: '3/3' },
    { name: 'architect', state: 'satisfied', detail: 'deepseek/deepseek-chat' },
  ],
  have: [{ label: 'rigrun-elite', source: 'tailscale', count: 3, models: ['gemma4-26b-a4b', 'muse-glimmer-30b', 'qwen3.8-27b'] }],
  roles: [
    { role: 'coder', base_url: 'http://100.64.0.1:8088', model: 'muse-glimmer-30b', why: 'the largest model found' },
    { role: 'verifier', base_url: 'http://100.64.0.1:8087', model: 'qwen3.8-27b', why: 'a different model from the coder' },
    { role: 'breaker', base_url: 'http://100.64.0.1:8089', model: 'gemma4-26b-a4b', why: 'a third model' },
  ],
  cloud: { key_configured: false, roles_enabled: false },
  probed_at: '2026-08-26T05:41:00Z',
};

/** One local model. The case that used to render as an ordinary checkbox. */
const NOT_READY_GATE: AgenticGate = {
  required: 3,
  distinct: 1,
  ready: false,
  dependencies: [
    { name: 'models', state: 'missing', detail: '1/3', remedy: 'multi_model_server' },
    // Satisfied on purpose: this fixture is about being SHORT OF MODELS, and
    // leaving the architect missing too would let the models case pass on the
    // strength of the wrong dependency.
    { name: 'architect', state: 'satisfied', detail: 'deepseek/deepseek-chat' },
  ],
  have: [{ label: 'this machine', source: 'local', count: 1, models: ['gemma4:e4b'] }],
  remedies: [{ kind: 'multi_model_server', detail: '2' }, { kind: 'cloud_roles' }],
  cloud: { key_configured: false, roles_enabled: false },
  probed_at: '2026-08-26T05:41:00Z',
};

/**
 * Put a verdict in the store and mark it FRESH, so opening the menu does not
 * kick off a real probe. `agenticGateAt` is the freshness clock the composer's
 * open handler consults.
 */
function seedGate(gate: AgenticGate | null, checking = false): void {
  useBuildRunStore.setState({
    agenticGate: gate,
    agenticGateChecking: checking,
    agenticGateError: null,
    agenticGateAt: gate ? Date.now() : null,
  });
}

function openMenu(): void {
  fireEvent.click(screen.getByTestId('toggle-menu-button'));
}

async function clickSend(): Promise<void> {
  await act(async () => {
    screen.getByTestId('send-button').click();
  });
}

function sentMetadata(onSend: ReturnType<typeof vi.fn>): SendMetadata | undefined {
  return onSend.mock.calls[0]?.[2] as SendMetadata | undefined;
}

describe('agentic build gate in the composer', () => {
  beforeEach(() => {
    apiFetchMock.mockClear();
    apiFetchMock.mockResolvedValue({ paranoid_mode: false });
    localStorage.clear();
    useAttachmentStore.setState({ attachments: [], isUploading: false, error: null });
    seedGate(null);
  });

  afterEach(() => {
    cleanup();
    seedGate(null);
  });

  // -------------------------------------------------------------------------
  // The core refusal.
  // -------------------------------------------------------------------------

  it('refuses to offer Build when only one model answered, and NAMES the remedy', () => {
    seedGate(NOT_READY_GATE);
    render(<RichInputContainer onSend={vi.fn()} isStreaming={false} />);
    openMenu();

    const row = screen.getByTestId('toggle-build');
    expect(row.getAttribute('aria-disabled')).toBe('true');
    expect((row as HTMLButtonElement).disabled).toBe(true);
    expect(row.getAttribute('aria-checked')).toBe('false');

    // Not merely "unavailable" — the requirement, the shortfall, and BOTH ways
    // out. A disabled control that does not say what would enable it is a dead
    // end, and cloud is a first-class remedy rather than a footnote.
    const text = row.textContent ?? '';
    expect(text).toContain('3 models');
    expect(text).toContain('1 answered');
    expect(text).toContain('multi-model server');
    expect(text).toContain('API key');
  });

  it('cannot be switched on while blocked, and sends no buildMode', async () => {
    seedGate(NOT_READY_GATE);
    const onSend = vi.fn();
    seedSendableAttachment();
    render(<RichInputContainer onSend={onSend} isStreaming={false} />);

    openMenu();
    // Click it anyway. The row is disabled, and the handler refuses regardless
    // — the state the user sees and the state that is sent are one thing.
    fireEvent.click(screen.getByTestId('toggle-build'));
    expect(screen.getByTestId('toggle-build').getAttribute('aria-checked')).toBe('false');

    fireEvent.keyDown(document, { key: 'Escape' });
    await clickSend();
    expect(sentMetadata(onSend)?.buildMode).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // No verdict is not a yes.
  // -------------------------------------------------------------------------

  it('does not offer Build when the probe FAILED — an unknown machine is not a ready one', () => {
    // The state after a failed probe: no verdict, not checking, and backed off
    // so opening the menu does not immediately re-probe (GATE_RETRY_MS).
    useBuildRunStore.setState({
      agenticGate: null,
      agenticGateChecking: false,
      agenticGateError: 'connect: connection refused',
      agenticGateAt: Date.now(),
    });
    render(<RichInputContainer onSend={vi.fn()} isStreaming={false} />);
    openMenu();

    // A capability is proven by a completed round-trip, or it is not offered
    // (§2). No verdict is UNKNOWN, and unknown is not available — the whole
    // difference between this and a panel that declares a winner from no data.
    const row = screen.getByTestId('toggle-build');
    expect((row as HTMLButtonElement).disabled).toBe(true);
    expect(row.textContent).toContain('Not checked yet');
  });

  it('probes on first open rather than assuming, and does not offer Build meanwhile', () => {
    seedGate(null);
    // Nothing has ever been checked: agenticGateAt is null, so opening the menu
    // must actually go and find out instead of rendering a guess.
    render(<RichInputContainer onSend={vi.fn()} isStreaming={false} />);
    openMenu();

    expect(apiFetchMock.mock.calls.some((c) => String(c[0]).includes('/orchestrator/agentic-gate'))).toBe(true);
    const row = screen.getByTestId('toggle-build');
    expect((row as HTMLButtonElement).disabled).toBe(true);
  });

  it('says it is checking rather than saying no, while a probe is in flight', () => {
    seedGate(null, true);
    render(<RichInputContainer onSend={vi.fn()} isStreaming={false} />);
    openMenu();

    const row = screen.getByTestId('toggle-build');
    expect((row as HTMLButtonElement).disabled).toBe(true);
    expect(row.textContent).toContain('Checking');
  });

  // -------------------------------------------------------------------------
  // And it works on the machine it was built for.
  // -------------------------------------------------------------------------

  it('offers Build on three distinct models, and sends buildMode when switched on', async () => {
    seedGate(READY_GATE);
    const onSend = vi.fn();
    seedSendableAttachment();
    render(<RichInputContainer onSend={onSend} isStreaming={false} />);

    openMenu();
    const row = screen.getByTestId('toggle-build');
    expect((row as HTMLButtonElement).disabled).toBe(false);
    expect(row.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(row);
    await clickSend();
    expect(sentMetadata(onSend)?.buildMode).toBe(true);
  });

  it('stops sending buildMode the moment the rig stops answering', async () => {
    seedGate(READY_GATE);
    const onSend = vi.fn();
    seedSendableAttachment();
    render(<RichInputContainer onSend={onSend} isStreaming={false} />);

    openMenu();
    fireEvent.click(screen.getByTestId('toggle-build'));

    // The rig goes down while the composer sits open. buildMode is still ON in
    // the control's own state; what is SENT must follow the machine, not the
    // stored preference — otherwise the run starts against a stack that can no
    // longer form three independent roles.
    act(() => seedGate(NOT_READY_GATE));

    await clickSend();
    expect(sentMetadata(onSend)?.buildMode).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // FINISH.md P0-407 — READY, AND THEN 412.
  //
  // Measured by 52A in a packaged build: Build (agentic) reached
  // `disabled=false` at 86,136 / 92,878 / 92,974 ms across three runs -- the
  // timeout fix was real -- and the next click returned **412**, because the
  // architect is cloud-only, no gate checked for it, and the server's
  // explanation was discarded on the way out ([[P0-403]]).
  //
  // Three distinct models is ONE of this feature's two dependencies. The gate
  // counted that one and the control believed it.
  // -------------------------------------------------------------------------

  it('does NOT offer Build when three models answered but no architect is configured', async () => {
    seedGate({
      ...READY_GATE,
      // The server's own conclusion is still `true` here ON PURPOSE. That is
      // exactly the packaged shape before the fix, and the composer must not
      // be rescued by the server agreeing with it -- it has to reach the
      // refusal from the evidence.
      ready: true,
      dependencies: [
        { name: 'models', state: 'satisfied', detail: '3/3' },
        { name: 'architect', state: 'missing', remedy: 'configure_architect' },
      ],
      roles: undefined,
    });
    const onSend = vi.fn();
    seedSendableAttachment();
    render(<RichInputContainer onSend={onSend} isStreaming={false} />);

    openMenu();
    const row = screen.getByTestId('toggle-build');
    expect((row as HTMLButtonElement).disabled).toBe(true);

    // And it names the dependency that is ACTUALLY short. Sending someone to
    // find a second model when what they need is a planning model is a
    // correct-looking sentence about the wrong thing.
    expect(row.textContent).toContain('planning model');
    expect(row.textContent).not.toContain('3 models');

    // Belt and braces on the half that costs money: even if the control were
    // somehow switched on, nothing may leave carrying buildMode.
    await clickSend();
    expect(sentMetadata(onSend)?.buildMode).toBeUndefined();
  });

  it('does NOT offer Build when the backend sent no dependency list at all', () => {
    // An older backend: it answers `ready:true` and has never heard of the
    // architect. Believing it is the whole defect, one version boundary along.
    const legacy = { ...READY_GATE };
    delete (legacy as { dependencies?: unknown }).dependencies;
    seedGate(legacy);
    render(<RichInputContainer onSend={vi.fn()} isStreaming={false} />);

    openMenu();
    const row = screen.getByTestId('toggle-build');
    expect((row as HTMLButtonElement).disabled).toBe(true);
    // COULD NOT CHECK, not "you are missing something": the user must not be
    // sent to configure anything on the strength of a verdict nobody read.
    expect(row.textContent).toContain('could not determine');
  });

  it('offers Build when BOTH dependencies are satisfied', async () => {
    // The direction that proves the two cases above are not just a control
    // that has stopped working.
    seedGate(READY_GATE);
    const onSend = vi.fn();
    seedSendableAttachment();
    render(<RichInputContainer onSend={onSend} isStreaming={false} />);

    openMenu();
    const row = screen.getByTestId('toggle-build');
    expect((row as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(row);
    await clickSend();
    expect(sentMetadata(onSend)?.buildMode).toBe(true);
  });
});
