// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  getRollingMemoryHealth,
  getRollingMemoryMode,
  getRollingAliasHealth,
  ROLLING_MEMORY_HEALTH_EVENT,
  type RollingAliasHealth,
} from '@/lib/api';
import { useTranslation } from '@/lib/use-translation';
import { useSidebarStore } from '@/stores/sidebarStore';

// ---------------------------------------------------------------------------
// RollingMemoryDegradedBanner — FINISH.md P0-558 / P0-559.
//
// WHAT THIS BANNER USED TO SAY, AND WHY ALL THREE CLAUSES WERE WRONG
// ------------------------------------------------------------------
// One hardcoded sentence, for every degraded state:
//
//   "Memory layer offline — chat is using the direct backend.
//    Conversation context is limited to this turn."
//
// The owner read it during real use and asked why a feature that should be on
// was off. IT WAS ON. `memory_status` on /health — the semantic memory layer,
// embeddings, POST /v1/memory/search, context injection — was `ok` throughout.
//
//   1. IT NAMES THE WRONG SUBSYSTEM. What was offline is the rolling-memory
//      ALIAS LISTENER on port 8096, which is a compatibility shim. The Go
//      source's own first line about it is "compatibility alias, NOT a memory
//      layer". Two unrelated subsystems, and the banner named the one that was
//      working.
//
//   2. ITS SECOND SENTENCE ANNOUNCED A DEGRADATION THAT DOES NOT OCCUR — in
//      `auto` mode, which is the default and the mode the owner was in.
//      `Server.Start()` calls `buildHandler()` ONCE and hands that ONE value
//      to both listeners: `s.server.Handler` / `gate.Promote(handler)` and
//      `startRollingMemoryAlias(host, handler)` ->
//      `rollingMemoryServer.Handler = handler`. The alias adds no behaviour of
//      its own, and whether chat gets semantic memory is decided by whether
//      cmd/serve constructed the EmbeddingService + VectorStore — which
//      applies EQUALLY on both ports. So routing to the main port loses
//      NOTHING, and "context is limited to this turn" was a false alarm about
//      a real fallback.
//
//      THAT CLAIM IS A CROSS-MODULE ASSUMPTION AND IT IS GATED, not assumed:
//      __tests__/p0-558-the-alias-adds-no-behaviour.test.ts reads
//      go-server/internal/server/server.go and fails the day the alias stops
//      sharing the main handler (P3-361's pattern). If that test goes red, the
//      copy below is the thing to fix, not the test.
//
//   3. IT DISCARDED THE MEASUREMENT THAT WOULD HAVE MADE IT TRUE. The server
//      puts a complete human-readable `reason` on /health naming the port and
//      the conflict ("listen tcp 127.0.0.1:8096: bind: Only one usage of each
//      socket address ... is normally permitted"), `parseRollingAlias` in
//      electron/main/ipc/backend.ts already carries it across the IPC, and
//      `setRollingAliasHealth` already caches it in lib/api.ts. Nothing
//      rendered it. That is [[P3-494]] with the sharpest twist this ledger has
//      recorded: the discarded measurement was THE PART THAT WOULD HAVE MADE
//      THE MESSAGE TRUE.
//
// WHAT IS DELIBERATELY UNCHANGED
// ------------------------------
// The probe is NOT widened and the banner is NOT suppressed. When the server
// positively disowns the alias, refusing to probe it is correct and the
// reasoning stays exactly where it is (`getChatCompletionsBase`, P3-307):
// something else is on that port, and a GREEN probe would route the
// conversation into a stranger's backend with a different data directory.
//
// THREE STATES, BECAUSE THERE ARE THREE, AND ONE OF THEM IS ACTUALLY BAD
// ---------------------------------------------------------------------
// The old sentence treated `auto` and `custom` as one case. They are opposite:
//
//   alias-contended    auto mode; the server SAID `bound: false` and why.
//                      Chat is on the main port. Nothing is lost. Informational.
//   alias-unreachable  auto mode; the alias did not answer and the server made
//                      no claim. Same substance, without a port or a reason to
//                      quote.
//   custom-unreachable THE REAL ONE. The operator pointed RigRun at a proxy of
//                      their own and it is down — and `getChatCompletionsBase`
//                      does NOT fail open in custom mode ("we trust the
//                      explicit URL"), so chat will FAIL rather than fall back.
//                      The old banner told this user that chat was "using the
//                      direct backend", which is reassuring and false.
//
// Only the third is a warning. Pointing RigRun at a server you run is
// configuration, not homework, so it is the one state that offers a control —
// Settings -> Backend, an in-app destination.
// ---------------------------------------------------------------------------

/** What is actually degraded, and what this app may say about it. */
export type RollingMemoryDegradation = { kind: 'custom-unreachable' };

/**
 * Decide what to say, from what was measured. Exported so it can be driven
 * directly rather than only by rendering the composer.
 *
 * REDRIVE_5: In `auto` mode, both ports serve the identical Go `buildHandler()`
 * chain and `getChatCompletionsBase()` automatically fails open to the main
 * port with zero loss to conversations, semantic memory, or search (including
 * when `RIGRUN_ROLLING_MEMORY_DISABLE` skips the alias listener and `/health`
 * reports `bound: false` with no port). A user cannot act on an auto-mode
 * fallback notice, so only `custom` mode — where the user configured an
 * external server and `getChatCompletionsBase()` does NOT fail open — renders
 * a banner.
 */
export function describeRollingMemoryDegradation(input: {
  health: ReturnType<typeof getRollingMemoryHealth>;
  mode: ReturnType<typeof getRollingMemoryMode>;
  alias: RollingAliasHealth | null;
}): RollingMemoryDegradation | null {
  if (input.health !== 'unreachable') return null;
  if (input.mode !== 'custom') return null;
  return { kind: 'custom-unreachable' };
}

export function RollingMemoryDegradedBanner() {
  const { t } = useTranslation('chat');
  const read = useCallback(
    () =>
      describeRollingMemoryDegradation({
        health: getRollingMemoryHealth(),
        mode: getRollingMemoryMode(),
        alias: getRollingAliasHealth(),
      }),
    [],
  );
  const [state, setState] = useState<RollingMemoryDegradation | null>(read);

  useEffect(() => {
    const handler = () => setState(read());
    window.addEventListener(ROLLING_MEMORY_HEALTH_EVENT, handler);
    return () => window.removeEventListener(ROLLING_MEMORY_HEALTH_EVENT, handler);
  }, [read]);

  if (!state) return null;

  const accent = '#f59e0b';

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="rolling-memory-degraded"
      data-degradation={state.kind}
      className="mx-3 my-1 flex items-start gap-2 rounded-md px-3 py-1.5 text-xs"
      style={{
        backgroundColor: 'color-mix(in oklab, #f59e0b 12%, transparent)',
        border: '1px solid color-mix(in oklab, #f59e0b 45%, transparent)',
        color: 'var(--c-text-primary)',
      }}
    >
      <svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke={accent}
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        style={{ flexShrink: 0, marginTop: '1px' }}
      >
        <path d="M12 9v4M12 17h.01" />
        <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" />
      </svg>
      <span className="flex flex-col gap-0.5">
        <span>{t('rollingMemory.customUnreachable')}</span>
        <button
          type="button"
          data-testid="rolling-memory-open-backend-settings"
          onClick={() => useSidebarStore.getState().openSettings('backend')}
          className="self-start rounded px-2 py-0.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2"
          style={{
            backgroundColor: 'color-mix(in srgb, var(--c-accent) 20%, transparent)',
            color: 'var(--c-accent)',
          }}
        >
          {t('rollingMemory.openBackendSettings')}
        </button>
      </span>
    </div>
  );
}
