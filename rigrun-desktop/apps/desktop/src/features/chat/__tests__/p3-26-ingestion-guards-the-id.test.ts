// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * P3-26 / P3-65 — typing `/code` in the composer bricked a conversation
 * permanently, because the ingestion boundary guarded `content` and not `id`.
 *
 * WHAT ACTUALLY HAPPENS ON THE WIRE, verified in the Go source
 * -------------------------------------------------------------
 * `handleChatAddMessage` short-circuits `POST /api/v1/conversations/{id}/messages`
 * when the text matches `plan.IsCodeModeCommand`, and answers **200 with
 * `CodeModeStatusResponse{State, Active, Summary}`** — a body with no `id` and
 * no `content`, typed by the client as a `Message`.
 *
 * P3-20 added `ingestMessage`, which repairs the missing `content` into a
 * visible error bubble. It returns `{...raw, content, status}`, so the
 * **undefined `id` survived the repair**. Every `.id.startsWith()` in the app
 * then became a landmine — `visible-path.ts:31` is the first one reached, and
 * it runs above the per-row ErrorBoundary, so the whole transcript unmounts.
 * On re-open `conversationStore` throws again and `page.tsx` swallows it, so
 * the conversation silently refuses to open.
 *
 * THE SECOND DEFECT, AND WHY THE GUARD IS NOT A DROP
 * ---------------------------------------------------
 * P3-65: the interception returns BEFORE `svc.AddMessage`, so **the text the
 * user typed is never persisted at all.** A guard that quietly discarded the
 * bad response would leave exactly that: the user's message gone, and the
 * client cheerfully showing a healthy conversation. So the two paths are
 * handled differently and neither is silent:
 *
 *   - the SEND path (`processMessageQueue`) REJECTS. The POST did not create
 *     the message it reported creating, so the send failed; the optimistic
 *     message stays on screen marked `failed` and the store records why.
 *   - the READ path (`ingestMessages` over a stored list) mints a local id,
 *     prefixed so nothing can address it on the server, and renders the same
 *     error bubble P3-20 established.
 *
 * What is NOT fixed here is P3-65 itself — the route's ownership check, scope
 * gate, process-wide controller and cancelled execution context are a Go
 * server design question, and the client cannot answer it. See the report.
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import type { Message } from '@rigrun/chat-engine';
import {
  ingestMessage,
  ingestMessages,
  describeEnvelopeDefect,
  CLIENT_MINTED_ID_PREFIX,
} from '@rigrun/chat-engine';
import { conversationVisiblePath } from '../visible-path';

/** Byte-for-byte the body `handleCodeCommandInChat` writes for `/code`. */
const CODE_MODE_STATUS_BODY = {
  state: 'idle',
  active: false,
  summary: 'Code mode is off',
} as unknown as Message;

describe('P3-26 — the ingestion boundary guards `id`, not only `content`', () => {
  it('the server body this row was about is GONE, and the guard stands on its own', () => {
    // THE PIN FIRED, AND THIS IS IT BEING HONOURED RATHER THAN SILENCED.
    //
    // It used to assert the intercept was PRESENT — `plan.IsCodeModeCommand`
    // and `handleCodeCommandInChat` in the messages route — because that is
    // what made the route answer a `CodeModeStatusResponse` where the client's
    // contract says a `Message`: three fields, no id, no content, which is the
    // envelope `ingestMessage` had to be taught to survive.
    //
    // Its own comment said: "If the route ever starts returning a real Message
    // — which is what P3-65 asks for — this fails and the guard can be
    // re-argued rather than left standing on a stale premise." Wave 47 removed
    // the intercept, and the reason was sharper than P3-65 stated: it was a
    // SCOPE BYPASS. `POST /v1/code/mode` is gated by RequireScopeOrAdmin
    // ("tools"); `POST /v1/conversations/{id}/messages` carries no middleware
    // at all, so the intercept was the unguarded door into the executor.
    //
    // SO THE PIN IS INVERTED, NOT DELETED. It now fails if the intercept ever
    // comes back — which is the property actually worth holding, and a
    // stronger one than it held before.
    const go = fs.readFileSync(
      path.join(
        __dirname, '..', '..', '..', '..', '..', '..', '..',
        'go-server', 'internal', 'server', 'chat_message_handlers.go',
      ),
      'utf8',
    );
    expect(
      go,
      'the /code intercept is back on the messages route, which has no scope ' +
        'gate — that is the bypass P3-65 closed, not a feature',
    ).not.toContain('plan.IsCodeModeCommand');
    expect(go).not.toContain('handleCodeCommandInChat');
  });

  it('guards the id anyway, because the envelope is not the only bad shape', () => {
    // Re-argued, as the old comment required. The specific producer is gone,
    // so this guard no longer rests on it: ANY message reaching ingestion
    // without a usable id unmounts the transcript via visible-path.ts, and the
    // boundary is the one place that is cheap to enforce for every producer —
    // including ones nobody has written yet. The cases below are the shapes,
    // not one endpoint's response.
    expect(describeEnvelopeDefect({} as unknown as Message)).toBe('a message with no id');
  });

  it('names the missing id as a defect', () => {
    expect(describeEnvelopeDefect(CODE_MODE_STATUS_BODY)).toBe('a message with no id');
    expect(describeEnvelopeDefect({ id: '' } as unknown as Message)).toBe('a message with no id');
    expect(describeEnvelopeDefect({ id: 42 } as unknown as Message)).toBe(
      'a message whose id is a number',
    );
    // and says nothing about a healthy one
    expect(describeEnvelopeDefect({ id: 'msg_1' } as unknown as Message)).toBeNull();
  });

  it('ingestMessage never emits a message without a usable id', () => {
    const out = ingestMessage(CODE_MODE_STATUS_BODY);

    expect(typeof out.id).toBe('string');
    expect(out.id.startsWith(CLIENT_MINTED_ID_PREFIX)).toBe(true);
    expect(out.status).toBe('failed');
    expect(out.content.type).toBe('error');
  });

  it('minted ids are unique, so two bad rows do not collide in the store', () => {
    const [a, b] = ingestMessages([CODE_MODE_STATUS_BODY, CODE_MODE_STATUS_BODY]);
    expect(a.id).not.toBe(b.id);
  });

  it('a healthy message is still returned BY REFERENCE, unchanged', () => {
    // The P3-20 property: the common path costs one lookup and cannot perturb
    // the object. Minting an id for everything would have broken this.
    const healthy = {
      id: 'msg_real',
      conversation_id: 'c1',
      role: 'assistant',
      content: { type: 'text', text: 'hello' },
      created_at: '2026-09-01T00:00:00Z',
    } as unknown as Message;
    expect(ingestMessage(healthy)).toBe(healthy);
  });

  // -------------------------------------------------------------------------
  // The actual crash, at the actual line.
  // -------------------------------------------------------------------------
  it('the transcript renders instead of unmounting — visible-path survives it', () => {
    const user = {
      id: 'msg_user',
      conversation_id: 'c1',
      role: 'user',
      content: { type: 'text', text: '/code' },
      created_at: '2026-09-01T00:00:00Z',
    } as unknown as Message;

    const ingested = ingestMessage(CODE_MODE_STATUS_BODY);

    // `visible-path.ts` calls `m.id.startsWith(...)` unconditionally; with the
    // raw body in the array this threw a TypeError above the per-row
    // ErrorBoundary and took the whole transcript with it.
    expect(() => conversationVisiblePath([user, ingested], null)).not.toThrow();
    expect(() => conversationVisiblePath([user, ingested], 'msg_user')).not.toThrow();
  });

  it('the error bubble stays on the visible path once a tree path resolves', () => {
    // Regression guard on the fix itself: a message the walk cannot reach must
    // not vanish. Dropping it would turn a loud failure back into a silent one,
    // which is the defect this row is about.
    const root = {
      id: 'root', conversation_id: 'c1', role: 'system',
      content: { type: 'text', text: '' }, created_at: '2026-09-01T00:00:00Z',
      active_child_id: 'msg_user',
    } as unknown as Message;
    const user = {
      id: 'msg_user', conversation_id: 'c1', role: 'user',
      content: { type: 'text', text: '/code' }, created_at: '2026-09-01T00:00:01Z',
    } as unknown as Message;
    const bad = ingestMessage(CODE_MODE_STATUS_BODY);

    const visible = conversationVisiblePath([root, user, bad], 'root');

    expect(visible.map((m) => m.id)).toContain(bad.id);
  });
});
