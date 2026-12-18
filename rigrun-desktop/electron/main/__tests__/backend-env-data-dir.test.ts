// @vitest-environment node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-72 and P3-162 — what the desktop actually puts in the spawned
 * backend's environment.
 *
 * Both defects were invisible for the same reason: nothing in the tree looked
 * at the child process's env. They are asserted here by capturing the real
 * `spawn` call, not by reading source and not by trusting a log line.
 *
 *   P0-72  RIGRUN_ALLOW_DEV_AUDIT_WRITE is the ONLY thing keeping a
 *          development build out of the production audit log, because the audit
 *          log deliberately does not follow RIGRUN_DATA_DIR (it resolves from
 *          HOME — see go-server/internal/security/audit_writeguard.go). The
 *          desktop granted that opt-in unconditionally in dev, so an agent told
 *          to redirect RIGRUN_DATA_DIR got a backend that wrote chat to the
 *          scratch profile and audit records to the REAL ~/.rigrun/audit.log,
 *          with the guard against exactly that disabled on its behalf.
 *
 *   P3-162 onboarding writes 'default_model'; backend-process turns it into
 *          RIGRUN_DEFAULT_MODEL. The key was missing from ALLOWED_PREF_KEYS so
 *          the write threw, AND the read used prefStore.get() raw against a
 *          store that holds safeStorage ciphertext. Either half alone breaks
 *          it, and the second half breaks it WORSE once the first is fixed —
 *          an unset variable becomes a base64 blob presented as a model tag.
 *
 * Reverting either fix fails a test here.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const spawned: Array<{ binary: string; args: string[]; env: Record<string, string> }> = [];

/** One backing map, shared by every `new Store({name:'secure-preferences'})`. */
const storeData = new Map<string, string>();

function fakeChild() {
  return {
    stdout: { on: vi.fn() },
    stderr: { on: vi.fn() },
    on: vi.fn(),
    kill: vi.fn(),
    killed: false,
    pid: 4243,
  };
}

vi.mock('child_process', () => ({
  spawn: (binary: string, args: string[], opts: { env: Record<string, string> }) => {
    spawned.push({ binary, args, env: opts.env });
    return fakeChild();
  },
  execFileSync: vi.fn(),
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const patched = { ...actual, existsSync: () => true };
  return { ...patched, default: patched };
});

const packaged = { value: false };

// A deliberately crude but HONEST safeStorage: encryptString produces bytes
// that decryptString can reverse and nothing else can, so a test that reads a
// value without decrypting it gets something visibly wrong rather than
// something that happens to work.
vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return packaged.value;
    },
    getPath: () => 'C:/fake-home',
  },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (v: string) => Buffer.from('enc:' + v),
    decryptString: (b: Buffer) => {
      const s = b.toString('utf8');
      if (!s.startsWith('enc:')) throw new Error('not ciphertext this key can read');
      return s.slice(4);
    },
  },
  ipcMain: { handle: vi.fn(), emit: vi.fn(), on: vi.fn() },
}));

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('electron-store', () => {
  class MockStore {
    get(key: string) {
      return storeData.get(key);
    }
    set(key: string, value: string) {
      storeData.set(key, value);
    }
    has(key: string) {
      return storeData.has(key);
    }
    delete(key: string) {
      storeData.delete(key);
    }
  }
  return { default: MockStore };
});

vi.mock('../backend-port', async () => {
  const actual = await vi.importActual<typeof import('../backend-port')>('../backend-port');
  return {
    ...actual,
    // Never 8787. Nothing binds this — spawn is captured — but a live backend
    // of Jesse's may be listening on the default and this test must not go
    // anywhere near it.
    resolveBackendPort: async () => ({ outcome: 'explicit', port: 18998 }),
  };
});

/**
 * The tag backend-process.ts pins when nothing else decided one. This is the
 * value P3-162 is about: a fresh install that pulled something else during
 * onboarding still started the backend on THIS, and 404'd on first chat.
 */
const HARDCODED_FALLBACK_MODEL = 'gemma4:12b';

/** The exact bytes `preferences:set` would have written for this value. */
function storeEncrypted(key: string, value: string): void {
  storeData.set(key, Buffer.from('enc:' + value).toString('base64'));
}

async function startOnce() {
  spawned.length = 0;
  vi.resetModules();
  const mod = await import('../backend-process');
  mod.__resetBackendProcessStateForTests();
  await mod.startBackend();
  mod.stopBackend();
  expect(spawned, 'the backend was never spawned').toHaveLength(1);
  return spawned[0];
}

describe('backend child environment', () => {
  let savedDataDir: string | undefined;
  let savedOptIn: string | undefined;
  let savedDefaultModel: string | undefined;

  beforeEach(() => {
    savedDataDir = process.env.RIGRUN_DATA_DIR;
    savedOptIn = process.env.RIGRUN_ALLOW_DEV_AUDIT_WRITE;
    savedDefaultModel = process.env.RIGRUN_DEFAULT_MODEL;
    delete process.env.RIGRUN_DATA_DIR;
    delete process.env.RIGRUN_ALLOW_DEV_AUDIT_WRITE;
    delete process.env.RIGRUN_DEFAULT_MODEL;
    storeData.clear();
    packaged.value = false;
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath =
      'C:/fake-resources';
  });

  afterEach(() => {
    if (savedDataDir === undefined) delete process.env.RIGRUN_DATA_DIR;
    else process.env.RIGRUN_DATA_DIR = savedDataDir;
    if (savedOptIn === undefined) delete process.env.RIGRUN_ALLOW_DEV_AUDIT_WRITE;
    else process.env.RIGRUN_ALLOW_DEV_AUDIT_WRITE = savedOptIn;
    if (savedDefaultModel === undefined) delete process.env.RIGRUN_DEFAULT_MODEL;
    else process.env.RIGRUN_DEFAULT_MODEL = savedDefaultModel;
  });

  // -------------------------------------------------------------- P0-72
  describe('P0-72: the dev audit-write opt-in follows the profile, not the build', () => {
    it('grants it when the run IS the default profile (Jesse dogfooding)', async () => {
      const { env } = await startOnce();
      expect(env.RIGRUN_ALLOW_DEV_AUDIT_WRITE).toBe('1');
    });

    it('WITHHOLDS it when RIGRUN_DATA_DIR points somewhere else', async () => {
      process.env.RIGRUN_DATA_DIR = 'C:/scratch/agent-profile/.rigrun';
      const { env } = await startOnce();
      // Not '0', not '' — absent. The Go guard checks for the exact value "1",
      // and the honest statement is "this desktop said nothing", which leaves
      // GuardDevelopmentRun to refuse and the backend to fail loudly.
      expect(env.RIGRUN_ALLOW_DEV_AUDIT_WRITE).toBeUndefined();
      // The redirect itself is still passed through — this changes ONE variable.
      expect(env.RIGRUN_DATA_DIR).toBe('C:/scratch/agent-profile/.rigrun');
    });

    it('leaves an explicit caller decision alone in both directions', async () => {
      process.env.RIGRUN_DATA_DIR = 'C:/scratch/agent-profile/.rigrun';
      process.env.RIGRUN_ALLOW_DEV_AUDIT_WRITE = '1';
      const redirected = await startOnce();
      expect(redirected.env.RIGRUN_ALLOW_DEV_AUDIT_WRITE).toBe('1');

      delete process.env.RIGRUN_DATA_DIR;
      process.env.RIGRUN_ALLOW_DEV_AUDIT_WRITE = '0';
      const def = await startOnce();
      expect(def.env.RIGRUN_ALLOW_DEV_AUDIT_WRITE).toBe('0');
    });

    it('never grants it in a packaged build', async () => {
      packaged.value = true;
      const def = await startOnce();
      expect(def.env.RIGRUN_ALLOW_DEV_AUDIT_WRITE).toBeUndefined();
    });
  });

  // ------------------------------------------------------- P3-162 / P3-163
  describe('P3-162: the model onboarding picked is the model the backend starts with', () => {
    it('passes the DECRYPTED tag as RIGRUN_DEFAULT_MODEL', async () => {
      storeEncrypted('default_model', 'gemma3:4b');
      const { env } = await startOnce();
      expect(env.RIGRUN_DEFAULT_MODEL).toBe('gemma3:4b');
    });

    it('does not hand the backend the stored ciphertext', async () => {
      storeEncrypted('default_model', 'gemma3:4b');
      const { env } = await startOnce();
      // The bug a naive allowlist-only fix would ship: RIGRUN_DEFAULT_MODEL set
      // to the base64 blob. Not "no model configured" — a model tag that
      // cannot exist.
      expect(env.RIGRUN_DEFAULT_MODEL).not.toBe(storeData.get('default_model'));
      expect(env.RIGRUN_DEFAULT_MODEL).not.toMatch(/^ZW5j/);
    });

    it('falls through to the hardcoded default when onboarding stored nothing', async () => {
      const { env } = await startOnce();
      // backend-process.ts pins a last-resort tag a few lines further down.
      // Pinned here so that if it changes, the two tests below still say what
      // they mean: "the fallback ran" rather than "some string appeared".
      expect(env.RIGRUN_DEFAULT_MODEL).toBe(HARDCODED_FALLBACK_MODEL);
    });

    it('does not override a variable the operator set explicitly', async () => {
      storeEncrypted('default_model', 'gemma3:4b');
      process.env.RIGRUN_DEFAULT_MODEL = 'qwen3:8b';
      const { env } = await startOnce();
      expect(env.RIGRUN_DEFAULT_MODEL).toBe('qwen3:8b');
    });

    it('P3-163: an UNREADABLE default_model falls through rather than passing garbage', async () => {
      // Present in the store, but not something this key can decrypt — a
      // profile copied between machines, or a keychain that changed under us.
      const ciphertext = Buffer.from('some other key wrote this').toString('base64');
      storeData.set('default_model', ciphertext);
      const { env } = await startOnce();
      expect(env.RIGRUN_DEFAULT_MODEL).toBe(HARDCODED_FALLBACK_MODEL);
      expect(env.RIGRUN_DEFAULT_MODEL).not.toBe(ciphertext);
    });
  });
});

// ---------------------------------------------------------------------------
// The predicate the P0-72 fix turns on, on its own. `resolveDataDir()` is 32D's
// and is tested in local-credential.test.ts; what is new here is the comparison
// against the default, which decides whether the audit opt-in is handed over.
// ---------------------------------------------------------------------------
describe('P0-72: isDataDirRedirected', () => {
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env.RIGRUN_DATA_DIR;
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.RIGRUN_DATA_DIR;
    else process.env.RIGRUN_DATA_DIR = saved;
  });

  async function load() {
    vi.resetModules();
    return import('../data-dir');
  }

  it('is false when the variable is unset', async () => {
    delete process.env.RIGRUN_DATA_DIR;
    const m = await load();
    expect(m.isDataDirRedirected()).toBe(false);
  });

  it('is false when the variable is whitespace only', async () => {
    // resolveDataDir() treats whitespace as unset (matching Go's TrimSpace), so
    // this run IS the default profile and must keep the opt-in.
    process.env.RIGRUN_DATA_DIR = '   ';
    const m = await load();
    expect(m.isDataDirRedirected()).toBe(false);
  });

  it('is false when it names the default profile the long way round', async () => {
    const m = await load();
    process.env.RIGRUN_DATA_DIR = m.defaultDataDir() + '/';
    const m2 = await load();
    expect(m2.isDataDirRedirected()).toBe(false);
  });

  it('is false for the default profile in a different case on Windows', async () => {
    const m = await load();
    process.env.RIGRUN_DATA_DIR = m.defaultDataDir().toUpperCase();
    const m2 = await load();
    // Withholding the opt-in from Jesse because his shell spelled the drive
    // letter differently would make the fix worse than the defect.
    expect(m2.isDataDirRedirected()).toBe(process.platform !== 'win32');
  });

  it('is true for any other directory', async () => {
    process.env.RIGRUN_DATA_DIR = 'C:/scratch/agent-profile/.rigrun';
    const m = await load();
    expect(m.isDataDirRedirected()).toBe(true);
  });
});
