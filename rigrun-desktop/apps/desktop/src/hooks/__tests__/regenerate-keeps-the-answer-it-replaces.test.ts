// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// PARITY 2.3 -- Regenerate destroyed the answer it replaced.
//
// MEASURED in the packaged build: pressing Regenerate issued a real request
// (the token footer moved 1,106 -> 1,102 and the prose changed) and the branch
// counter never left 2/2. The previous answer was gone -- nothing to compare
// against, no way back. On claude.ai a regenerate leaves both and lets you
// step between them.
//
// THE READING HALF WAS ALREADY BUILT. `branch-navigator.tsx` filters siblings
// by role and its own comment names this exact case -- "two user edits or two
// assistant regenerations" -- and it is mounted on every bubble. The go-server
// side is further along still: AddMessage repoints the parent's ActiveChildID
// at the new child and keeps the old one, and there is a whole
// `RegenerateMessage` whose doc comment reads "creates a placeholder for
// regeneration with a NEW SIBLING". The server has been storing both answers
// the entire time. Only the client deleted one, locally, before adding the
// replacement -- so the thing the navigator would have shown was thrown away
// on the way past it. The repository's signature defect: both halves built,
// never joined.
//
// THE RISK THIS CREATES, and the reason property 3 below is not optional.
// Keeping the old answer in the flat `messages` array puts a SECOND answer to
// the same question in front of the prompt builder. P3-58 is the record of
// what that costs: the history is assembled from the visible path, not the
// flat array, precisely so an abandoned branch cannot be handed to the model
// as though the conversation contained it. A regenerate that leaks the answer
// it is replacing asks the model to redo work while showing it the work.
//
// Driven through the REAL `regenerateResponse`, with `useStreamingChat` as the
// seam, on the harness P3-58 established.
//
// SAFETY: `@/lib/api` is mocked so `apiFetch` opens nothing, and the global
// `fetch` is a recorder that throws; the last case asserts it saw nothing.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { Conversation, Message } from '@rigrun/chat-engine';

const apiFetchMock = vi.fn(async (..._args: unknown[]) => ({}) as unknown);

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:9999'),
    getBackendUrl: vi.fn(() => ''),
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    getToken: vi.fn().mockReturnValue('test-token'),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

const ROOT = 'msg_root';
const USER = 'msg_user';
const FIRST_ANSWER = 'msg_asst_first';

function msg(
  id: string,
  role: 'system' | 'user' | 'assistant',
  text: string,
  parent: string | null,
  activeChild: string | null,
): Message {
  return {
    id,
    conversation_id: 'conv-1',
    parent_id: parent,
    active_child_id: activeChild,
    role,
    content: { type: 'text', text },
    created_at: '2026-09-01T10:00:00Z',
    status: 'delivered',
    metadata: null,
  } as Message;
}

const startStream = vi.fn(async (..._args: unknown[]) => {});

vi.mock('@/features/chat/useStreamingChat', () => ({
  useStreamingChat: vi.fn(() => ({
    streamingState: 'idle' as const,
    sendMessage: startStream,
    cancelStream: vi.fn(),
    cancelAll: vi.fn(),
  })),
}));

import { useConversationStore } from '@/stores/conversationStore';
import { useResearchStore } from '@/stores/researchStore';
import { useContentPanelStore } from '@/stores/contentPanelStore';
import { useCodegenStore } from '@/stores/codegenStore';
import { useArtifactStore } from '@/stores/artifactStore';
import { useImagegenStore } from '@/stores/imagegenStore';
import { useProjectStore } from '@/stores/projectStore';
import { useSkillsStore } from '@/stores/skillsStore';
import { useToolsStore } from '@/stores/toolsStore';
import { seedStore } from '@/stores/__tests__/support/seed-store';
import { useSendMessage } from '../useSendMessage';

/** One question, one answer, nothing abandoned -- the state before a regenerate. */
function resetConversationState() {
  seedStore(useToolsStore, { isAgenticActive: false });
  seedStore(useResearchStore, {}, { acknowledgeLeaks: ['snapshots'] });
  seedStore(useContentPanelStore);
  seedStore(useCodegenStore);
  seedStore(useArtifactStore);
  seedStore(useImagegenStore);
  seedStore(useProjectStore);
  seedStore(useSkillsStore);
  seedStore(useConversationStore, {
    conversations: [],
    activeConversationId: 'conv-1',
    activeConversation: {
      id: 'conv-1',
      title: 'Test',
      root_id: ROOT,
      model: 'auto',
      created_at: '2026-09-01T10:00:00Z',
      updated_at: '2026-09-01T10:00:00Z',
      classification: 'UNCLASSIFIED',
      message_count: 3,
    } as Conversation,
    messages: [
      msg(ROOT, 'system', '', null, USER),
      msg(USER, 'user', 'Summarise the mooring report.', ROOT, FIRST_ANSWER),
      msg(FIRST_ANSWER, 'assistant', 'The first answer, which the user wants redone.', USER, null),
    ],
  });
}

/** URLs that reached the global `fetch`. Must stay empty. */
let escaped: string[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  resetConversationState();
  apiFetchMock.mockResolvedValue({});
  escaped = [];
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
  vi.unstubAllGlobals();
});

/** Run the real regenerate and hand back the store as it left it. */
async function regenerate(): Promise<Message[]> {
  const { result } = renderHook(() => useSendMessage());
  await act(async () => {
    await result.current.regenerateResponse(USER);
  });
  return useConversationStore.getState().messages;
}

describe('PARITY 2.3 -- a regenerate keeps the answer it replaces', () => {
  it('leaves the previous answer in the conversation', async () => {
    const messages = await regenerate();
    expect(
      messages.find((m) => m.id === FIRST_ANSWER),
      'the answer that was on screen was deleted to make room for its replacement, ' +
        'so there is nothing to compare against and no way back to it',
    ).toBeTruthy();
  });

  // Kept is not enough: it has to be kept in the SHAPE the navigator reads,
  // which is "same parent, same role". Anything else is retained data that
  // still cannot be reached -- the original defect with an extra step.
  it('keeps it as a sibling of the new answer, which is what the navigator walks', async () => {
    const messages = await regenerate();
    const placeholder = messages.find((m) => m.id.startsWith('streaming-'));
    expect(placeholder, 'no new answer was started at all').toBeTruthy();

    const previous = messages.find((m) => m.id === FIRST_ANSWER);
    expect(previous?.parent_id).toBe(placeholder?.parent_id);
    expect(previous?.role).toBe(placeholder?.role);

    // getSiblings() groups on parent_id and branch-navigator then filters by
    // role; that pair is what produces "2 / 2".
    const siblings = messages.filter((m) => m.parent_id === USER && m.role === 'assistant');
    expect(siblings).toHaveLength(2);
  });

  it('shows the NEW answer, not the old one', async () => {
    const messages = await regenerate();
    const placeholder = messages.find((m) => m.id.startsWith('streaming-'));
    const parent = messages.find((m) => m.id === USER);
    expect(
      parent?.active_child_id,
      'BUG-026: getActivePath follows active_child_id, so a parent still pointing ' +
        'at the old answer means the regenerated one never appears',
    ).toBe(placeholder?.id);
  });

  // THE PROPERTY THAT PAYS FOR THE OTHERS. See P3-58: both prompt builders
  // used to read the flat array, and the only reason that was survivable was
  // that the client deleted every sibling on sight. Now that it keeps them,
  // the visible-path resolution is the only thing standing between the model
  // and a transcript containing two answers to one question.
  it('does not show the model the answer it is being asked to redo', async () => {
    await regenerate();
    expect(startStream).toHaveBeenCalled();
    const history = startStream.mock.calls[0][0] as Array<{ id: string; content: unknown }>;
    const ids = history.map((m) => m.id);

    expect(ids, 'the question being answered must be in the prompt').toContain(USER);
    expect(
      ids,
      'the previous answer is now a retained sibling; sending it asks the model to ' +
        'regenerate an answer while showing it that answer',
    ).not.toContain(FIRST_ANSWER);
  });

  it('never lets a request reach a real backend', async () => {
    await regenerate();
    expect(escaped).toEqual([]);
  });
});
