// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

// ---------------------------------------------------------------------------
// Mocks — vi.hoisted ensures variables are available when vi.mock factories
// are hoisted to the top of the file by vitest's transform.
// ---------------------------------------------------------------------------

const { mockApiFetch } = vi.hoisted(() => ({
  mockApiFetch: vi.fn(),
}));

// FINISH.md P0-218. Spread the real module, then override only the network.
//
// This mock used to hand-list the exports it wanted. When P3-318 joined
// `rolling_alias`, the code under test began calling `setRollingAliasHealth` --
// absent from all 71 hand-lists -- and vitest raised an UNHANDLED REJECTION
// instead of a failure, so a file could throw five times and still report PASS.
// importOriginal makes that drift impossible rather than merely detectable:
// every export that is not deliberately replaced below is the real one.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: mockApiFetch,
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    API_BASE: 'http://127.0.0.1:8787/api/v1',
    // P0-218: NOT in this file's original hand-list, and added deliberately.
    // Under `...actual` an export nobody names is the REAL one, and this is a
    // function that opens a socket. It throws rather than returning a benign
    // value so that an unstubbed call is a visible failure, not a quiet nothing.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

// P0-225. store-registry is NOT a store — it is three free functions and two
// Maps, so it is the `@/lib/api` shape and the same conversion applies.
// `registerStoreReset` and `registerStoreRef` are `Map.set` and are safe real;
// `resetAllStores` is the one with teeth (it destroys SecureStorage and purges
// three localStorage prefixes), so it is the named override — the same rule as
// apiFetch/apiFetchRaw, for the same reason.
vi.mock('@/lib/store-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/store-registry')>();
  return {
    ...actual,
    resetAllStores: vi.fn(),
  };
});

vi.mock('@/lib/secure-storage', () => ({
  SecureStorage: { purgeAll: vi.fn() },
  destroySecureStorage: vi.fn(),
}));

import {
  useArtifactStore,
  type Artifact,
  type ArtifactVersion,
  type ArtifactType,
} from '../artifactStore';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * The verbatim GET /v1/conversations/{id}/artifacts response body.
 *
 * Read from disk rather than written here. A fixture typed as the CLIENT's
 * Artifact is what hid P3-68 for the life of the feature: it could only ever
 * express the shape the client already believed in.
 * go-server/internal/server/artifact_wire_shape_test.go drives the real route
 * and fails if this file no longer matches what the handler emits.
 */
function serverResponse(): {
  artifacts: {
    id: string;
    conversation_id: string;
    type: ArtifactType;
    title: string;
    path?: string;
    current_version: number;
    versions: {
      id: string;
      version: number;
      content: string;
      language?: string;
      title: string;
      created_at: string;
      message_id: string;
    }[];
    classification: string;
    created_at: string;
    updated_at: string;
  }[];
  total: number;
} {
  const raw = readFileSync(
    resolve(__dirname, '../../../../../../shared-test-fixtures/api/conversation-artifacts.json'),
    'utf8',
  );
  return JSON.parse(raw);
}

function makeArtifact(overrides: Partial<Artifact> = {}): Artifact {
  return {
    id: 'art-1',
    conversationId: 'conv-1',
    type: 'code' as ArtifactType,
    title: 'Hello World',
    language: 'typescript',
    currentVersion: 1,
    versions: [
      {
        id: 'art-1-v1',
        version: 1,
        content: 'console.log("hello")',
        language: 'typescript',
        title: 'Hello World',
        createdAt: '2026-01-01T00:00:00Z',
        messageId: 'msg-1',
      },
    ],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('artifactStore — Zustand store for artifact system', () => {
  beforeEach(() => {
    useArtifactStore.getState().reset();
    mockApiFetch.mockReset();
  });

  // --------------------------------------------------------------------------
  // Initial state
  // --------------------------------------------------------------------------

  describe('initial state', () => {
    it('should start with empty artifacts and no streaming', () => {
      const state = useArtifactStore.getState();
      expect(state.artifacts.size).toBe(0);
      expect(state.activeArtifactId).toBeNull();
      expect(state.streamingArtifactId).toBeNull();
      expect(state.streamingContent).toBe('');
    });
  });

  // --------------------------------------------------------------------------
  // startArtifact
  // --------------------------------------------------------------------------

  describe('startArtifact', () => {
    it('should create a new artifact and set streaming state', () => {
      useArtifactStore.getState().startArtifact(
        { artifact_id: 'art-new', type: 'code', title: 'New Code', language: 'python' },
        'conv-1',
        'msg-1',
      );

      const state = useArtifactStore.getState();
      expect(state.artifacts.size).toBe(1);
      const artifact = state.artifacts.get('art-new');
      expect(artifact).toBeDefined();
      expect(artifact?.type).toBe('code');
      expect(artifact?.title).toBe('New Code');
      expect(artifact?.language).toBe('python');
      expect(artifact?.versions).toEqual([]);
      expect(artifact?.currentVersion).toBe(0);
      expect(state.streamingArtifactId).toBe('art-new');
      expect(state.streamingContent).toBe('');
      expect(state.activeArtifactId).toBe('art-new');
    });
  });

  // --------------------------------------------------------------------------
  // appendContent
  // --------------------------------------------------------------------------

  describe('appendContent', () => {
    it('should accumulate streaming content for the active artifact', () => {
      useArtifactStore.getState().startArtifact(
        { artifact_id: 'art-s', type: 'code', title: 'Streaming' },
        'conv-1',
        'msg-1',
      );

      useArtifactStore.getState().appendContent({ artifact_id: 'art-s', content: 'line 1\n' });
      useArtifactStore.getState().appendContent({ artifact_id: 'art-s', content: 'line 2\n' });

      expect(useArtifactStore.getState().streamingContent).toBe('line 1\nline 2\n');
    });

    it('should ignore content for a different artifact_id', () => {
      useArtifactStore.getState().startArtifact(
        { artifact_id: 'art-a', type: 'code', title: 'A' },
        'conv-1',
        'msg-1',
      );

      useArtifactStore.getState().appendContent({ artifact_id: 'art-b', content: 'wrong' });

      expect(useArtifactStore.getState().streamingContent).toBe('');
    });
  });

  // --------------------------------------------------------------------------
  // completeArtifact
  // --------------------------------------------------------------------------

  describe('completeArtifact', () => {
    it('should finalize artifact with version and clear streaming state', () => {
      useArtifactStore.getState().startArtifact(
        { artifact_id: 'art-c', type: 'document', title: 'Doc' },
        'conv-1',
        'msg-1',
      );
      useArtifactStore.getState().appendContent({ artifact_id: 'art-c', content: '# Title\nBody' });
      useArtifactStore.getState().completeArtifact({ artifact_id: 'art-c', version: 1 });

      const state = useArtifactStore.getState();
      expect(state.streamingArtifactId).toBeNull();
      expect(state.streamingContent).toBe('');

      const artifact = state.artifacts.get('art-c');
      expect(artifact?.currentVersion).toBe(1);
      expect(artifact?.versions).toHaveLength(1);
      expect(artifact?.versions[0].content).toBe('# Title\nBody');
      expect(artifact?.versions[0].version).toBe(1);
      expect(artifact?.versions[0].id).toBe('art-c-v1');
    });

    it('should not modify state for unknown artifact_id', () => {
      const beforeState = useArtifactStore.getState();
      useArtifactStore.getState().completeArtifact({ artifact_id: 'nonexistent', version: 1 });
      const afterState = useArtifactStore.getState();

      expect(afterState.artifacts.size).toBe(beforeState.artifacts.size);
    });
  });

  // --------------------------------------------------------------------------
  // Full streaming lifecycle: start -> delta -> stop
  // --------------------------------------------------------------------------

  describe('streaming lifecycle (start -> delta -> stop)', () => {
    it('should handle a complete artifact streaming cycle', () => {
      // Start
      useArtifactStore.getState().startArtifact(
        { artifact_id: 'art-life', type: 'html', title: 'Page' },
        'conv-1',
        'msg-1',
      );
      expect(useArtifactStore.getState().streamingArtifactId).toBe('art-life');

      // Delta events
      useArtifactStore.getState().appendContent({ artifact_id: 'art-life', content: '<html>' });
      useArtifactStore.getState().appendContent({ artifact_id: 'art-life', content: '<body>Hi</body>' });
      useArtifactStore.getState().appendContent({ artifact_id: 'art-life', content: '</html>' });

      expect(useArtifactStore.getState().streamingContent).toBe('<html><body>Hi</body></html>');

      // Stop
      useArtifactStore.getState().completeArtifact({ artifact_id: 'art-life', version: 1 });

      const artifact = useArtifactStore.getState().artifacts.get('art-life');
      expect(artifact?.versions[0].content).toBe('<html><body>Hi</body></html>');
      expect(useArtifactStore.getState().streamingArtifactId).toBeNull();
    });
  });

  // --------------------------------------------------------------------------
  // Version management
  // --------------------------------------------------------------------------

  describe('version management', () => {
    it('should accumulate multiple versions on the same artifact', () => {
      // Version 1
      useArtifactStore.getState().startArtifact(
        { artifact_id: 'art-v', type: 'code', title: 'Versioned' },
        'conv-1',
        'msg-1',
      );
      useArtifactStore.getState().appendContent({ artifact_id: 'art-v', content: 'v1 content' });
      useArtifactStore.getState().completeArtifact({ artifact_id: 'art-v', version: 1 });

      // Version 2: start streaming again for same artifact
      useArtifactStore.setState({ streamingArtifactId: 'art-v', streamingContent: '' });
      useArtifactStore.getState().appendContent({ artifact_id: 'art-v', content: 'v2 content' });
      useArtifactStore.getState().completeArtifact({ artifact_id: 'art-v', version: 2 });

      const artifact = useArtifactStore.getState().artifacts.get('art-v');
      expect(artifact?.versions).toHaveLength(2);
      expect(artifact?.currentVersion).toBe(2);
      expect(artifact?.versions[0].content).toBe('v1 content');
      expect(artifact?.versions[1].content).toBe('v2 content');
    });
  });

  // --------------------------------------------------------------------------
  // setActiveArtifact
  // --------------------------------------------------------------------------

  describe('setActiveArtifact', () => {
    it('should set and clear the active artifact ID', () => {
      useArtifactStore.getState().setActiveArtifact('art-1');
      expect(useArtifactStore.getState().activeArtifactId).toBe('art-1');

      useArtifactStore.getState().setActiveArtifact(null);
      expect(useArtifactStore.getState().activeArtifactId).toBeNull();
    });
  });

  // --------------------------------------------------------------------------
  // loadArtifacts
  // --------------------------------------------------------------------------

  // FINISH.md P3-68.
  //
  // These three cases used to build their input with makeArtifact() -- the
  // camelCase CLIENT type -- and assert `toBeDefined()`. The server emits
  // snake_case, so the object they fed in was one loadArtifacts can never
  // receive, and `toBeDefined()` is true of an object whose every interesting
  // field is undefined. They passed for the entire life of the defect: that is
  // the P0-88 shape, a test whose input cannot reach the mechanism.
  //
  // The input is now the REAL response body, read from
  // shared-test-fixtures/api/conversation-artifacts.json --  the same file
  // go-server/internal/server/artifact_wire_shape_test.go compares against the
  // live route by driving POST/PATCH/GET and diffing key sets. Neither end can
  // drift without the other end failing.
  describe('loadArtifacts', () => {
    /** The verbatim GET /v1/conversations/{id}/artifacts body. */
    const wire = serverResponse();

    it('restores every field from the real server response (wrapped)', async () => {
      mockApiFetch.mockResolvedValueOnce(wire);

      await useArtifactStore.getState().loadArtifacts('conv_2f1a8c33');

      const first = wire.artifacts[0];
      const got = useArtifactStore.getState().artifacts.get(first.id);
      expect(got).toBeDefined();

      // The four fields that were undefined in the shipping product. Each one
      // is named rather than deep-equalled so a failure says which broke.
      expect(got!.conversationId).toBe(first.conversation_id);
      expect(got!.currentVersion).toBe(first.current_version);
      expect(got!.createdAt).toBe(first.created_at);
      expect(got!.updatedAt).toBe(first.updated_at);

      expect(got!.type).toBe(first.type);
      expect(got!.title).toBe(first.title);
      expect(got!.path).toBe(first.path);
    });

    it('the version badge is a number, not the string "vundefined"', async () => {
      // The user-visible symptom, stated as an assertion.
      mockApiFetch.mockResolvedValueOnce(wire);

      await useArtifactStore.getState().loadArtifacts('conv_2f1a8c33');

      for (const a of useArtifactStore.getState().artifacts.values()) {
        expect(`v${a.currentVersion}`).not.toBe('vundefined');
        expect(Number.isInteger(a.currentVersion)).toBe(true);
      }
    });

    it('maps the nested versions too, including message_id and created_at', async () => {
      mockApiFetch.mockResolvedValueOnce(wire);

      await useArtifactStore.getState().loadArtifacts('conv_2f1a8c33');

      const first = wire.artifacts[0];
      const got = useArtifactStore.getState().artifacts.get(first.id)!;
      expect(got.versions).toHaveLength(first.versions.length);

      got.versions.forEach((v, i) => {
        const w = first.versions[i];
        expect(v.id).toBe(w.id);
        expect(v.version).toBe(w.version);
        expect(v.content).toBe(w.content);
        expect(v.title).toBe(w.title);
        expect(v.createdAt).toBe(w.created_at);
        expect(v.messageId).toBe(w.message_id);
      });
    });

    it('carries no snake_case key through onto the stored object', async () => {
      // The failure mode in one line: storing the wire object verbatim left
      // BOTH spellings present, the camelCase ones undefined. A stored object
      // that still has `conversation_id` on it is the un-mapped object.
      mockApiFetch.mockResolvedValueOnce(wire);

      await useArtifactStore.getState().loadArtifacts('conv_2f1a8c33');

      const got = useArtifactStore.getState().artifacts.get(wire.artifacts[0].id)!;
      for (const key of Object.keys(got)) {
        expect(key).not.toMatch(/_/);
      }
      for (const v of got.versions) {
        for (const key of Object.keys(v)) {
          expect(key).not.toMatch(/_/);
        }
      }
    });

    it("takes the artifact's language from its latest version", async () => {
      // The Go Artifact has no top-level language field; only its versions do.
      // ArtifactRenderer and the export filename both read artifact.language.
      mockApiFetch.mockResolvedValueOnce(wire);

      await useArtifactStore.getState().loadArtifacts('conv_2f1a8c33');

      const first = wire.artifacts[0];
      const got = useArtifactStore.getState().artifacts.get(first.id)!;
      expect(got.language).toBe(first.versions[first.versions.length - 1].language);
    });

    it('handles an artifact with no path and one version', async () => {
      // `path` is omitempty: a snippet has no file identity and must not be
      // given an invented one.
      mockApiFetch.mockResolvedValueOnce(wire);

      await useArtifactStore.getState().loadArtifacts('conv_2f1a8c33');

      const second = wire.artifacts[1];
      const got = useArtifactStore.getState().artifacts.get(second.id)!;
      expect(got.path).toBeUndefined();
      expect(got.currentVersion).toBe(1);
      expect(got.versions).toHaveLength(1);
    });

    it('accepts a bare array response as well as the wrapped one', async () => {
      mockApiFetch.mockResolvedValueOnce(wire.artifacts);

      await useArtifactStore.getState().loadArtifacts('conv_2f1a8c33');

      expect(useArtifactStore.getState().artifacts.size).toBe(wire.artifacts.length);
      expect(
        useArtifactStore.getState().artifacts.get(wire.artifacts[0].id)!.conversationId,
      ).toBe(wire.artifacts[0].conversation_id);
    });

    it('should not crash on load failure', async () => {
      mockApiFetch.mockRejectedValueOnce(new Error('Not found'));

      // Should not throw
      await useArtifactStore.getState().loadArtifacts('conv-bad');

      expect(useArtifactStore.getState().artifacts.size).toBe(0);
    });
  });

  // --------------------------------------------------------------------------
  // reset
  // --------------------------------------------------------------------------

  describe('reset', () => {
    it('should restore the store to initial state', () => {
      // Populate
      useArtifactStore.getState().startArtifact(
        { artifact_id: 'art-r', type: 'svg', title: 'SVG' },
        'conv-1',
        'msg-1',
      );
      useArtifactStore.getState().appendContent({ artifact_id: 'art-r', content: '<svg></svg>' });

      useArtifactStore.getState().reset();

      const state = useArtifactStore.getState();
      expect(state.artifacts.size).toBe(0);
      expect(state.activeArtifactId).toBeNull();
      expect(state.streamingArtifactId).toBeNull();
      expect(state.streamingContent).toBe('');
    });
  });
  // --------------------------------------------------------------------------
  // path + project export
  //
  // These cover the "one-shot application" story: a model emits many artifacts,
  // each naming its own file, and the whole set must land on disk as a real
  // tree. Every step used to lose the path, so each step is asserted.
  // --------------------------------------------------------------------------

  /** Create an artifact with content, optionally with a declared file path. */
  function seedFile(id: string, convId: string, content: string, filePath?: string) {
    useArtifactStore.getState().startArtifact(
      { artifact_id: id, type: 'code', title: 'T', language: 'go', path: filePath },
      convId,
      'msg-1',
    );
    useArtifactStore.getState().appendContent({ artifact_id: id, content });
    useArtifactStore.getState().completeArtifact({ artifact_id: id, version: 1 });
  }

  /**
   * Capture the filename of the next saved file — through the SHELL BRIDGE.
   *
   * P0-167: this used to spy on `document.createElement('a')` and record the
   * `download` attribute, which is a test of the exact mechanism that writes no
   * file in the packaged app. Asserting on the anchor could not distinguish
   * "saved" from "did nothing", because building the anchor IS doing nothing.
   * It now installs `rigrun.file.saveFile` and records what the writer was
   * actually asked to write.
   */
  function captureDownloads(): { name: string }[] {
    const saved: { name: string }[] = [];
    (globalThis as { rigrun?: unknown }).rigrun = {
      file: {
        saveFile: (filename: string) => {
          saved.push({ name: filename });
          return Promise.resolve({ status: 'written', path: `/tmp/${filename}` });
        },
      },
    };
    return saved;
  }

  describe('artifact paths', () => {
    afterEach(() => {
      vi.restoreAllMocks();
      delete (globalThis as { rigrun?: unknown }).rigrun;
    });

    it('keeps the path handed to startArtifact', () => {
      seedFile('art-p1', 'conv-1', 'package main', 'cmd/server/main.go');
      expect(useArtifactStore.getState().artifacts.get('art-p1')?.path).toBe('cmd/server/main.go');
    });

    it('leaves path undefined when the model gave none', () => {
      seedFile('art-p2', 'conv-1', 'x = 1');
      expect(useArtifactStore.getState().artifacts.get('art-p2')?.path).toBeUndefined();
    });

    it('exports using the declared path, not a mangled title', async () => {
      const saved = captureDownloads();
      seedFile('art-p3', 'conv-1', 'package main', 'cmd/server/main.go');
      await useArtifactStore.getState().exportArtifact('art-p3');

      expect(saved).toHaveLength(1);
      // The old behavior produced "cmd_server_main_go.go" — the filename was
      // destroyed and the extension guessed from the language. Path must win.
      expect(saved[0].name).toBe('cmd-server-main.go');
    });

    it('falls back to a real extension when there is no path', async () => {
      const saved = captureDownloads();
      useArtifactStore.getState().startArtifact(
        { artifact_id: 'art-p4', type: 'code', title: 'Greeter', language: 'python' },
        'conv-1',
        'msg-1',
      );
      useArtifactStore.getState().appendContent({ artifact_id: 'art-p4', content: 'x=1' });
      useArtifactStore.getState().completeArtifact({ artifact_id: 'art-p4', version: 1 });
      await useArtifactStore.getState().exportArtifact('art-p4');

      // "python" is a language, not an extension — this used to yield ".python".
      expect(saved[0].name).toBe('Greeter.py');
    });
  });

  // -------------------------------------------------------------------------
  // exportProject — FINISH.md P0-168
  //
  // EVERY TEST IN THIS BLOCK USED TO PASS AGAINST A DEAD FEATURE. They
  // installed the bridge at `globalThis.electron.file.saveProject` and the
  // store read `globalThis.electron.file.saveProject`, so the pair agreed with
  // each other and disagreed with the preload, whose only
  // `contextBridge.exposeInMainWorld` key is `rigrun`. `window.electron` has
  // never existed in this repository. The store's call therefore resolved to
  // `undefined` in every real build, `exportProject` returned null before
  // touching anything, and the button that gates on the same wrong key never
  // rendered — while this suite reported six green assertions about it.
  //
  // The bridge is installed under `rigrun` now, which is what makes these
  // tests statements about the product. The key itself is additionally pinned
  // against the preload source by lib/__tests__/bridge-keys-are-real.test.ts,
  // because a test that chooses its own global can always agree with a caller
  // that chose the same wrong one.
  // -------------------------------------------------------------------------
  describe('exportProject', () => {
    afterEach(() => {
      delete (globalThis as { rigrun?: unknown }).rigrun;
    });

    function installBridge(result: unknown) {
      const saveProject = vi.fn().mockResolvedValue(result);
      (globalThis as { rigrun?: unknown }).rigrun = { file: { saveProject } };
      return saveProject;
    }

    it('answers "unsupported" in the browser build rather than pretending to save', async () => {
      seedFile('art-e1', 'conv-1', 'package main', 'main.go');
      await expect(useArtifactStore.getState().exportProject('conv-1')).resolves.toEqual({
        status: 'unsupported',
      });
    });

    it('sends every pathed file of the conversation, with content', async () => {
      const saveProject = installBridge({ status: 'written', root: '/out', written: ['main.go'], rejected: [] });

      seedFile('art-e2', 'conv-1', 'package main', 'cmd/server/main.go');
      seedFile('art-e3', 'conv-1', 'module x', 'go.mod');

      await useArtifactStore.getState().exportProject('conv-1');

      expect(saveProject).toHaveBeenCalledTimes(1);
      const files = saveProject.mock.calls[0][1] as { path: string; content: string }[];
      expect(files.map((f) => f.path).sort()).toEqual(['cmd/server/main.go', 'go.mod']);
      expect(files.find((f) => f.path === 'go.mod')?.content).toBe('module x');
    });

    it('does not leak artifacts from other conversations', async () => {
      const saveProject = installBridge({ status: 'written', root: '/out', written: [], rejected: [] });

      seedFile('art-e4', 'conv-1', 'a', 'a.go');
      seedFile('art-e5', 'conv-2', 'b', 'b.go');

      await useArtifactStore.getState().exportProject('conv-1');

      const files = saveProject.mock.calls[0][1] as { path: string }[];
      expect(files.map((f) => f.path)).toEqual(['a.go']);
    });

    it('counts pathless snippets as skipped instead of inventing filenames', async () => {
      const saveProject = installBridge({ status: 'written', root: '/out', written: ['a.go'], rejected: [] });

      seedFile('art-e6', 'conv-1', 'a', 'a.go');
      seedFile('art-e7', 'conv-1', 'loose snippet');

      const res = await useArtifactStore.getState().exportProject('conv-1');
      expect(res.status === 'written' && res.skippedNoPath).toBe(1);
      expect((saveProject.mock.calls[0][1] as unknown[]).length).toBe(1);
    });

    it('reports a cancelled dialog as cancelled, not as a successful save', async () => {
      installBridge({ status: 'cancelled' });
      seedFile('art-e8', 'conv-1', 'a', 'a.go');
      await expect(useArtifactStore.getState().exportProject('conv-1')).resolves.toEqual({
        status: 'cancelled',
      });
    });

    it('distinguishes "cancelled" from "unsupported" and from "nothing to write"', async () => {
      // The three answers the old `null` collapsed into one. A panel that
      // cannot tell them apart cannot say anything true about any of them.
      installBridge({ status: 'written', root: '/out', written: [], rejected: [] });
      seedFile('art-e10', 'conv-1', 'loose snippet'); // no path
      await expect(useArtifactStore.getState().exportProject('conv-1')).resolves.toEqual({
        status: 'nothing-to-write',
        skippedNoPath: 1,
      });
    });

    it('throws when the shell reports a failed write instead of returning a save', async () => {
      installBridge({ status: 'failed', reason: 'EACCES' });
      seedFile('art-e11', 'conv-1', 'a', 'a.go');
      await expect(useArtifactStore.getState().exportProject('conv-1')).rejects.toThrow('EACCES');
    });

    it('surfaces refusals from the main process', async () => {
      installBridge({
        status: 'written',
        root: '/out',
        written: ['a.go'],
        rejected: [{ path: '../evil', reason: 'unsafe or invalid path' }],
      });

      seedFile('art-e9', 'conv-1', 'a', 'a.go');
      const res = await useArtifactStore.getState().exportProject('conv-1');
      expect(res.status === 'written' && res.rejected).toHaveLength(1);
    });
  });
  describe('revisions', () => {
    it('preserves version history when an artifact is re-opened for revision', () => {
      const st = () => useArtifactStore.getState();

      st().startArtifact(
        { artifact_id: 'art-rev', type: 'code', title: 'Main', language: 'go', path: 'main.go' },
        'conv-1', 'msg-1',
      );
      st().appendContent({ artifact_id: 'art-rev', content: 'v1 body' });
      st().completeArtifact({ artifact_id: 'art-rev', version: 1 });

      // The revision arrives under the SAME id, because the server remapped it.
      st().startArtifact(
        { artifact_id: 'art-rev', type: 'code', title: 'Main', language: 'go', path: 'main.go' },
        'conv-1', 'msg-2',
      );
      st().appendContent({ artifact_id: 'art-rev', content: 'v2 body' });
      st().completeArtifact({ artifact_id: 'art-rev', version: 2 });

      const a = st().artifacts.get('art-rev')!;
      expect(a.currentVersion).toBe(2);
      // Showing a "v2" badge over a single version would be a lie.
      expect(a.versions).toHaveLength(2);
      expect(a.versions[0].content).toBe('v1 body');
      expect(a.versions[1].content).toBe('v2 body');
    });

    it('keeps the path when a revision omits it', () => {
      const st = () => useArtifactStore.getState();
      st().startArtifact(
        { artifact_id: 'art-rev2', type: 'code', title: 'M', language: 'go', path: 'cmd/main.go' },
        'conv-1', 'msg-1',
      );
      st().startArtifact(
        { artifact_id: 'art-rev2', type: 'code', title: 'M', language: 'go' },
        'conv-1', 'msg-2',
      );
      expect(st().artifacts.get('art-rev2')?.path).toBe('cmd/main.go');
    });

    it('does not inherit versions from a different conversation when two legacy chats share an artifact_id', () => {
      const st = () => useArtifactStore.getState();
      st().startArtifact(
        { artifact_id: 'art_app_main', type: 'html', title: 'Chat 1 Dice' },
        'conv-1', 'msg-1',
      );
      st().appendContent({ artifact_id: 'art_app_main', content: '<html>chat 1</html>' });
      st().completeArtifact({ artifact_id: 'art_app_main', version: 1 });

      // Chat 2 starts an artifact with the same legacy ID — must NOT inherit conv-1's version history!
      st().startArtifact(
        { artifact_id: 'art_app_main', type: 'html', title: 'Chat 2 Timer' },
        'conv-2', 'msg-2',
      );
      st().appendContent({ artifact_id: 'art_app_main', content: '<html>chat 2</html>' });
      st().completeArtifact({ artifact_id: 'art_app_main', version: 1 });

      const a = st().artifacts.get('art_app_main')!;
      expect(a.conversationId).toBe('conv-2');
      expect(a.versions).toHaveLength(1);
      expect(a.versions[0].content).toBe('<html>chat 2</html>');
    });
  });
});
