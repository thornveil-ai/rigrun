// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-2900 -- `ConversationMeta` is a hand-maintained subset of a Go
// struct and NOTHING COMPARED THEM. Two fields have already been lost to that,
// eighteen months apart, and the second was found only because a lane went
// looking for why a folder decrement never fired:
//
//   P3-168   `classification` -- Go sent it, the type did not declare it, so
//            the sidebar discarded it on arrival and a capability the server
//            deliberately shipped could not be used from the client at all.
//   P3-1890  `folder_id` -- the field DIRECTLY BELOW it in the same
//            interface, same mechanism, same year.
//
// THE LOSS IS SILENT BY CONSTRUCTION. `apiFetch<T>` is an unchecked cast, so a
// field the type omits is neither a compile error nor a runtime one; it simply
// is not there. No test can fail, because nothing ever asked.
//
// WHY THIS IS A COMPARISON AND NOT A GENERATOR. The row offers both endings.
// Generation is not reachable today: `go-server/openapi.yaml` describes zero
// `/api/v1/conversations` paths, so `npm run generate:api` has nothing to
// generate this type FROM -- that is [[P0-3063]], and [[P0-1012]] records the
// same blocker from the other end. So this file takes the other ending the row
// allows, in the shape P3-361 established: a cross-module match that reads the
// other module's source and fails when the assumption expires.
//
// WHAT THIS FILE CANNOT SEE, and it is worth naming because a green here is
// narrower than it looks:
//   * TYPES. `tokens_used` is an `int` and `total_tokens` is a `number`; a Go
//     `*time.Time` and a TS `string` both pass. Only the NAME SET is compared.
//   * OTHER WIRE TYPES. `MessageResponse`, folders, projects and the rest are
//     hand-maintained the same way and are not in this subject.
//   * WHETHER A DIVERGENCE IS RIGHT. Four of them are deliberate. The list
//     below says which and why; the gate's job is that a FIFTH cannot arrive
//     without somebody writing a reason next to it.
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..');
const GO_HANDLERS = path.join(
  REPO_ROOT, 'go-server', 'internal', 'server', 'conversation_handlers.go',
);
const TS_TYPES = path.resolve(__dirname, '..', 'types.ts');

/** The JSON key set of a Go struct, read from its `json:"..."` tags. */
function goJsonKeys(source: string, structName: string): string[] {
  const start = source.indexOf(`type ${structName} struct {`);
  if (start === -1) return [];
  const end = source.indexOf('\n}', start);
  if (end === -1) return [];
  const body = source.slice(start, end);
  const keys: string[] = [];
  const tag = /`json:"([^"]+)"`/g;
  let m: RegExpExecArray | null;
  while ((m = tag.exec(body)) !== null) {
    const name = m[1].split(',')[0];
    if (name && name !== '-') keys.push(name);
  }
  return keys;
}

/** The property name set of a TS interface, with comments stripped FIRST. */
function tsInterfaceKeys(source: string, interfaceName: string): string[] {
  const start = source.indexOf(`export interface ${interfaceName} {`);
  if (start === -1) return [];
  const end = source.indexOf('\n}', start);
  if (end === -1) return [];
  // Comments come out before anything is read. Every field in this interface
  // carries a JSDoc block that NAMES other fields -- `folder_id`'s block names
  // `classification` and `sourceFolderId` -- so a reader that does not strip
  // them reports the documentation of a field as a field. (WAVES.md: do not
  // assert against your own explanation.)
  const body = source
    .slice(start, end)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split(/\r?\n/)
    .map((l) => l.replace(/\/\/.*$/, ''))
    .join('\n');
  const keys: string[] = [];
  const prop = /^\s{2}([A-Za-z_][A-Za-z0-9_]*)\??\s*:/gm;
  let m: RegExpExecArray | null;
  while ((m = prop.exec(body)) !== null) keys.push(m[1]);
  return keys;
}

/**
 * The divergences that exist ON PURPOSE, each with the reason it is allowed.
 * A name in neither list is a FAILURE, in either direction: a Go field the
 * client silently drops, or a client field the server never sends.
 */
const GO_ONLY: Record<string, string> = {
  summary: 'The same datum as TS `title` under a second name. [[P3-52]] filed that '
    + 'split after it crashed the whole shell; renaming either side is a rename '
    + 'across two languages and a live store, not a clause in a test.',
  tokens_used: 'The same datum as TS `total_tokens` under a second name -- [[P3-52]]\u2019s '
    + 'trap a second time, untriggered.',
  pin_order: 'Server-side ordering within the pinned set. The client renders the '
    + 'order the server returns and never re-sorts, so it has no use for the key.',
  deleted_at: 'Soft-delete bookkeeping. The list endpoint excludes deleted rows, so a '
    + 'client that could read this could only ever read null.',
  tags: 'Written by the server, not yet rendered anywhere in the desktop client. '
    + 'Declaring it would be the inverse defect: a type that claims a surface exists.',
};

const TS_ONLY: Record<string, string> = {
  title: 'The client spelling of Go `summary`. See the GO_ONLY entry.',
  total_tokens: 'The client spelling of Go `tokens_used`. See the GO_ONLY entry.',
  preview: 'Client-side only. Derived from the first message once it is loaded; the '
    + 'server does not send it and is not expected to.',
  project_id: 'Supplied by a different route than this struct. Present here because '
    + 'the sidebar groups by project, absent from ConversationResponse because '
    + 'that handler does not join the project table.',
};

describe('P3-2900 -- the conversation wire type is compared with the server\u2019s', () => {
  const goSource = fs.readFileSync(GO_HANDLERS, 'utf8');
  const tsSource = fs.readFileSync(TS_TYPES, 'utf8');

  const goKeys = goJsonKeys(goSource, 'ConversationResponse');
  const tsKeys = tsInterfaceKeys(tsSource, 'ConversationMeta');

  it('both readers found their subject, so a clean result is not an empty one', () => {
    // The vacuous pass this file could most easily become: a renamed struct or
    // interface makes both sets empty and every comparison below trivially
    // true. Calibrate before believing anything.
    expect(goKeys.length, `no json tags read from ConversationResponse in ${GO_HANDLERS}`)
      .toBeGreaterThan(10);
    expect(tsKeys.length, `no properties read from ConversationMeta in ${TS_TYPES}`)
      .toBeGreaterThan(10);
    // And the comment strip actually happened: `sourceFolderId` appears only
    // inside a JSDoc block in this interface.
    expect(tsKeys).not.toContain('sourceFolderId');
  });

  it('every Go field the client does not declare is a deliberate, written-down omission', () => {
    const unexplained = goKeys.filter((k) => !tsKeys.includes(k) && !(k in GO_ONLY));
    expect(
      unexplained,
      'the server sends these keys and ConversationMeta does not declare them, so the '
        + 'client drops them on arrival with no compile error and no runtime error -- '
        + 'which is exactly how classification (P3-168) and folder_id (P3-1890) were '
        + 'lost. Declare the field, or add it to GO_ONLY with the reason it is not needed.',
    ).toEqual([]);
  });

  it('every client field the server does not send is a deliberate, written-down addition', () => {
    const unexplained = tsKeys.filter((k) => !goKeys.includes(k) && !(k in TS_ONLY));
    expect(
      unexplained,
      'ConversationMeta declares these and ConversationResponse does not send them, so '
        + 'they arrive undefined at runtime while the type promises a value. Remove the '
        + 'field, or add it to TS_ONLY with the reason it is client-side.',
    ).toEqual([]);
  });

  it('the allowance lists may only shrink -- a resolved divergence is deleted, not kept', () => {
    // A ratchet that is never pruned becomes a list of things nobody checks.
    const staleGo = Object.keys(GO_ONLY).filter((k) => tsKeys.includes(k) || !goKeys.includes(k));
    const staleTs = Object.keys(TS_ONLY).filter((k) => goKeys.includes(k) || !tsKeys.includes(k));
    expect(
      { staleGo, staleTs },
      'these names are listed as known divergences and no longer are. Delete the entries.',
    ).toEqual({ staleGo: [], staleTs: [] });
  });

  it('the two fields already lost to this are declared on both sides', () => {
    // The regression arm. Not redundant with the sweep above: it names the two
    // fields the row is actually about, so a future change that adds them to
    // GO_ONLY to make the sweep pass fails here instead.
    for (const field of ['classification', 'folder_id']) {
      expect(goKeys, `Go stopped sending ${field}`).toContain(field);
      expect(tsKeys, `ConversationMeta stopped declaring ${field} -- this is P3-168/P3-1890 again`)
        .toContain(field);
      expect(field in GO_ONLY, `${field} must never be an allowed omission`).toBe(false);
    }
  });
});
