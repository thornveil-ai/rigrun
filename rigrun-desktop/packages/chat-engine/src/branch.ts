// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Message } from './types';

// ---------------------------------------------------------------------------
// Branch-tree utilities for the conversation message tree.
//
// Messages form a tree via `parent_id`. Each message optionally has an
// `active_child_id` that records which branch is currently "selected".
// ---------------------------------------------------------------------------

/**
 * Build a lookup from parent-id to its child messages.
 *
 * The root messages (those with `parent_id === null`) are keyed under the
 * empty string `""`.
 */
export function buildMessageTree(
  messages: Message[],
): Map<string, Message[]> {
  const tree = new Map<string, Message[]>();

  for (const msg of messages) {
    const parentKey = msg.parent_id ?? '';
    const siblings = tree.get(parentKey);
    if (siblings) {
      siblings.push(msg);
    } else {
      tree.set(parentKey, [msg]);
    }
  }

  return tree;
}

/**
 * Walk the tree from `rootId` following each message's `active_child_id`
 * to produce the currently-active linear path of messages.
 */
export function getActivePath(
  messages: Message[],
  rootId: string,
): Message[] {
  const byId = new Map<string, Message>();
  for (const msg of messages) {
    byId.set(msg.id, msg);
  }

  const path: Message[] = [];
  // F-73: Cycle detection -- track visited message IDs and break if a
  // message is encountered twice to prevent infinite loops from corrupt data.
  const visited = new Set<string>();
  let currentId: string | null = rootId;

  while (currentId) {
    if (visited.has(currentId)) {
      // Cycle detected -- break to avoid infinite loop
      break;
    }
    visited.add(currentId);
    const msg = byId.get(currentId);
    if (!msg) break;
    path.push(msg);
    currentId = msg.active_child_id;
  }

  return path;
}

/**
 * Count how many sibling branches exist at a given message node.
 *
 * This is the number of children that share the same parent as
 * `messageId`. Returns `0` when the message is not found.
 */
export function getBranchCount(
  messages: Message[],
  messageId: string,
): number {
  const target = messages.find((m) => m.id === messageId);
  if (!target) return 0;

  const parentKey = target.parent_id ?? '';
  let count = 0;
  for (const m of messages) {
    if ((m.parent_id ?? '') === parentKey) {
      count++;
    }
  }
  return count;
}

/**
 * Get all messages that share the same parent as the given message
 * (including the message itself).
 */
export function getSiblings(
  messages: Message[],
  messageId: string,
): Message[] {
  const target = messages.find((m) => m.id === messageId);
  if (!target) return [];

  const parentKey = target.parent_id ?? '';
  return messages.filter((m) => (m.parent_id ?? '') === parentKey);
}

/**
 * Get the zero-based index of a message among its siblings.
 *
 * Returns `-1` when the message is not found.
 */
export function getSiblingIndex(
  messages: Message[],
  messageId: string,
): number {
  const siblings = getSiblings(messages, messageId);
  return siblings.findIndex((m) => m.id === messageId);
}
