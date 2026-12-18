// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { create } from 'zustand';
import { registerStoreReset } from '@/lib/store-registry';
import { apiFetch } from '@/lib/api';
import { saveBlob, type ExportSaveOutcome } from '@/lib/save-blob';

// ---------------------------------------------------------------------------
// artifactStore
//
// Manages the state of the artifact system. Artifacts are rich content blocks
// (code, documents, diagrams, HTML, SVG, React components) that are streamed
// alongside assistant messages via SSE events (artifact_start, artifact_delta,
// artifact_stop).
//
// UI consumers:
//   - ArtifactInlineCard (inline in chat bubble) — shows type + title + version
//   - ContentPanelArtifact (right-side panel) — full artifact rendering
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// P0-167 — `triggerDownload` is gone; there is one writer
//
// It was `createObjectURL` + `<a download>` + `click()` returning `void`. On
// the packaged renderer's `app://` origin the download never starts,
// `will-download` never fires, the click throws nothing and no file is
// written; because it returned void, `exportArtifact` could only assume it
// worked, and did.
//
// Every artifact export — source, mermaid SVG, mermaid PNG — now goes through
// `saveBlob`, which is the only thing in the renderer that writes a file, and
// carries the answer back out to the panel. There is no local helper left for
// a future export to copy.
// ---------------------------------------------------------------------------

// --- Types -----------------------------------------------------------------

export type ArtifactType = 'code' | 'document' | 'mermaid' | 'html' | 'svg' | 'react-component';

export interface ArtifactVersion {
  id: string;
  version: number;
  content: string;
  language?: string;
  title: string;
  createdAt: string;
  messageId: string;
}

export interface Artifact {
  id: string;
  conversationId: string;
  type: ArtifactType;
  title: string;
  language?: string;
  /**
   * Project-relative file path from the model, e.g. "cmd/server/main.go".
   * Server-sanitized (no traversal, no absolute paths). Absent for snippets
   * with no file identity — do NOT default it to a root-level filename.
   */
  path?: string;
  currentVersion: number;
  versions: ArtifactVersion[];
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Export Project — FINISH.md P0-168
//
// This capability has existed, end to end, and has NEVER RUN in any shipped
// build. `file:saveProject` is implemented in electron/main/ipc/file.ts and
// exposed by electron/preload/index.ts. The store read it from
// `globalThis.electron.file.saveProject`, and the preload's one and only
// `contextBridge.exposeInMainWorld` key is `rigrun`. `window.electron` has
// never existed in this repository.
//
// The consequence was not a broken button. content-panel-artifact.tsx gates the
// button on the SAME wrong key, with a comment reading "in the browser build
// the bridge is absent and the button must not appear at all rather than
// appear and do nothing" — correct reasoning applied to a key that is absent
// everywhere, so the button never appeared in ANY build, desktop included, and
// the main-process handler was unreachable. The feature was invisible rather
// than broken, which is why nothing ever reported it.
//
// The unit tests passed the whole time: `artifactStore.test.ts` installed the
// bridge under `globalThis.electron` itself, so the object under test was one
// the product can never receive. That is the same defect class as P0-88, and
// it is why a source-level gate (lib/__tests__/bridge-keys-are-real.test.ts)
// now checks the key against the preload rather than against a test's opinion.
//
// REVIVED, not deleted: the handler, the path validation, the preload entry and
// the UI all exist and are correct — only the key was wrong. Deleting a working
// directory-export because of a typo would have been the worse trade.
//
// While reviving it, the return shape is fixed too. It used to be
// `ProjectExportResult | null`, where `null` meant "no desktop shell" AND
// "nothing had a path" AND "the user cancelled the folder picker", so the panel
// could not tell an unavailable feature from a deliberate cancellation. That is
// the exact conflation P0-160 removed from `file:saveFile`, and it is removed
// here for the same reason.
// ---------------------------------------------------------------------------

/** What a whole-project export did. Four answers, none of them collapsed. */
export type ProjectExportOutcome =
  | {
      status: 'written';
      root: string;
      written: string[];
      rejected: { path: string; reason: string }[];
      /** Artifacts skipped because they carry no path — snippets, not project files. */
      skippedNoPath: number;
    }
  /** The user dismissed the folder picker. Not a failure, not a save. */
  | { status: 'cancelled' }
  /** Nothing in this conversation has a file path to write. */
  | { status: 'nothing-to-write'; skippedNoPath: number }
  /** No shell bridge: this is a browser build and cannot write directories. */
  | { status: 'unsupported' };

type ShellSaveProjectOutcome =
  | { status: 'written'; root: string; written: string[]; rejected: { path: string; reason: string }[] }
  | { status: 'cancelled' }
  | { status: 'failed'; reason: string };

type ShellSaveProjectFn = (
  defaultName: string,
  files: { path: string; content: string }[],
) => Promise<ShellSaveProjectOutcome>;

/**
 * The Electron project-save bridge, or null in a browser.
 *
 * `rigrun`, NOT `electron` — see the block above. Read through `globalThis`
 * rather than `window` so a server render resolves to undefined instead of
 * throwing.
 */
function projectSaveBridge(): ShellSaveProjectFn | null {
  const fn = (
    globalThis as { rigrun?: { file?: { saveProject?: unknown } } }
  ).rigrun?.file?.saveProject;
  return typeof fn === 'function' ? (fn as ShellSaveProjectFn) : null;
}

/** True when this build can write a directory tree at all. */
export function canExportProject(): boolean {
  return projectSaveBridge() !== null;
}

// --- Wire shape -------------------------------------------------------------
//
// FINISH.md P3-68. What GET /v1/conversations/{id}/artifacts actually returns.
//
// The server writes `chat.Artifact` straight to the wire, so the response is
// snake_case: `conversation_id`, `current_version`, `created_at`, `updated_at`,
// and `message_id` / `created_at` inside each version. `loadArtifacts` below
// used to do `newMap.set(artifact.id, artifact)` with NO field mapping at all,
// so every artifact restored from disk arrived with four fields `undefined` --
// the panel rendered "vundefined", the project file count returned 0,
// save-project returned early with no message, and the conversation filter
// never matched. conversationStore.ts calls it on every conversation select,
// so this was the state of every artifact the user had ever created after a
// restart.
//
// HOW IT SURVIVED, which matters more than the mapping. The store's own tests
// built camelCase fixtures and feature-artifacts.spec.ts mocked the endpoint in
// camelCase, so the object under test was one the product never receives -- a
// test that cannot fail because its input can never reach the mechanism
// (P0-88). Meanwhile src/app/artifacts/page.tsx declared the SAME endpoint
// family in snake_case and was right. Two client files disagreed with each
// other and nothing compared either to the handler.
//
// So the shape is no longer asserted from either side's opinion. It lives in
// shared-test-fixtures/api/conversation-artifacts.json, which
// go-server/internal/server/artifact_wire_shape_test.go pins to the real route
// by driving it and comparing key sets, and which
// __tests__/artifactStore.test.ts feeds to the real loadArtifacts(). Rename a
// json tag on the server and the Go test fails; update the fixture and the
// desktop test fails until this mapper is updated too.

interface WireArtifactVersion {
  id: string;
  version: number;
  content: string;
  language?: string;
  title: string;
  created_at: string;
  message_id: string;
}

interface WireArtifact {
  id: string;
  conversation_id: string;
  type: ArtifactType;
  title: string;
  path?: string;
  current_version: number;
  versions: WireArtifactVersion[] | null;
  created_at: string;
  updated_at: string;
  /**
   * Server-side classification (33B). Deliberately not carried into the
   * client Artifact: nothing renders it, and adding an unread field would be
   * the same kind of half-joined seam this row is about. It is listed here so
   * the wire shape is complete and the omission is visibly a choice.
   */
  classification?: string;
  metadata?: unknown;
}

function versionFromWire(v: WireArtifactVersion): ArtifactVersion {
  return {
    id: v.id,
    version: v.version,
    content: v.content,
    language: v.language,
    title: v.title,
    createdAt: v.created_at,
    messageId: v.message_id,
  };
}

function artifactFromWire(a: WireArtifact): Artifact {
  const versions = (a.versions ?? []).map(versionFromWire);
  return {
    id: a.id,
    conversationId: a.conversation_id,
    type: a.type,
    title: a.title,
    // The Go Artifact has no top-level language; only its versions do, and the
    // streaming path writes the same value to both. The latest version is
    // therefore the artifact's language, and it is what the renderer's syntax
    // highlighting and the export filename extension read.
    language: versions[versions.length - 1]?.language,
    path: a.path,
    currentVersion: a.current_version,
    versions,
    createdAt: a.created_at,
    updatedAt: a.updated_at,
  };
}

// --- Store -----------------------------------------------------------------

interface ArtifactStore {
  /** Map of artifact ID to Artifact. */
  artifacts: Map<string, Artifact>;
  /** Currently active (displayed) artifact ID. */
  activeArtifactId: string | null;
  /** Artifact ID currently being streamed. */
  streamingArtifactId: string | null;
  /** Accumulated streaming content for the in-progress artifact. */
  streamingContent: string;

  // Actions
  startArtifact: (data: {
    artifact_id: string;
    type: ArtifactType;
    title: string;
    language?: string;
    path?: string;
  }, conversationId: string, messageId: string) => void;
  appendContent: (data: { artifact_id: string; content: string }) => void;
  completeArtifact: (data: { artifact_id: string; version: number; messageId?: string }) => void;
  setActiveArtifact: (id: string | null) => void;
  loadArtifacts: (conversationId: string) => Promise<void>;
  /**
   * Write one artifact to a file the user chooses.
   *
   * P0-167: was `=> void`, which is why it could not report that the packaged
   * shell had written nothing. Resolves to `written` or `cancelled`; rejects
   * with the reason on anything else, including an artifact with no content and
   * a diagram that would not render.
   */
  exportArtifact: (id: string, format?: 'source' | 'svg' | 'png') => Promise<ExportSaveOutcome>;
  /**
   * Write every artifact in a conversation that has a file path to a
   * user-chosen directory, preserving the tree. Desktop only — the browser
   * cannot create directories.
   *
   * P0-168: resolves to one of four tagged outcomes. It used to return `null`
   * for "no shell", "nothing to write" and "cancelled" alike, so the panel
   * could not tell a missing capability from a user's own decision.
   */
  exportProject: (conversationId: string) => Promise<ProjectExportOutcome>;
  reset: () => void;
}

const initialState = {
  artifacts: new Map<string, Artifact>(),
  activeArtifactId: null as string | null,
  streamingArtifactId: null as string | null,
  streamingContent: '',
};

export const useArtifactStore = create<ArtifactStore>((set, get) => ({
  ...initialState,

  startArtifact: (data, conversationId, messageId) =>
    set((state) => {
      const now = new Date().toISOString();
      // A revision arrives under the id of the artifact it revises, so an
      // existing entry means "next version of this", not "new artifact".
      // Overwriting here would drop the version history the user is about to
      // be shown a "v2" badge for.
      const rawExisting = state.artifacts.get(data.artifact_id);
      const existing = rawExisting?.conversationId === conversationId ? rawExisting : undefined;
      const artifact: Artifact = {
        id: data.artifact_id,
        conversationId,
        type: data.type,
        title: data.title,
        language: data.language,
        path: data.path ?? existing?.path,
        currentVersion: existing?.currentVersion ?? 0,
        versions: existing?.versions ?? [],
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      const newMap = new Map(state.artifacts);
      newMap.set(data.artifact_id, artifact);
      return {
        artifacts: newMap,
        streamingArtifactId: data.artifact_id,
        streamingContent: '',
        activeArtifactId: data.artifact_id,
      };
    }),

  appendContent: (data) =>
    set((state) => {
      if (state.streamingArtifactId !== data.artifact_id) return state;
      return {
        streamingContent: state.streamingContent + data.content,
      };
    }),

  completeArtifact: (data) =>
    set((state) => {
      const artifact = state.artifacts.get(data.artifact_id);
      if (!artifact) return state;

      const version: ArtifactVersion = {
        id: `${data.artifact_id}-v${data.version}`,
        version: data.version,
        content: state.streamingContent,
        language: artifact.language,
        title: artifact.title,
        createdAt: new Date().toISOString(),
        messageId: data.messageId ?? '',
      };

      const updated: Artifact = {
        ...artifact,
        currentVersion: data.version,
        versions: [...artifact.versions, version],
        updatedAt: new Date().toISOString(),
      };

      const newMap = new Map(state.artifacts);
      newMap.set(data.artifact_id, updated);

      return {
        artifacts: newMap,
        streamingArtifactId: null,
        streamingContent: '',
      };
    }),

  setActiveArtifact: (id) => set({ activeArtifactId: id }),

  loadArtifacts: async (conversationId) => {
    try {
      const data = await apiFetch<
        { artifacts: WireArtifact[] | null; total: number } | WireArtifact[]
      >(`/conversations/${conversationId}/artifacts`);
      // Backend returns {artifacts: [...], total: N} — unwrap
      const wire: WireArtifact[] = Array.isArray(data) ? data : (data?.artifacts ?? []);
      set((state) => {
        const newMap = new Map(state.artifacts);
        // artifactFromWire, not the raw object. See the P3-68 note above the
        // WireArtifact declaration: storing the response verbatim left four
        // fields undefined on every artifact the user had ever created.
        for (const artifact of wire) {
          newMap.set(artifact.id, artifactFromWire(artifact));
        }
        return { artifacts: newMap };
      });
    } catch {
      // Best-effort: artifacts may not be available yet
      if (process.env.NODE_ENV === 'development') {
        console.warn('[artifactStore] Failed to load artifacts for', conversationId);
      }
    }
  },

  exportArtifact: async (id, format) => {
    const artifact = get().artifacts.get(id);
    // P0-167: "there is nothing to export" is a real answer and now travels as
    // one. It used to be `return;` from a void function — the same silence the
    // failed write produced, from the panel's point of view.
    if (!artifact || artifact.versions.length === 0) {
      throw new Error('There is nothing to export: this artifact has no content yet.');
    }

    const latestVersion = artifact.versions[artifact.versions.length - 1];
    const content = latestVersion.content;

    // Filename, in priority order:
    //   1. the model's own path — "cmd/server/main.go" keeps its .go and its
    //      basename. Browser downloads cannot create directories, so the
    //      directory part is flattened with "-" rather than destroyed; a real
    //      tree needs the Electron folder-export path.
    //   2. otherwise the title, sanitized.
    //
    // Previously the title was always used with [^a-zA-Z0-9_-] -> "_", which
    // turned "cmd/server/main.go" into "cmd_server_main_go", and the extension
    // came from `artifact.language` verbatim — so a python artifact downloaded
    // as "foo.python".
    const safeTitle = artifact.title.replace(/[^a-zA-Z0-9_-]/g, '_');

    // For mermaid/svg types, default to SVG export; otherwise source
    const effectiveFormat = format ?? (
      artifact.type === 'mermaid' || artifact.type === 'svg' ? 'svg' : 'source'
    );

    // SVG export for mermaid: render via mermaid library.
    //
    // P0-167: the render used to run inside a detached `.then()` whose `catch`
    // wrote to the console. The caller had already returned, so a diagram that
    // failed to render and a diagram that saved successfully looked identical
    // in the UI. It is awaited now, and a render failure rejects.
    if (effectiveFormat === 'svg' && artifact.type === 'mermaid') {
      const mermaid = await import('mermaid');
      const uniqueId = `export-${Date.now()}`;
      const { svg } = await mermaid.default.render(uniqueId, content);
      const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
      return saveBlob(blob, `${safeTitle}.svg`);
    }

    // PNG export for mermaid: render SVG then convert to canvas.
    //
    // P0-167: this branch had FOUR ways to end in silence — the detached
    // `.then()`, `if (!ctx) return`, a `toBlob` callback that dropped a null
    // blob, and no `img.onerror` at all, so an SVG the browser refused to
    // decode simply never resolved anything. Every one of them is now a
    // rejection the panel prints.
    if (effectiveFormat === 'png' && artifact.type === 'mermaid') {
      const mermaid = await import('mermaid');
      const uniqueId = `export-png-${Date.now()}`;
      const { svg } = await mermaid.default.render(uniqueId, content);

      const svgBlob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
      const svgUrl = URL.createObjectURL(svgBlob);
      try {
        const png = await new Promise<Blob>((resolve, reject) => {
          const img = new Image();
          img.onerror = () => reject(new Error('The diagram could not be decoded as an image.'));
          img.onload = () => {
            const scale = 2; // 2x for retina
            const canvas = document.createElement('canvas');
            canvas.width = img.naturalWidth * scale;
            canvas.height = img.naturalHeight * scale;
            const ctx = canvas.getContext('2d');
            if (!ctx) {
              reject(new Error('This browser gave no 2D canvas to render the diagram into.'));
              return;
            }
            ctx.scale(scale, scale);
            ctx.drawImage(img, 0, 0);
            canvas.toBlob((blob) => {
              if (blob) resolve(blob);
              else reject(new Error('The canvas produced no PNG bytes.'));
            }, 'image/png');
          };
          img.src = svgUrl;
        });
        return await saveBlob(png, `${safeTitle}.png`);
      } finally {
        URL.revokeObjectURL(svgUrl);
      }
    }

    // Source download (default).
    //
    // LANGUAGE_EXTENSIONS maps a language name to its real extension, because
    // the language string is not one: "python" -> "py", "typescript" -> "ts".
    const LANGUAGE_EXTENSIONS: Record<string, string> = {
      python: 'py', javascript: 'js', typescript: 'ts', typescriptreact: 'tsx',
      javascriptreact: 'jsx', golang: 'go', go: 'go', rust: 'rs', ruby: 'rb',
      java: 'java', kotlin: 'kt', swift: 'swift', csharp: 'cs', cpp: 'cpp',
      c: 'c', shell: 'sh', bash: 'sh', powershell: 'ps1', yaml: 'yml',
      json: 'json', sql: 'sql', html: 'html', css: 'css', markdown: 'md',
      dockerfile: 'Dockerfile', toml: 'toml', xml: 'xml',
    };
    const langExt = artifact.language
      ? (LANGUAGE_EXTENSIONS[artifact.language.toLowerCase()] ?? artifact.language.toLowerCase())
      : 'txt';
    const extMap: Record<ArtifactType, string> = {
      code: langExt,
      document: 'md',
      mermaid: 'mmd',
      html: 'html',
      svg: 'svg',
      'react-component': 'tsx',
    };
    const ext = extMap[artifact.type];
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    // The model's path wins when it gave one: it already carries the correct
    // extension and the file's real identity. Browser downloads are flat, so
    // "cmd/server/main.go" becomes "cmd-server-main.go" — the tree is encoded
    // in the name rather than lost. Directory structure needs the Electron
    // folder export.
    const sourceName = artifact.path
      ? artifact.path.replace(/\//g, '-')
      : `${safeTitle}.${ext}`;
    return saveBlob(blob, sourceName);
  },

  exportProject: async (conversationId) => {
    // Only the Electron shell can write a directory tree. In the browser build
    // this bridge is absent, and the correct answer is "not available" rather
    // than a silent flat-file fallback that looks like it worked.
    const bridge = projectSaveBridge();
    if (!bridge) return { status: 'unsupported' };

    const all = [...get().artifacts.values()].filter((a) => a.conversationId === conversationId);
    const withContent = all.filter((a) => a.versions.length > 0);

    const files: { path: string; content: string }[] = [];
    let skippedNoPath = 0;
    for (const artifact of withContent) {
      if (!artifact.path) {
        skippedNoPath++;
        continue;
      }
      files.push({
        path: artifact.path,
        content: artifact.versions[artifact.versions.length - 1].content,
      });
    }
    if (files.length === 0) return { status: 'nothing-to-write', skippedNoPath };

    const res = await bridge('project', files);
    if (res.status === 'cancelled') return { status: 'cancelled' };
    if (res.status === 'failed') throw new Error(res.reason);
    return {
      status: 'written',
      root: res.root,
      written: res.written,
      rejected: res.rejected,
      skippedNoPath,
    };
  },

  reset: () => set({
    artifacts: new Map<string, Artifact>(),
    activeArtifactId: null,
    streamingArtifactId: null,
    streamingContent: '',
  }),
}));

// Self-register for global store reset (logout, etc.)
registerStoreReset('artifact', () => useArtifactStore.getState().reset());
