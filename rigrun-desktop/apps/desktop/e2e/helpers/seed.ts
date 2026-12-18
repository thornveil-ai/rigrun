// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P4-3 — the states the crawl could not produce on its own.
//
// THE GAP THIS CLOSES
// -------------------
// reachability.spec.ts measures which MODULES the browser loaded. Crash
// detection rides along on that crawl, so it can only see a crash in a
// component that actually RENDERED — and loading is not rendering. Half the
// panels in this app open with `if (items.length === 0) return null` or its
// cousins, so their module is in webpack's registry, the crawl records them as
// reached, and their JSX has never once been evaluated. A hooks violation in
// one of those is invisible to a green crawl. That is the same shape as P1-37,
// one level down: there the unmeasured surface was a Settings tab nobody
// opened; here it is a branch nobody had data for.
//
// WHY ROUTE FULFILMENT AND NOT STORE INJECTION
// --------------------------------------------
// helpers/expose-stores.ts exists and its own comments admit it cannot reliably
// intercept Zustand's `create` through a Next bundle — it falls back to
// watching for a devtools global that this app does not set. Seeding through
// the network boundary needs no knowledge of internals, survives a store
// rename, and drives the app the way the app is actually driven.
//
// It also removes a dependency the crawl should never have had. Right now the
// "normal" state runs against whatever backend happens to be up: this
// workstation's had exactly one conversation, one project, zero folders and an
// empty memory profile, so which branches got exercised was an accident of a
// developer's local database. A run whose coverage depends on that is not
// reproducible and cannot run in CI at all.
//
// WHY THREE STATES AND NOT ONE
// ----------------------------
// Every list surface in this app has three renderings and they share almost no
// code: the populated list, the empty state, and the error state. A live
// backend gives you exactly one of them per endpoint and never tells you which.
//
//   populated — lists have rows, and a conversation has a message thread with
//               markdown, a citation, a fenced code block, a thinking block and
//               a tool result, so the whole markdown-renderer package renders
//               rather than merely loading. CitationLink's conditional-hook
//               crash (P4-4) lived behind exactly this.
//   empty     — every list returns zero rows. The dev backend has data, so the
//               empty states had never been rendered by any crawl.
//   erroring  — HTTP 500 with a problem+json body. Distinct from the existing
//               'backend unreachable' state, which calls route.abort('failed')
//               and therefore exercises the OFFLINE path — a different branch
//               in every component that distinguishes them.
//
// SHAPES ARE COPIED FROM THE RUNNING BACKEND, NOT INVENTED.
// Every fixture below was taken from a live GET against localhost:8787 on
// 2026-08-23 and then populated. A fixture with the wrong shape renders an
// empty state, which looks exactly like a seed that worked and is the one
// failure mode that would make this whole helper worthless. That is why
// reachability.spec.ts asserts the seeded surfaces are ON SCREEN rather than
// trusting the routes to have done anything.
import type { Page, Route } from '@playwright/test';

/** ISO timestamps near now, so date grouping puts rows under "Today". */
const now = () => new Date().toISOString();
const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();

// FINISH.md P0-149. These ids are HEX, and that is load-bearing.
//
// They used to be 'conv_seed_aaaaaaaaaaaa' and 'conv_seed_bbbbbbbbbbbb', which
// no backend in this repository can mint and which the app's own guard
// rejects: validateConversationId() in lib/classification-guard.ts accepts a
// UUID or /^conv_[0-9a-f]{16}$/i, and 'seed_aaaaaaaaaaaa' is neither hex nor
// sixteen characters. All four Go generators produce "conv_" + 16 hex, so the
// fixture was the one shape the product refuses.
//
// The cost was not a red test. sanitizeConversationIdForAPI() throws BEFORE
// the fetch in recordExport(), so a seeded export died inside the client with
// no request on the wire and no file written -- which reads exactly like
// "export is silently dead outside Electron", and was reported as possibly
// that. It is not: with an id of this shape the same click posts
// /export/record and fires a real download in a plain browser under next dev.
// A fixture the product would reject can only ever produce false negatives,
// so seed-fixture-ids.test.ts now runs these through the app's own validator.
export const CONV_A = 'conv_5eedaaaaaaaaaaaa';
export const CONV_B = 'conv_5eedbbbbbbbbbbbb';

/**
 * Names the interaction drivers in helpers/surfaces.ts have to click on.
 *
 * Exported rather than retyped there. A fixture and the selector that looks
 * for it drifting apart is the failure this whole file is built to avoid: the
 * app renders its empty state, the driver finds nothing, and the report reads
 * exactly like a crawl that never navigated there.
 */
export const CONV_A_TITLE = 'Seeded: off-by-one in the loop guard';
export const CONV_B_TITLE = 'Seeded: CUI, so export demands a passphrase';
export const SEED_FOLDER_ID = 'fold_seed_1';

/**
 * An assistant reply that pulls in every markdown extension this app defines.
 *
 * `[^cite:1]` is remark-rigrun-citations' syntax (CITATION_REGEX in that
 * plugin), `<thinking>` is remark-rigrun-thinking's, and a fence tagged
 * `tool:<name>` is remark-rigrun-tools'. Between them these three make
 * CitationLink, CitationChip, ThinkingBlock, ToolResultBlock, CodeBlock and
 * TableWrapper render instead of merely loading.
 */
const RICH_REPLY = [
  '<thinking>Checking the loop bound before answering.</thinking>',
  '',
  'The index runs one past the end. Off-by-one in the guard.[^cite:1]',
  '',
  '```go',
  'for i := 0; i <= len(xs); i++ {',
  '    _ = xs[i]',
  '}',
  '```',
  '',
  '| symptom | cause |',
  '| --- | --- |',
  '| panic | `<=` should be `<` |',
  '',
  '```tool:read_file',
  '{"path":"main.go","lines":42}',
  '```',
  '',
  'Fix the comparison and the panic goes away.',
].join('\n');

function message(
  id: string,
  role: 'system' | 'user' | 'assistant',
  text: string,
  parent?: string,
  child?: string,
  conversationId: string = CONV_A,
) {
  return {
    id,
    conversation_id: conversationId,
    ...(parent ? { parent_id: parent } : {}),
    ...(child ? { active_child_id: child } : {}),
    role,
    content: { type: 'text', text },
    created_at: hoursAgo(1),
    status: 'delivered',
  };
}

const CONVERSATION_A = {
  id: CONV_A,
  user_id: 'dev',
  title: CONV_A_TITLE,
  model: 'auto',
  classification: 'unclassified',
  pinned: true,
  archived: false,
  created_at: hoursAgo(2),
  updated_at: hoursAgo(1),
  message_count: 3,
  total_tokens: 812,
  total_cost: 0,
  root_id: 'msg_seed_1',
  messages: [
    message('msg_seed_1', 'system', 'You are a helpful assistant.', undefined, 'msg_seed_2'),
    message('msg_seed_2', 'user', 'Debug this code and explain the issue', 'msg_seed_1', 'msg_seed_3'),
    message('msg_seed_3', 'assistant', RICH_REPLY, 'msg_seed_2'),
  ],
};

/**
 * The same thing at CUI, which is a different rendering and not a cosmetic one.
 *
 * P4-6. `export-dialog.tsx` puts its passphrase pair behind
 * `classificationResult.requiresEncryption`, and
 * `classificationCheckForExport` only sets that at CUI or above. Every
 * conversation the crawl had ever seen was unclassified, so
 * `export-passphrase-input` and `export-passphrase-confirm-input` had never
 * been rendered by anything — the encryption path of a defence application,
 * with no crash detection on it at all.
 *
 * A second seeded conversation is the honest way to reach it: the branch is
 * decided by conversation data, so the fix is to have conversation data that
 * decides it. Note this needs the item route to answer BY ID — see the
 * `byId` table below — because the dialog reads
 * `activeConversation.classification`, not the list row.
 */
const CONVERSATION_B = {
  id: CONV_B,
  user_id: 'dev',
  title: CONV_B_TITLE,
  model: 'auto',
  classification: 'cui',
  pinned: false,
  archived: false,
  created_at: hoursAgo(24 * 9),
  updated_at: hoursAgo(24 * 9),
  message_count: 2,
  total_tokens: 120,
  total_cost: 0,
  root_id: 'msg_seed_b1',
  messages: [
    message('msg_seed_b1', 'user', 'Summarise the controlled document.', undefined, 'msg_seed_b2', CONV_B),
    message('msg_seed_b2', 'assistant', 'Summary withheld in the fixture.', 'msg_seed_b1', undefined, CONV_B),
  ],
};

/**
 * Populated bodies, by the path suffix they answer.
 *
 * Keyed on a predicate rather than an exact string because most of these have
 * `/{id}` forms the app also calls, and answering the collection while leaving
 * the item to 404 produces a half-seeded state that is worse than none.
 */
type Fixture = {
  match: RegExp;
  body: unknown;
  /** Item routes that must answer with the row the caller asked for. */
  byId?: Record<string, unknown>;
};

const POPULATED: Fixture[] = [
  {
    match: /\/conversations$/,
    body: {
      items: [
        {
          id: CONV_A,
          title: 'Seeded: off-by-one in the loop guard',
          model: 'auto',
          preview: 'Debug this code and explain the issue',
          pinned: true,
          archived: false,
          message_count: 3,
          total_tokens: 812,
          total_cost: 0,
          created_at: hoursAgo(2),
          updated_at: hoursAgo(1),
        },
        {
          // Nine days old, so a second date group renders — and CUI, so the
          // export dialog's encryption branch does too.
          id: CONV_B,
          title: CONV_B_TITLE,
          model: 'auto',
          classification: 'cui',
          preview: 'Older row so more than one date group renders',
          pinned: false,
          archived: false,
          message_count: 2,
          total_tokens: 120,
          total_cost: 0,
          created_at: hoursAgo(24 * 9),
          updated_at: hoursAgo(24 * 9),
        },
      ],
      total: 2,
    },
  },
  {
    // Answered BY ID. It used to return CONVERSATION_A for every id, which was
    // fine while there was one interesting conversation and became a lie the
    // moment there were two: `setActiveConversation(CONV_B)` would have loaded
    // A's unclassified body, and the export dialog would have rendered the
    // unclassified branch while the test claimed to be exercising CUI. A
    // fixture that answers the wrong row is worse than one that 404s.
    match: /\/conversations\/[^/]+$/,
    byId: { [CONV_A]: CONVERSATION_A, [CONV_B]: CONVERSATION_B },
    body: CONVERSATION_A,
  },
  {
    match: /\/projects$/,
    body: {
      projects: [
        {
          id: 'proj_seed_1',
          name: 'Seeded project',
          description: 'Renders the project row and its detail header',
          icon: 'folder',
          color: '#4DACB0',
          classification_floor: 'unclassified',
          settings: {},
          created_at: hoursAgo(48),
          updated_at: hoursAgo(3),
        },
      ],
      total: 1,
    },
  },
  {
    // Zero folders on the live backend, so the folder tree had never rendered.
    match: /\/folders$/,
    body: {
      folders: [
        { id: SEED_FOLDER_ID, name: 'Seeded folder', color: '#4DACB0', conversation_count: 2, created_at: hoursAgo(50), updated_at: hoursAgo(4) },
      ],
    },
  },
  {
    // P4-6. templateStore.fetchTemplates reads `{ templates: [...] }`, and it
    // asks for it on getFileApiBase() — `/v1/templates`, NOT `/api/v1/…`. The
    // route pattern this file used to install only covered `**/api/v1/**`, so
    // the templates fixture had never once been served. See the note on the
    // pattern in seed() below.
    //
    // Without rows, template-picker.tsx renders "No templates available" and
    // `template-grid` does not exist — one of the 48.
    match: /\/templates$/,
    body: {
      templates: [
        {
          id: 'tmpl_seed_1',
          title: 'Seeded: incident triage',
          description: 'So the grid has a card and Edit has something to open',
          system_prompt: 'You are an incident commander. Ask for the timeline first.',
          tags: ['ops', 'seeded'],
          created_at: hoursAgo(72),
          updated_at: hoursAgo(6),
        },
      ],
    },
  },
  {
    // A backend with transcription switched on.
    //
    // P4-6. rich-input-container.tsx renders the microphone behind
    // `{voiceAvailable && …}`, and voiceAvailable comes from this endpoint.
    // This workstation's backend has no whisper section at all, so the button,
    // the recorder and the waveform had never rendered anywhere — and while
    // seeding it, the reason turned out to be a real defect as well: the client
    // was reading `whisper.enabled`, a field the server has never sent. Fixed
    // in features/chat/services/voice-service.ts; the shape below is the one
    // HealthResponse actually serialises.
    //
    // The rest of the body is a verbatim copy of a live GET against
    // localhost:8787 — health is the endpoint the app gates the most UI on, and
    // an invented one would put the crawl in the offline shell.
    match: /\/health$/,
    body: {
      status: 'ok',
      version: '0.2.0',
      ollama_status: 'ok',
      cloud_status: 'not_configured',
      cache_enabled: true,
      cache_entries: 1,
      cache_hit_rate: 0.98,
      fips_mode: false,
      fips_available: false,
      whisper: { status: 'enabled', model: 'base.en', mode: 'local' },
    },
  },
  {
    match: /\/memory\/profile$/,
    body: {
      sections: {
        communication_style: 'Direct, prefers evidence over summary.',
        personal_context: 'Seeded fact so the profile panel has a body to render.',
        top_of_mind: 'Shipping the P4 flywheel.',
        work_context: 'Counter-UAS and secure LLM tooling.',
      },
      last_updated: now(),
    },
  },
  {
    match: /\/streaming\/metrics$/,
    body: {
      active_streams: 2,
      total_streams: 41,
      total_tokens: 88213,
      total_errors: 1,
      total_reconnects: 3,
      total_cancels: 2,
      total_bytes: 1048576,
      timestamp: now(),
    },
  },
];

/** Empty bodies keyed the same way. Shapes match the populated ones exactly. */
const EMPTY: Fixture[] = [
  { match: /\/conversations$/, body: { items: [], total: 0 } },
  { match: /\/projects$/, body: { projects: [], total: 0 } },
  { match: /\/folders$/, body: { folders: [] } },
  // Was `[]`, which is not the shape templateStore reads. It happened to look
  // right because `result.templates ?? []` swallows it and renders the same
  // empty state a correct fixture would — the exact "worked by accident, proved
  // nothing" case SEEDED_MUST_RENDER exists to catch, hiding inside the state
  // whose expected outcome is emptiness.
  { match: /\/templates$/, body: { templates: [] } },
  { match: /\/skills$/, body: { skills: [] } },
  { match: /\/connectors$/, body: { connectors: [] } },
  { match: /\/orchestrator\/builds$/, body: { builds: [] } },
  { match: /\/models\/local$/, body: { models: [] } },
  { match: /\/models\/cloud$/, body: { configured: false, message: 'No cloud models.', models: [] } },
  {
    match: /\/memory\/profile$/,
    body: {
      sections: { communication_style: '', personal_context: '', top_of_mind: '', work_context: '' },
      last_updated: now(),
    },
  },
];

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

/**
 * Every path prefix this app's clients use.
 *
 * P4-6. It was `**​/api/v1/**`, which is where MOST of the app talks — but not   (allow-bytes: U+200B -- the glob contains the comment terminator)
 * all of it: `lib/api.ts` exports `getFileApiBase()`, `${backend}/v1`, and
 * templateStore and the file endpoints use it. So `/v1/templates` fell straight
 * through the seed to the live backend, the `/templates` fixture had never been
 * served in any run, and the template grid was one of the 48 surfaces that had
 * never rendered.
 *
 * `**​/v1/**` covers both, because `/api/v1/x` contains `/v1/`. The handlers   (allow-bytes: U+200B -- same)
 * below match on PATH, so widening the net costs nothing and closes a hole that
 * was invisible precisely because a fixture that is never consulted looks
 * exactly like one that matched and returned an empty list.
 */
const API_GLOB = '**/v1/**';

/**
 * Seed one state onto a page. Call BEFORE navigating.
 *
 * `health` is not faked away in the EMPTY and ERRORING states: the app gates a
 * great deal of UI on backend availability, and a seeded run that reports the
 * backend down would render the same offline shell the existing 'backend
 * unreachable' state already covers. The POPULATED state does answer it, with
 * the live body plus a whisper section — see the fixture for why that one field
 * is worth a whole endpoint.
 */
export async function seed(page: Page, state: 'populated' | 'empty' | 'erroring'): Promise<void> {
  if (state === 'erroring') {
    await page.route(API_GLOB, (route) => {
      const url = route.request().url();
      // Health stays up. A 500 on health puts the whole app in its offline
      // shell, and then nothing downstream renders its error branch — the
      // exact failure this state exists to reach.
      if (/\/health$/.test(url)) return route.continue();
      return json(
        route,
        {
          type: 'about:blank',
          title: 'Internal Server Error',
          status: 500,
          detail: 'Seeded failure so error branches render.',
          instance: new URL(url).pathname,
          trace_id: 'req_seeded_error',
        },
        500,
      );
    });
    return;
  }

  const table = state === 'populated' ? POPULATED : EMPTY;
  await page.route(API_GLOB, (route) => {
    const path = new URL(route.request().url()).pathname;
    // Only shape GETs. A seeded POST would fabricate a success the app then
    // renders as a completed action that never happened.
    if (route.request().method() !== 'GET') return route.continue();
    for (const entry of table) {
      if (!entry.match.test(path)) continue;
      if (entry.byId) {
        const id = path.slice(path.lastIndexOf('/') + 1);
        const row = entry.byId[id];
        // An id this fixture does not know is passed through to the real
        // backend rather than answered with somebody else's row.
        //
        // It used to answer CONVERSATION_A for every id, which was harmless
        // while there was one interesting conversation and became a lie the
        // moment there were two: asking for the CUI one would have loaded the
        // unclassified body, and the export driver would have exercised the
        // wrong branch while reporting the right one. Passing through, rather
        // than 404-ing, keeps the crawl's own "New conversation" clicks working
        // — those create a real row with a real id, and inventing a 404 for it
        // would manufacture an error state nothing in the app is wrong about.
        if (!row) return route.continue();
        return json(route, row);
      }
      return json(route, entry.body);
    }
    return route.continue();
  });
}

/**
 * Surfaces a seeded state must put on screen, or the seed silently did nothing.
 *
 * This is the assertion that keeps the helper honest. A fixture whose shape has
 * drifted from the backend renders an empty state, and an empty state is
 * indistinguishable from a crawl that simply never navigated there — so the
 * run would stay green while measuring nothing, which is the failure mode
 * FINISH.md P1-37 already cost this project eight weeks.
 *
 * Kept small and structural on purpose: a long list of testids turns into
 * maintenance noise, and these four are enough to prove the fixtures parsed.
 */
export const SEEDED_MUST_RENDER: Record<
  'populated' | 'empty' | 'erroring',
  Array<{ what: string; selector: string; why: string }>
> = {
  populated: [
    {
      what: 'a conversation row',
      selector: 'text=Seeded: off-by-one in the loop guard',
      why: 'the /conversations fixture parsed and the sidebar list rendered rows',
    },
    {
      what: 'the folder tree',
      selector: '[data-testid="folder-tree"]',
      // The specific surface that motivated all of this. folder-tree.tsx ends
      // its hook list with `if (folders.length === 0) return null`, and this
      // workstation's backend returns `{"folders":[]}` — so its module loaded
      // in every crawl and its JSX had rendered in none of them. If this
      // selector stops matching, the crawl is back to where P4-3 found it.
      why: 'the /folders fixture parsed and FolderTree got past its empty-list early return',
    },
  ],
  empty: [
    {
      what: 'the composer',
      selector: '[data-testid="message-textarea"]',
      why: 'the app shell still renders when every list is empty',
    },
  ],
  erroring: [
    {
      what: 'the composer',
      selector: '[data-testid="message-textarea"]',
      why: 'the app shell survives a backend returning 500 to everything',
    },
  ],
};
