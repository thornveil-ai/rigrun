// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Right-click context menu
//
// Electron ships NO context menu. Without an explicit handler, right-clicking
// anywhere in the app does nothing at all — no copy, no paste, no select-all.
// Every user who has ever used a desktop app expects those, and their absence
// reads as "this app is broken" rather than "this feature was not built".
//
// Keyboard accelerators (Ctrl+C / Ctrl+V) work because the application menu
// registers them, which masks the gap during development — you only notice
// when you reach for the mouse.
//
// Design notes:
//   * The menu is CONTEXTUAL. It shows what applies to what was actually
//     right-clicked: an editable field gets the full edit set, selected text
//     gets Copy, a link gets link actions, an image gets image actions.
//     Showing a permanently-greyed "Paste" over a chat transcript is noise.
//   * Roles are used instead of hand-rolled handlers wherever Electron has
//     one (`copy`, `paste`, `selectAll`, …). Roles route through the
//     webContents' native edit pipeline, so they respect focus, IME
//     composition, and undo history — a manual clipboard.writeText() does not.
//   * Spellcheck suggestions are surfaced when the platform offers them,
//     since this app has a large free-text input.
// ---------------------------------------------------------------------------

import { app, BrowserWindow, clipboard, Menu, MenuItemConstructorOptions, shell } from 'electron';
import type { ContextMenuParams, WebContents } from 'electron';
import log from 'electron-log';
import { evaluateEgressLogged } from './egress-policy';

/** Max characters of link text to show inline in a menu label. */
const LABEL_TRUNCATE = 48;

function truncate(value: string, max = LABEL_TRUNCATE): string {
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function buildTemplate(
  contents: WebContents,
  params: ContextMenuParams,
): MenuItemConstructorOptions[] {
  const template: MenuItemConstructorOptions[] = [];
  const hasSelection = params.selectionText.trim().length > 0;

  // --- spellcheck suggestions ------------------------------------------------
  // These go FIRST: when a misspelling is right-clicked, the correction is
  // overwhelmingly the intended action.
  if (params.misspelledWord && params.dictionarySuggestions.length > 0) {
    for (const suggestion of params.dictionarySuggestions.slice(0, 5)) {
      template.push({
        label: suggestion,
        click: () => contents.replaceMisspelling(suggestion),
      });
    }
    template.push({ type: 'separator' });
    template.push({
      label: 'Add to dictionary',
      click: () => contents.session.addWordToSpellCheckerDictionary(params.misspelledWord),
    });
    template.push({ type: 'separator' });
  }

  // --- link actions ----------------------------------------------------------
  if (params.linkURL) {
    template.push(
      {
        label: 'Open link in browser',
        click: () => {
          // Same guard the renderer's window-open handler uses: only http(s)
          // reaches the OS. A context menu must not become the one place a
          // file:// or custom-scheme URL escapes to the shell.
          try {
            const parsed = new URL(params.linkURL);
            if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
              void shell.openExternal(params.linkURL);
            } else {
              log.warn(`context-menu: refused to open non-http(s) link ${parsed.protocol}`);
            }
          } catch {
            log.warn('context-menu: refused to open unparseable link');
          }
        },
      },
      {
        label: 'Copy link address',
        click: () => clipboard.writeText(params.linkURL),
      },
      { type: 'separator' },
    );
  }

  // --- image actions ---------------------------------------------------------
  if (params.mediaType === 'image' && params.srcURL) {
    template.push(
      {
        label: 'Copy image',
        click: () => contents.copyImageAt(params.x, params.y),
      },
      {
        label: 'Copy image address',
        click: () => clipboard.writeText(params.srcURL),
      },
      { type: 'separator' },
    );
  }

  // --- edit actions ----------------------------------------------------------
  if (params.isEditable) {
    template.push(
      { role: 'undo', enabled: params.editFlags.canUndo },
      { role: 'redo', enabled: params.editFlags.canRedo },
      { type: 'separator' },
      { role: 'cut', enabled: params.editFlags.canCut },
      { role: 'copy', enabled: params.editFlags.canCopy },
      { role: 'paste', enabled: params.editFlags.canPaste },
      // Paste-and-match-style matters in a chat app: pasting from a browser
      // otherwise drags styling into the composer.
      { role: 'pasteAndMatchStyle', enabled: params.editFlags.canPaste },
      { type: 'separator' },
      { role: 'selectAll' },
    );
  } else if (hasSelection) {
    template.push({ role: 'copy' });

    // P0-96: this item puts the SELECTED TEXT of the document into a URL and
    // hands it to a third-party search engine. It is a main-process shell
    // action, so it sits above the CSP connect-src allowlist, the renderer's
    // classification guard and the server's offline mode — none of which can
    // see it, let alone stop it. It is gated here or it is not gated at all.
    const egress = evaluateEgressLogged('content-search', 'context-menu:search-the-web');
    if (egress.allowed) {
      template.push({
        label: `Search the web for “${truncate(params.selectionText)}”`,
        click: () => {
          // Re-checked at click time: the menu was built from a snapshot of
          // policy, and the classification can change under a popped menu.
          const atClick = evaluateEgressLogged('content-search', 'context-menu:search-the-web:click');
          if (!atClick.allowed) return;
          const q = encodeURIComponent(params.selectionText.trim());
          void shell.openExternal(`https://duckduckgo.com/?q=${q}`);
        },
      });
    } else {
      // Shown-but-disabled rather than hidden: a user who right-clicks
      // expecting web search should learn that the policy removed it, not
      // conclude the app is broken.
      template.push({
        label: `Web search blocked — ${egress.reason ?? 'not permitted'}`,
        enabled: false,
      });
    }

    template.push({ type: 'separator' }, { role: 'selectAll' });
  } else {
    // Nothing selected, nothing editable — still offer Select All so the menu
    // is never empty, plus navigation for a page-level right-click.
    template.push({ role: 'selectAll' });
  }

  // --- developer affordances -------------------------------------------------
  // Only unpackaged. Shipping "Inspect element" to end users invites the
  // renderer-inspection surface that production DevTools is disabled to avoid.
  if (!app.isPackaged) {
    template.push(
      { type: 'separator' },
      {
        label: 'Inspect element',
        click: () => contents.inspectElement(params.x, params.y),
      },
      { role: 'reload' },
    );
  }

  return template;
}

/**
 * Attach the context menu to a window's webContents.
 *
 * Safe to call more than once per window: the previous listener is removed
 * first, so a reload or a re-attach cannot stack duplicate menus.
 */
export function attachContextMenu(win: BrowserWindow): void {
  const contents = win.webContents;
  contents.removeAllListeners('context-menu');

  contents.on('context-menu', (_event, params) => {
    try {
      const template = buildTemplate(contents, params);
      if (template.length === 0) return;
      Menu.buildFromTemplate(template).popup({ window: win });
    } catch (err) {
      // A context menu must never take the app down.
      log.error(`context-menu: failed to build menu — ${(err as Error).message}`);
    }
  });
}
