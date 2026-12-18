// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from 'vitest';
import {
  formatConversationAsMarkdown,
  exportVisiblePath,
  type ExportableConversation,
} from '../export-utils';

// FINISH.md P3-145: "The sidebar export flattens branches into a conversation
// that never happened."
//
// On screen: one user turn with a `3 / 3` branch navigator -- three
// alternatives, one shown. In the exported Markdown: three consecutive user
// turns presented as a sequence, with no branch structure and no marker. 33E's
// judgement was that this is worse than dropping them, because it FABRICATES A
// TRANSCRIPT -- a reader cannot distinguish an edit history from someone who
// asked the same question three times.
//
// The JSON export never had this problem (buildExportTree nests children and
// the envelope carries active_path), so which button the user pressed decided
// whether their record was accurate.

/**
 * A conversation whose second turn was edited twice. The tree is:
 *
 *   root(system) -> user_a ---> asst_a      <- the branch on screen
 *                    \-> user_b -> asst_b
 *                     \-> user_c -> asst_c
 *
 * Both signals are set the way the real store sets them after 37E removed
 * editMessageAsBranch's truncation: active_child_id points down the displayed
 * branch, and active_path is the server's record of the same thing.
 */
function branchedConversation(): ExportableConversation {
  const t = '2026-03-01T10:00:00Z';
  return {
    id: 'conv_1',
    title: 'Pier Sixteen Loading Plan',
    model: 'local',
    classification: 'unclassified',
    created_at: t,
    updated_at: t,
    root_id: 'msg_root',
    active_path: ['msg_root', 'msg_user_a', 'msg_asst_a'],
    messages: [
      { id: 'msg_root', parent_id: null, active_child_id: 'msg_user_a', role: 'system', content: '', created_at: t },
      { id: 'msg_user_a', parent_id: 'msg_root', active_child_id: 'msg_asst_a', role: 'user', content: 'What time is the window?', created_at: t },
      { id: 'msg_asst_a', parent_id: 'msg_user_a', active_child_id: null, role: 'assistant', content: 'The window opens at 0400.', created_at: t },
      { id: 'msg_user_b', parent_id: 'msg_root', role: 'user', content: 'When does loading start?', created_at: t },
      { id: 'msg_asst_b', parent_id: 'msg_user_b', role: 'assistant', content: 'Loading starts at 0500.', created_at: t },
      { id: 'msg_user_c', parent_id: 'msg_root', role: 'user', content: 'Give me the loading window.', created_at: t },
      { id: 'msg_asst_c', parent_id: 'msg_user_c', role: 'assistant', content: 'Window is 0400 to 0900.', created_at: t },
    ],
  };
}

describe('P3-145: a transcript export represents the conversation that happened', () => {
  it('renders only the branch the user is looking at', () => {
    const md = formatConversationAsMarkdown(branchedConversation());

    expect(md).toContain('What time is the window?');
    expect(md).toContain('The window opens at 0400.');

    // The alternatives are the fabrication. Their presence as ordinary turns is
    // precisely the defect.
    for (const abandoned of [
      'When does loading start?',
      'Loading starts at 0500.',
      'Give me the loading window.',
      'Window is 0400 to 0900.',
    ]) {
      expect(
        md,
        `The Markdown export contains ${JSON.stringify(abandoned)}, which is on a branch the user is NOT looking at. ` +
          `Rendered as another consecutive turn it reads as something the user actually said next. P3-145: that is a ` +
          `transcript of a conversation that never happened.`,
      ).not.toContain(abandoned);
    }
  });

  it('names the turns it left out instead of going quiet', () => {
    const md = formatConversationAsMarkdown(branchedConversation());
    expect(
      md.toLowerCase(),
      'An export that cannot carry the branch structure has to say so and point at the format that can (P3-122 rule).',
    ).toContain('other branches');
    expect(md).toContain('JSON');
  });

  // 37E removed editMessageAsBranch's `messages.slice(0, idx)` truncation, so
  // the store now really does hold both halves of an edit. Before that, this
  // formatter was ACCIDENTALLY correct -- there was never a second branch to
  // flatten. The resolution therefore has to work from active_child_id, which
  // is what the store carries and what the chat view walks; active_path is the
  // server's answer to the same question and is the fallback, not the primary.
  it('resolves the branch from active_child_id, the signal the chat view uses', () => {
    const conv = branchedConversation();
    // Drop the server's answer entirely: only the store pointers remain.
    conv.active_path = undefined;

    const visible = exportVisiblePath(conv);
    expect(visible.resolved).toBe(true);
    expect(visible.messages.map((m) => m.id)).toEqual(['msg_root', 'msg_user_a', 'msg_asst_a']);
    expect(visible.omitted).toBe(4);

    const md = formatConversationAsMarkdown(conv);
    expect(md).toContain('The window opens at 0400.');
    expect(md).not.toContain('Loading starts at 0500.');
  });

  // The two signals must not be able to disagree about which branch is shown.
  it('agrees with the chat view when both signals are present', () => {
    const conv = branchedConversation();
    const withBoth = exportVisiblePath(conv).messages.map((m) => m.id);

    const pointersOnly = { ...conv, active_path: undefined };
    const serverOnly = {
      ...conv,
      messages: conv.messages.map((m) => ({ ...m, active_child_id: undefined })),
    };

    expect(exportVisiblePath(pointersOnly).messages.map((m) => m.id)).toEqual(withBoth);
    expect(exportVisiblePath(serverOnly).messages.map((m) => m.id)).toEqual(withBoth);
  });

  it('leaves an unbranched conversation exactly as it was', () => {
    const conv = branchedConversation();
    conv.messages = conv.messages.slice(0, 3);
    const md = formatConversationAsMarkdown(conv);

    expect(md).toContain('What time is the window?');
    expect(md).toContain('The window opens at 0400.');
    // Nothing was dropped, so there is nothing to announce.
    expect(md.toLowerCase()).not.toContain('other branches');
  });

  it('does not silently pick a branch when the active path is unknown', () => {
    const conv = branchedConversation();
    conv.active_path = [];
    // Neither signal available: no server path and no store pointers.
    conv.messages = conv.messages.map((m) => ({ ...m, active_child_id: undefined }));

    const visible = exportVisiblePath(conv);
    expect(visible.resolved).toBe(false);
    expect(
      visible.messages,
      'An unresolvable path must return the list the caller already had, never a different branch.',
    ).toBe(conv.messages);

    // ...and the document must warn rather than present the flat array as clean.
    const md = formatConversationAsMarkdown(conv);
    expect(md.toLowerCase()).toContain('could not be determined');
  });
});
