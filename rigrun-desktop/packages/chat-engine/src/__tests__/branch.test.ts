// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from 'vitest';
import { buildMessageTree, getActivePath } from '../branch';
import type { Message } from '../types';

function makeMsg(id: string, parentId: string | null, activeChildId?: string): Message {
  return { id, parent_id: parentId, active_child_id: activeChildId ?? null, role: 'user', content: id, created_at: '' } as unknown as Message;
}

describe('buildMessageTree', () => {
  it('groups root messages under empty-string key', () => {
    const msgs = [makeMsg('a', null), makeMsg('b', null)];
    const tree = buildMessageTree(msgs);
    expect(tree.get('')).toHaveLength(2);
  });

  it('groups child messages under parent id', () => {
    const msgs = [makeMsg('a', null), makeMsg('b', 'a'), makeMsg('c', 'a')];
    const tree = buildMessageTree(msgs);
    expect(tree.get('a')).toHaveLength(2);
  });

  it('returns empty map for empty input', () => {
    const tree = buildMessageTree([]);
    expect(tree.size).toBe(0);
  });
});

describe('getActivePath', () => {
  it('returns the active linear path from root', () => {
    const msgs = [
      makeMsg('root', null, 'child1'),
      makeMsg('child1', 'root', 'grandchild'),
      makeMsg('child2', 'root'),
      makeMsg('grandchild', 'child1'),
    ];
    const path = getActivePath(msgs, 'root');
    const ids = path.map(m => m.id);
    expect(ids).toContain('root');
    expect(ids).toContain('child1');
    expect(ids).toContain('grandchild');
    expect(ids).not.toContain('child2');
  });

  it('returns just root when root has no active child', () => {
    const msgs = [makeMsg('root', null)];
    const path = getActivePath(msgs, 'root');
    expect(path.map(m => m.id)).toEqual(['root']);
  });

  it('returns empty array for unknown root id', () => {
    const path = getActivePath([], 'nonexistent');
    expect(path).toHaveLength(0);
  });
});
