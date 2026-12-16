// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// export-utils
//
// Client-side export utilities for conversations, plus the read-back path.
//
// Two defects shaped this file (FINISH.md P0-101 and P0-107):
//
//   P0-101 -- the encrypted export was a data shredder. It wrote a bespoke JSON
//   envelope (`rigrun-encrypted-export`) that appeared at exactly one line in
//   the repository: this writer. Nothing decrypted it. Worse, the server's
//   importer sniffs encrypted-vs-plain by testing whether the first byte is
//   '{', and that envelope started with '{', so it routed to the plaintext
//   importer and died. The dialog REQUIRES a passphrase for CUI, so the one
//   class of content the product insists on protecting was the one class it
//   rendered permanently unreadable. Both formats here are now the formats the
//   Go side already reads: the plaintext export is chat.ExportEnvelope v1.0 and
//   the encrypted export is the chat.ExportEncrypted byte envelope. importExportFile
//   below is the read-back, and POST /conversations/import is its first caller.
//
//   P0-107 -- the file carried no marking. `classification` appeared in this
//   module only as an import of the CHECK function: the code verified you were
//   allowed to export and then wrote a file with nothing on it saying what it
//   was. Every format written here now carries the marking, and a conversation
//   whose classification cannot be determined does not get exported at all.
//
//   P3-146 -- PDF was a tab that could not work. It asked the backend for
//   format=pdf on the /api/v1 prefix, where handleExportConversation answers
//   400 "must be 'json', 'md', or 'markdown'", and the only handler that
//   accepts pdf is registered on /v1 with no /api/v1 alias -- and produces
//   text/plain named .txt, so even reaching it would have written an
//   unopenable file. PDF is now rendered here, by ./export-pdf, on the same
//   audit-gated client path as JSON and Markdown. See renderConversationAsPdf.
// ---------------------------------------------------------------------------

import { getActivePath } from '@rigrun/chat-engine';

import { apiFetch, apiFetchRaw } from '@/lib/api';
import { sanitizeConversationIdForAPI } from '@/lib/classification-guard';
import { DEMO_MODE } from '@/lib/demo-mode';
import { HAS_DOD_POSTURE } from '@/lib/dod-posture';
import { readShowExperimentalFeatures } from '@/lib/feature-registry';
import { saveBlob, type ExportSaveOutcome } from '@/lib/save-blob';
// FINISH.md P0-920. The SPELLING of the forward-paging query parameter is
// imported, never re-derived: re-deriving it here is what shipped
// `?cursor=` against a handler that reads `after`. See listAllConversationIds.
import { CONVERSATION_CURSOR_PARAM } from '@/stores/conversationStore';
import {
  buildPdf,
  substituteUnmappable,
  wrapPdfLine,
  PDF_LINE_CHARS,
  type PdfLine,
  type PdfBuildResult,
} from './export-pdf';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ExportFormat = 'json' | 'md' | 'pdf';

/** Schema version of the plaintext JSON export. Must match Go's
 *  chat.ExportSchemaVersion -- chat.ImportJSON rejects anything else. */
export const EXPORT_SCHEMA_VERSION = '1.0';

/**
 * One file the user attached to a turn.
 *
 * P3-122. Mirrors the shape useSendMessage.ts writes into
 * `metadata.attachments` and message-bubble.tsx renders from, and the Go side's
 * chat.exportAttachment. The row filed attachments as unexportable because
 * chat.MessageContent has no field for them -- true, but the product does not
 * put them there. They ride in metadata, which is why the JSON export has
 * carried them since metadata started travelling, and why the loss was in the
 * Markdown renderer and in the dialog's content flattening.
 */
export interface ExportAttachment {
  fileId: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
}

/**
 * One content part.
 *
 * P3-122: `{ type, text }` was the whole declared shape, so a tool call
 * serialised as nothing at all -- the transcript recorded that a turn happened
 * and dropped what the model actually did.
 */
export interface ExportContentPart {
  type: string;
  text?: string;
  tool_name?: string;
  toolName?: string;
  input?: unknown;
  output?: string;
}

export interface ExportableMessage {
  id: string;
  parent_id?: string | null;
  /**
   * Which child of this message the conversation is currently following.
   *
   * P3-145. Carried so the transcript formats can resolve the SAME branch the
   * chat view renders, using the SAME walk -- see exportVisiblePath. Optional
   * because a payload assembled from a source that does not have it (a paged
   * server read) still exports; that case falls back to `active_path`.
   */
  active_child_id?: string | null;
  role: string;
  content: string | ExportContentPart[] | ExportContentPart | null | undefined;
  created_at: string;
  model?: string | null;
  tokens_input?: number | null;
  tokens_output?: number | null;
  cost?: number | null;
  metadata?: Record<string, unknown> | null;
}

export interface ExportableConversation {
  id: string;
  title: string;
  model: string;
  /** The stored classification, e.g. 'cui'. Required: there is no default. */
  classification: string;
  created_at: string;
  updated_at: string;
  root_id?: string | null;
  active_path?: string[];
  total_tokens?: number;
  total_cost?: number;
  messages: ExportableMessage[];
}

/** One node of the exported message tree; mirrors Go's chat.ExportMessage. */
interface ExportTreeNode {
  id: string;
  parent_id?: string | null;
  role: string;
  content: { type: string; text: string };
  model?: string;
  tokens_input?: number;
  tokens_output?: number;
  cost?: number;
  created_at: string;
  metadata?: Record<string, unknown>;
  children?: ExportTreeNode[];
}

// ---------------------------------------------------------------------------
// Classification marking
// ---------------------------------------------------------------------------

/**
 * Banner markings, keyed by the stored (lowercase) classification value.
 *
 * Mirrors classificationBanners in go-server/internal/chat/export.go. `fouo` is
 * present because @rigrun/shared defines it even though the Go store does not
 * accept it -- if such a value ever reaches an export it still gets marked.
 */
const CLASSIFICATION_BANNERS: Record<string, string> = {
  unclassified: 'UNCLASSIFIED',
  fouo: 'FOUO',
  cui: 'CUI',
  confidential: 'CONFIDENTIAL',
  secret: 'SECRET',
  top_secret: 'TOP SECRET',
};

/**
 * Thrown when an export is attempted for content whose classification cannot be
 * determined.
 *
 * There is deliberately no default. Every conversation the backend creates has a
 * classification, so a missing one does not mean UNCLASSIFIED -- it means the
 * value was lost between the store and here, and marking content UNCLASSIFIED
 * on a guess is the one outcome worse than refusing to write the file.
 */
export class MissingClassificationError extends Error {
  constructor(raw: unknown) {
    const detail =
      raw === undefined || raw === null || raw === ''
        ? 'missing'
        : `unrecognized (${String(raw)})`;
    super(`Refusing to write an unmarked export: classification is ${detail}.`);
    this.name = 'MissingClassificationError';
  }
}

/**
 * Returns the banner marking for a stored classification value.
 * Throws MissingClassificationError for missing or unrecognized values.
 */
export function classificationBanner(
  classification: string | null | undefined,
): string {
  if (typeof classification !== 'string' || classification.trim() === '') {
    throw new MissingClassificationError(classification);
  }
  const banner = CLASSIFICATION_BANNERS[classification.trim().toLowerCase()];
  if (!banner) {
    throw new MissingClassificationError(classification);
  }
  return banner;
}

/** The value written into the export file's `classification` field: the stored
 *  (lowercase) form the Go importer validates. */
function storedClassification(classification: string): string {
  classificationBanner(classification); // validates, or throws
  return classification.trim().toLowerCase();
}

// ---------------------------------------------------------------------------
// Content extraction
// ---------------------------------------------------------------------------

/**
 * Render one content part.
 *
 * P3-122: this used to keep `text` and nothing else, so a tool call -- the one
 * kind of turn where the interesting information is NOT in a text field --
 * rendered as an empty string. A part this function cannot render says what it
 * was rather than vanishing, for the same reason chat.markdownContent does on
 * the Go side: an empty body is indistinguishable from a turn the model left
 * blank, and the reader cannot tell that they are missing something.
 */
function renderContentPart(part: ExportContentPart): string {
  switch (part.type) {
    case 'text':
      return part.text ?? '';
    case 'tool_use': {
      const name = part.tool_name ?? part.toolName ?? 'unknown';
      let out = `**Tool:** \`${name}\``;
      if (part.input !== undefined && part.input !== null) {
        const rendered =
          typeof part.input === 'string' ? part.input : JSON.stringify(part.input, null, 2);
        out += `\n\n\`\`\`json\n${rendered}\n\`\`\``;
      }
      return out;
    }
    case 'tool_result':
      return `**Tool Result:**\n${part.output ?? ''}`;
    case 'image':
    case 'file':
      return `*(a \`${part.type}\` content part: the conversation model has no field to carry its contents, so nothing could be rendered here. Attachments the product actually stores are listed above.)*`;
    default:
      return part.text ?? '';
  }
}

function rawTextContent(content: ExportableMessage['content']): string {
  if (!content) return '';
  if (typeof content === 'string') return content;
  // Single content part object (not wrapped in array)
  if (!Array.isArray(content)) {
    return renderContentPart(content);
  }
  // P3-122: this used to filter to `c.type === 'text'`, silently discarding
  // every other part of a mixed-content turn.
  return content
    .map(renderContentPart)
    .filter((s) => s !== '')
    .join('\n\n');
}

/**
 * The files a turn carried, read off its metadata.
 *
 * Anything unreadable yields no attachments rather than throwing: this is a
 * rendering path, and a malformed metadata blob must not be able to stop an
 * export that would otherwise succeed.
 */
export function attachmentsOf(
  msg: Pick<ExportableMessage, 'metadata'>,
): ExportAttachment[] {
  const raw = msg.metadata?.attachments;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (a): a is ExportAttachment =>
      !!a && typeof a === 'object' && typeof (a as ExportAttachment).name === 'string',
  );
}

/** Renders a size the way the app's own file list does. */
function humanBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1 << 20) return `${(n / (1 << 20)).toFixed(1)} MB`;
  if (n >= 1 << 10) return `${(n / (1 << 10)).toFixed(1)} KB`;
  return `${n} B`;
}

/**
 * The text an export should carry for a message, and where it came from.
 *
 * P0-107: a native-thinking model can spend its entire budget in the reasoning
 * channel. The turn is then stored with empty content and the whole reply
 * sitting in `metadata.thinking`, which no export path read -- so the file
 * showed an assistant that said nothing. The reply is recovered here, and the
 * fact that it was recovered is recorded rather than hidden.
 */
export function extractExportContent(
  msg: Pick<ExportableMessage, 'content' | 'metadata'>,
): { text: string; recoveredFrom?: string } {
  const text = rawTextContent(msg.content);
  if (text.trim() !== '') return { text };

  const thinking = msg.metadata?.thinking;
  if (typeof thinking === 'string' && thinking.trim() !== '') {
    return { text: thinking, recoveredFrom: 'metadata.thinking' };
  }
  return { text };
}

function roleLabel(role: string): string {
  switch (role) {
    case 'user':
      return 'User';
    case 'assistant':
      return 'Assistant';
    case 'system':
      return 'System';
    default:
      return role.charAt(0).toUpperCase() + role.slice(1);
  }
}

function formatTimestamp(dateStr: string): string {
  try {
    return new Date(dateStr).toLocaleString();
  } catch {
    return dateStr;
  }
}

// ---------------------------------------------------------------------------
// Branch resolution for the TRANSCRIPT formats
// ---------------------------------------------------------------------------

/**
 * The messages actually on the conversation's active branch, in order, plus how
 * many the transcript therefore leaves out.
 *
 * FINISH.md P3-145. Messages form a TREE. The Markdown and PDF renderers walked
 * `conversation.messages` -- the FLAT array -- so a turn the user had edited
 * five times exported as FIVE CONSECUTIVE USER TURNS with no branch structure
 * and no marker. On screen that is one turn with a `5 / 5` navigator. In the
 * file it is a conversation that never happened. The auditor's judgement was
 * that this is worse than dropping the alternatives, because it FABRICATES A
 * TRANSCRIPT, and that is the right way round: a reader cannot tell the
 * difference between an edit history and a person who asked the same question
 * five times.
 *
 * The JSON export never had this problem -- `buildExportTree` nests children and
 * the envelope carries `active_path` -- so which button the user pressed decided
 * whether their record was accurate.
 *
 * This is the same resolution the chat view performs
 * (features/chat/visible-path.ts) expressed over the export's own message type,
 * which carries `parent_id` but not `active_child_id`; `active_path` is the
 * server's answer to the same question and both export dialogs already pass it.
 *
 * NOT A SILENT FALLBACK. When the path cannot be resolved, this reports
 * `resolved: false` and returns the flat array unchanged -- the same list the
 * caller already had, never a different branch -- and the callers say so in the
 * document rather than presenting it as a clean transcript.
 */
export function exportVisiblePath(conversation: ExportableConversation): {
  messages: ExportableMessage[];
  omitted: number;
  resolved: boolean;
} {
  const all = conversation.messages;
  if (all.length === 0) return { messages: all, omitted: 0, resolved: false };

  // PREFERRED: the same walk the chat view uses.
  //
  // getActivePath follows active_child_id from the root, and
  // features/chat/visible-path.ts calls it to decide what MessageList renders
  // and what the prompt builders send. Calling it here too is the point: a
  // second traversal written against the same pointers is how convToResponse
  // and chatToStored drifted, and a transcript that disagrees with the screen
  // is the whole defect.
  //
  // The cast is narrow and load-bearing to explain: getActivePath reads only
  // `id` and `active_child_id`, both of which ExportableMessage now carries.
  // It does not touch `content`, which is the only field whose type genuinely
  // differs between the two shapes. The ids that come back are mapped straight
  // back onto the export objects, so nothing of the chat-engine shape escapes.
  if (conversation.root_id && all.some((m) => m.active_child_id)) {
    const byId = new Map(all.map((m) => [m.id, m]));
    const walked = getActivePath(
      all as unknown as Parameters<typeof getActivePath>[0],
      conversation.root_id,
    );
    const ordered: ExportableMessage[] = [];
    for (const m of walked) {
      const found = byId.get(m.id);
      if (found) ordered.push(found);
    }
    if (ordered.length > 0) {
      return { messages: ordered, omitted: all.length - ordered.length, resolved: true };
    }
  }

  // FALLBACK, and not a guess: active_path is the SERVER's recorded answer to
  // the same question, already carried in the JSON envelope and read by Go's
  // importer. It is what a payload assembled without active_child_id has.
  const path = conversation.active_path;
  if (path && path.length > 0) {
    const byId = new Map(all.map((m) => [m.id, m]));
    const ordered: ExportableMessage[] = [];
    for (const id of path) {
      const msg = byId.get(id);
      if (msg) ordered.push(msg);
    }
    if (ordered.length > 0) {
      return { messages: ordered, omitted: all.length - ordered.length, resolved: true };
    }
  }

  // Unresolvable. Return the list the caller already had -- never a different
  // branch -- and let the formatter say so.
  return { messages: all, omitted: 0, resolved: false };
}

/**
 * The sentence a transcript format uses to name what it could not carry.
 *
 * Returns null when there is nothing to say. P3-122 established the rule for
 * attachments -- a rendering that cannot hold something names it and points at
 * the format that can -- and branches are the same rule applied to shape
 * instead of bytes.
 */
export function branchOmissionNote(
  conversation: ExportableConversation,
  visible: { omitted: number; resolved: boolean },
): string | null {
  if (visible.resolved) {
    if (visible.omitted <= 0) return null;
    const turns = visible.omitted === 1 ? '1 message' : `${visible.omitted} messages`;
    return (
      `This transcript follows the branch shown in the app. ${turns} on other ` +
      `branches (edited or regenerated alternatives) are NOT included. Export as ` +
      `JSON to keep the full branch structure.`
    );
  }

  // Unresolved: only worth saying if there is in fact a fork to misrepresent.
  if (countBranches(conversation.messages) === 0) return null;
  return (
    `WARNING: this conversation contains branches (edited or regenerated turns) ` +
    `and the active branch could not be determined, so alternatives may appear ` +
    `below as consecutive turns rather than as the single conversation shown in ` +
    `the app. Export as JSON for the accurate structure.`
  );
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

/**
 * T6: Public builds hide DoD "UNCLASSIFIED" chrome by default (D21). Real
 * markings (CUI and above) are always emitted on exported documents; the
 * absence of a marking ("UNCLASSIFIED") is stamped only when the DoD
 * compliance posture and Experimental switch are active.
 */
function shouldEmitBannerInExport(banner: string): boolean {
  return banner !== 'UNCLASSIFIED' || (HAS_DOD_POSTURE && readShowExperimentalFeatures());
}

/**
 * V6: Conversations begin with a root `system` node whose content is empty
 * unless a custom system prompt was set. Skip blank system nodes in readable
 * transcript exports (Markdown and PDF) so they don't open with an empty
 * "### System" block, while keeping non-empty system prompts and preserving
 * the full tree in restorable JSON archives.
 */
function isEmptySystemMessage(msg: ExportableMessage): boolean {
  if (msg.role !== 'system') return false;
  const { text, recoveredFrom } = extractExportContent(msg);
  return text.trim() === '' && !recoveredFrom && attachmentsOf(msg).length === 0;
}

/**
 * Format a conversation as a Markdown string, banner-marked top and bottom
 * whenever the marking is above UNCLASSIFIED or Experimental DoD compliance
 * is enabled (T6).
 * Throws MissingClassificationError if the marking cannot be determined.
 */
export function formatConversationAsMarkdown(
  conversation: ExportableConversation,
): string {
  const banner = classificationBanner(conversation.classification);
  const showBanner = shouldEmitBannerInExport(banner);
  const lines: string[] = [];

  if (showBanner) {
    // Banner marking, top of document. Repeated at the bottom, which is how a
    // marked document is marked: a reader who lands at the end still sees it.
    lines.push(banner);
    lines.push('');
  }
  lines.push(`# ${conversation.title}`);
  lines.push('');
  if (showBanner) {
    lines.push(`**Classification:** ${banner}`);
  }
  lines.push(`**Model:** ${conversation.model}`);
  lines.push(`**Created:** ${formatTimestamp(conversation.created_at)}`);
  lines.push(`**Exported:** ${formatTimestamp(new Date().toISOString())}`);
  lines.push('');
  lines.push('---');
  lines.push('');

  // P3-145: follow the branch the user is looking at, and name what that leaves
  // out. Walking the flat array rendered every edited alternative as another
  // consecutive turn.
  const visible = exportVisiblePath(conversation);
  const omissionNote = branchOmissionNote(conversation, visible);
  if (omissionNote) {
    lines.push(`> ${omissionNote}`);
    lines.push('');
    lines.push('---');
    lines.push('');
  }

  for (const msg of visible.messages) {
    if (isEmptySystemMessage(msg)) continue;
    const label = roleLabel(msg.role);
    const { text, recoveredFrom } = extractExportContent(msg);
    const time = formatTimestamp(msg.created_at);

    lines.push(`### ${label}`);
    lines.push(`*${time}*`);
    lines.push('');
    if (recoveredFrom) {
      lines.push(
        `*(recovered from ${recoveredFrom}: this turn was stored with no reply text)*`,
      );
      lines.push('');
    }

    // P3-122: name the files this turn carried.
    //
    // Deliberately NOT embedded. A Markdown transcript is a readable rendering,
    // not an archive; base64 pasted into it makes a file that is worse at both
    // jobs, and the restorable archive already exists (the JSON envelope, which
    // carries the ids these names point at). What the transcript must not do is
    // stay quiet -- a filename with no caveat beside it reads like a link, so
    // the absence is stated in the same breath as the name.
    const attachments = attachmentsOf(msg);
    if (attachments.length > 0) {
      lines.push(
        '**Attachments** (file contents are *not included* in a Markdown export; export as JSON to keep the references):',
      );
      lines.push('');
      for (const a of attachments) {
        const size = humanBytes(a.sizeBytes);
        const id = a.fileId ? ` (id \`${a.fileId}\`)` : '';
        lines.push(`- \`${a.name}\` - ${a.mimeType}${size ? `, ${size}` : ''}${id}`);
      }
      lines.push('');
    }

    lines.push(text);
    lines.push('');
    lines.push('---');
    lines.push('');
  }

  if (showBanner) {
    lines.push(banner);
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * Build the nested message tree the export envelope carries.
 *
 * Messages whose parent is not in the list (paged loading, a pruned branch) are
 * promoted to roots rather than dropped -- an export that silently loses turns
 * is the same failure class as one that cannot be read back.
 */
function buildExportTree(
  messages: ExportableMessage[],
  rootId: string | null | undefined,
): ExportTreeNode[] {
  const present = new Set(messages.map((m) => m.id));
  const childrenOf = new Map<string, ExportableMessage[]>();
  const roots: ExportableMessage[] = [];

  for (const msg of messages) {
    const parent = msg.parent_id;
    if (!parent || !present.has(parent)) {
      roots.push(msg);
    } else {
      const bucket = childrenOf.get(parent);
      if (bucket) bucket.push(msg);
      else childrenOf.set(parent, [msg]);
    }
  }

  const makeShell = (msg: ExportableMessage): ExportTreeNode => {
    const { text, recoveredFrom } = extractExportContent(msg);
    const metadata = recoveredFrom
      ? { ...(msg.metadata ?? {}), content_recovered_from: recoveredFrom }
      : (msg.metadata ?? undefined);

    const node: ExportTreeNode = {
      id: msg.id,
      role: msg.role,
      content: { type: 'text', text },
      created_at: msg.created_at,
    };
    if (msg.parent_id && present.has(msg.parent_id)) node.parent_id = msg.parent_id;
    if (msg.model) node.model = msg.model;
    if (typeof msg.tokens_input === 'number') node.tokens_input = msg.tokens_input;
    if (typeof msg.tokens_output === 'number') node.tokens_output = msg.tokens_output;
    if (typeof msg.cost === 'number') node.cost = msg.cost;
    if (metadata && Object.keys(metadata).length > 0) node.metadata = metadata;
    return node;
  };

  // Iterative tree assembly (same linear-chain depth protection as BranchTree
  // P0-295): a 10,000-message unbranched conversation is a depth-10,000 chain,
  // so recursive descent throws RangeError: Maximum call stack size exceeded.
  const buildSubtree = (rootMsg: ExportableMessage, seen: Set<string>): ExportTreeNode => {
    const rootNode = makeShell(rootMsg);
    seen.add(rootMsg.id);
    const stack: Array<{ msg: ExportableMessage; node: ExportTreeNode }> = [
      { msg: rootMsg, node: rootNode },
    ];
    while (stack.length > 0) {
      const { msg, node } = stack.pop()!;
      const kids = childrenOf.get(msg.id);
      if (!kids || kids.length === 0) continue;
      const childNodes: ExportTreeNode[] = [];
      for (const kid of kids) {
        if (seen.has(kid.id)) continue;
        seen.add(kid.id);
        const childNode = makeShell(kid);
        childNodes.push(childNode);
        stack.push({ msg: kid, node: childNode });
      }
      if (childNodes.length > 0) node.children = childNodes;
    }
    return rootNode;
  };

  const seen = new Set<string>();
  if (rootId) {
    const root = messages.find((m) => m.id === rootId);
    if (root) {
      const tree = [buildSubtree(root, seen)];
      // Anything not reachable from the declared root is still the user's data.
      for (const orphan of roots) {
        if (!seen.has(orphan.id)) tree.push(buildSubtree(orphan, seen));
      }
      return tree;
    }
  }

  const tree: ExportTreeNode[] = [];
  for (const r of roots) {
    if (!seen.has(r.id)) tree.push(buildSubtree(r, seen));
  }
  return tree;
}

function countBranches(messages: ExportableMessage[]): number {
  const childCount = new Map<string, number>();
  for (const msg of messages) {
    if (msg.parent_id) {
      childCount.set(msg.parent_id, (childCount.get(msg.parent_id) ?? 0) + 1);
    }
  }
  let count = 0;
  for (const c of childCount.values()) if (c > 1) count++;
  return count;
}

/**
 * Format a conversation as the canonical export envelope.
 *
 * This is schema-compatible with Go's chat.ExportEnvelope (version "1.0"),
 * which is what chat.ImportJSON -- and therefore POST /conversations/import --
 * accepts. The previous shape (`_format: 'rigrun-export-v1'`, flat messages, no
 * classification) was accepted by nothing.
 */
export function formatConversationAsJSON(
  conversation: ExportableConversation,
): string {
  const exportData = {
    version: EXPORT_SCHEMA_VERSION,
    exported_at: new Date().toISOString(),
    conversation: {
      id: conversation.id,
      title: conversation.title,
      model: conversation.model,
      classification: storedClassification(conversation.classification),
      created_at: conversation.created_at,
      updated_at: conversation.updated_at,
      messages: buildExportTree(conversation.messages, conversation.root_id),
      active_path: conversation.active_path ?? [],
      metadata: {
        total_tokens: conversation.total_tokens ?? 0,
        total_cost: conversation.total_cost ?? 0,
        message_count: conversation.messages.length,
        branch_count: countBranches(conversation.messages),
      },
    },
  };

  return JSON.stringify(exportData, null, 2);
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

/** A rule the width of the text column, used to separate turns. */
const PDF_RULE = '-'.repeat(PDF_LINE_CHARS);

/**
 * The document body, as logical lines, before wrapping and pagination.
 *
 * Deliberately the same editorial decisions as formatConversationAsMarkdown:
 * the same recovered-content note, the same attachment caveat. Two renderings
 * of one conversation that disagree about what it contained is the defect
 * class this whole file exists to close, so they are kept saying the same
 * things.
 *
 * Throws MissingClassificationError if the marking cannot be determined --
 * before any bytes exist, exactly as the other formatters do.
 */
export function formatConversationAsPdfLines(
  conversation: ExportableConversation,
): PdfLine[] {
  const banner = classificationBanner(conversation.classification);
  const showBanner = shouldEmitBannerInExport(banner);
  const lines: PdfLine[] = [];

  lines.push({ text: conversation.title, bold: true });
  lines.push({ text: '' });
  if (showBanner) {
    lines.push({ text: `Classification: ${banner}` });
  }
  lines.push({ text: `Model:          ${conversation.model}` });
  lines.push({ text: `Created:        ${formatTimestamp(conversation.created_at)}` });
  lines.push({ text: `Exported:       ${formatTimestamp(new Date().toISOString())}` });
  // P3-145: the same branch resolution the Markdown transcript uses. Counting
  // and rendering the flat array made a PDF of a conversation that never
  // happened -- and the count is part of the claim, so it moves too.
  const visible = exportVisiblePath(conversation);
  const omissionNote = branchOmissionNote(conversation, visible);
  const renderableMessages = visible.messages.filter((m) => !isEmptySystemMessage(m));

  lines.push({ text: `Messages:       ${renderableMessages.length}` });
  lines.push({ text: '' });
  lines.push({ text: PDF_RULE });
  lines.push({ text: '' });

  if (omissionNote) {
    lines.push({ text: omissionNote });
    lines.push({ text: '' });
    lines.push({ text: PDF_RULE });
    lines.push({ text: '' });
  }

  for (const msg of renderableMessages) {
    const { text, recoveredFrom } = extractExportContent(msg);
    lines.push({
      text: `${roleLabel(msg.role)}  -  ${formatTimestamp(msg.created_at)}`,
      bold: true,
    });
    lines.push({ text: '' });

    if (recoveredFrom) {
      lines.push({
        text: `(recovered from ${recoveredFrom}: this turn was stored with no reply text)`,
      });
      lines.push({ text: '' });
    }

    // P3-122: name the files this turn carried, with the same caveat the
    // Markdown transcript carries. A PDF is a rendering, not an archive.
    const attachments = attachmentsOf(msg);
    if (attachments.length > 0) {
      lines.push({
        text:
          'Attachments (file contents are NOT included in a PDF export; ' +
          'export as JSON to keep the references):',
        bold: true,
      });
      for (const a of attachments) {
        const size = humanBytes(a.sizeBytes);
        const id = a.fileId ? ` (id ${a.fileId})` : '';
        lines.push({ text: `  - ${a.name} - ${a.mimeType}${size ? `, ${size}` : ''}${id}` });
      }
      lines.push({ text: '' });
    }

    for (const bodyLine of text.split('\n')) lines.push({ text: bodyLine });
    lines.push({ text: '' });
    lines.push({ text: PDF_RULE });
    lines.push({ text: '' });
  }

  return lines;
}

/**
 * Render a conversation to real PDF bytes.
 *
 * The classification banner is drawn at the top AND bottom of every page, which
 * is what marking a document means and something no export in this product did
 * before: the Markdown transcript marks the file, this marks each page of it.
 *
 * Characters the built-in PDF fonts cannot draw are replaced with a visible
 * `[U+XXXX]` rather than dropped, and the file says so about itself. Counting
 * them requires knowing the body first, so the note is measured in a first pass
 * and inserted before the document is built.
 */
export function renderConversationAsPdf(
  conversation: ExportableConversation,
): PdfBuildResult {
  const lines = formatConversationAsPdfLines(conversation);

  let substituted = 0;
  const samples: string[] = [];
  for (const line of lines) {
    const { unmappable } = substituteUnmappable(line.text);
    for (const [ch, n] of unmappable) {
      substituted += n;
      // Named by code point, not printed raw: the whole reason it is in this
      // list is that the page cannot draw it, and printing it here would only
      // produce another [U+XXXX] -- and be counted a second time.
      const code = `U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;
      if (samples.length < 4 && !samples.includes(code)) samples.push(code);
    }
  }

  if (substituted > 0) {
    // Inserted after the header block and its rule, so it is the first thing
    // read after the metadata rather than buried at the end.
    const ruleIdx = lines.findIndex((l) => l.text === PDF_RULE);
    const insertAt = ruleIdx >= 0 ? ruleIdx + 2 : Math.min(9, lines.length);
    lines.splice(insertAt, 0, {
      text:
        `NOTE: ${substituted} character(s) in this conversation ` +
        `(${samples.join(', ')}) cannot be drawn with the built-in PDF fonts ` +
        'and appear below as [U+XXXX]. Export as Markdown or JSON to keep them.',
    });
    lines.splice(insertAt + 1, 0, { text: '' });
  }

  const banner = classificationBanner(conversation.classification);
  return buildPdf({
    title: conversation.title,
    banner: shouldEmitBannerInExport(banner) ? banner : '',
    lines,
  });
}

/**
 * The first lines of the PDF, exactly as they will be laid out on the page.
 *
 * The dialog's PDF tab used to preview generateExportPreview() -- a "[User] ..."
 * digest that resembled nothing the export produced, on a tab whose export
 * could not run at all. A preview has to be the file.
 */
export function generatePdfPreview(
  conversation: ExportableConversation,
  maxLines = 24,
): string {
  const out: string[] = [];
  for (const line of formatConversationAsPdfLines(conversation)) {
    for (const piece of wrapPdfLine(substituteUnmappable(line.text).text)) {
      out.push(piece);
      if (out.length >= maxLines) return out.join('\n') + '\n...';
    }
  }
  return out.join('\n');
}

// P3-146: generateExportPreview() lived here -- a "[User] ..." digest that no
// export format produced. Its only caller was the PDF tab's preview, which
// showed it while that tab's Download button could not write a file at all, so
// the pane resembled neither the file nor a failure. generatePdfPreview()
// above replaced it and it is deleted rather than left exported with no
// callers, which is how it became a preview of nothing in the first place.

// P0-160: the save primitive lives in @/lib/save-blob because six other
// download sites in this app have the identical packaged-shell defect and can
// adopt it with one import. Re-exported here so export's own callers and tests
// keep a single entry point.
export {
  saveBlob,
  ExportSaveError,
  ExportSaveUnsupportedError,
  type ExportSaveOutcome,
} from '@/lib/save-blob';

/**
 * Sanitize a title for use as a filename.
 */
export function sanitizeFilename(title: string): string {
  const cleaned = title
    .replace(/[^a-zA-Z0-9_\- ]/g, '')
    .replace(/\s+/g, '_')
    .slice(0, 80)
    .toLowerCase();

  // SIDE-M08: a title made entirely of characters this strips — "???", "***",
  // or any non-Latin script — sanitizes to an empty string or to nothing but
  // separators, and the export is then saved as ".md" or "___.md". Fall back to
  // a name that at least says what the file is.
  if (!/[a-z0-9]/.test(cleaned)) {
    return 'conversation_export';
  }
  return cleaned;
}

/**
 * Perform a classification check before export. Returns the check result.
 * Callers should inspect `allowed` and `requiresEncryption` before proceeding.
 *
 * W5-ExportShare: SIDE-C01 fix -- classification gate on export.
 */
export { classificationCheckForExport } from '@/lib/classification-guard';
export type { ClassificationCheckResult } from '@/lib/classification-guard';

// ---------------------------------------------------------------------------
// Encrypted envelope (cross-language wire format)
// ---------------------------------------------------------------------------
//
// Identical to go-server/internal/chat/export_encrypted.go. Both producers write
// v2; both readers accept v1 and v2. Change one side and the other must change
// with it -- the Go test TestImportEncrypted_DesktopClientEnvelope decrypts a
// fixture written by this code and fails if they drift.
//
//   v1: 0x01 || salt(32) || nonce(12) || ciphertext+tag   (iterations = 100000)
//   v2: 0x02 || iterations(uint32 BE) || salt(32) || nonce(12) || ciphertext+tag

const ENC_VERSION_V1 = 0x01;
const ENC_VERSION_V2 = 0x02;
const ENC_PBKDF2_ITERATIONS = 210_000;
const ENC_PBKDF2_ITERATIONS_V1 = 100_000;
const ENC_MIN_ITERATIONS = 100_000;
const ENC_MAX_ITERATIONS = 10_000_000;
const ENC_SALT_LEN = 32;
const ENC_NONCE_LEN = 12;

async function deriveAesKey(
  passphrase: string,
  salt: Uint8Array,
  iterations: number,
  usage: 'encrypt' | 'decrypt',
): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: salt as unknown as BufferSource,
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    [usage],
  );
}

/**
 * Encrypt text into the RigRun encrypted-export envelope (v2).
 * Returns the raw bytes, which is exactly what POST /conversations/import and
 * chat.ImportEncrypted expect as the request body.
 */
export async function encryptToRigRunEnvelope(
  plaintext: string,
  passphrase: string,
): Promise<Uint8Array> {
  if (!passphrase) throw new Error('passphrase must not be empty');

  const salt = crypto.getRandomValues(new Uint8Array(ENC_SALT_LEN));
  const nonce = crypto.getRandomValues(new Uint8Array(ENC_NONCE_LEN));
  const key = await deriveAesKey(passphrase, salt, ENC_PBKDF2_ITERATIONS, 'encrypt');

  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce as unknown as BufferSource },
      key,
      new TextEncoder().encode(plaintext),
    ),
  );

  const out = new Uint8Array(1 + 4 + ENC_SALT_LEN + ENC_NONCE_LEN + ciphertext.length);
  let off = 0;
  out[off] = ENC_VERSION_V2;
  off += 1;
  new DataView(out.buffer).setUint32(off, ENC_PBKDF2_ITERATIONS, false);
  off += 4;
  out.set(salt, off);
  off += ENC_SALT_LEN;
  out.set(nonce, off);
  off += ENC_NONCE_LEN;
  out.set(ciphertext, off);
  return out;
}

/**
 * Decrypt a RigRun encrypted-export envelope (v1 or v2) back to its plaintext.
 * A wrong passphrase and a corrupted file are indistinguishable to the GCM tag
 * check by design, and are reported as one error rather than guessed between.
 */
export async function decryptRigRunEnvelope(
  data: Uint8Array,
  passphrase: string,
): Promise<string> {
  if (!passphrase) throw new Error('passphrase must not be empty');
  if (data.length < 1) throw new Error('invalid encrypted export format');

  let iterations: number;
  let off: number;
  switch (data[0]) {
    case ENC_VERSION_V1:
      iterations = ENC_PBKDF2_ITERATIONS_V1;
      off = 1;
      break;
    case ENC_VERSION_V2: {
      if (data.length < 1 + 4 + ENC_SALT_LEN + ENC_NONCE_LEN + 1) {
        throw new Error('invalid encrypted export format');
      }
      iterations = new DataView(
        data.buffer,
        data.byteOffset,
        data.byteLength,
      ).getUint32(1, false);
      if (iterations < ENC_MIN_ITERATIONS || iterations > ENC_MAX_ITERATIONS) {
        throw new Error(
          `invalid encrypted export format: iteration count ${iterations} outside the permitted range`,
        );
      }
      off = 1 + 4;
      break;
    }
    default:
      throw new Error(
        `invalid encrypted export format: unsupported version ${data[0]}`,
      );
  }

  if (data.length < off + ENC_SALT_LEN + ENC_NONCE_LEN + 1) {
    throw new Error('invalid encrypted export format');
  }

  const salt = data.slice(off, off + ENC_SALT_LEN);
  const nonce = data.slice(off + ENC_SALT_LEN, off + ENC_SALT_LEN + ENC_NONCE_LEN);
  const ciphertext = data.slice(off + ENC_SALT_LEN + ENC_NONCE_LEN);

  const key = await deriveAesKey(passphrase, salt, iterations, 'decrypt');
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce as unknown as BufferSource },
      key,
      ciphertext as unknown as BufferSource,
    );
  } catch {
    throw new Error('decryption failed: wrong passphrase or corrupted data');
  }
  return new TextDecoder().decode(plain);
}

/** True when the bytes are an encrypted export rather than plaintext JSON.
 *  Mirrors the server's sniff: a JSON export always starts with '{'. */
export function isEncryptedExport(data: Uint8Array): boolean {
  return data.length > 0 && data[0] !== 0x7b /* '{' */;
}

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

/**
 * Thrown when an export could not be entered into the audit chain.
 *
 * Its own class because it is not an export failure in the ordinary sense --
 * the file was renderable and the user was allowed to have it. What failed is
 * the record, and the product's answer to that is to not write the file.
 */
/**
 * Thrown when an encrypted export is asked for as a PDF.
 *
 * P3-146, and the same reasoning as P0-101's format pinning: the encrypted
 * envelope exists so the file can be restored, and only the JSON archive can
 * be. Encrypting a rendering produces a file that decrypts successfully into
 * something the importer refuses -- the failure arrives long after the
 * passphrase is forgotten.
 */
export class EncryptedPdfError extends Error {
  constructor() {
    super(
      'An encrypted export is written as the restorable JSON archive, not as a PDF. ' +
        'Export the PDF without encryption, or export JSON to keep it restorable.',
    );
    this.name = 'EncryptedPdfError';
  }
}

export class ExportNotRecordedError extends Error {
  constructor(detail: string) {
    super(
      `Export blocked: it could not be recorded in the audit log (${detail}). ` +
        'A file that leaves the application has to be accounted for, so nothing was written.',
    );
    this.name = 'ExportNotRecordedError';
  }
}

/**
 * Thrown when this BUILD cannot export at all, as opposed to this export
 * failing.
 */
export class ExportUnavailableError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'ExportUnavailableError';
  }
}

/**
 * Why this build cannot export, or null when it can.
 *
 * P0-149. The demo build is a real deployment -- .github/workflows/
 * deploy-demo.yml publishes it to GitHub Pages -- and it has no server. Its
 * whole backend is lib/demo-fetch-interceptor.ts, an in-page fetch shim, and
 * that shim has no route for /conversations/{id}/export/record: an unmatched
 * path there logs "[demo] unmatched POST" and answers 404. P0-103 makes the
 * audit record a GATE, so a 404 means the export is refused -- correctly.
 *
 * It never got that far. Demo conversations are seeded as demo-conv-1..6 and
 * minted as `demo-${Date.now()}-${n}` (lib/demo-conversation-manager.ts), and
 * validateConversationId() accepts only a UUID or conv_ + 16 hex. So every
 * Download click in the published demo threw
 * `Invalid conversation ID format: "demo-conv-1". Expected UUID or conv_
 * prefix.` -- a sentence about a regex, shown to a stranger evaluating the
 * product, for a button that could never have worked.
 *
 * The answer is NOT to widen the id guard (it is the path-traversal defence,
 * SIDE-H04) and NOT to stub a demo audit record: a record written into a page
 * that is discarded on refresh is not a tamper-evident record, and forging one
 * to make the button light up is precisely the fallback P0-103 exists to
 * forbid. A capability is proven by a completed round-trip or it is not
 * offered, so the demo says so, up front, in the dialog.
 *
 * This is deliberately NOT "the browser". Browser mode against a real backend
 * exports end to end -- verified under `next dev` in plain Chromium: the POST
 * reaches the server and the file downloads. Only the serverless build is out.
 */
export function exportUnavailableReason(): string | null {
  if (!DEMO_MODE) return null;
  return (
    'Export is unavailable in the demo. Exports are recorded in a tamper-evident audit log before any file is written, and the demo runs entirely in this page with no server to record to. Install RigRun to export a conversation.'
  );
}

/**
 * Enter a client-rendered export into the tamper-evident audit chain.
 *
 * P0-103, and the reason it needed a new endpoint at all.
 *
 * The Go handler at /conversations/{id}/export logged its exports with
 * `log.Printf("[AUDIT] ...")` -- stdout, not the hash-chained audit.log -- and
 * fixing that alone would have changed nothing observable here, because THIS
 * module never calls it. JSON, Markdown and the encrypted archive are all built
 * in the renderer and handed to the browser through URL.createObjectURL. No
 * request, no record, and the product's primary export path was structurally
 * incapable of ever producing one.
 *
 * So the call is made explicitly, and it is a GATE, not a notification: it runs
 * before a byte is written and a failure stops the export. That ordering is
 * what makes the audit coverage real rather than advisory -- deleting this call
 * does not quietly lose an audit record, it breaks the export and the tests
 * that assert the order.
 *
 * The passphrase is deliberately absent from the payload. The record says an
 * encrypted file was written; it is not a key escrow.
 */
async function recordExport(
  conversation: ExportableConversation,
  format: ExportFormat,
  encrypted: boolean,
): Promise<void> {
  const safeId = sanitizeConversationIdForAPI(conversation.id);
  let res: Response;
  try {
    res = await apiFetchRaw(`/conversations/${safeId}/export/record`, {
      method: 'POST',
      body: JSON.stringify({
        format,
        encrypted,
        message_count: conversation.messages.length,
        // Sent so the server can record a disagreement with its own store. The
        // server does not take this value; it reads the marking itself.
        classification: conversation.classification,
        rendered_by: 'desktop',
      }),
    });
  } catch (err) {
    throw new ExportNotRecordedError(err instanceof Error ? err.message : String(err));
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new ExportNotRecordedError(`${res.status} ${body || res.statusText}`);
  }
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

/**
 * Export a conversation client-side.
 *
 * When a passphrase is supplied the file is the encrypted JSON archive
 * regardless of the format tab: an encrypted Markdown blob would decrypt to
 * something the importer cannot restore, which is the shredder this fix exists
 * to remove. The dialog pins the format to JSON when encryption is required so
 * the file is never something other than what the user was shown.
 *
 * P0-103: the export is recorded in the audit chain BEFORE anything is written.
 * See recordExport.
 *
 * P0-160: RETURNS THE OUTCOME. A caller must not treat "it did not throw" as
 * "a file exists" -- that is precisely what the export dialog did while
 * nothing was being written at all. `cancelled` means the user dismissed the
 * native save dialog: not a success, not an error, and it has to be rendered
 * as neither. Anything that actually went wrong throws.
 */
export async function exportConversationLocally(
  conversation: ExportableConversation,
  format: ExportFormat,
  passphrase?: string,
): Promise<ExportSaveOutcome> {
  // P0-149. First, because a build that cannot record an export cannot export,
  // and the refusal must not depend on how far the render gets.
  const unavailable = exportUnavailableReason();
  if (unavailable) throw new ExportUnavailableError(unavailable);

  // Throws before anything is written if the marking cannot be determined.
  classificationBanner(conversation.classification);

  const encrypted = !!passphrase && passphrase.length > 0;

  // P3-146. An encrypted PDF is the same shredder P0-101 removed: the envelope
  // would decrypt to a PDF, and the importer restores the JSON archive, not a
  // rendering. The dialog already pins the format to JSON whenever encryption
  // is required, so this is the second lock -- a caller that reaches here with
  // both is asking for a file the product cannot read back, and gets an error
  // instead of one.
  if (encrypted && format === 'pdf') {
    throw new EncryptedPdfError();
  }

  // P0-103: no record, no export. This is the first statement that can touch
  // the outside world, and it must stay ahead of every saveBlob below.
  await recordExport(conversation, encrypted ? 'json' : format, encrypted);

  const filename = sanitizeFilename(conversation.title);

  if (format === 'pdf') {
    const { bytes } = renderConversationAsPdf(conversation);
    const blob = new Blob([bytes as unknown as BlobPart], { type: 'application/pdf' });
    return saveBlob(blob, `${filename}.pdf`);
  }

  if (encrypted) {
    const envelope = await encryptToRigRunEnvelope(
      formatConversationAsJSON(conversation),
      passphrase!,
    );
    const blob = new Blob([envelope as unknown as BlobPart], {
      type: 'application/octet-stream',
    });
    return saveBlob(blob, `${filename}.rigrun-export.enc`);
  }

  const content =
    format === 'json'
      ? formatConversationAsJSON(conversation)
      : formatConversationAsMarkdown(conversation);
  const mime = format === 'json' ? 'application/json' : 'text/markdown';
  const blob = new Blob([content], { type: mime });
  return saveBlob(blob, `${filename}.${format}`);
}

/**
 * Ask the BACKEND to render a conversation. Returns the Blob it sent.
 *
 * P3-146: this used to be documented as "all formats including PDF" and was
 * called with 'pdf' by the dialog, which is why every PDF export in the
 * product's history returned
 *
 *   400 Parameter 'format' is invalid: must be 'json', 'md', or 'markdown'
 *
 * apiFetchRaw's base is /api/v1, and on that prefix the route is
 * handleExportConversation, whose formats are exactly the three the error
 * names. The pdf-capable handleExportConversationV1 is bound to /v1 only. The
 * type is narrowed to what this endpoint actually accepts so the impossible
 * call cannot be written again; PDF is rendered locally by
 * renderConversationAsPdf.
 *
 * W5-ExportShare: SIDE-H04 fix -- validate conversationId as UUID v4 and
 * use encodeURIComponent as defense in depth against path traversal.
 */
export async function exportConversationViaAPI(
  conversationId: string,
  format: 'json' | 'md' | 'markdown',
): Promise<Blob> {
  // SIDE-H04: Validate and sanitize conversationId before constructing URL
  const safeId = sanitizeConversationIdForAPI(conversationId);

  // T-34: Use apiFetchRaw which prepends the backend base URL and includes auth headers
  const res = await apiFetchRaw(
    `/conversations/${safeId}/export?format=${encodeURIComponent(format)}`,
  );
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Export failed: ${res.status} ${body || res.statusText}`);
  }
  return res.blob();
}

// ---------------------------------------------------------------------------
// "Export all data" (P3-114)
// ---------------------------------------------------------------------------

/**
 * The prefix settings-privacy-tab.tsx refuses to put in a plaintext archive.
 * Exported so the exclusion and the keys it excludes are defined together --
 * P3-114 was, in part, an exclusion whose prefix no key in the product used.
 */
export const SECURE_KEY_PREFIX = 'rigrun:secure:';

export interface FullDataExport {
  exported_at: string;
  version: string;
  /** One chat.ExportEnvelope per conversation, exactly as the server wrote it. */
  conversations: unknown[];
  /** Non-secret local settings, keyed as they are in localStorage. */
  settings: Record<string, unknown>;
}

/**
 * Thrown when "Export all data" could not collect every conversation.
 *
 * Its own class because a partial archive is the specific harm here: the
 * caption promises "all conversations", and the person clicking it is usually
 * about to wipe something. A file that looks complete and is not is worse than
 * no file, so nothing is written.
 */
export class IncompleteDataExportError extends Error {
  constructor(public readonly failures: { id: string; reason: string }[]) {
    super(
      `Export all data was stopped: ${failures.length} conversation(s) could not ` +
        `be read (${failures.map((f) => `${f.id}: ${f.reason}`).join('; ')}). ` +
        'Nothing was written, because a partial archive that claims to be ' +
        'complete is worse than none.',
    );
    this.name = 'IncompleteDataExportError';
  }
}

/**
 * The three prefixes RigRun actually writes settings under.
 *
 * FINISH.md P3-116: "Its settings filter also misses `rigrun-` and `rigrun_`
 * keys entirely." It did -- the collector matched `rigrun:` only, while the app
 * writes `rigrun-theme`, `rigrun-export-v1`, `rigrun_backend_url`,
 * `rigrun_backend_mode`, `rigrun_analytics_opt_in` and others. "Download all
 * conversations and settings" therefore omitted a whole class of the user's
 * settings without saying so.
 */
const SETTINGS_KEY_PREFIXES = ['rigrun:', 'rigrun-', 'rigrun_'] as const;

/**
 * Substrings that mark a key as holding a CREDENTIAL rather than a setting.
 *
 * This list is the reason P3-116's "just widen the prefix" is not the fix.
 * Widening the collector to `rigrun_` sweeps in `rigrun_backend_bearer_token`,
 * and widening it to `rigrun-` sweeps in the IL5 secure-storage records --
 * which would put the user's bearer token into a plaintext JSON archive that
 * the same panel then offers to download. The row asks for an export that
 * "contains what it says"; it does not ask for one that contains the user's
 * credentials.
 *
 * Matched case-insensitively on the key NAME, and the check is a denylist by
 * necessity (settings keys are open-ended, so an exact allowlist would have to
 * be edited for every new preference and would silently drop the ones nobody
 * remembered). It is therefore deliberately BROAD: a setting wrongly withheld
 * from an export is an inconvenience, a credential wrongly included is a
 * disclosure, and those costs are not symmetric.
 */
const CREDENTIAL_KEY_MARKERS = [
  'secure',
  'token',
  'secret',
  'password',
  'passphrase',
  'credential',
  'bearer',
  'apikey',
  'api_key',
  'api-key',
  'privatekey',
  'private_key',
  'private-key',
] as const;

/** True when a localStorage key looks like it holds a credential. */
export function isCredentialKey(key: string): boolean {
  const lowered = key.toLowerCase();
  return CREDENTIAL_KEY_MARKERS.some((marker) => lowered.includes(marker));
}

/** Local settings, minus anything that looks like a credential. */
export function collectLocalSettings(): Record<string, unknown> {
  const settings: Record<string, unknown> = {};
  if (typeof localStorage === 'undefined') return settings;
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (
      !key ||
      !SETTINGS_KEY_PREFIXES.some((prefix) => key.startsWith(prefix)) ||
      key.startsWith(SECURE_KEY_PREFIX) ||
      isCredentialKey(key)
    ) {
      continue;
    }
    const raw = localStorage.getItem(key);
    try {
      settings[key] = JSON.parse(raw ?? '');
    } catch {
      settings[key] = raw;
    }
  }
  return settings;
}

/** One page of the conversation list, as the backend returns it. */
interface ConversationPage {
  items: { id: string }[];
  next_cursor: string | null;
}

/** Conversations requested per page. The server caps `limit` at 100. */
const CONVERSATION_PAGE_LIMIT = 50;

/**
 * Pages this loop will fetch before it refuses to keep going.
 *
 * At {@link CONVERSATION_PAGE_LIMIT} that is 25,000 conversations. It is a
 * runaway guard, NOT a supported ceiling -- reaching it throws, because see
 * {@link ConversationEnumerationError}.
 */
const MAX_CONVERSATION_PAGES = 500;

/**
 * The enumeration could not be completed, so the caller does not have "all".
 *
 * FINISH.md P0-920. This exists because the two callers of
 * {@link listAllConversationIds} are "Export all data" and "Delete all
 * conversations", and for both of those a SHORT LIST IS WORSE THAN AN ERROR:
 * a short export is a backup that silently omits most of the corpus, and a
 * short delete empties the sidebar while leaving conversations on disk. The
 * old loop's two failure exits -- a stalled cursor and an exhausted page
 * bound -- both `break`/fell through to `return ids`, which is the one
 * behaviour neither caller can survive.
 */
export class ConversationEnumerationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConversationEnumerationError';
  }
}

/**
 * Every conversation id the server has for this user, paged.
 *
 * FINISH.md P3-116, second instance. This loop was written inside
 * `exportAllConversations` to fix "Export all data returns almost none of it":
 * the store's `conversations` array holds ONE PAGE OF 50, so any control that
 * iterates it and calls itself "all" is wrong past the fiftieth conversation.
 *
 * It is a shared function now because the SAME mistake was still live one
 * control over -- "Delete all conversations" iterated
 * `useConversationStore.conversations` and therefore deleted at most 50, then
 * emptied the sidebar and reported success. Two controls, one caption word
 * ("all"), one paging rule; leaving the second to re-derive it is how the first
 * one got written.
 *
 * FINISH.md P0-920 -- AND THE PARAGRAPH ABOVE DID NOT PREVENT THE THIRD ONE.
 * The fix it describes sent `?limit=50&cursor=<id>`. The handler that serves
 * GET /api/v1/conversations reads **`after`** (`parseChatCursor`,
 * `go-server/internal/server/chat_handlers.go:51`); nothing in the Go tree
 * reads `cursor` on this route. So every request returned PAGE ONE with the
 * same non-empty `next_cursor`, the loop ran its full bound -- 500 HTTP
 * requests -- and returned the same 50 ids 500 times over. Someone backing up
 * before wiping a machine got 50 conversations and a success message.
 *
 * The parameter name was RE-DERIVED here while
 * {@link CONVERSATION_CURSOR_PARAM} -- the correct spelling, with the same
 * reasoning attached -- already existed in `stores/conversationStore.ts`. A
 * third spelling is the defect, so this imports the constant, and
 * `scripts/paging-contract-gate.mjs` fails the build if that constant stops
 * naming a parameter the Go handler for this route actually reads. Prose above
 * a loop is not a mechanism; that gate is.
 *
 * Two loud exits replace the two silent ones:
 *   - A STALLED CURSOR. The server says "there is more" and the page adds no
 *     id we did not already have. That is the exact signature of a parameter
 *     the server ignores, and `conversationStore.loadMoreConversations` already
 *     refuses on it rather than spinning.
 *   - AN EXHAUSTED BOUND. Returning a truncated list from a function named
 *     "all" is the defect this entry is about, one order of magnitude up.
 *
 * @throws {ConversationEnumerationError} rather than returning a partial list.
 */
export async function listAllConversationIds(): Promise<string[]> {
  const ids: string[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < MAX_CONVERSATION_PAGES; page++) {
    const path: string = cursor
      ? `/conversations?limit=${CONVERSATION_PAGE_LIMIT}&${CONVERSATION_CURSOR_PARAM}=${encodeURIComponent(cursor)}`
      : `/conversations?limit=${CONVERSATION_PAGE_LIMIT}`;
    const result: ConversationPage = await apiFetch<ConversationPage>(path);
    const items = result.items ?? [];

    let added = 0;
    for (const item of items) {
      if (!item?.id || seen.has(item.id)) continue;
      seen.add(item.id);
      ids.push(item.id);
      added++;
    }

    // Truthiness, not `?? null`: Go declares `NextCursor` with `omitempty`
    // (internal/chat/types.go:209), so on the last page the key is ABSENT, and
    // its zero value is `""`. Both mean "no more". This is the same rule
    // `pageCursorState` states in conversationStore.ts.
    const next = result.next_cursor ? String(result.next_cursor) : null;
    if (!next || items.length === 0) return ids;

    if (added === 0) {
      throw new ConversationEnumerationError(
        // The REQUEST, not a reconstruction of it. A message that re-derives
        // the parameter name prints the spelling the code MEANT to send, which
        // on the one failure this detector exists for is the wrong one -- and
        // the wrong spelling is the whole answer.
        `Conversation paging stalled: the server reported more conversations but ` +
          `returned ${items.length} already-known items for GET ${path}. ` +
          `Stopped after ${ids.length} of an unknown total rather than reporting a partial list as complete.`,
      );
    }
    cursor = next;
  }
  throw new ConversationEnumerationError(
    `Conversation paging did not terminate within ${MAX_CONVERSATION_PAGES} pages ` +
      `(${ids.length} ids so far). Refusing to treat a truncated list as complete.`,
  );
}

/**
 * Every conversation, with its messages, plus local settings.
 *
 * P3-114. This used to be a map producing `id`, `title`, `created_at` and
 * `updated_at` -- no messages -- with message content included for the ACTIVE
 * conversation alone, under a caption reading "Download all conversations and
 * settings as a JSON archive". Someone backing up before a wipe kept the open
 * chat and lost everything else, and the file gave no sign of it.
 *
 * The whole list is paged (the store holds one page of 50), and each
 * conversation is fetched through the server's own exporter, so every entry is
 * a chat.ExportEnvelope carrying its classification and full message tree --
 * the same shape POST /conversations/import reads back, and the same shape the
 * single-conversation export writes. The server audits each one.
 */
export async function exportAllConversations(
  onProgress?: (done: number, total: number) => void,
): Promise<FullDataExport> {
  const ids = await listAllConversationIds();

  const conversations: unknown[] = [];
  const failures: { id: string; reason: string }[] = [];

  for (const id of ids) {
    try {
      const blob = await exportConversationViaAPI(id, 'json');
      conversations.push(JSON.parse(await blob.text()));
    } catch (err) {
      failures.push({ id, reason: err instanceof Error ? err.message : String(err) });
    }
    onProgress?.(conversations.length + failures.length, ids.length);
  }

  if (failures.length > 0) throw new IncompleteDataExportError(failures);

  return {
    exported_at: new Date().toISOString(),
    version: EXPORT_SCHEMA_VERSION,
    conversations,
    settings: collectLocalSettings(),
  };
}

// ---------------------------------------------------------------------------
// Import (the read-back)
// ---------------------------------------------------------------------------

export interface ImportedConversationResult {
  id: string;
  title: string;
  classification: string;
  source_id: string;
  messages_imported: number;
}

/**
 * Restore an exported file, plaintext or encrypted, into a new conversation.
 *
 * The file is posted byte for byte -- no repackaging -- which is what
 * handleImportConversation documents as the contract. This is the endpoint's
 * first client caller: before this, every export from every dialog was one-way.
 */
export async function importExportFile(
  data: Uint8Array,
  passphrase?: string,
): Promise<ImportedConversationResult> {
  const encrypted = isEncryptedExport(data);
  if (encrypted && !passphrase) {
    throw new Error(
      'This export is encrypted. A passphrase is required to restore it.',
    );
  }

  const res = await apiFetchRaw('/conversations/import', {
    method: 'POST',
    body: data as unknown as BodyInit,
    skipContentType: true,
    headers: {
      'Content-Type': encrypted ? 'application/octet-stream' : 'application/json',
      ...(encrypted && passphrase ? { 'X-Import-Passphrase': passphrase } : {}),
    },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Import failed: ${res.status} ${body || res.statusText}`);
  }
  return (await res.json()) as ImportedConversationResult;
}

/**
 * Read an exported file back into the export envelope WITHOUT a server round
 * trip. Used by the round-trip test and by any caller that needs to inspect a
 * file (for example to show its classification) before restoring it.
 */
export async function readExportFile(
  data: Uint8Array,
  passphrase?: string,
): Promise<{
  version: string;
  exported_at: string;
  conversation: Record<string, unknown>;
}> {
  const text = isEncryptedExport(data)
    ? await decryptRigRunEnvelope(data, passphrase ?? '')
    : new TextDecoder().decode(data);
  const parsed = JSON.parse(text) as {
    version: string;
    exported_at: string;
    conversation: Record<string, unknown>;
  };
  if (parsed.version !== EXPORT_SCHEMA_VERSION) {
    throw new Error(
      `unsupported export version: ${parsed.version} (expected ${EXPORT_SCHEMA_VERSION})`,
    );
  }
  return parsed;
}
