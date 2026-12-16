// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml') as { load: (src: string) => unknown };

const REPO_ROOT = path.resolve(__dirname, '../../../../../..');
const RELEASE_YML = path.join(REPO_ROOT, '.github', 'workflows', 'release.yml');

interface WorkflowStep {
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
}

interface WorkflowJob {
  strategy?: {
    matrix?: {
      include?: Array<{ os: string; platform: string }>;
    };
  };
  steps?: WorkflowStep[];
}

interface ReleaseWorkflow {
  jobs: Record<string, WorkflowJob>;
}

function findBash(): string {
  if (process.platform === 'win32') {
    const gitBash = 'C:\\Program Files\\Git\\usr\\bin\\bash.exe';
    if (fs.existsSync(gitBash)) return gitBash;
    const gitBinBash = 'C:\\Program Files\\Git\\bin\\bash.exe';
    if (fs.existsSync(gitBinBash)) return gitBinBash;
  }
  return 'bash';
}

describe('S7 — release.yml publishes a Windows-only unsigned release with server binaries and SHA256SUMS', () => {
  const raw = fs.readFileSync(RELEASE_YML, 'utf8');
  const parsed = yaml.load(raw) as ReleaseWorkflow;

  it('desktop matrix builds Windows only (macOS and Linux are Experimental per D21)', () => {
    const matrix = parsed.jobs.desktop?.strategy?.matrix?.include ?? [];
    expect(matrix).toEqual([{ os: 'windows-latest', platform: 'win' }]);
  });

  it('retains macOS and Linux build scripts and macOS signing gates for future re-enablement', () => {
    expect(raw).toContain('linux)');
    expect(raw).toContain('mac)');
    expect(raw).toContain('codesign --verify');
    expect(raw).toContain('spctl --assess');
    expect(raw).toContain('stapler validate');
  });

  it('header comments no longer claim a tag release stops when macOS cannot be notarized', () => {
    expect(raw).not.toContain('either publishes a notarized .dmg or does not publish at all');
    expect(raw).not.toContain('a macOS leg that could not be\n# signed stops the whole release');
  });

  it('attest-build-provenance subject-path matches only Windows installer and server binaries', () => {
    const steps = parsed.jobs.publish?.steps ?? [];
    const attest = steps.find((s) => s.uses?.startsWith('actions/attest-build-provenance'));
    expect(attest).toBeDefined();
    const subjectPath = String(attest?.with?.['subject-path'] ?? '');
    expect(subjectPath).toContain('dist/*.exe');
    expect(subjectPath).toContain('dist/rigrun-server-*');
    expect(subjectPath).not.toContain('*.AppImage');
    expect(subjectPath).not.toContain('*.deb');
    expect(subjectPath).not.toContain('*.dmg');
  });

  it('release body states plainly that the Windows installer is unsigned and makes no signing claim', () => {
    const steps = parsed.jobs.publish?.steps ?? [];
    const releaseStep = steps.find((s) => s.uses?.startsWith('softprops/action-gh-release'));
    expect(releaseStep).toBeDefined();
    const body = String(releaseStep?.with?.body ?? '');
    expect(body).toMatch(/unsigned/i);
    expect(body).toMatch(/SmartScreen/i);
    expect(body).toContain('SHA256SUMS');
  });

  it('dry-runs publish checksum and asset-guard scripts on a Windows-only v0.3.0 payload', () => {
    const steps = parsed.jobs.publish?.steps ?? [];
    const flattenStep = steps.find((s) => s.name === 'Flatten and checksum');
    const guardStep = steps.find((s) =>
      s.name?.startsWith('Release must contain every desktop installer'),
    );
    expect(flattenStep?.run).toBeTruthy();
    expect(guardStep?.run).toBeTruthy();

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rigrun-s7-dryrun-'));
    try {
      const winDir = path.join(tmp, 'artifacts', 'desktop-win');
      const srvDir = path.join(tmp, 'artifacts', 'server-binaries');
      fs.mkdirSync(winDir, { recursive: true });
      fs.mkdirSync(srvDir, { recursive: true });

      fs.writeFileSync(path.join(winDir, 'RigRun-0.3.0-win-x64.exe'), 'fake-win-installer');
      fs.writeFileSync(path.join(winDir, 'RigRun-0.3.0-win-x64.exe.blockmap'), 'fake-blockmap');
      fs.writeFileSync(path.join(winDir, 'latest.yml'), 'version: 0.3.0\n');

      const serverBins = [
        'rigrun-server-linux-amd64',
        'rigrun-server-linux-arm64',
        'rigrun-server-darwin-amd64',
        'rigrun-server-darwin-arm64',
        'rigrun-server-windows-amd64.exe',
        'rigrun-server-windows-arm64.exe',
      ];
      for (const bin of serverBins) {
        fs.writeFileSync(path.join(srvDir, bin), `fake-${bin}`);
      }

      const bash = findBash();
      const bashDir = path.dirname(bash);
      const runEnv =
        process.platform === 'win32'
          ? { ...process.env, PATH: `${bashDir};${process.env.PATH ?? ''}` }
          : process.env;
      execFileSync(bash, ['-c', flattenStep!.run!], { cwd: tmp, env: runEnv, stdio: 'pipe' });
      execFileSync(bash, ['-c', guardStep!.run!], { cwd: tmp, env: runEnv, stdio: 'pipe' });

      const sha256sumsPath = path.join(tmp, 'dist', 'SHA256SUMS');
      const compatPath = path.join(tmp, 'dist', 'checksums-sha256.txt');
      expect(fs.existsSync(sha256sumsPath)).toBe(true);
      expect(fs.existsSync(compatPath)).toBe(true);

      const sums = fs.readFileSync(sha256sumsPath, 'utf8');
      expect(sums).toBe(fs.readFileSync(compatPath, 'utf8'));
      expect(sums).toContain('RigRun-0.3.0-win-x64.exe');
      for (const bin of serverBins) {
        expect(sums).toContain(bin);
      }
      expect(sums).not.toContain('latest.yml');
      expect(sums).not.toContain('.blockmap');
      expect(sums).not.toContain('SHA256SUMS');
      expect(sums).not.toContain('checksums-sha256.txt');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
