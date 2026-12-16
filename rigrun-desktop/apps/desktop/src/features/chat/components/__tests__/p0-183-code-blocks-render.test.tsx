// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-183 -- "an assistant answer containing a fenced code block
// renders as NOTHING."
//
// WHERE THE CONTENT DIED
// ----------------------
// Not in the markdown pipeline and not in the store. go-server's artifact
// parser has exactly ONE caller -- `processArtifactBlocks` (server.go:4333), a
// post-stream pass that EXTRACTS artifacts and rewrites nothing -- so both the
// `content_delta` events and the persisted message body carry the model's raw
// output, `<artifact ...>` markers included. The client was the only thing that
// removed them, in `message-bubble.tsx`, and its second pass was:
//
//     .replace(/<artifact[\s\S]*$/g, '')
//
// Delete from the first `<artifact` to the end of the message.
//
// That regex fired on exactly the answers the parser is designed to hand it.
// artifact_parser.go's validateOpenTag rejects a tag missing `v="1"`, carrying
// a short id, or echoing the wrong per-request nonce, and then deliberately
// emits the rejected tag AS TEXT: "Loud failure: invalid open tags are emitted
// as TEXT, not silently dropped, so a parser miss is a finding (visible to the
// renderer) not a vanished bug." The renderer answered that by deleting the
// finding and every code block behind it. The system prompt (server.go:2440+)
// tells the model to emit one artifact per file for exactly the "write me a
// two-file project" prompts that reproduced this, so the trigger is the normal
// path, not an edge case.
//
// Every reported symptom falls out of that one line: `<pre>` count 0 (the
// fences were inside the deleted span), "0 artifacts" (the server rejected the
// same tag it emitted as text), and a complete answer in the exported JSON
// (the server persists what it streamed; only the renderer lost it).
//
// WHAT THE FIX ASSERTS BELOW
//   1. A fenced code block in a plain answer renders as a <pre>.       [F1]
//   2. A rejected marker no longer deletes the answer behind it.       [F2]
//   3. An unclosed open on a SETTLED message keeps its content.        [F3]
//   4. Prose that merely says "<artifact>" is not truncated.           [F4]
//   5. An ACCEPTED artifact is still hidden from the text and still
//      renders as a card -- two of them, both pathed.                  [F5]
//   6. Card shown <=> block hidden: an id the backend did NOT accept
//      stays visible instead of vanishing with no card.                [F6]
//   7. Mid-stream, an unterminated open may still hide the tail, and
//      the tail comes back when the stream settles.                    [F7]
//   8. The artifact SURFACE is reachable again: two pathed artifacts
//      render as cards beside a fenced block in the same answer. The
//      /artifacts gallery's count of the same two rows is asserted in
//      src/app/__tests__/p0-183-artifact-gallery-counts.test.tsx.      [F8]
//
// SAFETY: no network. `fetch` is not called by this component path; the send
// hook is the only seam and it is mocked to a recorder that never resolves a
// fabricated response.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';

const sendMessage = vi.fn(async () => {
  throw new Error('no network in this test');
});
const regenerateResponse = vi.fn(async () => {
  throw new Error('no network in this test');
});

vi.mock('@/hooks/SendMessageContext', () => ({
  useSendMessageContext: () => ({
    sendMessage,
    regenerateResponse,
    isSpeculative: false,
    cancel: () => {},
  }),
}));

import { MessageBubble } from '../message-bubble';
import { stripArtifactMarkers } from '@/lib/artifact-markers';

const FENCE = '```';
// A real per-request nonce is 16 random bytes hex-encoded (artifact_nonce.go).
const NONCE = '0f1e2d3c4b5a69788796a5b4c3d2e1f0';

function assistant(text: string, metadata: Record<string, unknown> | null = null) {
  return {
    id: 'msg_assistant',
    conversation_id: 'conv_1',
    parent_id: 'msg_user',
    active_child_id: null,
    role: 'assistant',
    content: { type: 'text', text },
    created_at: '2026-09-11T10:00:00Z',
    status: 'delivered',
    metadata,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

/** Render a settled assistant message and let CodeBlock's effect land. */
async function renderSettled(
  text: string,
  metadata: Record<string, unknown> | null = null,
) {
  const view = render(
    <MessageBubble message={assistant(text, metadata)} conversationId="conv_1" />,
  );
  await new Promise((resolve) => setTimeout(resolve, 250));
  return view;
}

/** The visible message body only -- not the bubble's <style> block. */
function bodyText(container: HTMLElement): string {
  return container.querySelector('.rigrun-markdown-renderer')?.textContent ?? '';
}

afterEach(() => {
  cleanup();
});

describe('P0-183: a fenced code block in an assistant answer is visible', () => {
  // [F1] The headline. Two files, each in its own fenced block, which is the
  // shape the reproducing prompt asked the model for.
  it('renders a <pre> for every fenced block in a plain answer', async () => {
    const answer = [
      'src/greet.py',
      FENCE + 'python',
      'def greet(name):',
      '    return f"Hello, {name}!"',
      FENCE,
      '',
      'README.md',
      FENCE + 'markdown',
      '# Greet',
      'A tiny project.',
      FENCE,
      '',
    ].join('\n');

    const { container } = await renderSettled(answer);

    expect(container.querySelectorAll('pre').length).toBe(2);
    expect(bodyText(container)).toContain('def greet(name):');
    expect(bodyText(container)).toContain('# Greet');
  });

  // [F2] The exact loud-failure path artifact_parser.go documents: the server
  // rejected this open tag (wrong nonce) and emitted it as text on purpose.
  // Before the fix the bubble rendered an empty string.
  it('keeps the answer when the backend emitted a REJECTED open tag as text', async () => {
    const answer = [
      '<artifact v="1" id="art_greet01" nonce="not-the-real-nonce" type="code" language="python" path="src/greet.py" title="Greeter">',
      FENCE + 'python',
      'def greet(name):',
      '    return f"Hello, {name}!"',
      FENCE,
      '',
      'And the readme:',
      '',
      FENCE + 'markdown',
      '# Greet',
      FENCE,
      '',
    ].join('\n');

    // No artifact reached metadata: the server rejected the tag, which is why
    // the Artifacts view said "0 artifacts" in the field report.
    const { container } = await renderSettled(answer, { thinking: 'reasoning' });

    expect(container.querySelectorAll('pre').length).toBe(2);
    expect(bodyText(container)).toContain('def greet(name):');
    expect(bodyText(container)).toContain('# Greet');
    expect(bodyText(container)).toContain('And the readme:');
  });

  // [F3] A settled message whose artifact never closed. The old pass 2 ate
  // everything from the open tag onward; there is no card coming for that
  // content, so deleting it is unconditional data loss.
  it('keeps the content of an artifact that was never closed', async () => {
    const answer = [
      'Here is the file:',
      '',
      '<artifact v="1" id="art_greet01" nonce="' + NONCE + '" type="code" language="python" title="Greeter">',
      FENCE + 'python',
      'def greet(name):',
      '    return name',
      FENCE,
      '',
    ].join('\n');

    const { container } = await renderSettled(answer);

    expect(container.querySelectorAll('pre').length).toBe(1);
    expect(bodyText(container)).toContain('def greet(name):');
  });

  // [F4] Line-anchoring, mirrored from go-server findLineAnchored. An answer
  // that merely mentions the tag mid-sentence used to truncate right there.
  it('does not truncate prose that mentions <artifact> mid-sentence', async () => {
    const answer = [
      'The marker is called <artifact> and it looks like this:',
      '',
      FENCE + 'python',
      'x = 1',
      FENCE,
      '',
      'That is all.',
    ].join('\n');

    const { container } = await renderSettled(answer);

    expect(container.querySelectorAll('pre').length).toBe(1);
    expect(bodyText(container)).toContain('That is all.');
  });

  // [F5] The other half of "fixed": artifacts must still become cards, and the
  // marker text must still be hidden. Two pathed artifacts in one answer.
  it('still hides ACCEPTED artifact blocks and renders a card for each', async () => {
    const answer = [
      'Here is the project:',
      '',
      '<artifact v="1" id="art_greet01" nonce="' + NONCE + '" type="code" language="python" path="src/greet.py" title="Greeter">',
      'def greet(name):',
      '    return f"Hello, {name}!"',
      '</artifact id="art_greet01">',
      '<artifact v="1" id="art_readme1" nonce="' + NONCE + '" type="document" path="README.md" title="Readme">',
      '# Greet',
      '</artifact id="art_readme1">',
      '',
      'Run it with python.',
    ].join('\n');

    const metadata = {
      artifacts: [
        { id: 'art_greet01', type: 'code', title: 'Greeter', version: 1, language: 'python' },
        { id: 'art_readme1', type: 'document', title: 'Readme', version: 1 },
      ],
    };

    const { container } = await renderSettled(answer, metadata);

    // Marker text is gone from the message body...
    expect(bodyText(container)).not.toContain('<artifact');
    expect(bodyText(container)).toContain('Here is the project:');
    expect(bodyText(container)).toContain('Run it with python.');

    // ...and both artifacts render as cards.
    expect(container.textContent).toContain('Greeter');
    expect(container.textContent).toContain('Readme');

    // The strip itself reports exactly the two ids it removed.
    const stripped = stripArtifactMarkers(answer, {
      streaming: false,
      acceptedIds: ['art_greet01', 'art_readme1'],
    });
    expect(stripped.removedIds).toEqual(['art_greet01', 'art_readme1']);
    expect(stripped.text).not.toContain('<artifact');
  });

  // [F6] The invariant that makes F5 safe: hidden <=> carded. A structurally
  // perfect block whose id the backend did NOT accept has no card, so it must
  // stay visible rather than disappear into neither surface.
  it('leaves a structurally valid block visible when no card was created for it', async () => {
    const answer = [
      '<artifact v="1" id="art_greet01" nonce="' + NONCE + '" type="code" language="python" path="src/greet.py" title="Greeter">',
      'def greet(name):',
      '    return name',
      '</artifact id="art_greet01">',
    ].join('\n');

    // Backend accepted a DIFFERENT artifact this turn; art_greet01 was rejected.
    const metadata = {
      artifacts: [{ id: 'art_other01', type: 'code', title: 'Other', version: 1 }],
    };

    const { container } = await renderSettled(answer, metadata);

    expect(bodyText(container)).toContain('def greet(name):');
  });
});

describe('P0-183: the stripper can no longer delete to end-of-buffer', () => {
  const settled = { streaming: false, acceptedIds: [] as string[] };

  it('keeps every byte after a rejected marker on a settled message', () => {
    const text = '<artifact type="code">\nbody text\nmore text\n';
    expect(stripArtifactMarkers(text, settled).text).toContain('body text');
    expect(stripArtifactMarkers(text, settled).text).toContain('more text');
  });

  it('keeps every byte after an unclosed valid open on a settled message', () => {
    const text =
      '<artifact v="1" id="art_abc12345" nonce="' + NONCE + '" type="code">\nbody text\n';
    expect(stripArtifactMarkers(text, settled).text).toContain('body text');
  });

  // The remaining end-of-buffer branch: the id WAS accepted (so `hide` is true)
  // but the close never arrived. A settled message gets no more chunks, so the
  // only safe thing is to keep the tail. Duplicating content into both the card
  // and the text is recoverable; deleting it is not.
  it('keeps every byte when an ACCEPTED artifact is missing its close', () => {
    const text =
      '<artifact v="1" id="art_abc12345" nonce="' + NONCE + '" type="code">\nbody text\n';
    const result = stripArtifactMarkers(text, {
      streaming: false,
      acceptedIds: ['art_abc12345'],
    });
    expect(result.text).toContain('body text');
  });

  // Same branch, reached through the structural mode (no accepted-id list).
  it('keeps every byte after a structurally valid unclosed open with no id list', () => {
    const text =
      '<artifact v="1" id="art_abc12345" nonce="' + NONCE + '" type="code">\nbody text\n';
    const result = stripArtifactMarkers(text, { streaming: false, acceptedIds: null });
    expect(result.text).toContain('body text');
  });

  it('keeps every byte after an unterminated open tag on a settled message', () => {
    const text = '<artifact v="1" id="art_abc12345" nonce="' + NONCE + '"\nbody text\n';
    expect(stripArtifactMarkers(text, settled).text).toContain('body text');
  });

  // [F7] The one legitimate end-of-buffer case, and its bound: it only applies
  // while the message is streaming, and the tail returns once it settles.
  it('hides an unterminated open mid-stream and restores it when the stream ends', () => {
    const partial = 'Here you go:\n\n<artifact v="1" id="art_abc12345" nonce="' + NONCE + '" type=';
    const mid = stripArtifactMarkers(partial, { streaming: true, acceptedIds: null });
    expect(mid.text).toBe('Here you go:\n\n');

    // Settled: the tail is back. The marker's own '<' is entity-escaped so
    // CommonMark cannot treat it as an HTML block and swallow what follows --
    // it still renders to the reader as a literal `<artifact ...>`.
    const done = stripArtifactMarkers(partial, settled);
    expect(done.text).toContain('&lt;artifact v="1" id="art_abc12345"');
    expect(done.text).toContain('Here you go:');
  });
});

// ---------------------------------------------------------------------------
// [F8] The artifact surface, end to end in the message.
//
// The /artifacts gallery's count is a pure function of what GET /v1/artifacts
// returns, so the "0 artifacts" in the field report was the SERVER rejecting the
// same marker it then emitted as text -- not a gallery bug, and not something
// the bubble could cause. What the stripper blocked was ever SEEING both halves
// at once, because it deleted the answer that carried them. This is that turn:
// two PATHED artifacts accepted by the backend, both rendering as cards, with a
// fenced code block in the same message still visible.
//
// The gallery's own count for these two rows is asserted in
// src/app/__tests__/p0-183-artifact-gallery-counts.test.tsx -- a separate file
// because apps/desktop/src may not import back into src/ (source-roots.test.ts).
// ---------------------------------------------------------------------------
describe('P0-183: the artifact surface is reachable', () => {
  it('renders a card per pathed artifact and still shows a fenced block', async () => {
    const answer = [
      'Here is the project:',
      '',
      '<artifact v="1" id="art_greet01" nonce="' + NONCE + '" type="code" language="python" path="src/greet.py" title="Greeter">',
      'def greet(name):',
      '    return name',
      '</artifact id="art_greet01">',
      '<artifact v="1" id="art_readme1" nonce="' + NONCE + '" type="document" path="README.md" title="Readme">',
      '# Greet',
      '</artifact id="art_readme1">',
      '',
      'Both files are above.',
      '',
      FENCE + 'bash',
      'python -c "import greet"',
      FENCE,
      '',
    ].join('\n');

    const bubble = await renderSettled(answer, {
      artifacts: [
        { id: 'art_greet01', type: 'code', title: 'Greeter', version: 1, language: 'python' },
        { id: 'art_readme1', type: 'document', title: 'Readme', version: 1 },
      ],
    });

    // Both cards, and the fenced block in the SAME message still renders.
    expect(bubble.container.textContent).toContain('Greeter');
    expect(bubble.container.textContent).toContain('Readme');
    expect(bubble.container.querySelectorAll('pre').length).toBe(1);
    expect(bodyText(bubble.container)).toContain('Both files are above.');
    expect(bodyText(bubble.container)).not.toContain('<artifact');
  });
});
