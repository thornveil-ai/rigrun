// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// ARTIFACT MARKER STRIPPING (client side)
//
// FINISH.md P0-183 -- "an assistant answer containing a fenced code block
// renders as NOTHING".
//
// WHY THIS FILE EXISTS
// --------------------
// go-server never removes `<artifact ...>` markers from the text it streams or
// persists. `NewArtifactParser` has exactly one caller -- `processArtifactBlocks`
// (server.go:4333), a POST-stream pass over `totalContent` that only EXTRACTS
// artifacts; the `content_delta` events and the stored message body both carry
// the raw model output, markers and all. So the client is the only thing that
// hides them, which makes this function the single point where a model's answer
// can be deleted before the user ever sees it.
//
// The code it replaces was three regexes in message-bubble.tsx, and the second
// one was:
//
//     .replace(/<artifact[\s\S]*$/g, '')
//
// -- delete from the first `<artifact` to the END OF THE MESSAGE. Measured
// consequences (p0-183-code-blocks-render.test.tsx drives each of these
// through the real MessageBubble):
//
//   * An open tag the SERVER REJECTED is emitted by the parser as TEXT on
//     purpose -- artifact_parser.go calls that the "loud-failure path", so that
//     "a parser miss is a finding (visible to the renderer) not a vanished
//     bug". The client then deleted the tag AND the rest of the answer. The
//     backend's loudest signal was the client's quietest deletion.
//   * A model that opened an artifact and never closed it (or whose close was
//     cut off) lost every token after the open tag.
//   * Prose that merely CONTAINED the word `<artifact>` truncated there.
//
// In all three the answer's code blocks were inside the deleted span, the
// `<pre>` count was 0, the Artifacts view said "0 artifacts" (the server
// rejected the same tag), and the exported JSON still held the full answer --
// which is exactly the report.
//
// THE RULE THIS IMPLEMENTS
// ------------------------
// A marker is hidden only when hiding it is known to be lossless, i.e. only
// when the artifact is rendered SOMEWHERE ELSE:
//
//   * `acceptedIds` given (a settled message): strip a block only if its id is
//     one the backend actually accepted -- those are the ids in
//     `metadata.artifacts`, which is the same array ArtifactInlineCard renders
//     from. Card shown <=> block hidden, with no third state. Anything the
//     backend rejected stays VISIBLE, because nothing else is going to show it.
//   * `acceptedIds` null (mid-stream, before the post-stream pass has told us
//     what was accepted): fall back to structure -- hide a block only when it
//     is well formed by the backend's own open-tag rule (`v="1"` plus an id
//     matching isValidArtifactID) AND line-anchored-closed.
//
// And the invariant that makes this a fix rather than a tuning: NOTHING here
// deletes to end-of-buffer on a settled message. The one span that reaches the
// end is an unterminated open tag DURING streaming, which is a tag that has not
// finished arriving yet; it is restored on the very next chunk, and once
// `streaming` is false an unterminated open is kept as text instead.
// ---------------------------------------------------------------------------

const OPEN_SENTINEL = '<artifact';
const BARE_CLOSE = '</artifact>';

/**
 * Escape the angle bracket of any artifact marker inside a span we are KEEPING.
 *
 * Keeping the marker verbatim is not enough, and this is the second half of the
 * same bug. `<artifact ...>` alone on a line is a CommonMark **HTML block**
 * (type 7), which runs to the next BLANK LINE -- so a kept marker immediately
 * followed by a fenced block absorbs the fence, and `rehype-sanitize` then drops
 * the whole element. Measured: the marker was preserved and the code block
 * still rendered as nothing. Escaping the `<` makes remark treat the marker as
 * ordinary text, the fence after it parses as a fence, and the marker itself
 * still shows -- which is the loud failure go-server's parser intended.
 *
 * Only the artifact markers are touched; every other `<` in the answer is left
 * exactly as the model wrote it.
 */
/**
 * FINISH.md P0-808 -- A SECURITY NONCE STREAMED INTO THE VISIBLE ANSWER.
 *
 * The 2026-09-15 audit photographed this in the chat body, as prose, for about
 * ninety seconds on the first code question a stranger asks:
 *
 *     <artifact v="1To add a dark mode toggle, use a button to toggle a .dark
 *     class on the body element and save the preference in localStorage.
 *     <artifact v="1" id="art_darkmode_toggle_001" nonce="13361cdc...">
 *
 * The SPLICE is not the defect and must not be "fixed" by deleting it. A
 * partial open tag was consumed, abandoned, and the raw stream shown -- which
 * is `stripArtifactMarkers`' own rule working: `extractAttr(tag, 'v')` reads
 * `1To add a dark mode toggle...` rather than `1`, the tag is therefore not
 * well formed, and this module keeps a marker it cannot prove is rendered
 * somewhere else. P0-183 is the row that says why deleting it instead would
 * take the answer with it.
 *
 * What does not belong on screen is the NONCE. It is a capability token -- it
 * is what says "this markup is allowed to run" -- and P0-1042 already redacts
 * it in `lib/api.ts` for first-party text, in answer to the same audit finding
 * one screen over. This is the chat-body half of that.
 *
 * SCOPED TO THE TAG, deliberately. The redaction is anchored at `<artifact`
 * and may not cross a `>`, so an answer that legitimately DISCUSSES nonces --
 * a model explaining a CSP, say -- keeps every byte. A blanket
 * `nonce\s*=\s*"..."` over the span would edit the user's answer, and the span
 * handed to this function reaches end-of-buffer on one path.
 */
function redactArtifactNonce(span: string): string {
  return span.replace(
    /(<artifact\b[^>]*?)nonce\s*=\s*("[^"]*"|'[^']*'|[A-Za-z0-9_-]+)/gi,
    '$1nonce="[REDACTED]"',
  );
}

function escapeArtifactMarkers(span: string, insideFence = false): string {
  // Nonce first: the redaction anchors on a literal `<artifact`, and escaping
  // rewrites that anchor to `&lt;artifact`. Reversing these two lines is a
  // silent no-op, which is why the order is stated rather than left to read.
  const redacted = redactArtifactNonce(span);
  // Inside a markdown code fence, `<` is already literal code text; converting
  // it to `&lt;artifact` causes CodeBlock to double-escape `&amp;lt;artifact`
  // on screen (shots2/r2-dice). Only outside a fence does CommonMark treat a
  // line-leading `<artifact` as HTML block type 7.
  if (insideFence) {
    return redacted;
  }
  return redacted.replace(/<(\/?)artifact/g, '&lt;$1artifact');
}

const FENCE_LINE_RE = /^[ \t]*(`{3,}|~{3,})([^\n`]*)$/;

function isInsideMarkdownFence(text: string, limit: number): boolean {
  const lines = text.slice(0, limit).split(/\r?\n/);
  let openMarker: string | null = null;
  for (let idx = 0; idx < lines.length - 1; idx++) {
    const m = FENCE_LINE_RE.exec(lines[idx]);
    if (!m) continue;
    const ticks = m[1];
    const info = m[2].trim();
    if (openMarker === null) {
      openMarker = ticks[0].repeat(ticks.length);
    } else if (ticks[0] === openMarker[0] && ticks.length >= openMarker.length && info === '') {
      openMarker = null;
    }
  }
  return openMarker !== null;
}

const TRAILING_OPEN_FENCE_RE = /(?:^|\n)[ \t]*`{3,}[A-Za-z0-9_+#.-]*[ \t]*\r?\n$/;
const LEADING_CLOSE_FENCE_RE = /^[ \t]*\r?\n[ \t]*`{3,}[ \t]*(?:\r?\n|$)/;

/**
 * Mirrors go-server `isValidArtifactID` (artifact_handlers.go:65): "art_"
 * prefix, at least 8 characters overall, and only [A-Za-z0-9_-] after the
 * prefix. Kept in lockstep deliberately -- a client that accepted ids the
 * server rejects would hide blocks the server never turned into a card.
 */
export function isValidArtifactId(id: string): boolean {
  if (!id.startsWith('art_')) return false;
  if (id.length < 8) return false;
  return /^[A-Za-z0-9_-]+$/.test(id.slice(4));
}

/**
 * Mirrors go-server `findLineAnchored` (artifact_parser.go:381): the needle
 * must sit at index 0 or be preceded by '\n'. Prose that mentions
 * `<artifact>` mid-sentence is therefore not a marker.
 */
export function findLineAnchored(content: string, needle: string, from = 0): number {
  let cursor = from;
  for (;;) {
    const idx = content.indexOf(needle, cursor);
    if (idx < 0) return -1;
    if (idx === 0 || content[idx - 1] === '\n') return idx;
    cursor = idx + 1;
  }
}

/** Mirrors go-server `extractAttr`: double- or single-quoted attribute value. */
export function extractAttr(tag: string, name: string): string {
  for (const quote of ['"', "'"]) {
    const search = name + '=' + quote;
    const idx = tag.indexOf(search);
    if (idx < 0) continue;
    const start = idx + search.length;
    const end = tag.indexOf(quote, start);
    if (end < 0) continue;
    return tag.slice(start, end);
  }
  return '';
}

export interface StripArtifactMarkersOptions {
  /**
   * True while the message is still streaming. Only in this state may an
   * unterminated open tag hide the tail of the buffer -- the rest of the tag
   * has not arrived yet.
   */
  streaming?: boolean;
  /**
   * Artifact ids the backend actually accepted for this message (the ids in
   * `metadata.artifacts`). `null` means "not known yet" and selects the
   * structural fallback. An EMPTY ARRAY is not the same as null: it means the
   * backend accepted none, so every marker in the text stays visible.
   */
  acceptedIds?: readonly string[] | null;
  /**
   * True when the user deliberately stopped this turn mid-stream. Because the
   * server's post-stream artifact extractor never ran, an open `<artifact ...>`
   * tag was cut off by user action rather than rejected by validation: empty
   * tags are dropped cleanly and partial bodies are rendered without raw
   * protocol attributes.
   */
  stoppedByUser?: boolean;
}

export interface StripArtifactMarkersResult {
  /** Text with hidden blocks removed. Never truncated at a rejected marker. */
  text: string;
  /** Ids of blocks removed because they render as a card instead. */
  removedIds: string[];
  /** Bodies of blocks removed because they render as a card instead. */
  removedBodies: string[];
  /** Markers deliberately left visible (rejected, unmatched, or unaccepted). */
  keptMarkers: number;
}

const INTERNAL_REASONING_OPEN = '<internal_reasoning>';
const INTERNAL_REASONING_CLOSE = '</internal_reasoning>';
const INTERNAL_REASONING_BLOCK_RE = /<internal_reasoning>[\s\S]*?<\/internal_reasoning>[ \t]*\r?\n?/gi;
const UNCLOSED_INTERNAL_REASONING_RE = /(?:^|\n)[ \t]*<internal_reasoning>[\s\S]*$/i;

export function stripInternalReasoningMarkup(
  text: string,
  options: { streaming?: boolean; stoppedByUser?: boolean } = {},
): string {
  if (!text) return text;
  let cleaned = text.replace(INTERNAL_REASONING_BLOCK_RE, '');
  if (options.streaming || options.stoppedByUser) {
    cleaned = cleaned.replace(UNCLOSED_INTERNAL_REASONING_RE, '');
    const lastLt = cleaned.lastIndexOf('<');
    if (lastLt >= 0 && (lastLt === 0 || cleaned[lastLt - 1] === '\n' || cleaned[lastLt - 1] === ' ')) {
      const tail = cleaned.slice(lastLt).trimEnd();
      const lowerTail = tail.toLowerCase();
      if (
        (lowerTail.length >= 4 && INTERNAL_REASONING_OPEN.startsWith(lowerTail)) ||
        (lowerTail.length >= 5 && INTERNAL_REASONING_CLOSE.startsWith(lowerTail))
      ) {
        cleaned = cleaned.slice(0, lastLt).replace(/[ \t]+$/, '');
      }
    }
  }
  return cleaned;
}

/**
 * Remove the artifact markers whose content is rendered elsewhere, and leave
 * every other marker -- and everything after it -- visible.
 */
export function stripArtifactMarkers(
  rawInput: string,
  options: StripArtifactMarkersOptions = {},
): StripArtifactMarkersResult {
  const streaming = options.streaming === true;
  const stoppedByUser = options.stoppedByUser === true;
  const text = stripInternalReasoningMarkup(rawInput, { streaming, stoppedByUser });
  const accepted = options.acceptedIds ?? null;
  const acceptedSet = accepted === null ? null : new Set(accepted);

  const removedIds: string[] = [];
  const removedBodies: string[] = [];
  let keptMarkers = 0;
  let out = '';
  let i = 0;

  for (;;) {
    const open = findLineAnchored(text, OPEN_SENTINEL, i);
    if (open < 0) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, open);

    const insideFence = isInsideMarkdownFence(text, open);
    const gt = text.indexOf('>', open);
    if (gt < 0) {
      // The open tag has no '>' yet.
      if (streaming || stoppedByUser) {
        // Mid-stream partial tag or user-stopped mid-tag: hide the incomplete tag tail.
        if (insideFence && TRAILING_OPEN_FENCE_RE.test(out)) {
          out = out.replace(TRAILING_OPEN_FENCE_RE, (m) => (m.startsWith('\n') ? '\n' : ''));
        }
        break;
      }
      keptMarkers++;
      // Settled message: this is malformed, not incomplete. Keep it.
      out += escapeArtifactMarkers(text.slice(open), insideFence);
      break;
    }

    const tag = text.slice(open, gt + 1);
    const id = extractAttr(tag, 'id');
    const wellFormed = extractAttr(tag, 'v') === '1' && isValidArtifactId(id);

    if (stoppedByUser && wellFormed) {
      const bodyStart = gt + 1;
      const idClose = '</artifact id="' + id + '">';
      const idIdx = findLineAnchored(text, idClose, bodyStart);
      const bareIdx = findLineAnchored(text, BARE_CLOSE, bodyStart);
      let closeIdx = -1;
      let closeLen = 0;
      if (idIdx >= 0 && (bareIdx < 0 || idIdx <= bareIdx)) {
        closeIdx = idIdx;
        closeLen = idClose.length;
      } else if (bareIdx >= 0) {
        closeIdx = bareIdx;
        closeLen = BARE_CLOSE.length;
      }
      if (insideFence && TRAILING_OPEN_FENCE_RE.test(out)) {
        out = out.replace(TRAILING_OPEN_FENCE_RE, (m) => (m.startsWith('\n') ? '\n' : ''));
      }
      const rawBody = closeIdx >= 0 ? text.slice(bodyStart, closeIdx) : text.slice(bodyStart);
      const trimmedBody = rawBody.replace(/^\n+|\n+$/g, '');
      if (trimmedBody.trim().length > 0) {
        const artType = extractAttr(tag, 'type');
        const lang = extractAttr(tag, 'language') || (artType === 'html' || artType === 'svg' || artType === 'mermaid' ? artType : '');
        if (artType === 'document' || trimmedBody.trimStart().startsWith('```')) {
          out += trimmedBody + '\n';
        } else {
          out += '```' + lang + '\n' + trimmedBody + '\n```\n';
        }
      }
      if (closeIdx < 0) {
        break;
      }
      let nextIdx = closeIdx + closeLen;
      if (insideFence) {
        const closeFenceMatch = LEADING_CLOSE_FENCE_RE.exec(text.slice(nextIdx));
        if (closeFenceMatch) {
          nextIdx += closeFenceMatch[0].length;
        }
      }
      i = nextIdx;
      continue;
    }

    const hide = acceptedSet === null ? wellFormed : acceptedSet.has(id);

    if (!hide) {
      // T5: On a settled message, if the open tag itself is well-formed
      // (v="1" + valid art_... id) but was not accepted into a card (e.g.
      // server nonce rejection on a small model), strip ONLY the raw open tag
      // wrapper and keep 100% of the answer body text after it so users never
      // see `<artifact v="1" id="..." nonce="[REDACTED]" ...>` on screen while
      // preserving P0-183's lossless-body invariant. Malformed/spliced open
      // tags (`!wellFormed`) keep P0-808 redaction + escaping.
      keptMarkers++;
      if (!streaming && wellFormed) {
        let nextIdx = gt + 1;
        if (text[nextIdx] === '\r' && text[nextIdx + 1] === '\n') nextIdx += 2;
        else if (text[nextIdx] === '\n') nextIdx += 1;
        i = nextIdx;
        continue;
      }
      out += escapeArtifactMarkers(tag, insideFence);
      i = gt + 1;
      continue;
    }

    // Hidden block: find its line-anchored close, id-matched or bare, whichever
    // comes first (go-server accepts both -- artifact_parser.go:130-166).
    const bodyStart = gt + 1;
    const idClose = '</artifact id="' + id + '">';
    const idIdx = findLineAnchored(text, idClose, bodyStart);
    const bareIdx = findLineAnchored(text, BARE_CLOSE, bodyStart);

    let closeIdx = -1;
    let closeLen = 0;
    if (idIdx >= 0 && (bareIdx < 0 || idIdx <= bareIdx)) {
      closeIdx = idIdx;
      closeLen = idClose.length;
    } else if (bareIdx >= 0) {
      closeIdx = bareIdx;
      closeLen = BARE_CLOSE.length;
    }

    if (closeIdx < 0) {
      keptMarkers++;
      if (streaming) {
        // The close has not streamed in yet. Hiding the tail here is the ONE
        // span that may reach end-of-buffer, and only until the next chunk.
        if (insideFence && TRAILING_OPEN_FENCE_RE.test(out)) {
          out = out.replace(TRAILING_OPEN_FENCE_RE, (m) => (m.startsWith('\n') ? '\n' : ''));
        }
        break;
      }
      // Settled message with no close: the artifact never terminated, so no
      // card is coming for the tail. Keep every byte of the body, stripping
      // only the well-formed wrapper open tag so raw XML never reaches screen (T5).
      if (wellFormed) {
        let nextIdx = gt + 1;
        if (text[nextIdx] === '\r' && text[nextIdx + 1] === '\n') nextIdx += 2;
        else if (text[nextIdx] === '\n') nextIdx += 1;
        out += escapeArtifactMarkers(text.slice(nextIdx), insideFence);
        break;
      }
      out += escapeArtifactMarkers(text.slice(open), insideFence);
      break;
    }

    removedIds.push(id);
    removedBodies.push(text.slice(bodyStart, closeIdx));
    let nextIdx = closeIdx + closeLen;
    if (insideFence && TRAILING_OPEN_FENCE_RE.test(out)) {
      const closeFenceMatch = LEADING_CLOSE_FENCE_RE.exec(text.slice(nextIdx));
      if (closeFenceMatch) {
        out = out.replace(TRAILING_OPEN_FENCE_RE, (m) => (m.startsWith('\n') ? '\n' : ''));
        nextIdx += closeFenceMatch[0].length;
      }
    }
    i = nextIdx;
  }

  // Orphan close tags carry no content, so removing them cannot lose anything.
  // Line-anchored and single-line only: this can never span into real text.
  // Also redact any nonce inside non-line-anchored (indented/inline) <artifact>
  // tags so a live capability nonce can never reach the screen or live region.
  const cleaned = redactArtifactNonce(out.replace(/^<\/artifact[^>\n]*>[ \t]*$/gm, ''));

  return { text: cleaned, removedIds, removedBodies, keptMarkers };
}

/**
 * Strip every artifact open/close tag (including rejected, indented, inline, or
 * entity-escaped tags) before announcing a finished assistant reply in an
 * aria-live region (M4).
 */
export function stripArtifactMarkupForSpeech(text: string): string {
  if (!text) return '';
  return text
    .replace(/<artifact\b[^>]*>[\s\S]*?<\/artifact[^>]*>/gi, ' ')
    .replace(/<\/?artifact\b[^>]*>/gi, ' ')
    .replace(/&lt;\/?artifact\b[^&\n]*&gt;/gi, ' ')
    .replace(/\bnonce\s*=\s*(?:\x22[^\x22]*\x22|\x27[^\x27]*\x27|\[REDACTED\]|[A-Za-z0-9_-]+)/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeCodeForDedup(code: string): string {
  return code.replace(/\r\n/g, '\n').trim();
}

/**
 * Remove any markdown fenced code block whose body duplicates an accepted
 * artifact on the same turn so identical code is shown once rather than twice
 * (M4).
 */
export function deduplicateArtifactCodeFences(
  text: string,
  artifactBodies: readonly string[],
): string {
  if (!text || artifactBodies.length === 0) return text;
  const normalizedBodies = new Set(
    artifactBodies.map(normalizeCodeForDedup).filter((b) => b.length > 0),
  );
  if (normalizedBodies.size === 0) return text;
  return text
    .replace(/(?:^|\n)[ \t]*\x60{3}[^\n]*\r?\n([\s\S]*?)\r?\n[ \t]*\x60{3}[ \t]*(?=\r?\n|$)/g, (full, body: string) => {
      if (normalizedBodies.has(normalizeCodeForDedup(body))) {
        return '';
      }
      return full;
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
