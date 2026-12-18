// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

// ---------------------------------------------------------------------------
// ExportDialog (chat header) — FINISH.md P3-121, P3-150.
//
// WHAT WAS HERE
// -------------
// A second, complete export dialog. Three inches from the sidebar's one, both
// shipping, both reachable, sharing not one line of code. This one offered
// JSON and Markdown; the sidebar's offered JSON, Markdown and PDF. This one
// formatted server-side through `useExport` -> POST /conversations/{id}/export;
// the sidebar's formats in the renderer through `export-utils`. This one
// encrypted optionally, at any classification, with Go AES-GCM under a
// filename of `conversation-{id}.json.enc`; the sidebar's encrypts only when
// the marking demands it, with Web Crypto, into `{title}.rigrun-export.enc`.
// Two people exporting "the same" conversation from two buttons got different
// filenames, different bytes, different encryption, and different odds of ever
// reading the file again — only the sidebar's archive round-trips through
// /conversations/import.
//
// It also handled the policy moment differently, which is P3-150. The sidebar
// shows a marking banner and two passphrase fields BEFORE the user commits;
// this one looked identical to an unclassified export until Export was pressed
// and then said "Encryption is required for exporting classified content.
// Please provide a passphrase." with no passphrase field anywhere on screen —
// naming a control the user had to go and find. And it had no success state at
// all: it simply vanished, which a MutationObserver over every aria-live and
// role=status region recorded as zero mutations through a completed export.
//
// THE DECISION
// ------------
// One export experience, and it is the sidebar's. Not because it is prettier
// but because it is the one with the properties an export has to have:
//
//   - it round-trips (P0-101 / 30C: ExportEnvelope v1.0 and a real reader),
//   - it is audited before a byte is written (P0-103: recordExport is a GATE,
//     not a notification, so an unrecordable export does not happen),
//   - it refuses to write a file it cannot mark (P0-107), and shows that
//     marking on screen so "is the marking part of the export" has one answer,
//   - it states the encryption requirement up front, with the field to satisfy
//     it right there.
//
// The server-side path this file used had none of those. So the chat header
// now opens the same component the sidebar opens, and `useExport` — the hook
// that existed only to feed this dialog — is gone with it.
//
// This is a re-export rather than a moved file on purpose: the sidebar dialog
// is being worked on concurrently, and pointing at it is a change that cannot
// collide with changes inside it.
// ---------------------------------------------------------------------------

export { ExportDialog } from '@/features/sidebar/export-dialog';
