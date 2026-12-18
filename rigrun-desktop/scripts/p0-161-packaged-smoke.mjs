// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-161 / P0-165 — the first-run wall, measured in the packaged app.
//
// The unit tests prove the pieces. They cannot prove the thing that shipped
// broken, because what shipped broken was a 46-second gap between launching an
// installed application and seeing anything at all, and there is no such gap
// inside a vitest worker.
//
// So this drives the PACKAGED RigRun.exe, with a profile redirected entirely
// into a scratch directory, and records:
//
//	t_window     spawn -> the first BrowserWindow exists
//	t_painted    spawn -> the renderer has drawn something a person can read
//	t_ready      spawn -> the backend answered /health with 200
//	t_signed_in  spawn -> the app is in the chat UI, having signed itself in
//
// and, for every second in between, WHAT WAS ON SCREEN — so "a sign-in form was
// never shown" is an observation rather than an assertion.
//
// SAFETY, and it is not optional. USERPROFILE, HOME, APPDATA, LOCALAPPDATA and
// RIGRUN_DATA_DIR all point into the scratch directory, so nothing touches the
// owner's real profile. RIGRUN_BACKEND_PORT is set to a port this script has
// just proved free, so the app never probes, binds or contacts 8787, where a
// live server of the owner's may be listening.
//
// WHAT THAT SENTENCE WAS WORTH BEFORE FINISH.md P0-189, AND WHAT IT IS WORTH NOW.
// It was true HERE and false one layer down, and the difference nearly cost the
// owner's port. This script launches RigRun.exe, and the DESKTOP honours
// RIGRUN_BACKEND_PORT: electron/main/backend-port.ts resolves it and passes the
// answer to the server as `-port`. The SERVER read only that flag. So a harness
// that launched rigrun-server.exe directly with the same variable — which is the
// obvious thing to do, and what 39D did — got 8787, silently. The variable that
// every isolation comment in this repository rests on was inert in the one
// process that binds the socket.
//
// It is authoritative on both sides now (go-server/cmd/serve/port.go), and an
// unusable value is fatal rather than a fallback to 8787.
//
// AND THE BELT-AND-BRACES WAS THE MEASUREMENT (FINISH.md P0-1632).
// ----------------------------------------------------------------
// This block used to end by keeping `RIGRUN_SERVER_URL` "for the reason its own
// note gives: it pins the origin this script POLLS". That reason was false
// about this script's own code. The poll below is a literal
// `http://127.0.0.1:${port}/health` built from the port THIS FILE reserved —
// it has never consulted the app for the address, so no value of
// RIGRUN_SERVER_URL could move it. The variable only ever reached the APP.
//
// And the app does not read it as isolation. It reads it as CONFIGURATION:
// bootstrapPreferencesFromEnv() (electron/main/ipc/preferences.ts) seeds
// `backend_url` from it and then, because a backend_url was seeded, writes
// `onboarding_completed=true` — its own log says *marked onboarding complete*.
// So every packaged run this project ever made through this harness started as
// a RETURNING user. Measured at HEAD on a genuinely empty profile before the
// removal: `chat UI shown` at 2,655 ms, `sawSignInForm: null`, and no wizard at
// any point. The first-run surface a stranger sees had never been driven once.
//
// WHAT THE VARIABLE WAS ACTUALLY PROTECTING, AND WHERE THAT NOW LIVES.
// It covered one real hole: `startBackend()` returns `port: null` on
// `binary-missing` and `port-unavailable`, and on those paths index.ts never
// calls setBackendBaseUrl(), so the main process kept the module-load default
// `http://localhost:8787` — the owner's port, which the paragraph above swears
// this script never contacts. That hole is closed where it belongs, in
// electron/main/constants.ts: the startup base URL is now derived from
// RIGRUN_BACKEND_PORT when that parses, so the app cannot fall back onto 8787
// on a run that pinned a different port. Isolation by a variable the product
// reads as the port it already is — not by one it reads as a finished setup.
//
//   node scripts/p0-161-packaged-smoke.mjs <app-dir> <scratch-dir> <label>
// ---------------------------------------------------------------------------

import { _electron as electron } from 'playwright';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';

const [appDir, scratchDir, label = 'run', ...flags] = process.argv.slice(2);
// --seed-onboarding  finish the first-run wizard and exit, so the NEXT launch
//                    on the same profile reaches the authentication gate. That
//                    gate is what P0-161 is about, and a genuinely fresh
//                    profile never gets to it.
// --home=<dir>       reuse an existing scratch profile instead of making one.
// --dead-model-server
//                    point the Go server's model-engine URL at a closed port,
//                    which is what a stranger's machine looks like: nothing is
//                    serving models yet, so resolveChatBackend falls through to
//                    its sweep and startup takes the long path.
const seedOnboarding = flags.includes('--seed-onboarding');
const deadModelServer = flags.includes('--dead-model-server');
const homeOverride = flags.find((f) => f.startsWith('--home='))?.slice('--home='.length) ?? null;
if (!appDir || !scratchDir) {
  console.error('usage: node p0-161-packaged-smoke.mjs <app-dir> <scratch-dir> <label>');
  process.exit(2);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const ms = (t0) => Math.round(Number(process.hrtime.bigint() - t0) / 1e6);

async function main() {
  const home = homeOverride ?? path.join(scratchDir, `home-${label}`);
  const dataDir = path.join(home, 'data');
  fs.mkdirSync(path.join(home, 'AppData', 'Roaming'), { recursive: true });
  fs.mkdirSync(path.join(home, 'AppData', 'Local'), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const port = await freePort();
  if (port === 8787) throw new Error('refusing to run on 8787');

  const env = {
    ...process.env,
    USERPROFILE: home,
    HOME: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    RIGRUN_DATA_DIR: dataDir,
    RIGRUN_BACKEND_PORT: String(port),
    // THERE IS NO RIGRUN_SERVER_URL HERE, AND THERE MUST NOT BE (P0-1632).
    //
    // It used to sit on this line as "belt and braces". The product reads it as
    // configuration — see the header block above — and seeding it completed
    // onboarding for every packaged run this repository has ever made. The hole
    // it was covering (a null port from startBackend leaving the base URL on
    // 8787) is closed in electron/main/constants.ts instead, from
    // RIGRUN_BACKEND_PORT, which is already set on the line above.
    //
    // Nothing in this env block may be a value the app reads as a SETTING.
    // Everything here names a location or switches off a background service;
    // scripts/harness-config-gate.mjs enforces that from both sides.
    RIGRUN_ROLLING_MEMORY_DISABLE: '1',
    RIGRUN_UPDATER_DISABLED: '1',
    ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
    ...(deadModelServer ? { RIGRUN_BACKEND_URL: 'http://127.0.0.1:1' } : {}),
  };

  const exe = path.join(appDir, 'RigRun.exe');
  const timeline = [];
  const t0 = process.hrtime.bigint();

  const app = await electron.launch({
    executablePath: exe,
    args: ['--remote-debugging-port=9333'],
    env,
    cwd: appDir,
    timeout: 180_000,
  });
  const tLaunch = ms(t0);

  const win = await app.firstWindow({ timeout: 180_000 });
  const tWindow = ms(t0);
  timeline.push({ at: tWindow, event: 'first window' });

  // "Painted" is the first moment the window contains text a person could read.
  // document.readyState is not that: a blank body is complete too.
  let tPainted = null;
  const paintDeadline = Date.now() + 120_000;
  while (Date.now() < paintDeadline) {
    const text = await win.evaluate(() => document.body?.innerText?.trim() ?? '').catch(() => '');
    if (text.length > 0) {
      tPainted = ms(t0);
      timeline.push({ at: tPainted, event: 'first readable text', sample: text.slice(0, 120) });
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  if (seedOnboarding) {
    // Mark the wizard done through the same two writes the product uses, then
    // leave. Nothing here asserts anything; it exists so the next launch starts
    // where a returning user starts.
    await win.waitForTimeout(2000);
    await win.evaluate(async () => {
      try {
        await window.rigrun?.preferences?.set?.('onboarding_completed', 'true');
      } catch { /* the localStorage write below is the one that decides */ }
      localStorage.setItem('rigrun_onboarding_completed', 'true');
    });
    await win.waitForTimeout(1000);
    console.log(JSON.stringify({ label, seeded: true, home, tWindow }, null, 2));
    await app.close().catch(() => {});
    return;
  }

  // Now watch. Every 500ms, record what is on screen and whether a sign-in form
  // is present. This runs until the app is signed in or the budget expires.
  let tReady = null;
  let tSignedIn = null;
  let sawSignInForm = null;
  let sawStartingScreen = false;
  const watchDeadline = Date.now() + 300_000;

  while (Date.now() < watchDeadline) {
    const snap = await win
      .evaluate(() => ({
        startingScreen: !!document.querySelector('[data-testid="backend-starting-screen"]'),
        elapsed:
          document.querySelector('[data-testid="backend-starting-elapsed"]')?.textContent ?? null,
        emailField: !!document.querySelector('input[type="email"]'),
        // The composer is the app proper: if it exists, the app signed itself in.
        composer: !!document.querySelector('textarea, [contenteditable="true"]'),
        onboarding: document.body.innerText.includes('Welcome'),
        text: document.body?.innerText?.trim().slice(0, 200) ?? '',
      }))
      .catch(() => null);
    if (!snap) break;

    const at = ms(t0);
    if (snap.startingScreen && !sawStartingScreen) {
      sawStartingScreen = true;
      timeline.push({ at, event: 'startup screen shown', sample: snap.text.slice(0, 160) });
    }
    if (snap.emailField && sawSignInForm === null) {
      sawSignInForm = at;
      timeline.push({ at, event: 'SIGN-IN FORM SHOWN', sample: snap.text.slice(0, 160) });
    }

    if (tReady === null) {
      // Straight at the server's own port — the one this script reserved, never
      // 8787. The renderer's view of readiness is what the screen shows; this is
      // the ground truth it is being checked against.
      const probe = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(2000),
      }).catch(() => null);
      if (probe?.status === 200) {
        tReady = at;
        timeline.push({ at, event: 'backend ready (200 from /health)' });
      } else if (probe?.status === 503) {
        const body = await probe.json().catch(() => ({}));
        const last = [...timeline].reverse().find((e) => e.event === 'backend phase');
        if (last?.phase !== body.phase) {
          timeline.push({ at, event: 'backend phase', phase: body.phase ?? '(none)' });
        }
      }
    }

    if ((snap.composer || snap.onboarding) && !snap.startingScreen) {
      tSignedIn = at;
      timeline.push({
        at,
        event: snap.onboarding ? 'onboarding shown (signed in / no auth needed)' : 'chat UI shown',
      });
      break;
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  const shotDir = path.join(scratchDir, 'shots');
  fs.mkdirSync(shotDir, { recursive: true });
  await win.screenshot({ path: path.join(shotDir, `${label}-final.png`) }).catch(() => {});

  const result = {
    label,
    port,
    tLaunch,
    tWindow,
    tPainted,
    tReady,
    tSignedIn,
    sawStartingScreen,
    sawSignInForm,
    timeline,
  };
  fs.writeFileSync(
    path.join(scratchDir, `${label}-timings.json`),
    JSON.stringify(result, null, 2),
  );
  console.log(JSON.stringify(result, null, 2));

  await app.close().catch(() => {});
}

main().catch((err) => {
  console.error('SMOKE FAILED:', err);
  process.exit(1);
});
