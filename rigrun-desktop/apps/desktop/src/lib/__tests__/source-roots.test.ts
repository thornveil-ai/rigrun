// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P3-23 — `@/` resolves across two source roots, silently.
//
// THE DEFECT
// ----------
// tsconfig.json maps `@/*` to BOTH './src/*' and './apps/desktop/src/*', in
// that order. Nothing announces which one a given import landed in. So
// apps/desktop/src/features/sidebar/sidebar-footer.tsx imported
// `@/hooks/use-backend-status` and got rigrun-desktop/src/hooks/ — a file in
// the app reaching backwards into the older, smaller tree — with no error, no
// warning, and no way to see it short of running the resolver by hand.
//
// The shadowing hazard runs the OTHER way from how it first looked. Because
// './src/*' is listed first, it WINS. `tsc --traceResolution` says so:
//
//   Trying substitution './src/*', candidate module location:
//   './src/hooks/use-backend-status'.  ... exists - use it as a name
//   resolution result.
//
// So adding a file under apps/desktop/src/ cannot shadow src/; adding one
// under src/ silently shadows apps/desktop/src/. That is the more dangerous
// direction, because src/ is the tree with 18 files and apps/desktop/src/ is
// the tree with 240: a new src/lib/api.ts would quietly re-point every
// `@/lib/api` importer in the app at a different module.
//
// WHY A GATE AND NOT ONE ROOT
// ---------------------------
// One root is not reachable by a safe edit. Next.js requires the App Router at
// `src/app/` (or `app/`) relative to the project root, so src/ cannot be
// deleted, and folding 240 files the other way is a rewrite, not a fix.
//
// What WAS reachable: the apps -> src direction, which was the direction the
// defect described. It was six imports across two modules (src/lib/cn.ts and
// src/hooks/use-backend-status.ts); both now live under apps/desktop/src/ and
// that count is zero. It is pinned at zero below, with no allowlist, because
// nothing legitimately needs it.
//
// The remaining 35 are src/app|components|providers -> apps/desktop/src, i.e.
// the Next-mandated router shell reaching into the application it renders.
// Those are enumerated, so the number can only go down: a new one fails here
// with the exact line to delete, and removing one fails here too, telling you
// to delete its entry. Same shape as the lint and i18n baselines.
//
// This runs three resolvers' worth of risk through one: tsconfig.json,
// vitest.config.ts's resolveAtAlias plugin, and Next's webpack config all
// encode "src first, then apps/desktop/src" separately, and they are only
// consistent by hand.

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// apps/desktop/src/lib/__tests__ -> rigrun-desktop
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');

const ROOT_ONE = 'src';
const ROOT_TWO = 'apps/desktop/src';

// The extension order tsconfig's "bundler" resolution and the vitest plugin
// both walk. Kept in one place so this test resolves the way the build does.
const EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.json', '.css'];

const slash = (p: string) => p.split(path.sep).join('/');

function walk(dir: string, out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.next')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(tsx?|jsx?|mjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

/** Resolve an `@/...` specifier the way tsconfig `paths` does: ROOT_ONE first. */
function resolveRoot(spec: string): string | null {
  const sub = spec.slice(2);
  for (const root of [ROOT_ONE, ROOT_TWO]) {
    const base = path.join(ROOT, root, sub);
    for (const ext of ['', ...EXTENSIONS]) {
      const candidate = base + ext;
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return root;
    }
    for (const ext of EXTENSIONS) {
      if (fs.existsSync(path.join(base, 'index' + ext))) return root;
    }
  }
  return null;
}

function rootOf(file: string): string | null {
  const rel = slash(path.relative(ROOT, file));
  if (rel.startsWith(ROOT_TWO + '/')) return ROOT_TWO;
  if (rel.startsWith(ROOT_ONE + '/')) return ROOT_ONE;
  return null;
}

// FINISH.md P0-256 — A GATE THAT CANNOT SEE A CONSTRUCT SAYS SO.
//
// This used to be `(?:from\s+|import\s+|require\(\s*)`, and `import\s+` cannot
// match `import(`. So every DYNAMIC import of a cross-root module — and every
// `vi.mock('@/...')`, and every `typeof import('@/...')` — was invisible.
//
// That is how `demo-init.tsx -> @/lib/demo-fetch-interceptor` came to look new
// in Wave 46: the crossing had ALWAYS been there, written as a dynamic import,
// and converting it to a static one is what made it appear. The allowlist below
// is documented as one that can only shrink, which makes an invisible crossing
// strictly worse than a listed one: it is a dependency the gate has promised to
// account for and cannot see.
//
// Widening it found FIVE hidden crossings, not the two the row named. The
// alternation now covers `import(`, `require(`, and vitest's module-specifier
// helpers, which resolve `@/` exactly as an import does.
// THE GENERIC-ARGUMENT CLAUSE IS NOT DECORATION, and it took two passes to get
// right. `vi.importActual<typeof import('@/x')>('@/x')` puts a type argument
// between the method name and the paren, so without it the SPECIFIER — the thing
// actually resolved — stays invisible while the type position matches. The first
// attempt was `<[^>]*>`, which stops at the first `>` and therefore still could
// not see `vi.importActual<Record<string, unknown>>('@/x')`. One level of nesting
// is allowed, which covers both forms in this tree.
const IMPORT_RE =
  /(?:from\s+|import\s*[\s(]\s*|require\(\s*|vi\.(?:mock|doMock|unmock|importActual|importMock)(?:<[^<>]*(?:<[^<>]*>[^<>]*)*>)?\(\s*)['"](@\/[^'"]+)['"]/g;

// EVERY `@/` STRING IN THE TREE, however it is written. Used only to ask whether
// IMPORT_RE saw it. A specifier this file cannot classify is not a pass and not
// a violation — it is the gate reporting that it has met a construct it does not
// understand, which is exactly what did NOT happen for two waves above.
const ANY_AT_SPECIFIER_RE = /['"](@\/[^'"]+)['"]/g;

/**
 * `@/` strings that are NOT module specifiers, with the reason.
 *
 * THIS LIST IS THE AUDIT, not a silencer. The blind-spot detector's first run
 * produced 8 findings and SIX of them were its own false positives — which is
 * the documented hazard of un-blinding a gate: a gate that has started seeing
 * more is not yet a gate that sees correctly. Two were real (the generic-argument
 * form above); the rest are prose and test fixtures, and each is written down
 * here rather than absorbed by loosening the detector, because loosening it is
 * how the construct became invisible in the first place.
 *
 * Matched on file AND exact specifier, never on a line number, which drifts.
 */
const NOT_MODULE_SPECIFIERS: { file: string; spec: string; why: string }[] = [
  {
    file: 'apps/desktop/src/hooks/useAuth.ts',
    spec: '@/hooks/useAuth',
    why: 'the module naming ITSELF inside a comment that explains why the name '
      + 'was kept. Prose about a specifier, not a specifier.',
  },
  {
    file: 'src/app/__tests__/p0-255-nothing-runs-before-the-interceptor.test.ts',
    spec: '@/components/demo-mount',
    why:
      'the string this test COMPARES against. It parses another file\'s import list and ' +
      'asserts the demo mount is not first, so the path is data about a specifier rather ' +
      'than a specifier. Five occurrences, all the same string, all inside assertions.',
  },
  {
    file: 'apps/desktop/src/features/chat/__tests__/one-stream-in-flight.test.ts',
    spec: '@/lib/api',
    why: 'inside a comment quoting a vitest error message, not code',
  },
  {
    file: 'apps/desktop/src/lib/__tests__/p0-228-mock-policy.test.ts',
    spec: '@/lib/api',
    why: "a fixture argument to the mock-policy gate's own matcher — it is looking FOR this text",
  },
  {
    file: 'apps/desktop/src/lib/__tests__/p0-228-mock-policy.test.ts',
    spec: '@/lib/store-registry',
    why: 'same: a fixture argument, not an import',
  },
  // This file's own entries, which are data about specifiers rather than
  // specifiers. Listed rather than special-cased by filename: a blanket "skip
  // the gate's own source" would also hide a real import added here later.
  {
    file: 'apps/desktop/src/lib/__tests__/source-roots.test.ts',
    spec: '@/hooks/useAuth',
    why: 'the useAuth entry above -- the same self-reference, two rows up',
  },
  {
    file: 'apps/desktop/src/lib/__tests__/source-roots.test.ts',
    spec: '@/components/demo-mount',
    why: 'the p0-255 entry above -- the same self-reference, one row up',
  },
  {
    file: 'apps/desktop/src/lib/__tests__/source-roots.test.ts',
    spec: '@/lib/api',
    why: "the `spec` fields of this very list — data, not an import",
  },
  {
    file: 'apps/desktop/src/lib/__tests__/source-roots.test.ts',
    spec: '@/lib/store-registry',
    why: 'same',
  },
];

interface Edge {
  entry: string;
  fromRoot: string;
  toRoot: string;
}

function crossRootEdges(): Edge[] {
  const files = [...walk(path.join(ROOT, ROOT_ONE)), ...walk(path.join(ROOT, ROOT_TWO))];
  const seen = new Map<string, Edge>();
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    const fromRoot = rootOf(file);
    if (!fromRoot) continue;
    let match: RegExpExecArray | null;
    IMPORT_RE.lastIndex = 0;
    while ((match = IMPORT_RE.exec(source))) {
      const spec = match[1];
      const toRoot = resolveRoot(spec);
      if (!toRoot || toRoot === fromRoot) continue;
      const entry = `${slash(path.relative(ROOT, file))} -> ${spec}`;
      seen.set(entry, { entry, fromRoot, toRoot });
    }
  }
  return [...seen.values()].sort((a, b) => a.entry.localeCompare(b.entry));
}

// Every cross-root import that exists today, all of them
// src/app|components|providers -> apps/desktop/src. This list may SHRINK.
// Adding to it needs a reason that survives the comment above.
const ALLOWED_SRC_TO_APPS = [
  // P3-1855. The test asserts that the two onboarding highlights each say
  // WHICH question they answer, and it checks that in both shipped languages.
  // It therefore has to read the shipped locale data itself: a fixture copy
  // would keep passing while the real strings diverged, which is the defect
  // one level up from the one the test is about.
  'src/app/__tests__/p3-1855-two-highlights-say-which-question-they-answer.test.tsx -> @/locales/ar/onboarding.json',
  'src/app/__tests__/p3-1855-two-highlights-say-which-question-they-answer.test.tsx -> @/locales/en/onboarding.json',

  // The tests for the three modules below live beside them under src/app/ and
  // drive the same crossings their subjects do. P0-71 / P3-37.
  // P0-2002, wave 69F. The restart arm lives under src/app/ with the onboarding
  // surface it drives, and needs the same two crossings its neighbours already
  // take. Worth noting WHY that test exists: P0-2002 was filed `done` by the
  // lead on a call count, a later lane proved the fix never fires, and 69F then
  // proved the row itself named the wrong mechanism -- restoring the readiness
  // gate alone does not reproduce it, because the stale value IS `ready` and
  // passes its own gate. The defect is the single attempt.
  'src/app/__tests__/p0-2002-the-restart-arm-the-product-actually-takes.test.tsx -> @/hooks/useAuth',
  'src/app/__tests__/p0-2002-the-restart-arm-the-product-actually-takes.test.tsx -> @/lib/api',
  // P3-1829, wave 70G. The local-owner recovery test lives beside the sign-in
  // surface it drives and takes the same two crossings its neighbours do.
  'src/app/__tests__/p3-1829-no-recovery-link-for-local-owner.test.tsx -> @/hooks/useAuth',
  'src/app/__tests__/p3-1829-no-recovery-link-for-local-owner.test.tsx -> @/lib/api',
  // P0-294, wave 71B. The cast-is-not-a-check test lives beside the surface it
  // drives and takes the same crossing its neighbours do.
  'src/app/__tests__/p0-294-a-cast-is-not-a-check.test.tsx -> @/lib/api',
  'src/app/__tests__/auth-probe.test.tsx -> @/hooks/useAuth',
  'src/app/__tests__/onboarding-auth.test.tsx -> @/lib/api',
  // P0-112: the local-owner sign-in retry renders src/app/page.tsx and has to
  // reset the SHARED auth machine between cases, so it crosses exactly where
  // its subject does.
  'src/app/__tests__/local-owner-signin-retry.test.tsx -> @/hooks/useAuth',
  'src/app/__tests__/local-owner-signin-retry.test.tsx -> @/lib/api',
  // P0-175 / P0-171: the two routes to the sign-in wall that survived P0-161.
  // Both render src/app/page.tsx and both have to reset the SHARED auth machine
  // between cases, so they cross exactly where their subject does. The
  // auto-lock file also reads the storage key from the module that owns the
  // auto-lock encoding rather than spelling it out — two files holding one
  // contract and never comparing it is P0-97 verbatim.
  'src/app/__tests__/auto-lock-not-armed-for-a-machine-session.test.tsx -> @/hooks/useAuth',
  'src/app/__tests__/auto-lock-not-armed-for-a-machine-session.test.tsx -> @/hooks/useInactivity',
  'src/app/__tests__/auto-lock-not-armed-for-a-machine-session.test.tsx -> @/lib/api',
  'src/app/__tests__/local-mode-never-asks-for-missing-credentials.test.tsx -> @/hooks/useAuth',
  'src/app/__tests__/local-mode-never-asks-for-missing-credentials.test.tsx -> @/lib/api',
  // P0-1200: the restart case the file above cannot reach — it signs out and
  // asserts inside ONE mounted tree, so the `useRef` guard is intact for the
  // whole of it and the test could not tell the fix from the defect. This one
  // tears the renderer down and renders again against a preference store that
  // persists, and crosses in the same two places its subject does plus the
  // module holding the record itself.
  'src/app/__tests__/p0-1200-sign-out-survives-a-restart.test.tsx -> @/hooks/useAuth',
  'src/app/__tests__/p0-1200-sign-out-survives-a-restart.test.tsx -> @/lib/api',
  'src/app/__tests__/p0-1200-sign-out-survives-a-restart.test.tsx -> @/lib/local-owner-signout',
  // P0-161: the first-run wall renders src/app/page.tsx for the same reason and
  // crosses in the same two places its subject does.
  'src/app/__tests__/backend-starting-no-signin-wall.test.tsx -> @/hooks/useAuth',
  'src/app/__tests__/backend-starting-no-signin-wall.test.tsx -> @/lib/api',
  'src/app/__tests__/shared-auth-machine.test.tsx -> @/hooks/useAuth',
  'src/app/__tests__/shared-auth-machine.test.tsx -> @/lib/api',
  'src/app/analytics-init.tsx -> @/lib/analytics',
  'src/app/api-init.tsx -> @/hooks/useAuth',
  'src/app/api-init.tsx -> @/lib/api',
  // PARITY 6.8. The gallery moved out of this page and into
  // apps/desktop/src/features/artifacts/, so the shell could render it in the
  // main pane and keep the sidebar. Both hosts now cross to it: this route,
  // which stays for bookmarks and deep links, and src/app/page.tsx, which is
  // the pane. Same kind as every entry here -- the Next-mandated router shell
  // reaching into the application it renders -- and the same kind as the
  // `@/features/projects/project-dashboard` crossing page.tsx already takes
  // for the view that took this same fix as PARITY 5.1.
  'src/app/artifacts/page.tsx -> @/features/artifacts/artifacts-gallery',
  'src/app/artifacts/page.tsx -> @/lib/url-utils',
  'src/app/demo-init.tsx -> @/lib/demo-mode',
  // P0-242. This crossing is not new — demo-init.tsx has always reached the
  // interceptor in apps/desktop/src/lib. It was written as
  // `import('@/lib/demo-fetch-interceptor')`, and IMPORT_RE above requires
  // whitespace after `import`, so a DYNAMIC import of a cross-root module has
  // never been visible to this gate. The race that dynamic import caused was
  // the front door of the published demo; making it static is what fixed it,
  // and the crossing showing up here is that fix becoming visible rather than
  // a new dependency. It must stay static: an async chunk is not loaded before
  // hydration, and an interceptor installed after the first fetch is not
  // installed.
  'src/app/demo-init.tsx -> @/lib/demo-fetch-interceptor',
  'src/app/layout.tsx -> @/components/page-transition',
  // P0-71: the wizard's four backend calls were bare `fetch` with no
  // Authorization header and 401'd the moment the server stopped running
  // with -no-auth. Resolving a token is `@/lib/api`'s job and hand-rolling
  // a second copy of it in the router shell is how the divergence started.
  'src/app/onboarding.tsx -> @/lib/api',
  // P3-43: the first run was 93 hardcoded English strings, the largest
  // single entry in the i18n baseline. `@/lib/use-translation` is where `t`
  // comes from for every converted file in the product, and page.tsx below
  // already crosses here for exactly that reason.
  // P0-1640: the dev-browser bypass renders a banner saying every request is
  // being refused, so the surface states what it is instead of looking healthy.
  // It crosses for `t` for the same reason page.tsx and onboarding.tsx above do:
  // there is one translation hook in this product and a second copy owned by the
  // router shell is the divergence this file exists to prevent.
  'src/app/dev-auth-bypass-banner.tsx -> @/lib/use-translation',
  'src/app/onboarding.tsx -> @/lib/use-translation',
  // P3-43: ...and the picker that makes those translations reachable lived
  // in Settings, which cannot be opened until setup is finished. This is THE
  // LanguageSelector, the same component Settings renders -- a second copy
  // owned by the wizard would be the P3-121 defect in miniature.
  'src/app/onboarding.tsx -> @/features/sidebar/language-selector',
  // P0-1043: THE focus trap -- the same hook create-project-dialog.tsx,
  // bulk-export-dialog.tsx, export-dialog.tsx, command-palette.tsx and
  // tool-approval-dialog.tsx use, crossing for exactly the reason the
  // LanguageSelector above does. The wizard's ConfirmDialogShell was the one
  // modal in the product that trapped no focus: `document.activeElement`
  // after the download-consent dialog opened was the page's own Continue
  // button BEHIND the overlay, so Tab walked the dimmed page. A
  // wizard-owned second focus trap is the P3-121 defect in miniature, and
  // this hook is also what registers the modal layer the global keyboard
  // handlers check -- a private copy would not be in that register at all.
  'src/app/onboarding.tsx -> @/hooks/use-focus-trap',
  // P0-129: the preference writer that decides whether a credential may be
  // stored in cleartext. This file and
  // apps/desktop/src/features/sidebar/settings-backend-tab.tsx each carried
  // their own copy of prefGet/prefSet/prefDelete, and BOTH ended a failed
  // encrypted write in an empty catch that wrote the secret to plaintext
  // localStorage. A second copy of that policy under src/ would be the
  // divergence P3-206 describes, on the one behaviour where diverging leaks a
  // bearer token -- so the wizard crosses to the single implementation,
  // exactly as it already does for `@/lib/api`.
  'src/app/onboarding.tsx -> @/lib/preference-store',
  'src/app/page.tsx -> @/components/Toast',
  'src/app/page.tsx -> @/components/auth/ForgotPasswordForm',
  'src/app/page.tsx -> @/components/auth/LockScreen',
  'src/app/page.tsx -> @/components/auth/LoginForm',
  'src/app/page.tsx -> @/components/auth/ResetPasswordForm',
  'src/app/page.tsx -> @/components/error-boundary',
  'src/app/page.tsx -> @/features/artifacts/artifacts-gallery',
  'src/app/page.tsx -> @/features/chat/components/chat-layout',
  'src/app/page.tsx -> @/features/chat/components/content-panel',
  'src/app/page.tsx -> @/features/chat/components/content-panel-build',
  'src/app/page.tsx -> @/features/chat/types',
  'src/app/page.tsx -> @/features/settings/update-notification',
  'src/app/page.tsx -> @/features/sidebar/sidebar',
  // The DoD posture is ONE predicate, and onboarding re-exports it rather
  // than deriving it again. It used to test the env var here with
  // `=== 'dod'`, case-sensitive, while the Go server uses EqualFold -- so
  // `DoD` armed enforcement and left the banner off, which is the AC-8
  // defect exactly. One predicate makes that unrepresentable, and the
  // crossing is the price.
  'src/app/onboarding.tsx -> @/lib/dod-posture',
  // L7: the feature registry and tier tag are ONE source of truth shared by
  // Settings, the composer, and the setup wizard (Remote/Shared modes and Cloud
  // routing). A second copy under src/ would drift from feature-registry.json.
  'src/app/onboarding.tsx -> @/components/feature-tier-tag',
  'src/app/onboarding.tsx -> @/lib/feature-registry',
  // PARITY 5.1. Projects was mounted inside the sidebar, in a 170px column,
  // so its card grid -- declared auto-fill / minmax(min(100%, 14rem), 1fr) --
  // collapsed to one narrow strip and the main pane never changed. The page
  // was always a main-pane view; only the mount point was wrong. It now
  // renders here, which is the same crossing the shell already takes for
  // chat-layout and sidebar directly above.
  //
  // The store crossing is the channel between them: the NAV is in the sidebar
  // and the PANE is here, exactly as customizeOpen already works.
  'src/app/page.tsx -> @/features/projects/project-dashboard',
  'src/app/page.tsx -> @/stores/sidebarStore',
  // P3-149: this file is the only caller ChatLayout has, and the Share control
  // in the chat header renders only when the caller passes
  // `onShareConversation`. Opening the ONE ShareDialog the sidebar already
  // mounts means reaching its store from here. The alternative was a second
  // ShareDialog instance owned by the chat view, which is the P3-121 defect in
  // miniature. It crosses exactly where `-> @/features/sidebar/sidebar` on the
  // line above already does.
  'src/app/page.tsx -> @/features/sidebar/shareDialogStore',
  // P3-169: two strings in this file's unreachable-backend notice were added by
  // Waves 30-32 without going through t(), which is what made the i18n gate go
  // red. `@/lib/use-translation` is where `t` comes from for every other
  // converted file in the product.
  'src/app/page.tsx -> @/lib/use-translation',
  // P0-162: who the lock screen calls you. This file used to print
  // `session.userId` -- the packaged app greeted its owner as `7deefca9-...`
  // with the avatar letter `7`. The rule that a UUID is never a name is not a
  // rule you can keep in a component's render path, so it lives in one module
  // with the bridge call and its own test. It crosses exactly where
  // `-> @/hooks/useAuth` on the line below already does, to the same tree, for
  // the same session.
  'src/app/page.tsx -> @/lib/locked-identity',
  // P0-1200: whether the owner of this machine signed out DELIBERATELY, read
  // from the durable store. The sibling of the line above in every respect --
  // a rule about the session that cannot live in a render path, in one module
  // with its own bridge call and its own test. It crosses exactly where
  // `-> @/hooks/useAuth` two lines below already does, to the same tree, for
  // the same session, and `useAuth` is the module that WRITES what this reads:
  // a second copy under src/ would be two answers to "did they sign out?", one
  // per source root, which is the shape this whole gate exists to stop.
  'src/app/page.tsx -> @/lib/local-owner-signout',
  'src/app/page.tsx -> @/hooks/SendMessageContext',
  'src/app/page.tsx -> @/hooks/useAuth',
  'src/app/page.tsx -> @/hooks/useInactivity',
  'src/app/page.tsx -> @/lib/api',
  // P3-115: the chat font preference was written on click and never restored
  // at launch, so a restart rendered the default face while the settings card
  // still showed the chosen one selected. Restoring it has to happen where
  // `@/lib/chat-width` already is — app start — and this crossing is that same
  // line for the sibling preference.
  'src/app/page.tsx -> @/lib/chat-font',
  'src/app/page.tsx -> @/lib/chat-width',
  'src/app/page.tsx -> @/lib/demo-mode',
  'src/app/page.tsx -> @/lib/routing-reasons',
  'src/app/page.tsx -> @/lib/url-utils',
  'src/app/page.tsx -> @/stores',
  'src/app/page.tsx -> @/stores/buildRunStore',
  'src/app/page.tsx -> @/stores/contentPanelStore',
  'src/app/page.tsx -> @/stores/toastStore',
  // P3-39: the setup-incomplete notice. Its own module rather than a named
  // export from page.tsx, because Next forbids arbitrary named exports from
  // an App Router page and its test has to import it. Crosses for the
  // translation hook only, exactly as page.tsx above does.
  'src/app/setup-incomplete-banner.tsx -> @/lib/use-translation',
  // P0-184: the banner used to render a marker localStorage had been holding
  // since whenever the wizard last ran, and with three models installed it said
  // "No chat model was installed during setup." A notice about whether the app
  // can answer you has to be about NOW, and "now" is measured by
  // features/chat/model-readiness.ts -- the SAME module the chat error surface
  // classifies from (P0-185). A second copy of that reasoning under src/ is
  // precisely how these two surfaces came to be wrong in complementary
  // directions, so this crosses to the one implementation exactly as
  // onboarding.tsx already does for `@/lib/preference-store`.
  'src/app/setup-incomplete-banner.tsx -> @/features/chat/model-readiness',
  // P0-161: the screen shown while the backend is still binding -- the first
  // thing a stranger sees, and for a non-English user the only thing they see
  // for up to a minute, which is why it is translated rather than left in
  // English. Crosses for the translation hook only, exactly as page.tsx and
  // setup-incomplete-banner.tsx above do. Added at Wave 38 close by the
  // integrator, converting eight hardcoded strings the i18n gate had caught.
  'src/app/backend-starting-screen.tsx -> @/lib/use-translation',
  // P0-175 / P0-171: the screen a LOCAL install gets instead of a sign-in form
  // it cannot fill in. Sibling of the line above in every respect — same tree,
  // same single crossing, and translated from the first line for the same
  // reason: for a non-English user it is the whole explanation of why the app
  // is not open yet and what to press.
  'src/app/local-owner-gate-screen.tsx -> @/lib/use-translation',
  'src/app/sentry-init.tsx -> @/lib/sentry',
  'src/components/demo-mount.tsx -> @/components/demo-badge',
  'src/components/demo-mount.tsx -> @/components/demo-welcome-modal',
  'src/components/demo-mount.tsx -> @/lib/demo-mode',
  'src/providers/i18n-provider.tsx -> @/lib/i18n',

  // FINISH.md P3-109, and this is the one entry in this array that GREW
  // rather than shrank. It is declared as a cost rather than slipped in.
  //
  // The native menu, the tray and the rigrun:// protocol send nine
  // triggers into the renderer and nothing listened for any of them. A
  // listener has to be mounted on EVERY route -- File > Settings must work
  // from /artifacts too -- and the only components rendered on every route
  // live in src/, which is the Next-mandated router shell. The listener
  // itself belongs with the stores it drives, i.e. under
  // apps/desktop/src/, so exactly one edge crosses: the shell reaching the
  // application, which is the direction this array already enumerates.
  //
  // The alternative was to put the component under src/ and cross three
  // times instead (sidebarStore, the new-conversation helper, and the
  // types), so this is the minimum.
  'src/providers/electron-provider.tsx -> @/components/menu-navigation',

  // ---------------------------------------------------------------------
  // FINISH.md P0-256 — the five crossings this gate could not see until
  // IMPORT_RE was widened above. None of them is new: every one predates the
  // wave that found them, which is the point of the row. They are listed here
  // for the same reason as everything above — so the number can only go down.
  // ---------------------------------------------------------------------
  //
  // Both artefact-gallery tests mock `@/lib/api` with `importOriginal` and
  // re-declare its type as `typeof import('@/lib/api')`. Written as
  // `vi.mock(...)` and `import(...)`, neither of which the old pattern matched.
  // Their subject, src/app/artifacts/page.tsx, already crosses to `@/lib/api`
  // two screens up: a test that mocks a module its subject imports has to name
  // the same specifier the subject resolves, or it mocks nothing.
  'src/app/__tests__/p0-183-artifact-gallery-counts.test.tsx -> @/lib/api',
  'src/app/__tests__/p3-72-artifacts-gallery-reaches-the-backend.test.tsx -> @/lib/api',
  // WAVE 70, P3-1028..P3-1031 — the third artifact-gallery test, and the same
  // case as the two above. BOTH of its specifiers are its subject's own,
  // listed together at `src/app/artifacts/page.tsx -> @/lib/api` and
  // `-> @/lib/url-utils`: the api mock has to name what the subject resolves
  // or it mocks nothing, and `artifactsPath`/`returnToConversationFromSearch`
  // are the two halves of P3-1028's fix, which the page consumes from that
  // same module. No coupling that the page does not already have, and both
  // entries disappear when page.tsx stops crossing.
  'src/app/__tests__/p3-1028-the-gallery-is-not-a-different-application.test.tsx -> @/lib/api',
  'src/app/__tests__/p3-1028-the-gallery-is-not-a-different-application.test.tsx -> @/lib/url-utils',
  // P0-242's own test, mocking the interceptor whose dynamic import started
  // this. Its subject `src/app/demo-init.tsx -> @/lib/demo-fetch-interceptor`
  // is three lines above.
  'src/app/__tests__/p0-242-demo-init-is-not-a-race.test.ts -> @/lib/demo-fetch-interceptor',
  // demo-mount.test.tsx mocks the two demo modules its subject reaches.
  // `src/components/demo-mount.tsx -> @/lib/demo-mode` is already listed; the
  // webllm one is the test's alone, because the module is pulled in lazily by
  // the component tree under test rather than by demo-mount.tsx itself.
  'src/components/__tests__/demo-mount.test.tsx -> @/lib/demo-mode',
  'src/components/__tests__/demo-mount.test.tsx -> @/lib/demo-webllm',

  // ---------------------------------------------------------------------
  // WAVE 64 -- the same case as the P0-256 block above, not a new coupling.
  // All three tests' subject is src/app/page.tsx, whose own crossings to
  // `@/hooks/useAuth` and `@/lib/api` are already listed in this array. A
  // test that mocks a module its subject imports has to name the specifier
  // the SUBJECT resolves, or it mocks nothing -- so these six edges add no
  // coupling the product does not already have, and they disappear the
  // moment page.tsx stops crossing. Nothing here widens what src/ may reach.
  // ---------------------------------------------------------------------
  'src/app/__tests__/p0-2001-four-reasons-are-not-one-bit.test.tsx -> @/hooks/useAuth',
  'src/app/__tests__/p0-2001-four-reasons-are-not-one-bit.test.tsx -> @/lib/api',
  'src/app/__tests__/p0-2002-a-restart-does-not-cost-a-message.test.tsx -> @/hooks/useAuth',
  'src/app/__tests__/p0-2002-a-restart-does-not-cost-a-message.test.tsx -> @/lib/api',
  'src/app/__tests__/p0-2003-a-corrupt-credential-is-not-a-permanent-wall.test.tsx -> @/hooks/useAuth',
  'src/app/__tests__/p0-2003-a-corrupt-credential-is-not-a-permanent-wall.test.tsx -> @/lib/api',

  // WAVE 66, and the same case as the wave-64 block directly above: the
  // subject is src/app/page.tsx, whose own crossings to these three
  // specifiers are already listed in this array. A test that mocks a module
  // its subject imports has to name the specifier the SUBJECT resolves, or
  // it mocks nothing. No new coupling; these disappear when page.tsx stops
  // crossing.
  'src/app/__tests__/p0-2520-a-restart-does-not-cost-a-message-against-a-real-server.test.tsx -> @/hooks/useAuth',
  'src/app/__tests__/p0-2520-a-restart-does-not-cost-a-message-against-a-real-server.test.tsx -> @/lib/api',
  'src/app/__tests__/p0-2520-a-restart-does-not-cost-a-message-against-a-real-server.test.tsx -> @/lib/local-owner-signout',

  // WAVE 69, P0-2960. The subject is src/app/onboarding.tsx, whose own
  // crossing to '@/lib/api' is already in this array. The test's whole point
  // is the ROUND TRIP through the REAL apiFetch: it drives that wrapper
  // against a transport that times out and hands whatever comes out to the
  // real classifyBackendFailure. A fixture or a mock of api.ts would have
  // passed on the day the defect shipped, because the defect WAS what api.ts
  // threw. No new coupling; it disappears when onboarding.tsx stops crossing.
  'src/app/__tests__/p0-2960-a-deadline-survives-the-fetch-wrapper.test.ts -> @/lib/api',
  // B1: same case as P0-2960 above — onboarding.tsx already crosses to
  // '@/lib/api', and its test must mock that same specifier to intercept
  // PUT /models/default.
  'src/app/__tests__/onboarding-default-model-reaches-the-server.test.tsx -> @/lib/api',
];

describe('source roots', () => {
  it('has no module under apps/desktop/src importing back into src/', () => {
    const backwards = crossRootEdges()
      .filter((e) => e.fromRoot === ROOT_TWO)
      .map((e) => e.entry);

    expect(
      backwards,
      backwards.length === 0
        ? ''
        : `A file under ${ROOT_TWO}/ resolved '@/' into ${ROOT_ONE}/.\n\n` +
            backwards.map((b) => `  ${b}`).join('\n') +
            `\n\nThat import reads as local and is not. Move the module it wants ` +
            `under ${ROOT_TWO}/ (the importers need no edit — '@/' will find it ` +
            `there once ${ROOT_ONE}/ no longer has it), or import it by an ` +
            `explicit relative path so the crossing is visible in the source.`,
    ).toEqual([]);
  });

  it('has only the enumerated src/ -> apps/desktop/src crossings', () => {
    const forwards = crossRootEdges()
      .filter((e) => e.fromRoot === ROOT_ONE)
      .map((e) => e.entry);

    const added = forwards.filter((f) => !ALLOWED_SRC_TO_APPS.includes(f));
    const removed = ALLOWED_SRC_TO_APPS.filter((a) => !forwards.includes(a));

    expect(
      added,
      added.length === 0
        ? ''
        : `New cross-root import(s). '@/' here resolves into ${ROOT_TWO}/ only ` +
            `because ${ROOT_ONE}/ happens not to have that path — add one and this ` +
            `silently re-points:\n\n` +
            added.map((a) => `  ${a}`).join('\n'),
    ).toEqual([]);

    expect(
      removed,
      removed.length === 0
        ? ''
        : `These crossings are gone — delete them from ALLOWED_SRC_TO_APPS so the ` +
            `list keeps meaning what it says:\n\n` +
            removed.map((r) => `  ${r}`).join('\n'),
    ).toEqual([]);
  });

  it('can classify every @/ specifier in the tree — P0-256', () => {
    // THE BLIND-SPOT DETECTOR, and the durable half of P0-256. The list above
    // can only shrink, so a crossing this gate cannot SEE is worse than one it
    // has listed: the gate has undertaken to account for every crossing and is
    // quietly not doing it. `import\s+` failing to match `import(` cost two
    // waves and five hidden crossings, and nothing announced it.
    //
    // So: find every `@/...` string literal however it is written, and require
    // IMPORT_RE to have matched it. This does NOT say the unmatched ones are
    // violations — it says this file does not know what they are, which is the
    // answer a gate owes when it meets a construct it was not written for.
    const unseen: string[] = [];
    for (const file of [...walk(path.join(ROOT, ROOT_ONE)), ...walk(path.join(ROOT, ROOT_TWO))]) {
      const source = fs.readFileSync(file, 'utf8');
      const covered: [number, number][] = [];
      IMPORT_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = IMPORT_RE.exec(source))) covered.push([m.index, m.index + m[0].length]);

      ANY_AT_SPECIFIER_RE.lastIndex = 0;
      let s: RegExpExecArray | null;
      while ((s = ANY_AT_SPECIFIER_RE.exec(source))) {
        const at = s.index;
        if (covered.some(([a, b]) => at >= a && at < b)) continue;
        // A tsconfig `paths` glob is never an import. Excluded by shape rather
        // than by an entry, because it is a property of the string.
        if (s[1].includes('*')) continue;
        const rel = slash(path.relative(ROOT, file));
        if (NOT_MODULE_SPECIFIERS.some((n) => n.file === rel && n.spec === s![1])) continue;
        const line = source.slice(0, at).split('\n').length;
        const text = source.split('\n')[line - 1].trim();
        unseen.push(`${slash(path.relative(ROOT, file))}:${line}  ${text.slice(0, 120)}`);
      }
    }

    expect(
      unseen,
      unseen.length === 0
        ? ''
        : `This gate found ${unseen.length} '@/' specifier(s) it could not classify as an ` +
            `import, so it does not know whether they cross a source root:\n\n` +
            unseen.map((u) => `  ${u}`).join('\n') +
            `\n\nEither extend IMPORT_RE to cover the construct, or — if it genuinely is ` +
            `not a module specifier — say so here. Do not leave it unclassified: an ` +
            `unseen crossing is worse than a listed one, which is FINISH.md P0-256.`,
    ).toEqual([]);
  });

  it('resolves @/ with src/ taking precedence, which is what makes shadowing silent', () => {
    // Pins the ORDER the whole gate reasons about. If tsconfig's paths array
    // is ever reordered, the shadowing direction inverts and the comments
    // above stop being true — so the order is asserted, not assumed.
    const tsconfig = fs.readFileSync(path.join(ROOT, 'tsconfig.json'), 'utf8');
    const paths = JSON.parse(tsconfig.replace(/^\s*\/\/.*$/gm, '')).compilerOptions.paths['@/*'];
    expect(paths).toEqual(['./src/*', './apps/desktop/src/*']);
  });
});
