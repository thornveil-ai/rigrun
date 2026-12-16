// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-558 / P0-559 — the banner that told the owner his working
 * memory feature was dead.
 *
 * REPORTED FROM REAL USE. The banner read *"Memory layer offline — chat is
 * using the direct backend. Conversation context is limited to this turn."*
 * and the owner asked why a feature that should be on was off. IT WAS ON:
 * `memory_status` on /health was `ok` throughout. One hardcoded sentence,
 * wrong three ways.
 *
 *   1. WRONG SUBSYSTEM. `memory_status` is the semantic memory layer —
 *      embeddings, /v1/memory/search, context injection. What was offline was
 *      the rolling-memory ALIAS LISTENER on 8096, whose own first line in the
 *      Go source is "compatibility alias, NOT a memory layer".
 *   2. A DEGRADATION THAT DOES NOT OCCUR, in `auto`. Gated below against the
 *      Go source rather than asserted.
 *   3. IT DISCARDED THE MEASUREMENT THAT WOULD HAVE MADE IT TRUE. The server
 *      computes a whole sentence naming the port and the conflict, and
 *      `parseRollingAlias` already carries it across the IPC. Nothing rendered
 *      it. [[P3-494]], with the discarded fact being the one that turns
 *      "something is wrong" into "something else is using port 8096".
 *
 * THE ASYMMETRY IS WHY ONE SENTENCE COULD NOT BE RIGHT ABOUT BOTH MODES:
 *   auto   — :8096 is this server's own alias on the SAME handler, so the
 *            fallback loses nothing and clause 2 was the false half.
 *   custom — `getChatCompletionsBase` deliberately does NOT fail open, so
 *            chat will FAIL rather than fall back, and "chat is using the
 *            direct backend" was the false half.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  describeRollingMemoryDegradation,
  RollingMemoryDegradedBanner,
} from '../components/rolling-memory-degraded-banner';
import {
  setRollingMemoryHealth,
  setRollingAliasHealth,
  refreshRollingMemoryCache,
} from '@/lib/api';
import { useSidebarStore } from '@/stores/sidebarStore';

const HERE = dirname(fileURLToPath(import.meta.url));
const GO_SERVER = join(HERE, '..', '..', '..', '..', '..', '..', '..', 'go-server');

/** The exact reason the Go server produces when a second backend loses the race. */
const BIND_REASON =
  'listen tcp 127.0.0.1:8096: bind: Only one usage of each socket address ' +
  '(protocol/network address/port) is normally permitted.';

// ---------------------------------------------------------------------------
// 1. THE CROSS-MODULE ASSUMPTION THE COPY RESTS ON (P3-361)
// ---------------------------------------------------------------------------

describe('P0-558 (1) - "nothing is lost" is gated against the Go source', () => {
  it('Start() builds ONE handler and gives it to both listeners', () => {
    // The banner now tells a user in `auto` mode that nothing about their
    // conversation is limited. That is only true while the alias listener
    // serves the SAME handler chain as the main one. If this ever stops being
    // true, THE COPY is what has to change -- not this test.
    const src = readFileSync(join(GO_SERVER, 'internal/server/server.go'), 'utf8');

    // One construction of the handler, from one call.
    expect(
      src,
      'Start() no longer builds the handler with buildHandler(); re-check which handler each listener gets',
    ).toContain('handler, err := s.buildHandler()');

    // ...handed to the alias listener...
    expect(
      src,
      'the alias is no longer started with the handler Start() built',
    ).toContain('s.startRollingMemoryAlias(host, handler)');

    // ...and that parameter is what the alias http.Server actually serves.
    const fn = src.slice(src.indexOf('func (s *Server) startRollingMemoryAlias('));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    expect(
      body,
      'the alias server no longer serves the handler it was passed -- it may now add behaviour of its own, ' +
        'which would make the banner\'s "nothing is limited" FALSE',
    ).toMatch(/Handler:\s*handler,/);

    // ...and the main listener gets the same value.
    expect(src).toMatch(/gate\.Promote\(handler\)/);
  });

  it('the Go source still calls the alias a compatibility shim, not a memory layer', () => {
    // Defect 1 is a NAMING defect, and this is the sentence that settles which
    // subsystem is which. If it goes, the whole row needs re-reading.
    const src = readFileSync(join(GO_SERVER, 'internal/server/server.go'), 'utf8');
    expect(src).toContain('compatibility\n\t// alias, NOT a memory layer');
  });
});

// ---------------------------------------------------------------------------
// 2. ONLY CUSTOM-UNREACHABLE SURFACES A BANNER (REDRIVE_5)
// ---------------------------------------------------------------------------

describe('P0-558 / R5 (2) - what is actually degraded and actionable', () => {
  it('says nothing at all when the probe has not answered yet or is ok', () => {
    expect(
      describeRollingMemoryDegradation({ health: 'unknown', mode: 'auto', alias: null }),
    ).toBeNull();
    expect(
      describeRollingMemoryDegradation({ health: 'ok', mode: 'auto', alias: null }),
    ).toBeNull();
    expect(
      describeRollingMemoryDegradation({ health: 'ok', mode: 'custom', alias: null }),
    ).toBeNull();
  });

  it('says nothing when the user turned the alias OFF', () => {
    expect(
      describeRollingMemoryDegradation({ health: 'unreachable', mode: 'off', alias: null }),
    ).toBeNull();
  });

  it('says nothing in auto mode — whether disabled (bound:false, no port), contended, or unanswered — because main port serves the identical handler', () => {
    // RIGRUN_ROLLING_MEMORY_DISABLE=1 produces { bound: false } with no port;
    // previously this fell through to "The memory alias port is in use by something else...".
    expect(
      describeRollingMemoryDegradation({
        health: 'unreachable',
        mode: 'auto',
        alias: { bound: false },
      }),
    ).toBeNull();
    expect(
      describeRollingMemoryDegradation({
        health: 'unreachable',
        mode: 'auto',
        alias: { port: '8096', bound: false, reason: BIND_REASON },
      }),
    ).toBeNull();
    expect(
      describeRollingMemoryDegradation({
        health: 'unreachable',
        mode: 'auto',
        alias: { port: '8096', bound: true },
      }),
    ).toBeNull();
    expect(
      describeRollingMemoryDegradation({ health: 'unreachable', mode: 'auto', alias: null }),
    ).toBeNull();
  });

  it('custom mode is the one state that surfaces a banner, because chat does not fail open for a user-configured server', () => {
    expect(
      describeRollingMemoryDegradation({ health: 'unreachable', mode: 'custom', alias: null }),
    ).toEqual({ kind: 'custom-unreachable' });
  });
});

// ---------------------------------------------------------------------------
// 3. THE SCREEN
// ---------------------------------------------------------------------------

describe('P0-558 / R5 (3) - what the user reads', () => {
  beforeEach(() => {
    setRollingAliasHealth(null);
    setRollingMemoryHealth('unknown');
  });
  afterEach(() => {
    cleanup();
    setRollingAliasHealth(null);
    setRollingMemoryHealth('unknown');
  });

  async function show(mode: 'auto' | 'custom', alias: Parameters<typeof setRollingAliasHealth>[0]) {
    setRollingAliasHealth(alias);
    if (mode === 'custom') {
      localStorage.setItem('rigrun_rolling_memory_mode', 'custom');
      localStorage.setItem('rigrun_rolling_memory_url', 'http://127.0.0.1:9999');
    } else {
      localStorage.removeItem('rigrun_rolling_memory_mode');
      localStorage.removeItem('rigrun_rolling_memory_url');
    }
    await refreshRollingMemoryCache();
    setRollingMemoryHealth('unreachable');
  }

  it('renders NO banner in auto mode when RIGRUN_ROLLING_MEMORY_DISABLE left alias unbound with no port', async () => {
    await show('auto', { bound: false });
    render(<RollingMemoryDegradedBanner />);
    expect(screen.queryByTestId('rolling-memory-degraded')).toBeNull();
  });

  it('renders NO banner in auto mode when port 8096 is held by another program and chat failed open to the main port', async () => {
    await show('auto', { port: '8096', bound: false, reason: BIND_REASON });
    render(<RollingMemoryDegradedBanner />);
    expect(screen.queryByTestId('rolling-memory-degraded')).toBeNull();
  });

  it('a configured proxy that is down says chat may FAIL, and offers the one control', async () => {
    await show('custom', null);
    render(<RollingMemoryDegradedBanner />);
    const el = screen.getByTestId('rolling-memory-degraded');
    expect(el.getAttribute('data-degradation')).toBe('custom-unreachable');
    expect(el.textContent).not.toMatch(/using the direct backend/i);
    expect(el.textContent).toMatch(/may fail|messages may fail/i);

    const btn = screen.getByTestId('rolling-memory-open-backend-settings');
    fireEvent.click(btn);
    expect(useSidebarStore.getState().settingsOpen).toBe(true);
    expect(useSidebarStore.getState().settingsTab).toBe('backend');
  });

  it('renders nothing when nothing is degraded', () => {
    setRollingMemoryHealth('ok');
    render(<RollingMemoryDegradedBanner />);
    expect(screen.queryByTestId('rolling-memory-degraded')).toBeNull();
  });
});
