// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-194 and P0-192 — RigRun does its own setup, and a Retry offered
// is a Retry that could work.
//
// THE OWNER'S PRINCIPLE, 2026-09-11, BINDING
// ------------------------------------------
// "I don't like forcing the user to do more things in other applications — it
// should all be handled by RigRun after they install, and set up the needed app
// like Ollama."
//
// WHAT WAS THERE
// --------------
// Five confirmed instances. Four in `features/chat/model-readiness.ts`:
//
//   :289  "Install Ollama from ollama.com and run `ollama pull gemma3:4b`"
//   :292  "Start it (`ollama serve`)"
//   :295  "Run `ollama pull gemma3:4b` in a terminal"
//   :297  "Start a local model server (`ollama serve`)"
//
// and a fifth that was worse because it had been TRANSLATED rather than
// removed — `locales/{en,ar}/discovery.json` `unsupported.body` ended "Update
// the backend, or run rigrun doctor from a terminal", in both languages. This
// sweep found two more of the same shape in the main process, in the very
// handler whose job is to install Ollama for the user:
// `electron/main/ipc/setup.ts` answered a failed signature check with "Install
// Ollama manually from ollama.com", and a failed launch with "Please install
// Ollama manually."
//
// WHY THIS FILE IS TWO TESTS AND NOT ONE
// --------------------------------------
// 40E wrote a version of the first half scoped to the onboarding download
// screen. Scoping a doctrine to one screen is what let four instances survive
// in a file nobody was looking at, so the scan here covers EVERY locale value
// in EVERY language plus every prose string literal in the renderer, the app
// shell and the main process. But a text scan alone would have passed against
// the broken build the day before P0-192 was filed: the sentence would have
// been clean and the only button on screen would still have been a Retry that
// could not succeed. So the second half renders the REAL MessageBubble over
// the REAL envelope and asserts on what a person can press.
//
// THE SCAN IS REQUIRED TO PROVE IT LOOKED
// ---------------------------------------
// Three vacuous gates in three waves. This one states its own coverage as
// assertions — a floor on files and strings scanned, both languages present —
// and feeds the seven real historical sentences through its own matcher and
// requires every one to be caught. A matcher that stopped matching would
// otherwise report a clean product.
//
// SAFETY
// ------
// A live backend of the owner's may listen on :8787 and the owner's real Ollama
// on 11434. `fetch` RECORDS AND THROWS and `escaped` is asserted empty. Every
// action crosses a stubbed preload bridge. `setup.pullModel` is stubbed and
// asserted NEVER CALLED — an agent working in this repository started a real
// 3.3 GB pull into the owner's ~/.ollama this week, and the "Download a model"
// offer deliberately opens the confirmation screen rather than pulling.
// ---------------------------------------------------------------------------

import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor } from '@testing-library/react';

// ---------------------------------------------------------------------------
// Mocks — declared before the subject is imported.
//
// The stores MessageBubble reaches for on the way to an error bubble. The
// sidebar store is deliberately NOT mocked: two of the four offers are "open
// this screen", and the assertion is that the screen actually opens.
// ---------------------------------------------------------------------------

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    // P0-218: spread the real module so an export added to lib/api.ts cannot
    // silently vanish from this double. P3-372 is the cost of that: an export
    // nobody names is now the LIVE one, so both fetch-calling functions are
    // overridden below -- apiFetchRaw explicitly, even though nothing here
    // calls it today.
    ...actual,
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    getBackendUrl: vi.fn().mockReturnValue('http://127.0.0.1:8787'),
    apiFetch: vi.fn(async () => ({})),
    getToken: vi.fn().mockReturnValue('test-token'),
    setRollingMemoryHealth: vi.fn(),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

function mockZustandStore(state: Record<string, unknown>) {
  return Object.assign(
    vi.fn((selector?: (s: Record<string, unknown>) => unknown) =>
      selector ? selector(state) : state,
    ),
    { getState: vi.fn(() => state), setState: vi.fn() },
  );
}

vi.mock('@/stores/conversationStore', () => ({
  useConversationStore: mockZustandStore({
    conversations: [],
    activeConversationId: 'conv-1',
    activeConversation: null,
    messages: [],
    addMessage: vi.fn(),
    updateConversation: vi.fn(),
  }),
  updateMessagesForConv: vi.fn(),
  getMessagesForConv: vi.fn(() => []),
}));
vi.mock('@/stores/researchStore', () => ({
  useResearchStore: mockZustandStore({
    phase: 'idle',
    conversationId: null,
    setError: vi.fn(),
    hydrateFromMessageMetadata: vi.fn(),
  }),
}));
vi.mock('@/stores/contentPanelStore', () => ({
  useContentPanelStore: mockZustandStore({ open: vi.fn(), close: vi.fn() }),
}));
vi.mock('@/stores/codegenStore', () => ({ useCodegenStore: mockZustandStore({}) }));
// P0-225: the REAL toolsStore, not a two-field invention of it.
//
// The double this replaces was `{ isAgenticActive, completeAgentic }`, and
// useSendMessage.ts calls `store.addToolCall()`, `store.completeToolCall()` and
// `store.requestApproval()` on the same object (useSendMessage.ts onToolEvent).
// All three were `undefined`, inside a fire-and-forget SSE handler where the
// TypeError lands in a promise nobody awaits — P0-218's shape, on the path
// P3-370 was found on. Seeding the real store cannot drift from it, and a seed
// naming a field the store does not have is a typecheck error.
// See stores/__tests__/support/seed-store.ts.
import { useToolsStore } from '@/stores/toolsStore';
import { seedStore } from '@/stores/__tests__/support/seed-store';

beforeEach(() => {
  seedStore(useToolsStore, { isAgenticActive: false });
});
vi.mock('@/stores/artifactStore', () => ({ useArtifactStore: mockZustandStore({}) }));
vi.mock('@/stores/imagegenStore', () => ({ useImagegenStore: mockZustandStore({}) }));
vi.mock('@/stores/projectStore', () => ({
  useProjectStore: mockZustandStore({ activeProjectId: null, getProjectContext: vi.fn() }),
}));
vi.mock('@/stores/skillsStore', () => ({ useSkillsStore: mockZustandStore({ skills: [] }) }));
vi.mock('@/hooks/SendMessageContext', () => ({
  useSendMessageContext: () => ({
    sendMessage: vi.fn(),
    regenerateResponse: vi.fn(),
    isSpeculative: false,
    cancel: vi.fn(),
  }),
}));

import { MessageBubble } from '@/features/chat/components/message-bubble';
import {
  chatErrorEnvelope,
  NOTHING_MEASURED,
  type ModelReadiness,
} from '@/features/chat/model-readiness';
import { useSidebarStore } from '@/stores/sidebarStore';

// ===========================================================================
// PART ONE — the product-wide copy scan
// ===========================================================================

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** apps/desktop/src/features/chat/__tests__ -> rigrun-desktop */
const ROOT = path.resolve(HERE, '..', '..', '..', '..', '..', '..');
const LOCALES = path.join(ROOT, 'apps', 'desktop', 'src', 'locales');

/**
 * The shapes that mean "go and do something outside RigRun".
 *
 * Each is deliberately narrow enough to name a real defect and wide enough to
 * catch the next one. `cli` is restricted to the two binaries RigRun manages —
 * a skill template that shows a developer an `npm publish` line is describing
 * somebody else's tool to somebody else, not sending this user on an errand.
 */
const HOMEWORK_RULES: ReadonlyArray<readonly [string, RegExp]> = [
  // A command line for a tool RigRun installs, starts and drives itself.
  ['cli', /\b(?:ollama|rigrun)\s+(?:pull|serve|run|list|ps|rm|create|cp|show|doctor|start|stop)\b/i],
  // The place a person would type it. "terminal state" is a stream, not a shell.
  [
    'terminal',
    /\bterminal\b(?!\s+(?:state|status|condition|phase|event|value|node))|\bcommand[- ]line\b|\bcommand prompt\b|\bpowershell\b|\bcmd\.exe\b/i,
  ],
  // Somewhere else on the internet to go and fetch something. The user's own
  // machine is scrubbed out before this runs — see OWN_MACHINE below.
  ['website', /https?:\/\/|\b[a-z0-9-]{2,}\.(?:com|org|net|io|ai|dev)\b/i],
  // The errand stated outright.
  [
    'yourself',
    /\b(?:install|download|set\s+(?:it|one|them)\s+up|get|fetch)\s+(?:it|them|this|that|one)\s+yourself\b/i,
  ],
  // The same errand in one word. Scoped to installing and downloading so it
  // does not fire on "select and copy the key manually", which is a clipboard
  // fallback INSIDE RigRun and not an errand outside it.
  [
    'manually',
    /\b(?:install|installing|download|downloading|set\s+up|obtain|fetch)\b[^.]{0,40}\bmanually\b|\bmanually\b[^.]{0,40}\b(?:install|download)\b/i,
  ],
];

/**
 * Addresses that ARE the user's own machine, removed before the `website` rule.
 *
 * Naming the address RigRun tried is evidence, not a destination: "(last tried
 * http://127.0.0.1:11434)" is the most useful fact in a nothing-answered
 * sentence, and it is the same string Settings -> Backend shows. The carve-out
 * is exactly loopback, the RFC1918 ranges and a tailnet name. Everything on the
 * public internet still trips the rule, which is the whole point of the rule.
 */
const OWN_MACHINE =
  /\b(?:https?:\/\/)?(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[?::1\]?|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|[a-z0-9-]+\.ts\.net)(?::\d{1,5})?(?:\/\S*)?/gi;

/** Apply every rule to one string; returns the names of the rules it trips. */
function rulesTripped(text: string): string[] {
  return HOMEWORK_RULES.filter(([name, re]) =>
    re.test(name === 'website' ? text.replace(OWN_MACHINE, ' ') : text),
  ).map(([name]) => name);
}

/**
 * The sentences this row was filed about, plus the two the sweep then found.
 *
 * These are here so the MATCHER is tested, not just the tree. A regex that
 * silently stopped matching would otherwise report a clean product forever,
 * which is precisely how the four `model-readiness.ts` instances survived a
 * gate that existed on another screen.
 */
const HISTORICAL_INSTANCES: ReadonlyArray<readonly [string, string]> = [
  ['model-readiness.ts:289', 'Install Ollama from ollama.com and run `ollama pull gemma3:4b`, or point RigRun at a model server you already have in Settings → Backend.'],
  ['model-readiness.ts:292', 'Start it (`ollama serve`), or point RigRun at a model server in Settings → Backend.'],
  ['model-readiness.ts:295', 'Run `ollama pull gemma3:4b` in a terminal, then send again.'],
  ['model-readiness.ts:297', 'Start a local model server (`ollama serve`), or point RigRun at one in Settings → Backend.'],
  ['en/discovery.json unsupported.body', 'RigRun asked {{url}} and that path is not served. Nothing was probed, and nothing here is claimed either way. Update the backend, or run rigrun doctor from a terminal.'],
  ['setup.ts signature refusal', 'The Ollama installer failed its code-signature check and was not run. Install Ollama manually from ollama.com.'],
  ['setup.ts launch failure', 'Could not launch installer. Please install Ollama manually.'],
];

/**
 * The ONE deliberate exception, stated in full so nothing can hide behind it.
 *
 * An OpenRouter API key is the user's own account with a third party. RigRun
 * cannot mint one, so naming where it comes from is not a capability RigRun
 * declined to provide — it is the boundary of what RigRun is. Recorded as an
 * exact value per exact key: a new homework string at these keys still fails,
 * and this list may not be widened without a reader noticing.
 */
const DELIBERATE_EXCEPTIONS: ReadonlyArray<{ file: string; key: string; value: string; why: string }> = [
  {
    file: 'en/onboarding.json',
    key: 'configure.cloudKeyLink',
    value: 'openrouter.ai/keys',
    why: 'A third-party account credential. RigRun cannot issue one.',
  },
  {
    file: 'ar/onboarding.json',
    key: 'configure.cloudKeyLink',
    value: 'openrouter.ai/keys',
    why: 'Same string, second language — kept in sync deliberately.',
  },
];

interface Row {
  origin: string;
  where: string;
  text: string;
}

function walkFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (['node_modules', '__tests__', 'out', 'dist', 'generated'].includes(e.name)) continue;
      if (e.name.startsWith('.next')) continue;
      walkFiles(p, out);
    } else out.push(p);
  }
  return out;
}

/** Every value of every locale file, in every language this build ships. */
function localeRows(): { rows: Row[]; languages: string[]; files: number } {
  const languages = fs
    .readdirSync(LOCALES, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  const rows: Row[] = [];
  let files = 0;
  for (const lng of languages) {
    for (const f of fs.readdirSync(path.join(LOCALES, lng))) {
      if (!f.endsWith('.json')) continue;
      files += 1;
      const parsed = JSON.parse(fs.readFileSync(path.join(LOCALES, lng, f), 'utf8'));
      const visit = (o: Record<string, unknown>, prefix: string) => {
        for (const [k, v] of Object.entries(o)) {
          const key = prefix ? `${prefix}.${k}` : k;
          if (typeof v === 'string') rows.push({ origin: `${lng}/${f}`, where: key, text: v });
          else if (v && typeof v === 'object') visit(v as Record<string, unknown>, key);
        }
      };
      visit(parsed, '');
    }
  }
  return { rows, languages, files };
}

/**
 * Every PROSE string literal in the renderer, the app shell and the main
 * process.
 *
 * Prose means five words or more. That threshold is what separates a sentence
 * a person reads from a configuration value that happens to be a URL —
 * `http://localhost:8787` is a default, `https://unpkg.com/react@18/...` is a
 * script tag inside a sandboxed artifact, and neither is an instruction. A
 * homework sentence is never four words long; every one of the seven real
 * instances above is a full sentence.
 *
 * Comment lines are skipped by shape (`//`, `/*`, leading `*`), which is also
 * why literals are extracted per line rather than per file.
 */
const LITERAL = new RegExp(
  "'((?:[^'\\\\\\n]|\\\\.)*)'" + '|' +
  '"((?:[^"\\\\\\n]|\\\\.)*)"' + '|' +
  '`((?:[^`\\\\]|\\\\.)*)`',
  'g',
);

/** An inline SVG carries the XML namespace URL. It is an asset, not copy. */
const IS_ASSET = /data:image\/|www\.w3\.org/;

function sourceRows(): { rows: Row[]; files: number } {
  const dirs = [
    path.join(ROOT, 'apps', 'desktop', 'src'),
    path.join(ROOT, 'src'),
    path.join(ROOT, 'electron', 'main'),
  ];
  const rows: Row[] = [];
  let files = 0;
  for (const d of dirs) {
    for (const f of walkFiles(d)) {
      if (!/\.(ts|tsx)$/.test(f)) continue;
      if (/\.test\.(ts|tsx)$/.test(f)) continue;
      if (f.includes(`${path.sep}locales${path.sep}`)) continue;
      files += 1;
      const rel = path.relative(ROOT, f).replace(/\\/g, '/');
      const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/);
      let inBlock = false;
      lines.forEach((line, i) => {
        const t = line.trim();
        if (inBlock) {
          if (t.includes('*/')) inBlock = false;
          return;
        }
        if (t.startsWith('/*')) {
          if (!t.includes('*/')) inBlock = true;
          return;
        }
        if (t.startsWith('//') || t.startsWith('*')) return;
        LITERAL.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = LITERAL.exec(line)) !== null) {
          const s = m[1] ?? m[2] ?? m[3] ?? '';
          if (s.trim().split(/\s+/).filter(Boolean).length < 5) continue;
          if (IS_ASSET.test(s)) continue;
          rows.push({ origin: rel, where: `L${i + 1}`, text: s });
        }
      });
    }
  }
  return { rows, files };
}

function violations(rows: readonly Row[]): Array<Row & { rule: string }> {
  const out: Array<Row & { rule: string }> = [];
  for (const r of rows) {
    const excused = DELIBERATE_EXCEPTIONS.some(
      (e) => e.file === r.origin && e.key === r.where && e.value === r.text,
    );
    if (excused) continue;
    for (const rule of rulesTripped(r.text)) out.push({ rule, ...r });
  }
  return out;
}

describe('P0-194 — the copy sweep is real before it is clean', () => {
  it('reads every language and a floor of files and strings, and says so', () => {
    const loc = localeRows();
    const src = sourceRows();

    // Both shipped languages. The fifth instance existed because a homework
    // sentence was TRANSLATED; a scan of `en` alone would have reported the
    // product clean while the Arabic copy still said it.
    expect(loc.languages, 'a shipped language stopped being scanned').toEqual(['ar', 'en']);
    expect(loc.files, 'locale files scanned').toBeGreaterThanOrEqual(10);
    expect(loc.rows.length, 'locale strings scanned').toBeGreaterThanOrEqual(1500);
    expect(src.files, 'source files scanned').toBeGreaterThanOrEqual(200);
    expect(src.rows.length, 'prose literals scanned').toBeGreaterThanOrEqual(1500);

    // And the subjects this row was filed against are actually inside the scan,
    // by name. A walker that silently stopped descending would otherwise pass
    // every floor above on the remaining files.
    const origins = new Set([...loc.rows, ...src.rows].map((r) => r.origin));
    for (const required of [
      'en/discovery.json',
      'ar/discovery.json',
      'apps/desktop/src/features/chat/model-readiness.ts',
      'electron/main/ipc/setup.ts',
    ]) {
      expect(origins.has(required), `${required} was not reached by the scan`).toBe(true);
    }
  });

  it('catches all seven real historical sentences', () => {
    for (const [name, sentence] of HISTORICAL_INSTANCES) {
      const matched = rulesTripped(sentence);
      expect(matched.length, `the matcher no longer catches ${name}: ${sentence}`).toBeGreaterThan(0);
    }
  });

  it('does not fire on the sentences that replaced them', () => {
    // The other half of a live matcher: it has to be quiet about correct copy,
    // or the only way to pass it is to say nothing at all.
    for (const clean of [
      'RigRun can install Ollama and download a model for you, here, without leaving this window.',
      'RigRun can start it for you. You can also point RigRun at a model server you already run.',
      'No model server answered at any address RigRun checked, so there is nothing to generate a reply.',
      'Settings -> Backend shows what it can reach.',
    ]) {
      const matched = rulesTripped(clean);
      expect(matched, `a correct sentence was flagged: ${clean}`).toEqual([]);
    }
  });

  it('finds no copy anywhere in the product that sends the user elsewhere', () => {
    const rows = [...localeRows().rows, ...sourceRows().rows];
    const found = violations(rows);
    const printed = found
      .map((v) => `  [${v.rule}] ${v.origin}:${v.where}\n      ${v.text}`)
      .join('\n');
    expect(
      found,
      found.length
        ? `P0-194: copy that sends the user outside RigRun:\n${printed}\n\n` +
          'Each of these is a capability RigRun declined to provide. Replace the ' +
          'sentence with an action: install, start, download, or connect.'
        : '',
    ).toEqual([]);
  });
});

// ===========================================================================
// PART TWO — what a person can actually press
// ===========================================================================

/** A machine with a working RigRun backend and nothing serving a model. */
function noModelServer(over: Partial<ModelReadiness> = {}): ModelReadiness {
  return {
    ...NOTHING_MEASURED,
    backendAnswered: true,
    chatBackend: {
      state: 'none',
      baseUrl: 'http://127.0.0.1:11434',
      elapsedMs: 41_000,
      detail: 'no model server answered; still checking every 30s',
    },
    ...over,
  };
}

interface BridgeCalls {
  installOllama: number;
  startOllama: number;
  pullModel: string[];
}

let calls: BridgeCalls;
let escaped: string[];

function installBridge(opts: { installSucceeds?: boolean; startSucceeds?: boolean } = {}) {
  (window as unknown as Record<string, unknown>).rigrun = {
    setup: {
      installOllama: vi.fn(async () => {
        calls.installOllama += 1;
        return opts.installSucceeds === false
          ? { success: false, error: 'the installer exited 1' }
          : { success: true };
      }),
      startOllama: vi.fn(async () => {
        calls.startOllama += 1;
        return { ready: opts.startSucceeds !== false };
      }),
      // Present and asserted never called. The "Download a model" offer leads
      // to the confirmation screen; a direct pull here would be P0-188 again.
      pullModel: vi.fn(async (name: string) => {
        calls.pullModel.push(name);
        return { success: false };
      }),
    },
  };
}

/** Render the real bubble over a real envelope, with a retry handler supplied. */
function renderError(
  envelope: ReturnType<typeof chatErrorEnvelope>,
  onRetry?: (id: string) => void,
) {
  const message = {
    id: 'msg_a',
    conversation_id: 'conv-1',
    parent_id: 'msg_u',
    active_child_id: null,
    role: 'assistant',
    content: envelope,
    created_at: '2026-09-11T10:00:00Z',
    status: 'failed',
    metadata: null,
  };
  return render(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    <MessageBubble message={message as any} conversationId="conv-1" onRetry={onRetry} />,
  );
}

function retryButton(): HTMLElement | null {
  return screen.queryByRole('button', { name: /retry message/i });
}

beforeEach(() => {
  calls = { installOllama: 0, startOllama: 0, pullModel: [] };
  escaped = [];
  useSidebarStore.setState({ settingsOpen: false, settingsTab: 'general' });
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      escaped.push(typeof input === 'string' ? input : String(input));
      throw new Error(`no request may leave this test (attempted ${String(input)})`);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as unknown as Record<string, unknown>).rigrun;
  expect(escaped, 'a request escaped this test').toEqual([]);
  expect(calls.pullModel, 'a model download was started from a chat bubble').toEqual([]);
});

describe('P0-194 — a chat failure offers an action, not an errand', () => {
  it('offers to install Ollama, and installs it, when the binary is absent', async () => {
    installBridge();
    const onRetry = vi.fn();
    renderError(chatErrorEnvelope(noModelServer({ ollamaInstalled: false, ollamaRunning: false })), onRetry);

    const install = screen.getByTestId('chat-error-offer-install-ollama');
    expect(install.textContent).toBe('Install Ollama');
    expect(screen.getByTestId('chat-error-offer-connect-server')).not.toBeNull();

    fireEvent.click(install);
    await waitFor(() => expect(calls.installOllama).toBe(1));
    // The condition that made the send fail is gone, so RigRun finishes the job
    // rather than telling the user to press something.
    await waitFor(() => expect(onRetry).toHaveBeenCalledWith('msg_a'));
  });

  it('offers to start Ollama, and starts it, when it is installed but down', async () => {
    installBridge();
    const onRetry = vi.fn();
    renderError(chatErrorEnvelope(noModelServer({ ollamaInstalled: true, ollamaRunning: false })), onRetry);

    const start = screen.getByTestId('chat-error-offer-start-ollama');
    expect(start.textContent).toBe('Start Ollama');
    expect(screen.queryByTestId('chat-error-offer-install-ollama')).toBeNull();

    fireEvent.click(start);
    await waitFor(() => expect(calls.startOllama).toBe(1));
    await waitFor(() => expect(onRetry).toHaveBeenCalledWith('msg_a'));
  });

  it('opens the model browser rather than starting a download, when Ollama has no models', () => {
    installBridge();
    renderError(
      chatErrorEnvelope(
        noModelServer({ ollamaInstalled: true, ollamaRunning: true, installedModelCount: 0 }),
      ),
      vi.fn(),
    );

    const download = screen.getByTestId('chat-error-offer-download-model');
    expect(download.textContent).toBe('Download a model');
    fireEvent.click(download);

    // P0-188: the screen that names the size, the destination and the cancel.
    // `calls.pullModel` is asserted empty in afterEach for every case here.
    expect(useSidebarStore.getState().settingsOpen).toBe(true);
    expect(useSidebarStore.getState().settingsTab).toBe('models');
  });

  it('opens Settings -> Backend for the one offer that is configuration', () => {
    installBridge();
    renderError(chatErrorEnvelope(noModelServer({ ollamaInstalled: false })), vi.fn());

    fireEvent.click(screen.getByTestId('chat-error-offer-connect-server'));
    expect(useSidebarStore.getState().settingsOpen).toBe(true);
    expect(useSidebarStore.getState().settingsTab).toBe('backend');
  });

  it('says what went wrong in the installer\'s own words when it fails', async () => {
    installBridge({ installSucceeds: false });
    const onRetry = vi.fn();
    renderError(chatErrorEnvelope(noModelServer({ ollamaInstalled: false })), onRetry);

    fireEvent.click(screen.getByTestId('chat-error-offer-install-ollama'));
    const failure = await screen.findByTestId('chat-error-offer-failure');
    expect(failure.textContent).toContain('the installer exited 1');
    expect(onRetry, 'a failed repair must not re-send the message').not.toHaveBeenCalled();
  });

  it('withholds the two offers it cannot perform when there is no desktop shell', () => {
    // No bridge: a browser build. A button that cannot work is worse than none.
    renderError(chatErrorEnvelope(noModelServer({ ollamaInstalled: false })), vi.fn());
    expect(screen.queryByTestId('chat-error-offer-install-ollama')).toBeNull();
    expect(screen.getByTestId('chat-error-offer-connect-server')).not.toBeNull();
  });

  it('never renders a command, a terminal or a website in the bubble itself', () => {
    installBridge();
    for (const readiness of [
      noModelServer({ ollamaInstalled: false, ollamaRunning: false }),
      noModelServer({ ollamaInstalled: true, ollamaRunning: false }),
      noModelServer({ ollamaInstalled: true, ollamaRunning: true, installedModelCount: 0 }),
      noModelServer(),
      { ...NOTHING_MEASURED, backendAnswered: false },
      { ...NOTHING_MEASURED },
    ]) {
      cleanup();
      const { container } = renderError(chatErrorEnvelope(readiness, 'Request failed.'), vi.fn());
      const text = (container.textContent ?? '').replace(/\s+/g, ' ');
      const found = rulesTripped(text);
      expect(found, `the rendered bubble said: ${text}`).toEqual([]);
    }
  });
});

describe('P0-192 — a Retry offered is a Retry that could work', () => {
  it('withholds Retry on a non-retryable error EVEN THOUGH onRetry is supplied', () => {
    installBridge();
    const envelope = chatErrorEnvelope(noModelServer({ ollamaInstalled: false }));
    // The measurement 40B made and could not make visible.
    expect(envelope.retryable).toBe(false);

    // `onRetry` supplied, exactly as MessageList supplies it to every bubble.
    // Under `(isRetryable || onRetry)` this rendered a Retry that would fail
    // forever; that is the whole of P0-192.
    renderError(envelope, vi.fn());
    expect(retryButton(), 'a Retry that cannot succeed is on screen').toBeNull();
    // And the thing that CAN help is there instead.
    expect(screen.getByTestId('chat-error-offers')).not.toBeNull();
  });

  it('still offers Retry when the measurement says retrying can help', () => {
    installBridge();
    const onRetry = vi.fn();
    // Backend down: it restarts itself, so sending again is the right control.
    renderError(chatErrorEnvelope({ ...NOTHING_MEASURED, backendAnswered: false }), onRetry);

    const button = retryButton();
    expect(button, 'a retryable failure lost its Retry').not.toBeNull();
    fireEvent.click(button!);
    expect(onRetry).toHaveBeenCalledWith('msg_a');
  });

  it('offers Retry for a failed message that carries no measurement at all', () => {
    installBridge();
    const onRetry = vi.fn();
    render(
      <MessageBubble
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        message={{
          id: 'msg_b',
          conversation_id: 'conv-1',
          parent_id: 'msg_u',
          active_child_id: null,
          role: 'assistant',
          content: { type: 'text', text: '' },
          created_at: '2026-09-11T10:00:00Z',
          status: 'failed',
          metadata: null,
        } as any}
        conversationId="conv-1"
        onRetry={onRetry}
      />,
    );
    expect(retryButton(), 'a bare transport failure lost its Retry').not.toBeNull();
  });

  it('renders no Retry when no caller passed one, rather than a button that does nothing', () => {
    installBridge();
    renderError(chatErrorEnvelope({ ...NOTHING_MEASURED, backendAnswered: false }));
    expect(retryButton()).toBeNull();
  });
});
