// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// THE FIRST PAINTED FRAME IS THE RIGHT ONE -- FINISH.md P3-1896.
// ---------------------------------------------------------------------------
//
// `layout.tsx` rendered `<html>` with no `data-theme`, and `use-theme.ts` set
// the attribute inside a `useEffect` -- after hydration. `globals.css` declares
// the LIGHT palette on bare `:root` and the dark one under `[data-theme="dark"]`,
// so an unattributed document paints LIGHT, and `suppressHydrationWarning` on
// `<html>` silenced React's complaint about exactly this.
//
// THE ROW HAD THE POPULATION BACKWARDS, and measuring it makes the defect
// bigger rather than smaller. It says *"the default is 'dark', so the flash is
// narrower than a generic FOUC -- it is light-theme users, every launch."*
// Read against the stylesheet, it is the other way round:
//
//   stored/default DARK   unattributed :root is LIGHT -> flash, every launch
//   stored LIGHT          unattributed :root is LIGHT -> no flash at all
//
// So the people who flash are the ones who never touched the setting, which is
// the default this product ships and the majority of every first run. There is
// no `prefers-color-scheme` block anywhere in `globals.css` (measured: zero
// occurrences), so nothing else resolves it either.
//
// WHY THIS IS A SCRIPT AND NOT CSS. The stored preference lives in
// `localStorage`, which no stylesheet can read. A media query could cover
// `system`, but not a user who chose light on a dark machine -- and it would
// still not produce this app's default, which is DARK regardless of the OS.
//
// RECONCILED WITH [[P0-281]]'s script-src STORY, which the row asks for by
// name rather than leaning on `'unsafe-inline'` staying. `window.ts:407`
// records why `'unsafe-inline'` cannot be dropped today: CSP hashes are the
// route, and Next's inline flight payloads each embed the per-build id, so
// every one of their 13 hashes moves on every build. THIS script has the
// opposite property -- it is a fixed string in a source file, so its sha256 is
// stable across builds and it is hash-eligible on the day that migration
// happens. `__tests__/p3-1896-the-first-frame-is-the-right-one.test.ts` pins
// the hash so the migration has a value to copy and so an edit here that
// invalidates it is visible.
// ---------------------------------------------------------------------------

/** The localStorage key `use-theme.ts` reads. Kept identical by the test. */
export const THEME_STORAGE_KEY = 'rigrun-theme';

/** The theme applied when nothing is stored, and when anything goes wrong. */
export const DEFAULT_RESOLVED_THEME = 'dark';

/**
 * The pre-paint theme script.
 *
 * It must resolve EXACTLY as `use-theme.ts` does -- a boot script that
 * disagreed with the hook would replace one flash with a different one -- so
 * the three rules are: a stored value wins, `system` consults the media query,
 * and anything else (absent, unreadable, unrecognised) is `dark`.
 *
 * Wrapped in try/catch because `localStorage` throws outright in a blocked-
 * storage context, and an exception here would leave the document unattributed
 * -- i.e. light -- which is the state this exists to prevent.
 */
export const THEME_BOOT_SCRIPT =
  '(function(){' +
  'var t="' +
  DEFAULT_RESOLVED_THEME +
  '";' +
  'try{' +
  'var s=localStorage.getItem("' +
  THEME_STORAGE_KEY +
  '");' +
  'if(s==="light"||s==="dark"){t=s;}' +
  'else if(s==="system"){' +
  't=window.matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";' +
  '}' +
  '}catch(e){}' +
  'var r=document.documentElement;' +
  'r.setAttribute("data-theme",t);' +
  'r.classList.remove("light","dark");' +
  'r.classList.add(t);' +
  '})();';
