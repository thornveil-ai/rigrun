// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useEffect, useImperativeHandle, useRef, forwardRef } from 'react';
import { useEditor, EditorContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Placeholder from '@tiptap/extension-placeholder';
import { sanitizeMessageText } from '@rigrun/shared/sanitize';
// Link and Underline are bundled in StarterKit v3.19+ and configured there.

// Pasted plain text longer than this (chars) is captured as a .txt attachment
// rather than inserted into the editor — keeps the input usable and routes the
// content through the backend's file ingest instead of bloating the prompt.
const LARGE_PASTE_THRESHOLD = 8000;

// ---------------------------------------------------------------------------
// TiptapEditor
//
// WYSIWYG rich-text editor built on Tiptap (ProseMirror). Provides visual
// formatting (bold, italic, underline, code, headings, lists) with keyboard
// shortcuts. Exports content as markdown on send.
// ---------------------------------------------------------------------------

export interface TiptapEditorHandle {
  /** Get content as markdown string. */
  getMarkdown: () => string;
  /** Get content as plain text. */
  getText: () => string;
  /** Clear the editor. */
  clear: () => void;
  /** Focus the editor. */
  focus: () => void;
  /** Check if editor has content. */
  isEmpty: () => boolean;
  /** Toggle bold. */
  toggleBold: () => void;
  /** Toggle italic. */
  toggleItalic: () => void;
  /** Toggle underline. */
  toggleUnderline: () => void;
  /** Toggle inline code. */
  toggleCode: () => void;
  /** Toggle heading. */
  toggleHeading: () => void;
  /** Toggle bullet list. */
  toggleBulletList: () => void;
  /** Insert link. */
  setLink: (url: string) => void;
  /** Check if a mark/node is active. */
  isActive: (name: string) => boolean;
  /** Insert text at cursor position. */
  insertText: (text: string) => void;
  /** Set content from markdown (replaces everything). */
  setContent: (markdown: string) => void;
  /** Get plain text before the cursor. */
  getTextBeforeCursor: () => string;
  /** Replace characters before cursor with new text. */
  replaceBeforeCursor: (charCount: number, newText: string) => void;
}

interface TiptapEditorProps {
  placeholder?: string;
  disabled?: boolean;
  onEnterSend?: () => void;
  onChange?: (hasContent: boolean) => void;
  onTextUpdate?: (text: string) => void;
  onSelectionUpdate?: () => void;
  onFilePaste?: (files: File[]) => void;
  /** Called when ArrowUp is pressed in an empty editor (for input history). */
  onArrowUp?: () => void;
  /**
   * Called once the underlying editor exists and the imperative handle can
   * actually do something (FINISH.md P0-1643).
   *
   * WHY THIS IS NEEDED AND A NULL-CHECK IS NOT. `useEditor` is created with
   * `immediatelyRender: false`, so on the first commit `editor` is null --
   * but `useImperativeHandle` has already published a handle object closing
   * over that null. So `ref.current` is NON-NULL and every method on it is a
   * silent no-op: `setContent` returns without setting, `isEmpty` answers
   * true, `getMarkdown` answers ''.
   *
   * A parent that restores a draft on mount therefore succeeds as far as it
   * can tell and puts nothing on screen. That is exactly how a backend
   * restart came to eat a user's message: the gate takeover unmounts the chat
   * tree, the composer remounts, the restore fires into a handle that cannot
   * act, and its effect -- keyed on the conversation id, which did not change
   * -- never runs again.
   *
   * Guarding on `ref.current` cannot find this. The parent has to be told
   * WHEN, not asked WHETHER.
   */
  onReady?: () => void;
  className?: string;
}

/**
 * Convert Tiptap HTML to simplified markdown.
 *
 * EXPORTED FOR THE TEST, and the reason is worth a line: this function IS the
 * outbound message (`rich-input-container` sends `editor.getMarkdown()`), and
 * the cases that matter most are multi-PARAGRAPH documents, which the editor's
 * own `setContent` cannot build -- it escapes its input and turns newlines into
 * `<br>`. Driving the editor therefore cannot reach the `p` arm at all, so the
 * function is exercised directly. `p3-57`'s tests still drive the real editor
 * for everything the editor can produce. FINISH.md P3-63.
 */
export function htmlToMarkdown(html: string): string {
  const div = document.createElement('div');
  div.innerHTML = html;
  return nodeToMarkdown(div).trim();
}

function nodeToMarkdown(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    // FINISH.md P3-57. This used to end with
    //
    //     return text.replace(/</g, '&lt;').replace(/>/g, '&gt;');
    //
    // for every text node outside a code/pre ancestor. This function IS the
    // outbound message — `rich-input-container` sends `editor.getMarkdown()` —
    // so every `<`, `>`, `Vec<T>`, `<=`, shell redirect and XML snippet reached
    // the model as entities, was persisted that way, and was fed to the title
    // generator that way. Invisible in the app, because the bubble renders the
    // payload back through markdown to HTML.
    //
    // The escape is DELETED rather than moved downstream, because a decode pass
    // cannot be correct: `&` and `"` passed through raw, so `&lt;` on the wire
    // was ambiguous between a typed `<` and a typed `&lt;`.
    //
    // The round-trip hazard the old comment named is real, and it is at the
    // OTHER end — `setContent` interpolates a restored draft into an HTML
    // string. It is escaped there now, which is both correct and total; see the
    // note on `setContent`. The code/pre carve-out goes with it: there is no
    // longer anything for it to except.
    return node.textContent ?? '';
  }

  if (node.nodeType !== Node.ELEMENT_NODE) return '';

  const el = node as HTMLElement;
  const tag = el.tagName.toLowerCase();
  const children = Array.from(el.childNodes).map(nodeToMarkdown).join('');

  switch (tag) {
    case 'strong':
    case 'b':
      return `**${children}**`;
    case 'em':
    case 'i':
      return `*${children}*`;
    case 'u':
      return children; // underline has no markdown equiv, pass through
    case 'code':
      return `\`${children}\``;
    case 'pre':
      return `\n\`\`\`\n${el.textContent ?? ''}\n\`\`\`\n`;
    case 'h1':
      return `# ${children}\n`;
    case 'h2':
      return `## ${children}\n`;
    case 'h3':
      return `### ${children}\n`;
    case 'a': {
      const href = el.getAttribute('href') ?? '';
      return `[${children}](${href})`;
    }
    case 'ul':
      return `\n${children}`;
    case 'ol':
      return `\n${children}`;
    case 'li': {
      const parent = el.parentElement;
      if (parent?.tagName.toLowerCase() === 'ol') {
        const index = Array.from(parent.children).indexOf(el) + 1;
        return `${index}. ${children}\n`;
      }
      return `- ${children}\n`;
    }
    case 'p': {
      if (children.trim() === '') return '\n';
      // FINISH.md P3-63 (3). This emitted ONE newline, and markdown joins two
      // lines separated by a single newline into one paragraph -- so every
      // paragraph break in the composer arrived at the model, and in the
      // transcript, FLATTENED into the line above it.
      //
      // It became load-bearing rather than cosmetic in the same change as
      // [[P3-1951]]: filtering at paste means a multi-line paste is now
      // inserted as one paragraph per line, so a pasted code block or a pasted
      // list would have gone out as a single run-on line. The fix for one row
      // would have created an instance of the other.
      //
      // Shift+Enter is NOT this case -- Tiptap emits a `<br>`, which the `br`
      // arm already serialises as a markdown hard break (two trailing spaces).
      // `htmlToMarkdown` trims, so a single-paragraph message is unchanged.
      return `${children}\n\n`;
    }
    case 'br':
      return '  \n'; // Two trailing spaces = markdown hard line break
    case 'blockquote':
      return children
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => `> ${l}`)
        .join('\n') + '\n';
    case 'hr':
      return '\n---\n';
    default:
      return children;
  }
}

/**
 * The content a paste is allowed to put into the composer.
 *
 * FINISH.md P3-1951. Exported, and a pure function, for one reason: the paste
 * itself cannot be driven in jsdom without a live ProseMirror view, so a test
 * that tried would be testing Tiptap. This is the whole of the decision the
 * owner took -- filter, then split -- in a shape a test can put a payload
 * through and read the answer of.
 *
 * SPLIT INTO PARAGRAPHS rather than inserted as one text node: a newline inside
 * a ProseMirror text node collapses to a space, which would quietly destroy
 * every pasted code block. An empty line becomes an empty paragraph, because
 * dropping it would silently reflow the paste.
 */
export function filteredPasteContent(
  text: string,
): Array<{ type: 'paragraph'; content?: Array<{ type: 'text'; text: string }> }> {
  return sanitizeMessageText(text)
    .split(/\r\n|\r|\n/)
    .map((line) =>
      line
        ? { type: 'paragraph' as const, content: [{ type: 'text' as const, text: line }] }
        : { type: 'paragraph' as const },
    );
}

export const TiptapEditor = forwardRef<TiptapEditorHandle, TiptapEditorProps>(
  function TiptapEditor(
    {
      placeholder = 'Send a message...',
      disabled = false,
      onEnterSend,
      onChange,
      onTextUpdate,
      onSelectionUpdate,
      onFilePaste,
      onArrowUp,
      onReady,
      className,
    },
    ref,
  ) {
    // Use a ref so the Placeholder plugin closure always reads the latest value
    const placeholderRef = useRef(placeholder);
    placeholderRef.current = placeholder;

    const editor = useEditor({
      immediatelyRender: false,
      extensions: [
        StarterKit.configure({
          heading: { levels: [1, 2, 3] },
          codeBlock: { HTMLAttributes: { class: 'tiptap-code-block' } },
          code: { HTMLAttributes: { class: 'tiptap-inline-code' } },
          link: {
            openOnClick: false,
            HTMLAttributes: { class: 'tiptap-link' },
          },
        }),
        Placeholder.configure({ placeholder: () => placeholderRef.current }),
      ],
      editorProps: {
        attributes: {
          class: `tiptap-editor ${className ?? ''}`,
          'data-testid': 'message-textarea',
          'aria-label': 'Message input',
          role: 'textbox',
          'aria-multiline': 'true',
        },
        handleKeyDown: (_view, event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
            // Don't send if we're in a list or code block
            if (editor?.isActive('bulletList') || editor?.isActive('orderedList') || editor?.isActive('codeBlock')) {
              return false; // let Tiptap handle it (new list item / new line)
            }
            event.preventDefault();
            onEnterSend?.();
            return true;
          }
          // ArrowUp in empty editor → recall last sent message
          if (event.key === 'ArrowUp' && !event.shiftKey && editor?.isEmpty) {
            onArrowUp?.();
            return true;
          }
          return false;
        },
        handlePaste: (_view, event) => {
          // FINISH.md P3-1951. This guard used to read
          // `if (!event.clipboardData || !onFilePaste) return false;`, which
          // made EVERY branch below conditional on a file callback the text
          // filter has nothing to do with. A composer mounted without
          // `onFilePaste` -- and that is an optional prop -- would have taken
          // the native path and rendered the spoofed text, so the fix would
          // have been live on one mounting of this component and absent on
          // another. The file branches keep their own guard; the text filter
          // needs only a clipboard.
          if (!event.clipboardData) return false;

          const files: File[] = [];
          for (let i = 0; onFilePaste && i < event.clipboardData.items.length; i++) {
            const item = event.clipboardData.items[i];
            if (item.kind === 'file') {
              const file = item.getAsFile();
              if (file) files.push(file);
            }
          }

          if (onFilePaste && files.length > 0) {
            event.preventDefault();
            onFilePaste(files);
            return true;
          }

          // Large text paste → capture as a .txt attachment instead of dumping a
          // wall of text into the editor (which wedges the input and bloats the
          // sent prompt). Routes through the normal file-ingest path.
          const pastedText = event.clipboardData.getData('text/plain');
          if (onFilePaste && pastedText && pastedText.length > LARGE_PASTE_THRESHOLD) {
            event.preventDefault();
            const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
            // FINISH.md P3-1952. This path turns a paste into a .txt File and
            // hands it to file ingest, so the exact payload P0-1681 closes on
            // the composer path used to reach the model UNFILTERED by being
            // LARGER -- the size threshold was the only thing deciding which
            // path a paste took, and therefore whether it was filtered.
            //
            // Filtered HERE, at the point the bytes are captured, rather than
            // inside ingest: this is where the paste stops being clipboard
            // content and becomes a document, and it is the only place that
            // knows the two branches came from one keystroke.
            //
            // NOT closed by this, and named rather than implied: text
            // EXTRACTED from a file the user actually chose (a .docx, a PDF)
            // takes the same ingest path and is not covered here. That is a
            // different surface with a different boundary, and pretending one
            // line covered it would be the vacuous half of this row.
            const file = new File([sanitizeMessageText(pastedText)], `pasted-text-${stamp}.txt`, {
              type: 'text/plain',
            });
            onFilePaste([file]);
            return true;
          }

          // FINISH.md P3-1951 -- OWNER DECISION, TAKEN 2026-09-21: FILTER AT
          // PASTE, AND ACCEPT LOSING NATIVE HTML PASTE.
          //
          // This line used to read `return false // Let Tiptap handle text/HTML
          // paste natively`. [[P0-1681]] filters at `sendMessage`, which is the
          // right boundary for the store, the model and the transcript -- and
          // it means that between pasting and pressing Enter, the EDITOR
          // rendered the spoofed text. A bidi override that reads as innocent
          // text in the composer is precisely the deception the filter exists
          // to prevent, and the person being deceived is the user.
          //
          // WHAT THIS COSTS, because it is a real trade and not a free win:
          // formatting, links and lists pasted from other applications no
          // longer survive. Every paste is plain text from here on. That is the
          // decision; it is not an oversight, and reverting it reopens the row.
          //
          // The lines are split into paragraphs rather than inserted as one
          // text node, because a newline inside a ProseMirror text node
          // collapses to a space -- which would quietly destroy every pasted
          // code block, a much bigger loss than the formatting above.
          if (pastedText && editor) {
            event.preventDefault();
            editor.commands.insertContent(filteredPasteContent(pastedText));
            return true;
          }

          // No plain text on the clipboard, or no editor yet (the handle is
          // null before the first render -- `immediatelyRender: false`).
          // Preventing the default in that state would silently eat the paste.
          return false;
        },
      },
      onUpdate: ({ editor: e }) => {
        const text = e.getText();
        onChange?.(text.trim().length > 0);
        onTextUpdate?.(text);
        onSelectionUpdate?.();
      },
      onSelectionUpdate: () => {
        onSelectionUpdate?.();
      },
      editable: !disabled,
    });

    // Update editable state when disabled changes
    useEffect(() => {
      editor?.setEditable(!disabled);
    }, [editor, disabled]);

    // Force ProseMirror to re-render decorations when placeholder prop changes
    // (the Placeholder extension reads from placeholderRef via the function we passed)
    useEffect(() => {
      if (!editor) return;
      editor.view.dispatch(editor.state.tr);
    }, [editor, placeholder]);

    // Expose imperative handle
    useImperativeHandle(
      ref,
      () => ({
        getMarkdown: () => {
          if (!editor) return '';
          const html = editor.getHTML();
          // If content is just an empty paragraph, return empty string
          if (html === '<p></p>' || html === '') return '';
          return htmlToMarkdown(html);
        },
        getText: () => editor?.getText() ?? '',
        clear: () => {
          editor?.commands.clearContent();
        },
        focus: () => {
          editor?.commands.focus();
        },
        isEmpty: () => editor?.isEmpty ?? true,
        toggleBold: () => {
          editor?.chain().focus().toggleBold().run();
        },
        toggleItalic: () => {
          editor?.chain().focus().toggleItalic().run();
        },
        toggleUnderline: () => {
          editor?.chain().focus().toggleUnderline().run();
        },
        toggleCode: () => {
          editor?.chain().focus().toggleCode().run();
        },
        toggleHeading: () => {
          editor?.chain().focus().toggleHeading({ level: 2 }).run();
        },
        toggleBulletList: () => {
          editor?.chain().focus().toggleBulletList().run();
        },
        setLink: (url: string) => {
          if (url) {
            editor?.chain().focus().setLink({ href: url }).run();
          } else {
            editor?.chain().focus().unsetLink().run();
          }
        },
        isActive: (name: string) => editor?.isActive(name) ?? false,
        insertText: (text: string) => {
          editor?.commands.insertContent(text);
        },
        setContent: (markdown: string) => {
          if (!editor) return;
          // Set content as plain text (preserves markdown for send).
          //
          // FINISH.md P3-57. `markdown` is interpolated into an HTML STRING, so
          // this — not the serialiser — is the point where the text meets an
          // HTML parser, and it was unescaped. Measured, on a restored draft:
          //
          //     'Vec<T>'                   ->  'Vec'          (tag swallowed)
          //     '<config enabled="true"/>' ->  ''             (whole line gone)
          //     '<b>hi</b>'                ->  bold "hi"      (markup injected)
          //     'Tom &amp; Jerry'          ->  'Tom & Jerry'  (entity decoded)
          //
          // So the draft the user came back to was not the draft they left, and
          // the loss was silent. Escaping HERE is exact: the text is escaped
          // once, the parser reverses it once, and `getMarkdown` reads the
          // original characters back out of the document.
          //
          // `&` MUST be first, or it re-escapes the entities the other two
          // introduce; and the escaping MUST run before the newline
          // substitution, or it turns the `<br>` markers into visible text.
          const asHtml = markdown
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/\n/g, '<br>');
          editor.commands.setContent(`<p>${asHtml}</p>`);
        },
        getTextBeforeCursor: () => {
          if (!editor) return '';
          const { from } = editor.state.selection;
          return editor.state.doc.textBetween(0, from, '\n');
        },
        replaceBeforeCursor: (charCount: number, newText: string) => {
          if (!editor) return;
          const { from } = editor.state.selection;
          editor
            .chain()
            .focus()
            .deleteRange({ from: from - charCount, to: from })
            .insertContent(newText)
            .run();
        },
      }),
      [editor],
    );

    // P0-1643. Announce the transition from "handle exists but does nothing"
    // to "handle works".
    //
    // `onReady` IS in the dependency list, and the once-guard is what makes
    // that safe: a caller passing an inline arrow re-runs this effect on every
    // render and the guard returns immediately. The mirror-into-a-ref shape
    // used elsewhere in this file would avoid the re-run and costs a
    // `react-hooks/refs` error for writing a ref during render -- a new
    // baseline entry, which this effort does not add.
    const announcedReadyRef = useRef(false);
    useEffect(() => {
      if (!editor || announcedReadyRef.current) return;
      announcedReadyRef.current = true;
      onReady?.();
    }, [editor, onReady]);

    return (
      <>
        <EditorContent editor={editor} />
        <style>{tiptapStyles}</style>
      </>
    );
  },
);

const tiptapStyles = `
/* Base editor styles */
.tiptap-editor {
  color: var(--c-text-primary);
  caret-color: var(--c-accent);
  font-size: 0.875rem;
  line-height: 1.5rem;
  padding: 0.75rem 1rem;
  min-height: 2.75rem;
  max-height: 9rem;
  overflow-y: auto;
  outline: none;
  width: 100%;
}

.tiptap-editor:focus {
  outline: none;
}

/* Placeholder */
.tiptap-editor p.is-editor-empty:first-child::before {
  content: attr(data-placeholder);
  color: var(--c-text-tertiary);
  float: left;
  height: 0;
  pointer-events: none;
}

/* Typography */
.tiptap-editor p {
  margin: 0;
}

.tiptap-editor p + p {
  margin-top: 0.25rem;
}

/* Bold */
.tiptap-editor strong {
  font-weight: 700;
  color: var(--c-text-primary);
}

/* Italic */
.tiptap-editor em {
  font-style: italic;
}

/* Underline */
.tiptap-editor u {
  text-decoration: underline;
  text-underline-offset: 2px;
}

/* Inline code */
.tiptap-editor .tiptap-inline-code,
.tiptap-editor code {
  background: rgba(77, 172, 176, 0.15);
  color: var(--c-accent);
  padding: 0.125rem 0.375rem;
  border-radius: 0.25rem;
  font-family: 'JetBrains Mono', 'Fira Code', monospace;
  font-size: 0.8125rem;
}

/* Code block */
.tiptap-editor .tiptap-code-block,
.tiptap-editor pre {
  background: var(--c-bg-primary);
  border: 1px solid var(--c-bg-hover);
  border-radius: 0.5rem;
  padding: 0.75rem 1rem;
  margin: 0.375rem 0;
  overflow-x: auto;
  font-family: 'JetBrains Mono', 'Fira Code', monospace;
  font-size: 0.8125rem;
  line-height: 1.4;
}

.tiptap-editor pre code {
  background: none;
  padding: 0;
  color: var(--c-text-primary);
}

/* Headings */
.tiptap-editor h1 {
  font-size: 1.25rem;
  font-weight: 700;
  color: var(--c-text-primary);
  margin: 0.375rem 0 0.25rem;
}

.tiptap-editor h2 {
  font-size: 1.125rem;
  font-weight: 600;
  color: var(--c-text-primary);
  margin: 0.375rem 0 0.25rem;
}

.tiptap-editor h3 {
  font-size: 1rem;
  font-weight: 600;
  color: var(--c-text-primary);
  margin: 0.25rem 0 0.125rem;
}

/* Lists */
.tiptap-editor ul {
  list-style: disc;
  padding-left: 1.25rem;
  margin: 0.25rem 0;
}

.tiptap-editor ol {
  list-style: decimal;
  padding-left: 1.25rem;
  margin: 0.25rem 0;
}

.tiptap-editor li {
  margin: 0.125rem 0;
}

.tiptap-editor li::marker {
  color: var(--c-accent);
}

/* Links */
.tiptap-editor .tiptap-link,
.tiptap-editor a {
  color: var(--c-accent);
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
}

/* Blockquote */
.tiptap-editor blockquote {
  border-left: 3px solid var(--c-accent);
  padding-left: 0.75rem;
  margin: 0.375rem 0;
  color: var(--c-text-secondary);
}

/* Horizontal rule */
.tiptap-editor hr {
  border: none;
  border-top: 1px solid var(--c-bg-hover);
  margin: 0.5rem 0;
}

/* Scrollbar */
.tiptap-editor::-webkit-scrollbar {
  width: 4px;
}

.tiptap-editor::-webkit-scrollbar-thumb {
  background: var(--c-bg-hover);
  border-radius: 2px;
}

.tiptap-editor::-webkit-scrollbar-track {
  background: transparent;
}
`;
