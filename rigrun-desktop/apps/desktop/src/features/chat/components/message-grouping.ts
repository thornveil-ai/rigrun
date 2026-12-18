// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// message-grouping
//
// Groups consecutive messages from the same role. The first message in each
// group shows the full avatar and spacing; subsequent messages in the group
// hide the avatar and use tighter spacing (4px vs 16px).
// ---------------------------------------------------------------------------

import type { Message, MessageRole } from '@rigrun/chat-engine';

export interface MessageGroupItem {
  message: Message;
  /** True if this is the first message in its visual group. */
  isFirstInGroup: boolean;
  /** True if this is the last message in its visual group. */
  isLastInGroup: boolean;
  /** Index of the group this message belongs to (0-based). */
  groupIndex: number;
}

export interface MessageGroup {
  role: MessageRole;
  messages: Message[];
  /** Index of the first message in this group within the flat list. */
  startIndex: number;
}

/**
 * Group consecutive messages by role. System/error messages always form
 * their own group (never merged with adjacent messages).
 */
export function groupMessages(messages: Message[]): MessageGroup[] {
  const groups: MessageGroup[] = [];
  let currentGroup: MessageGroup | null = null;

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const role = msg.role;

    // System messages always break into their own group
    const isSystem = role === 'system' || role === 'tool';
    const isError = msg.content.type === 'error';

    if (
      currentGroup &&
      currentGroup.role === role &&
      !isSystem &&
      !isError
    ) {
      currentGroup.messages.push(msg);
    } else {
      currentGroup = {
        role,
        messages: [msg],
        startIndex: i,
      };
      groups.push(currentGroup);
    }
  }

  return groups;
}

/**
 * Flatten message groups into annotated items suitable for rendering.
 * Each item knows whether it is first/last in its group so the renderer
 * can adjust avatar visibility and spacing.
 */
export function flattenGroups(groups: MessageGroup[]): MessageGroupItem[] {
  const items: MessageGroupItem[] = [];

  for (let gi = 0; gi < groups.length; gi++) {
    const group = groups[gi];
    for (let mi = 0; mi < group.messages.length; mi++) {
      items.push({
        message: group.messages[mi],
        isFirstInGroup: mi === 0,
        isLastInGroup: mi === group.messages.length - 1,
        groupIndex: gi,
      });
    }
  }

  return items;
}
