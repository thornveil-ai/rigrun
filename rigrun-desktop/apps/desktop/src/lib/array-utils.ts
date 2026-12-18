// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Returns a new array with at most one entry per `id`. First-seen wins —
 * later duplicates are dropped. Preserves source order. Items missing the
 * `id` field are kept verbatim (they can't collide with anything).
 *
 * Defensive: API responses and merge-on-fetch flows have produced duplicate
 * folder / conversation rows in the sidebar (dumb-user audit B1, B2). Apply
 * this at every store-ingestion boundary so a single bad backend response
 * can't double up the UI.
 */
export function dedupeById<T extends { id?: string | null }>(items: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const id = item?.id;
    if (typeof id !== 'string' || id === '') {
      out.push(item);
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(item);
  }
  return out;
}
