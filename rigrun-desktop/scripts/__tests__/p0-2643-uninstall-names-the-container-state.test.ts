// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-2643 -- uninstall says what it is leaving in the container engine.
//
// Measured by 67A on a real install/uninstall cycle: the app took a sandbox
// lease, warmed its pool and created two containers labelled
// `dev.rigrun.sandbox-owner=<lease>`. The uninstaller then ran to completion --
// install directory gone, shortcuts gone, registry key gone, zero RigRun
// processes -- and both containers still read `Up 5 minutes`, beside
// `rigrun-sandbox:latest` at 1.35 GB and three dangling layers of the same
// size. P0-2583's self-healing reap runs on the NEXT launch, and uninstall is
// the one event after which there is no next launch.
//
// The row's acceptance is a disjunction: account for the state, OR say on
// screen what is being left and how much. The first branch means running
// `docker` from an uninstaller, which inherits an absent binary, a stopped
// engine and an unreachable named pipe with no timeout the installer controls
// -- a hung uninstaller on exactly the machines with nothing to clean up. So
// this is the second branch, and the reasoning is in installer.nsh beside it.
//
// WHAT THIS TEST CANNOT SEE: whether the message renders. A string configured
// in this file and rendered nowhere is this file's own documented failure mode
// (P5-23, the "Pyros Engine" claim). This one is a MessageBox inside
// customUnInstall rather than an MUI define, so it is not that class -- but
// only running the built uninstaller proves it, and that is a packaged-run
// claim, not a unit-test one.
// ---------------------------------------------------------------------------

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..');
const nsh = () => readFileSync(join(ROOT, 'resources', 'installer', 'installer.nsh'), 'utf8');

describe('P0-2643 uninstall names the container-engine state it leaves', () => {
  it('names the image and the label a user can find them by', () => {
    const src = nsh();
    expect(src).toContain('rigrun-sandbox');
    expect(src).toContain('dev.rigrun.sandbox-owner');
  });

  it('says it on screen, inside the uninstall macro', () => {
    const src = nsh();
    const macro = src.slice(src.indexOf('!macro customUnInstall'));
    const end = macro.indexOf('!macroend');
    const body = macro.slice(0, end === -1 ? undefined : end);
    expect(body).toContain('MessageBox');
    expect(body).toContain('rigrun-sandbox');
  });

  it('does not shell out to docker from the uninstaller', () => {
    // A hung uninstaller is worse than the state it would remove.
    expect(nsh()).not.toMatch(/nsExec::\w+\s+['"`][^'"`]*docker/i);
    expect(nsh()).not.toMatch(/^\s*ExecWait\s+['"`][^'"`]*docker/im);
  });
});
