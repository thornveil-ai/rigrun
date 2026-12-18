// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { spawn, execFileSync, ChildProcess } from 'child_process';
import net from 'net';
import path from 'path';
import fs from 'fs';
import { app } from 'electron';
import log from 'electron-log';
import { resolveDataDir } from './data-dir';

let pyrosProcess: ChildProcess | null = null;
let restartCount = 0;
let restartTimer: ReturnType<typeof setTimeout> | null = null;
let stableTimer: ReturnType<typeof setTimeout> | null = null;
let stopping = false;
const MAX_RESTARTS = 3;
const RESTART_DELAY_MS = 2000;
const STABLE_THRESHOLD_MS = 30000;
const PYROS_PORT = 8788;

function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(1000);
    socket.once('connect', () => { socket.destroy(); resolve(false); });
    socket.once('timeout', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => { socket.destroy(); resolve(true); });
    socket.connect(port, '127.0.0.1');
  });
}

export function getPyrosPath(): string {
  const ext = process.platform === 'win32' ? '.exe' : '';
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'pyros', `pyros${ext}`);
  }
  // FINISH.md [[P3-111]](6) -- THREE `..` WAS ONE TOO MANY, MEASURED.
  // This file compiles to dist-electron/main/pyros-process.js, so `__dirname`
  // is <desktop>/dist-electron/main and three levels up is the REPOSITORY
  // root: the dev branch looked for C:/rigrun/resources/pyros, a directory
  // that has never existed, one level above the rigrun-desktop/resources it
  // meant. It went unnoticed because `isPyrosBundled()` is a guarded absent
  // branch: a wrong path and a genuinely unbundled Pyros produce the same
  // `false`, so the defect had no symptom of its own.
  //
  // The row also named electron/main/ipc/setup.ts:193 as the same defect. It
  // is NOT: that file is one directory deeper (dist-electron/main/ipc), so its
  // three `..` land on rigrun-desktop/resources correctly. Half the finding,
  // refuted by resolving both against the real build output.
  return path.join(__dirname, '..', '..', 'resources', 'pyros', `pyros${ext}`);
}

/** True when the Pyros binary is present in the resources dir. */
export function isPyrosBundled(): boolean {
  return fs.existsSync(getPyrosPath());
}

export async function startPyros(): Promise<void> {
  stopping = false;
  const binaryPath = getPyrosPath();

  if (!fs.existsSync(binaryPath)) {
    log.info('Pyros binary not bundled — skipping Pyros engine startup');
    return;
  }

  if (pyrosProcess) {
    log.info('Pyros already running, skipping start');
    return;
  }

  const portFree = await isPortFree(PYROS_PORT);
  if (!portFree) {
    log.warn(`Pyros port ${PYROS_PORT} already in use — skipping spawn`);
    return;
  }

  log.info(`Starting Pyros engine: ${binaryPath}`);

  // Same resolver as backend-process.ts and ipc/auth.ts (FINISH.md P3-160):
  // three copies of this expression is how the desktop and the server came to
  // disagree about where the profile is.
  const dataDir = resolveDataDir();
  const pyrosEnv: Record<string, string> = {
    ...(process.env as Record<string, string>),
    RIGRUN_DATA_DIR: dataDir,
    PYROS_DATA_DIR: path.join(dataDir, 'pyros'),
  };

  const args = ['-port', String(PYROS_PORT)];

  pyrosProcess = spawn(binaryPath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: false,
    windowsHide: true,
    env: pyrosEnv,
  });

  if (stableTimer) clearTimeout(stableTimer);
  stableTimer = setTimeout(() => {
    stableTimer = null;
    if (pyrosProcess && !stopping) restartCount = 0;
  }, STABLE_THRESHOLD_MS);

  pyrosProcess.stdout?.on('data', (data: Buffer) => {
    const text = data.toString().trim();
    if (text) log.info(`[pyros] ${text}`);
  });

  pyrosProcess.stderr?.on('data', (data: Buffer) => {
    const text = data.toString().trim();
    if (text) log.warn(`[pyros] ${text}`);
  });

  pyrosProcess.on('exit', (code, signal) => {
    log.info(`Pyros exited: code=${code}, signal=${signal}`);
    pyrosProcess = null;
    if (stableTimer) { clearTimeout(stableTimer); stableTimer = null; }

    if (!stopping && code !== 0 && code !== null && restartCount < MAX_RESTARTS) {
      restartCount++;
      log.warn(`Pyros crashed, restarting (attempt ${restartCount}/${MAX_RESTARTS})...`);
      restartTimer = setTimeout(() => { restartTimer = null; startPyros(); }, RESTART_DELAY_MS);
    }
  });

  pyrosProcess.on('error', (err) => {
    log.error('Failed to start Pyros:', err);
    pyrosProcess = null;
    if (stableTimer) { clearTimeout(stableTimer); stableTimer = null; }
    if (!stopping && restartCount < MAX_RESTARTS) {
      restartCount++;
      restartTimer = setTimeout(() => { restartTimer = null; startPyros(); }, RESTART_DELAY_MS);
    }
  });
}

export function stopPyros(): void {
  stopping = true;
  if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
  if (stableTimer) { clearTimeout(stableTimer); stableTimer = null; }
  if (!pyrosProcess) return;

  log.info('Stopping Pyros...');
  const proc = pyrosProcess;
  pyrosProcess = null;

  if (process.platform === 'win32') {
    if (proc.pid) {
      try {
        execFileSync('taskkill', ['/pid', String(proc.pid), '/f', '/t'], { stdio: 'ignore' });
      } catch {
        try { proc.kill('SIGKILL'); } catch { /* already dead */ }
      }
    }
  } else {
    proc.kill('SIGTERM');
    const killTimer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* already dead */ }
    }, 5000);
    killTimer.unref();
    proc.on('exit', () => clearTimeout(killTimer));
  }
}

export function isPyrosRunning(): boolean {
  return pyrosProcess !== null;
}
