// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Authenticode verification for downloaded installers — FINISH.md P0-96(2).
 *
 * Two layers: the judgement (pure, exhaustively tested) and one end-to-end run
 * against the real `Get-AuthenticodeSignature` on Windows, so the parsing is
 * verified against what the OS actually emits rather than against a fixture
 * someone wrote from memory.
 */

import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  interpretSignatureJson,
  quoteForPowerShell,
  verifyWindowsInstaller,
} from '../installer-signature';

const json = (status: string, subject: string) => JSON.stringify({ status, subject });

describe('installer signature judgement', () => {
  it('trusts a Valid signature from the expected publisher', () => {
    const v = interpretSignatureJson(json('Valid', 'CN=Ollama Inc., O=Ollama Inc., C=US'), 'Ollama');
    expect(v.trusted).toBe(true);
  });

  it.each(['NotSigned', 'HashMismatch', 'UnknownError', 'NotTrusted'])(
    'refuses a %s signature',
    (status) => {
      const v = interpretSignatureJson(json(status, 'CN=Ollama Inc.'), 'Ollama');
      expect(v.trusted).toBe(false);
      expect(v.reason).toContain(status);
    },
  );

  it('refuses a Valid signature from a DIFFERENT publisher', () => {
    // The threat this exists for: anyone can buy a code-signing certificate.
    const v = interpretSignatureJson(
      json('Valid', 'CN=Totally Legitimate Software Ltd, C=XX'),
      'Ollama',
    );
    expect(v.trusted).toBe(false);
    expect(v.reason).toContain('does not match the expected publisher');
  });

  it('refuses when no expected publisher is configured', () => {
    const v = interpretSignatureJson(json('Valid', 'CN=Anyone'), '');
    expect(v.trusted).toBe(false);
  });

  it('refuses unparseable probe output rather than assuming the best', () => {
    const v = interpretSignatureJson('powershell exploded', 'Ollama');
    expect(v.trusted).toBe(false);
    expect(v.status).toBe('Unparseable');
  });

  it('matches the publisher case-insensitively', () => {
    expect(interpretSignatureJson(json('Valid', 'CN=OLLAMA INC.'), 'ollama').trusted).toBe(true);
  });

  it('escapes single quotes when building the PowerShell argument', () => {
    expect(quoteForPowerShell("C:\\Temp\\it's.exe")).toBe("'C:\\Temp\\it''s.exe'");
  });
});

const onWindows = process.platform === 'win32' ? describe : describe.skip;

onWindows('installer signature against the real OS (win32 only)', () => {
  it('trusts a Microsoft-signed system binary when Microsoft is the expected signer', async () => {
    const verdict = await verifyWindowsInstaller(
      join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'notepad.exe'),
      'Microsoft Windows',
    );
    expect(verdict.status, JSON.stringify(verdict)).toBe('Valid');
    expect(verdict.trusted).toBe(true);
  }, 30_000);

  it('refuses that same binary when a different signer is expected', async () => {
    const verdict = await verifyWindowsInstaller(
      join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'notepad.exe'),
      'Ollama',
    );
    expect(verdict.trusted).toBe(false);
  }, 30_000);

  it('refuses an unsigned file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rigrun-sig-'));
    const file = join(dir, 'FakeSetup.exe');
    writeFileSync(file, 'MZ not really an executable');
    try {
      const verdict = await verifyWindowsInstaller(file, 'Ollama');
      expect(verdict.trusted).toBe(false);
      expect(verdict.status).not.toBe('Valid');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
