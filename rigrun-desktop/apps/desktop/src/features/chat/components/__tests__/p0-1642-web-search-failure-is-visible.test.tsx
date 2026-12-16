// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-1642 — a failed web search says so ON THE TURN.
//
// THE MEASUREMENT. Packaged app, egress blocked. Web search on, "latest JWST
// news" typed. The server logged
//
//     STREAM_WEB_SEARCH_ERROR | ... proxyconnect tcp: dial tcp 127.0.0.1:1 ... refused
//
// the composer badge stayed lit for the whole turn, and the answer came back
// confident and uncited out of training data. Nothing on screen said the search
// had not happened, because nothing on the wire said it either.
//
// THESE TESTS ASSERT ON WHAT IS ON SCREEN, never on a field being set. That is
// the P0-215 rule and it is the rule this row breaks: the server knew, and the
// knowledge died before anything a person can read. The Go half is proven
// separately, on the SSE body, in
// go-server/internal/server/p0_1642_web_search_failure_is_announced_test.go;
// the wiring gate proves the two halves are joined.
//
// SAFETY: `fetch` is a recorder that RECORDS and THROWS, so nothing here can
// reach the owner's backend and no assertion can rest on an invented response.
// ---------------------------------------------------------------------------

import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

const sendMessageMock = vi.fn(async () => {});
const regenerateMock = vi.fn(async () => {});

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn().mockResolvedValue({ paranoid_mode: false }),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('no request may leave this test');
    }),
  };
});
vi.mock('@/hooks/SendMessageContext', () => ({
  useSendMessageContext: () => ({
    sendMessage: sendMessageMock,
    regenerateResponse: regenerateMock,
    isSpeculative: false,
    cancel: () => {},
    streamingModel: null,
    lastWebSearchStatus: null,
  }),
}));

import {
  describeWebSearch,
  webSearchPillIsRetracted,
} from '../../web-search-provenance';
import { MessageBubble } from '../message-bubble';
import { useConversationStore } from '@/stores/conversationStore';

let escaped: string[] = [];

beforeEach(() => {
  escaped = [];
  sendMessageMock.mockClear();
  regenerateMock.mockClear();
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      escaped.push(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
      );
      throw new Error(`no request may leave this test (attempted ${String(input)})`);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  expect(escaped).toEqual([]);
});

/** Walk up from this file to the repository root (the directory holding go-server). */
function repoRoot(): string {
  let dir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  for (let i = 0; i < 12; i++) {
    if (fs.existsSync(path.join(dir, 'go-server', 'internal', 'server', 'websearch_status.go'))) {
      return dir;
    }
    dir = path.dirname(dir);
  }
  throw new Error('could not locate the repository root from the test file');
}

/** The exact transport error the row was measured with. */
const MEASURED_DETAIL =
  'Get "https://search.example/?q=jwst": proxyconnect tcp: dial tcp 127.0.0.1:1: ' +
  'connectex: No connection could be made because the target machine actively refused it.';

function assistantMessage(over: Record<string, unknown>) {
  return {
    id: 'msg_a',
    conversation_id: 'conv_1',
    parent_id: 'msg_q',
    active_child_id: null,
    role: 'assistant',
    content: {
      type: 'text',
      text: 'The James Webb Space Telescope recently observed several distant galaxies.',
    },
    created_at: '2026-09-20T10:02:00Z',
    status: 'delivered',
    metadata: null,
    ...over,
  };
}

function renderBubble(message: Record<string, unknown>) {
  useConversationStore.setState({
    activeConversationId: 'conv_1',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    messages: [message] as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return render(<MessageBubble message={message as any} conversationId="conv_1" />);
}

/** The provenance notice, or null. */
function provenanceNotice(): HTMLElement | null {
  return document.querySelector('[data-testid="web-search-provenance"]');
}

// ===========================================================================
// THE ROW. An uncited answer must not read as a sourced one.
// ===========================================================================

describe('P0-1642 — the turn says the search did not happen', () => {
  it('renders a notice on the answer when the search failed', () => {
    renderBubble(
      assistantMessage({
        metadata: {
          web_search_status: {
            status: 'error',
            reason: 'search_failed',
            detail: MEASURED_DETAIL,
            searched: false,
            results_injected: false,
          },
        },
      }),
    );

    const el = provenanceNotice();
    expect(el, 'no notice on a turn whose web search failed').not.toBeNull();
    expect(el!.getAttribute('data-status')).toBe('error');
    // The sentence has to say the thing a reader needs: the text above is not
    // sourced. "Web search failed" alone leaves them still believing the
    // answer was researched.
    expect(el!.textContent).toContain('not sourced');
    // The transport error is reproduced so a user behind a proxy can act.
    expect(el!.textContent).toContain('proxyconnect');
  });

  it('offers a retry on a failure, because retrying is a real remedy', () => {
    renderBubble(
      assistantMessage({
        metadata: {
          web_search_status: {
            status: 'error',
            reason: 'search_failed',
            detail: MEASURED_DETAIL,
            searched: false,
            results_injected: false,
          },
        },
      }),
    );
    expect(
      screen.getByRole('button', { name: /try again/i }),
      'a failed search with no offer is a dead end',
    ).toBeTruthy();
  });

  it('offers NOTHING on a policy block, because retrying is refused identically', () => {
    renderBubble(
      assistantMessage({
        metadata: {
          web_search_status: {
            status: 'blocked',
            reason: 'policy',
            detail:
              'web search refused: CUI content may not be sent to an external search engine (NIST AC-4)',
            searched: false,
            results_injected: false,
          },
        },
      }),
    );
    const el = provenanceNotice();
    expect(el).not.toBeNull();
    expect(el!.getAttribute('data-status')).toBe('blocked');
    expect(
      el!.querySelector('button'),
      'a control that cannot work is the P0-1646 defect wearing this row\'s clothes',
    ).toBeNull();
  });

  it('says so when the search ran and found nothing', () => {
    renderBubble(
      assistantMessage({
        metadata: {
          web_search_status: {
            status: 'empty',
            reason: 'no_results',
            searched: true,
            results_injected: false,
          },
        },
      }),
    );
    const el = provenanceNotice();
    expect(el, 'a search that returned nothing was the branch with no log line at all').not.toBeNull();
    expect(el!.getAttribute('data-status')).toBe('empty');
    expect(el!.textContent).toContain('not sourced');
  });

  // The control. A notice on every turn is a notice nobody reads, and this
  // repository has filed that failure twice under "a gate that is usually red".
  it('is SILENT on a successful search', () => {
    renderBubble(
      assistantMessage({
        metadata: {
          web_search_status: {
            status: 'ok',
            reason: 'results_injected',
            searched: true,
            results_injected: true,
          },
        },
      }),
    );
    expect(provenanceNotice()).toBeNull();
  });

  it('is SILENT on a turn that never asked for a search', () => {
    renderBubble(assistantMessage({ metadata: null }));
    expect(provenanceNotice()).toBeNull();
  });

  it('is SILENT rather than printing a raw token it has no sentence for', () => {
    renderBubble(
      assistantMessage({
        metadata: {
          web_search_status: {
            status: 'quantum_tunnelled',
            reason: 'who_knows',
            searched: false,
            results_injected: false,
          },
        },
      }),
    );
    expect(
      provenanceNotice(),
      'an unknown status must not put an identifier in front of a user',
    ).toBeNull();
  });

  // The notice is on the MESSAGE, so it is still there on reload. That is the
  // half a toast cannot do, and the harm -- an unsourced answer reading as
  // sourced -- happens again every time the conversation is reopened.
  it('survives a remount, because the record is on the message', () => {
    const msg = assistantMessage({
      metadata: {
        web_search_status: {
          status: 'error',
          reason: 'search_failed',
          detail: MEASURED_DETAIL,
          searched: false,
          results_injected: false,
        },
      },
    });
    renderBubble(msg);
    expect(provenanceNotice()).not.toBeNull();
    cleanup();
    renderBubble(msg);
    expect(provenanceNotice()).not.toBeNull();
  });
});

// ===========================================================================
// THE ONE HOP NOTHING ELSE PROVES.
//
// scripts/wiring-gate.mjs holds the event NAME together across the two halves
// (RULE 1/2) and proves the case arm is reachable from a router (RULE 9) --
// measured, not assumed: with the Go emit written through a constant instead
// of a literal the gate reported `undefined(undefined)` and fired RULE 2 on
// this very event.
//
// But the gate says so itself, in its own NOT-CHECKED block: "It knows nothing
// about PAYLOADS... none of the three says anything about whether the payload
// the handler reads is the payload the server sends." P3-165 is that defect
// having already shipped once.
//
// So the field NAME is pinned here, at both ends, in one assertion. The Go
// side writes `web_search_status` into the SSE payload; useSendMessage writes
// it onto message metadata under that key; describeWebSearch reads that key.
// A rename on any one of the three is a silent no-op today and a failure here.
// ===========================================================================

describe('P0-1642 — the field the writer writes is the field the reader reads', () => {
  const metadataKey = 'web_search_status';

  it('useSendMessage writes the key describeWebSearch reads', () => {
    const src = fs.readFileSync(
      path.join(repoRoot(), 'rigrun-desktop/apps/desktop/src/hooks/useSendMessage.ts'),
      'utf8',
    );
    expect(src, 'nothing writes the provenance onto the message').toContain(
      `${metadataKey}: status`,
    );
    expect(src, 'the writer is not wired to the SSE callback').toContain('onWebSearchStatus:');

    const reader = fs.readFileSync(
      path.join(repoRoot(), 'rigrun-desktop/apps/desktop/src/features/chat/web-search-provenance.ts'),
      'utf8',
    );
    expect(reader).toContain(`.${metadataKey}`);
  });

  it('useStreamingChat routes the event to that callback', () => {
    const src = fs.readFileSync(
      path.join(repoRoot(), 'rigrun-desktop/apps/desktop/src/features/chat/useStreamingChat.ts'),
      'utf8',
    );
    expect(src).toContain('case SSE_EVENT.WEB_SEARCH_STATUS:');
    expect(src).toContain('onWebSearchStatusRef.current?.(');
  });

  it('the client constant is the string the Go emit uses', () => {
    const constants = fs.readFileSync(
      path.join(repoRoot(), 'rigrun-desktop/packages/network/src/sse-constants.ts'),
      'utf8',
    );
    const m = constants.match(/WEB_SEARCH_STATUS:\s*'([a-z_]+)'/);
    expect(m, 'SSE_EVENT.WEB_SEARCH_STATUS is gone or reshaped').not.toBeNull();
    const eventName = m![1];

    const go = fs.readFileSync(
      path.join(repoRoot(), 'go-server/internal/server/server.go'),
      'utf8',
    );
    expect(
      go,
      'the Go emit no longer spells the event name as a literal the wiring gate can read',
    ).toContain(`sw.WriteEventBuffered("${eventName}"`);
  });

  it('every payload field the Go struct publishes has a reader-side name', () => {
    const go = fs.readFileSync(
      path.join(repoRoot(), 'go-server/internal/server/websearch_status.go'),
      'utf8',
    );
    // The map literal in payload() is the wire contract.
    const body = go.slice(go.indexOf('func (w webSearchTurnStatus) payload()'));
    const wireFields = [...body.matchAll(/"([a-z_]+)":/g)].map((x) => x[1]);
    expect(wireFields.length, 'no payload fields parsed out of the Go source').toBeGreaterThan(0);

    const declared = fs.readFileSync(
      path.join(repoRoot(), 'rigrun-desktop/packages/network/src/sse-constants.ts'),
      'utf8',
    );
    const iface = declared.slice(declared.indexOf('interface WebSearchStatusEvent'));
    for (const field of wireFields) {
      expect(iface, `the client type has no field for wire field "${field}"`).toContain(field);
    }
  });
});

// ===========================================================================
// The badge retracts itself.
// ===========================================================================

describe('P0-1642 — the composer pill stops claiming what it no longer knows', () => {
  it('does not retract before any search has been attempted', () => {
    expect(
      webSearchPillIsRetracted(null),
      'an unmeasured capability is not a failed one',
    ).toBe(false);
  });

  it('does not retract on a successful search', () => {
    expect(
      webSearchPillIsRetracted({
        status: 'ok',
        reason: 'results_injected',
        searched: true,
        results_injected: true,
      }),
    ).toBe(false);
  });

  it('retracts after a failure', () => {
    expect(
      webSearchPillIsRetracted({
        status: 'error',
        reason: 'search_failed',
        detail: MEASURED_DETAIL,
        searched: false,
        results_injected: false,
      }),
    ).toBe(true);
  });

  it('retracts after a search that reached the network and found nothing', () => {
    expect(
      webSearchPillIsRetracted({
        status: 'empty',
        reason: 'no_results',
        searched: true,
        results_injected: false,
      }),
    ).toBe(true);
  });

  // A policy block already has its own pill (P3-134) that says WHY. Retracting
  // on top of it would replace a specific sentence with a vaguer one.
  it('does NOT retract on a policy block, which has its own pill', () => {
    expect(
      webSearchPillIsRetracted({
        status: 'blocked',
        reason: 'policy',
        searched: false,
        results_injected: false,
      }),
    ).toBe(false);
  });

  it('renders the retracted pill instead of the lit one', async () => {
    // The pill lives in rich-input-container, which needs the whole composer
    // to mount. The contract that matters is that the two pills are mutually
    // exclusive and that the retracted one carries a reason, and that is
    // readable from the source without standing up an editor.
    const src = fs.readFileSync(
      path.join(
        repoRoot(),
        'rigrun-desktop/apps/desktop/src/features/chat/components/rich-input-container.tsx',
      ),
      'utf8',
    );
    expect(src).toContain('webSearchEnabled && !webSearchBlockedNote && webSearchRetracted');
    expect(src).toContain('webSearchEnabled && !webSearchBlockedNote && !webSearchRetracted');
    expect(src).toContain('data-testid="web-search-retracted-pill"');
    expect(src).toContain("t('webSearch.retractedBadgeTitle')");
  });
});

// ===========================================================================
// The client vocabulary is the server vocabulary.
//
// Same shape as P0-215's cross-module assertion: this fails when either side
// grows a status the other does not know, rather than discovering it in front
// of a user as a missing sentence.
// ===========================================================================

describe('P0-1642 — both ends agree on the status vocabulary', () => {
  it('matches websearch_status.go status-for-status', () => {
    const go = fs.readFileSync(
      path.join(repoRoot(), 'go-server', 'internal', 'server', 'websearch_status.go'),
      'utf8',
    );
    const goStatuses = [...go.matchAll(/webSearchStatus\w+\s*=\s*"([a-z_]+)"/g)]
      .map((m) => m[1])
      .sort();
    expect(goStatuses.length, 'no statuses parsed out of the Go source').toBeGreaterThan(0);

    // Every status Go can send must be one this build renders -- describeWebSearch
    // returns null for anything else, which is silence in front of a user.
    const rendered = ['ok', 'empty', 'skipped', 'blocked', 'error'].sort();
    expect(goStatuses).toEqual(rendered);

    for (const status of goStatuses) {
      const out = describeWebSearch({
        web_search_status: { status, reason: 'x', searched: false, results_injected: false },
      });
      if (status === 'ok') {
        expect(out, 'ok must produce no notice').toBeNull();
      } else {
        expect(out, `the renderer has no sentence for Go status "${status}"`).not.toBeNull();
      }
    }
  });

  it('every non-ok status has both a title and a detail string in en and ar', () => {
    const root = repoRoot();
    const read = (locale: string) =>
      JSON.parse(
        fs.readFileSync(
          path.join(root, 'rigrun-desktop/apps/desktop/src/locales', locale, 'chat.json'),
          'utf8',
        ),
      ) as Record<string, string>;
    const en = read('en');
    const ar = read('ar');

    for (const status of ['error', 'empty', 'blocked', 'skipped']) {
      for (const part of ['title', 'detail']) {
        const key = `webSearch.provenance.${status}.${part}`;
        expect(en[key], `missing en key ${key}`).toBeTruthy();
        expect(ar[key], `missing ar key ${key}`).toBeTruthy();
      }
    }
    for (const key of [
      'webSearch.provenance.action.regenerate',
      'webSearch.provenance.detailLabel',
      'webSearch.retractedBadge',
      'webSearch.retractedBadgeAria',
      'webSearch.retractedBadgeTitle',
    ]) {
      expect(en[key], `missing en key ${key}`).toBeTruthy();
      expect(ar[key], `missing ar key ${key}`).toBeTruthy();
    }
  });
});
