// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { ipcMain, BrowserWindow, dialog, shell, app } from 'electron';
import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import log from 'electron-log';
import { assertTrustedSender } from './security';
import { resolveDataDir, isDataDirRedirected, DATA_DIR_ENV_VAR } from '../data-dir';

/** One generated file destined for disk. */
export interface ProjectFile {
  /** Project-relative path, forward-slashed, e.g. "cmd/server/main.go". */
  path: string;
  content: string;
}

/**
 * What a `file:saveProject` request did. FINISH.md P0-168.
 *
 * This was `{ root: string | null; written; rejected }`, and `root === null`
 * carried four different meanings out of the handler at once: the user
 * dismissed the folder picker, no window was attached to the request, the
 * renderer sent an empty file list, and — combined with the renderer's own
 * early returns — the feature was unavailable in this build. P0-160 removed
 * exactly this conflation from `file:saveFile`; this channel kept it because
 * nothing was reaching it (see P0-168), so nobody ever had to tell the cases
 * apart. Reviving the feature means fixing the shape at the same time, not
 * shipping a capability that answers "null" to four different questions.
 *
 * Same three tags as `SaveFileOutcome`, same rule: a cancel is not a success
 * and is not an error.
 */
export type SaveProjectOutcome =
  | {
      status: 'written';
      /** Directory the user chose. */
      root: string;
      written: string[];
      /** Files refused, with the reason. Never silently dropped. */
      rejected: { path: string; reason: string }[];
    }
  | { status: 'cancelled' }
  | { status: 'failed'; reason: string };

/**
 * Resolve a model-supplied relative path against the chosen root, or return
 * null if it is not safe to write.
 *
 * The Go server already sanitizes these paths, but this is a distinct trust
 * boundary: the renderer could be compromised, or a future caller could reach
 * this handler without passing through the server. A function that writes
 * attacker-influenced paths to arbitrary disk locations must validate at the
 * point of use, so the check is repeated here deliberately rather than
 * inherited.
 *
 * The final containment test is done on the RESOLVED path, which is what
 * actually catches traversal — symlink-free string checks alone can be fooled
 * by encodings and by Windows short names.
 */
export function resolveProjectFilePath(root: string, rel: string): string | null {
  if (typeof rel !== 'string') return null;
  const trimmed = rel.trim();
  if (!trimmed || trimmed.length > 200) return null;

  // Reject control characters and NUL outright.
  for (const ch of trimmed) {
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return null;
  }

  const normalized = trimmed.replace(/\\/g, '/');
  if (normalized.startsWith('/')) return null;
  if (/^[a-zA-Z]:/.test(normalized)) return null;
  if (normalized.split('/').includes('..')) return null;

  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, ...normalized.split('/').filter((s) => s && s !== '.'));

  // Containment: the target must sit under the root, not merely share a prefix
  // with it ("/home/user/proj" must not admit "/home/user/proj-evil").
  if (target !== resolvedRoot && !target.startsWith(resolvedRoot + path.sep)) return null;
  if (target === resolvedRoot) return null;

  return target;
}

/**
 * What happened to a `file:saveFile` request. Three tags, because the old
 * `Promise<string | null>` shape said the same thing ("null") about a user who
 * pressed Cancel and about a write that threw, and a renderer that cannot tell
 * those apart will pick one of them and be wrong half the time. FINISH.md
 * P0-160.
 */
export type SaveFileOutcome =
  | { status: 'written'; path: string }
  | { status: 'cancelled' }
  | { status: 'failed'; reason: string };

/**
 * Reduce a renderer-supplied filename to a bare, safe basename, or null if
 * nothing usable is left.
 *
 * This is a SUGGESTION for the save dialog, not a destination -- the user
 * chooses where the bytes land -- but `defaultPath` accepts a path, so a
 * renderer that sent "../../.ssh/authorized_keys" would pre-aim the dialog at
 * somewhere the user did not mean to be. Strip to a basename and keep the
 * decision entirely with the person looking at the dialog.
 */
export function safeSuggestedFilename(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 200) return null;
  for (const ch of trimmed) {
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return null;
  }
  // Windows and POSIX separators both, then the drive-letter head.
  const base = trimmed.replace(/\\/g, '/').split('/').pop() ?? '';
  const cleaned = base.replace(/^[a-zA-Z]:/, '').trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return null;
  // Characters Windows refuses in a filename; the dialog would reject the
  // default path outright and show nothing rather than say why.
  if (/[<>:"|?*]/.test(cleaned)) return null;
  return cleaned;
}

/** Dialog filters for a suggested filename, keyed off its extension. */
export function filtersForFilename(filename: string): Electron.FileFilter[] {
  const ext = (filename.split('.').pop() ?? '').toLowerCase();
  const named: Record<string, string> = {
    pdf: 'PDF Documents',
    json: 'JSON Files',
    md: 'Markdown Files',
    enc: 'RigRun Encrypted Export',
    txt: 'Text Files',
    csv: 'CSV Files',
    zip: 'Zip Archives',
  };
  const all: Electron.FileFilter = { name: 'All Files', extensions: ['*'] };
  if (!ext || !named[ext]) return [all];
  return [{ name: named[ext], extensions: [ext] }, all];
}

/**
 * The user-facing directories `file:showInFolder` is willing to open.
 *
 * FINISH.md P3-316(1). `app.getPath()` THROWS for a name the platform cannot
 * resolve — a profile with no Downloads folder, a redirected shell folder, a
 * locked-down or roaming Windows profile, a headless Linux session with no XDG
 * user dirs. The five calls were bare, so on such a profile the whole
 * expression threw, the exception escaped `isAllowedShowPath`, escaped the
 * handler, and `file:showInFolder` REJECTED.
 *
 * That is the wrong direction for a guard. A whitelist that cannot enumerate
 * its whitelist has learned nothing about the path it was asked to judge; the
 * safe answer is "no", not "crash". Turning a refusal into a hard IPC failure
 * also hands the renderer an error where it expected a quiet decline, and makes
 * an unusual profile look like a broken app.
 *
 * Each root is resolved independently and a failure is LOGGED, never swallowed:
 * "we could not check Desktop" is a real thing to know when a Reveal button
 * starts declining. An empty result is itself logged at warn — every path will
 * then be refused, which is correct and must not be silent.
 */
function allowedShowRoots(): string[] {
  const names = ['downloads', 'documents', 'desktop', 'temp', 'userData'] as const;
  const roots: string[] = [];
  for (const name of names) {
    try {
      const dir = app.getPath(name);
      if (dir) roots.push(path.resolve(dir));
    } catch (err) {
      // Not fatal and not hidden. One unresolvable folder narrows the
      // whitelist; it does not break the guard.
      log.warn(
        `showInFolder: this profile cannot resolve the "${name}" directory ` +
          `(${err instanceof Error ? err.message : String(err)}); it is excluded from the allow-list.`,
      );
    }
  }
  if (roots.length === 0) {
    log.warn(
      'showInFolder: NONE of the user-facing directories could be resolved on this profile, ' +
        'so every path will be refused. This is a refusal, not a failure — the handler declines ' +
        'rather than rejecting.',
    );
  }
  return roots;
}

/**
 * The directory a save dialog should OPEN at, or null if this profile can name
 * none.
 *
 * FINISH.md P0-1201. Both dialogs in this module passed a bare filename as
 * `defaultPath`, and a relative `defaultPath` is resolved against the PROCESS
 * WORKING DIRECTORY. A packaged app inherits that from whatever launched it,
 * so the wave-57 packaged lane measured a 123,865-byte conversation export and
 * an 11-byte probe written into `C:\Windows\System32`, plus a second dialog
 * enumerated as `Save As` / `Enabled: False` behind `Location is not
 * available`. The handler answered `{status:'written'}` with a System32 path.
 * Nothing about the export CONTENT was wrong; only where it was offered.
 *
 * ONE LADDER, TWO CALLERS, AND DELIBERATELY NOT A PARAMETER. `file:saveFile`
 * and `file:saveProject` had the identical defect. Handing each of them its own
 * directory argument is how the next save dialog gets it wrong again -- the
 * duplication class this repository has filed a dozen times -- so both read
 * this function and the ladder exists once.
 *
 * ASKED, NOT ASSUMED, AND NEVER GUESSED. Every rung is `app.getPath`, i.e. the
 * platform's own answer; there is no literal path anywhere in here. P3-316(1)
 * is the same call THROWING on a profile that cannot resolve a shell folder --
 * a redirected or roaming Windows profile, a headless Linux session with no XDG
 * user dirs -- which is precisely the profile that produced this item's
 * "Location is not available". So each rung is tried independently and a
 * failure steps down rather than escaping.
 *
 * When no rung answers, the result is `null` and the caller passes no directory
 * at all: the dialog then opens wherever the OS decides, which is the old
 * behaviour. That is worse than a real directory and better than a literal path
 * invented here, which would be a guess stated as a destination.
 *
 * Resolved per call, not memoised. A roaming profile can mount its shell
 * folders after launch, and a directory cached at module load would never see
 * them.
 */
export function defaultSaveDirectory(): string | null {
  const names = ['downloads', 'documents', 'home'] as const;
  for (const name of names) {
    try {
      const dir = app.getPath(name);
      if (dir) return path.resolve(dir);
    } catch (err) {
      log.warn(
        `defaultSaveDirectory: this profile cannot resolve the "${name}" directory ` +
          `(${err instanceof Error ? err.message : String(err)}); trying the next one.`,
      );
    }
  }
  log.warn(
    'defaultSaveDirectory: could not resolve ANY user-facing directory on this profile, ' +
      'so the save dialog will open wherever the OS defaults — which for a process ' +
      'launched from a system directory is that system directory (FINISH.md P0-1201).',
  );
  return null;
}

/**
 * Validate that a file path is within safe, user-facing directories.
 *
 * Never throws. See `allowedShowRoots` for why that is the fix and not merely
 * defensive coding.
 */
export function isAllowedShowPath(filePath: string): boolean {
  let resolved: string;
  try {
    resolved = path.resolve(filePath);
  } catch {
    // An unresolvable path is not a path we will open.
    return false;
  }
  return allowedShowRoots().some(
    (root) => resolved === root || resolved.startsWith(root + path.sep),
  );
}

export function registerFileHandlers(): void {
  /**
   * Write bytes to a user-chosen path via the native save dialog, and SAY WHAT
   * HAPPENED.
   *
   * FINISH.md P0-160. This replaces `file:savePdf`, which had ZERO renderer
   * callers for its entire life. `window.ts` recorded, as the reason it
   * installs no `will-download` handler, that "PDF downloads are handled via
   * IPC (file:savePdf)" -- they were not. Every export format, PDF included,
   * went through export-utils' `downloadBlob()`: `URL.createObjectURL` plus a
   * synthetic `<a download>` click. In a browser that is a download. In the
   * packaged shell the page is served from the custom `app://` scheme, the
   * click throws nothing, no `will-download` fires, and NO FILE IS WRITTEN.
   * The renderer could not tell, so it reported success. Verified on the
   * installed 0.2.0 artefact: the blob URL was minted as
   * `blob:app://localhost/3b70b0c5-...`, `a.click()` returned cleanly, and
   * nothing appeared in Downloads, Desktop, Documents, the profile, the install
   * tree or %TEMP%.
   *
   * ONE channel, not one per format. The old handler was named and filtered for
   * PDF, which is exactly why JSON and Markdown were never given one: a
   * format-shaped channel invites a second format-shaped channel, and the two
   * that were never written are the two nobody added. This takes a suggested
   * filename and bytes and derives the dialog's filter from the extension.
   *
   * The return type is the other half of the fix. `null` for "the user
   * cancelled" and `null` for "the write blew up" are the same conflation that
   * let silence read as success, so the three outcomes are three tags. A
   * failure is REPORTED, never swallowed: the renderer turns it into an Error
   * the dialog prints.
   */
  ipcMain.handle(
    'file:saveFile',
    async (event, filename: string, data: Uint8Array): Promise<SaveFileOutcome> => {
      assertTrustedSender(event);
      const win = BrowserWindow.fromWebContents(event.sender);
      if (!win) return { status: 'failed', reason: 'no window is attached to this request' };

      const suggested = safeSuggestedFilename(filename);
      if (!suggested) {
        return { status: 'failed', reason: `unusable filename: ${JSON.stringify(String(filename))}` };
      }
      if (!(data instanceof Uint8Array) && !Buffer.isBuffer(data)) {
        return { status: 'failed', reason: 'no bytes were supplied' };
      }

      let result: Electron.SaveDialogReturnValue;
      try {
        // P0-1201. `suggested` alone is RELATIVE, and a relative defaultPath is
        // resolved against the process working directory. See
        // `defaultSaveDirectory` for what that cost.
        const startIn = defaultSaveDirectory();
        result = await dialog.showSaveDialog(win, {
          defaultPath: startIn ? path.join(startIn, suggested) : suggested,
          filters: filtersForFilename(suggested),
        });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        log.error(`saveFile: dialog failed for ${suggested}: ${reason}`);
        return { status: 'failed', reason };
      }

      // A user who dismisses the dialog has not failed and has not succeeded.
      // It is its own answer and it travels as one.
      if (result.canceled || !result.filePath) return { status: 'cancelled' };

      try {
        await writeFile(result.filePath, Buffer.from(data));
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        log.error(`saveFile: write failed for ${result.filePath}: ${reason}`);
        return { status: 'failed', reason };
      }

      log.info(`saveFile: wrote ${result.filePath} (${data.length} bytes)`);
      return { status: 'written', path: result.filePath };
    },
  );

  /**
   * Write a generated multi-file project to a user-chosen directory, preserving
   * its directory structure.
   *
   * This is what turns a set of artifacts into an actual project on disk: the
   * browser download path can only emit flat files with mangled names, so
   * without this a one-shot generated application has to be reassembled by
   * hand, file by file.
   *
   * Returns which files were written and which were refused. A refusal is
   * reported, never swallowed — a partial project that claims success is worse
   * than a clear list of what did not make it.
   */
  ipcMain.handle(
    'file:saveProject',
    async (event, defaultName: string, files: ProjectFile[]): Promise<SaveProjectOutcome> => {
      assertTrustedSender(event);
      const win = BrowserWindow.fromWebContents(event.sender);
      // Each of these was `root: null` — indistinguishable from a cancel.
      if (!win) return { status: 'failed', reason: 'no window is attached to this request' };
      if (!Array.isArray(files) || files.length === 0) {
        return { status: 'failed', reason: 'no files were supplied' };
      }

      let result: Electron.OpenDialogReturnValue;
      try {
        // P0-1201, the second half. This picker had the identical bare-name
        // `defaultPath`, and it is the one the packaged lane enumerated as
        // `Save As` / `Enabled: False` behind "Location is not available".
        //
        // `safeSuggestedFilename` is applied HERE and not only in saveFile
        // because joining a renderer-supplied name onto a real directory is
        // what makes traversal reachable: "../../.ssh" was harmless as a bare
        // relative defaultPath and would aim the picker once there is a base.
        // Same reduction, same function, no second copy of the rule.
        const startIn = defaultSaveDirectory();
        const suggestedFolder = safeSuggestedFilename(defaultName);
        const defaultPath = suggestedFolder
          ? startIn
            ? path.join(startIn, suggestedFolder)
            : suggestedFolder
          : (startIn ?? undefined);
        result = await dialog.showOpenDialog(win, {
          title: 'Choose a folder to write the project into',
          defaultPath,
          properties: ['openDirectory', 'createDirectory'],
        });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        log.error(`saveProject: dialog failed: ${reason}`);
        return { status: 'failed', reason };
      }
      // A user who dismisses the picker has not failed and has not succeeded.
      if (result.canceled || result.filePaths.length === 0) return { status: 'cancelled' };

      const root = result.filePaths[0];
      const written: string[] = [];
      const rejected: { path: string; reason: string }[] = [];

      for (const file of files) {
        const target = resolveProjectFilePath(root, file?.path ?? '');
        if (!target) {
          rejected.push({ path: String(file?.path ?? ''), reason: 'unsafe or invalid path' });
          log.warn(`saveProject refused path: ${String(file?.path ?? '')}`);
          continue;
        }
        try {
          await mkdir(path.dirname(target), { recursive: true });
          await writeFile(target, file.content ?? '', 'utf8');
          written.push(path.relative(root, target));
        } catch (err) {
          rejected.push({ path: file.path, reason: err instanceof Error ? err.message : 'write failed' });
          log.error(`saveProject write failed for ${file.path}: ${String(err)}`);
        }
      }

      log.info(`saveProject: ${written.length} written, ${rejected.length} rejected → ${root}`);
      return { status: 'written', root, written, rejected };
    },
  );

  /**
   * Open a file's location in the system file explorer.
   */
  ipcMain.handle(
    'file:showInFolder',
    async (event, filePath: string): Promise<void> => {
      assertTrustedSender(event);
      if (!filePath || typeof filePath !== 'string') return;
      if (!isAllowedShowPath(filePath)) {
        log.warn(`Blocked showInFolder for path outside allowed directories: ${filePath}`);
        return;
      }
      shell.showItemInFolder(filePath);
    },
  );
  /**
   * WHERE THE USER'S DATA IS, and a way to go and look at it.
   *
   * FINISH.md P3-119. Five questions a privacy-motivated user asks, answered
   * from the UI alone; "where is it kept?" came back a flat No. A grep for
   * `.rigrun`, "data dir" and "reveal in" across the whole settings tree
   * returned ZERO user-facing hits, on a product whose central pitch is that
   * the data stays on your machine. The path was known to the app all along --
   * backend-process.ts hands it to the server it spawns -- and was never shown
   * to the person who owns it.
   *
   * `redirected` is not decoration. A development or test run started with
   * RIGRUN_DATA_DIR points at a DIFFERENT profile from the one a normal launch
   * uses, and a privacy panel that answered "where is my data" with a scratch
   * directory would be worse than answering nothing. The renderer says which
   * kind of run this is rather than presenting either path as "the" one.
   */
  ipcMain.handle(
    'file:getDataDir',
    async (event): Promise<{ path: string; redirected: boolean; envVar: string }> => {
      assertTrustedSender(event);
      return {
        path: resolveDataDir(),
        redirected: isDataDirRedirected(),
        envVar: DATA_DIR_ENV_VAR,
      };
    },
  );

  /**
   * Open the data directory in the system file browser.
   *
   * TAKES NO PATH. `file:showInFolder` above accepts one from the renderer and
   * has to validate it against an allow-list; this handler computes the only
   * directory it will ever open, in the main process, from the same function
   * the backend launcher uses. There is no argument to traverse with, which is
   * a stronger property than a correct allow-list check.
   *
   * Returns the shell's own error string rather than throwing: "the folder does
   * not exist yet" is a real answer for a profile the server has not written
   * to, and the panel says so instead of showing a failed click.
   */
  ipcMain.handle(
    'file:openDataDir',
    async (event): Promise<{ ok: boolean; error: string | null }> => {
      assertTrustedSender(event);
      const dir = resolveDataDir();
      const err = await shell.openPath(dir);
      if (err) {
        log.warn(`openDataDir: shell refused ${dir}: ${err}`);
        return { ok: false, error: err };
      }
      return { ok: true, error: null };
    },
  );

  const LEGAL_DOC_FILENAMES: Record<'licence' | 'notice' | 'thirdParty', string> = {
    licence: 'LICENSE.txt',
    notice: 'NOTICE.txt',
    thirdParty: 'THIRD_PARTY_NOTICES.txt',
  };

  ipcMain.handle(
    'file:openLegalDoc',
    async (
      event,
      name: unknown,
    ): Promise<{ ok: boolean; error: string | null }> => {
      assertTrustedSender(event);
      if (
        typeof name !== 'string' ||
        !Object.prototype.hasOwnProperty.call(LEGAL_DOC_FILENAMES, name)
      ) {
        return { ok: false, error: 'Unknown document' };
      }
      const filename =
        LEGAL_DOC_FILENAMES[name as keyof typeof LEGAL_DOC_FILENAMES];
      const installRoot =
        typeof process.resourcesPath === 'string' && process.resourcesPath.length > 0
          ? path.dirname(process.resourcesPath)
          : process.cwd();
      const target = path.join(installRoot, filename);
      const err = await shell.openPath(target);
      if (err) {
        log.warn(`openLegalDoc: shell refused ${target}: ${err}`);
        return { ok: false, error: err };
      }
      return { ok: true, error: null };
    },
  );
}
