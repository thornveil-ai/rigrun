// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Authenticode verification for installers this app downloads and then hands
// to the shell to execute (FINISH.md P0-96(2)).
//
// `setup:install-ollama` fetched an .exe over HTTPS into %TEMP% and called
// shell.openPath() on it. HTTPS says the bytes arrived unmodified from the
// host DNS pointed at; it says nothing about what that host served, and the
// download is made by Node's `https` module, so Chromium's certificate-verify
// proc does not cover it either. The only check that binds "this file" to
// "the vendor" is the file's own code signature, so we check it before the
// file is executed rather than after.
//
// Fails closed. If the signature is missing, invalid, or signed by someone
// other than the expected publisher, the installer is not launched and the
// file is deleted.
// ---------------------------------------------------------------------------

import { execFile } from 'child_process';
import { promisify } from 'util';
import log from 'electron-log';

const execFileAsync = promisify(execFile);

/** Timeout for the signature check subprocess. */
const SIGNATURE_CHECK_TIMEOUT_MS = 20_000;

export interface SignatureVerdict {
  /** True only when the file is Authenticode-valid AND signed by `expectedSubject`. */
  trusted: boolean;
  /** PowerShell's SignerCertificate status, e.g. 'Valid', 'NotSigned', 'HashMismatch'. */
  status: string;
  /** Signing certificate subject, when there is one. */
  subject: string;
  /** Human-readable explanation when `trusted` is false. */
  reason?: string;
}

/**
 * Verify a Windows executable's Authenticode signature.
 *
 * Only meaningful on win32. On other platforms callers must not use this to
 * conclude anything — `verifyWindowsInstaller` returns an explicit untrusted
 * verdict there rather than a permissive one.
 */
export async function verifyWindowsInstaller(
  filePath: string,
  expectedSubject: string,
): Promise<SignatureVerdict> {
  if (process.platform !== 'win32') {
    return {
      trusted: false,
      status: 'UnsupportedPlatform',
      subject: '',
      reason: 'Authenticode verification is only available on Windows.',
    };
  }

  let raw: string;
  try {
    // -NoProfile so a user profile script cannot influence the result.
    // ConvertTo-Json of the two fields we need, nothing else.
    const script =
      '$ErrorActionPreference = "Stop"; ' +
      `$s = Get-AuthenticodeSignature -LiteralPath ${quoteForPowerShell(filePath)}; ` +
      '[Console]::Out.Write((@{ status = [string]$s.Status; ' +
      'subject = [string]$s.SignerCertificate.Subject } | ConvertTo-Json -Compress))';
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { timeout: SIGNATURE_CHECK_TIMEOUT_MS, windowsHide: true },
    );
    raw = stdout.trim();
  } catch (err) {
    const reason = `signature check could not be run: ${err instanceof Error ? err.message : 'unknown error'}`;
    log.error(`installer-signature: ${reason}`);
    return { trusted: false, status: 'CheckFailed', subject: '', reason };
  }

  return interpretSignatureJson(raw, expectedSubject);
}

/**
 * Parse and judge the JSON emitted by the PowerShell probe. Split out from the
 * subprocess call so the decision logic is testable without spawning anything.
 */
export function interpretSignatureJson(raw: string, expectedSubject: string): SignatureVerdict {
  let parsed: { status?: unknown; subject?: unknown };
  try {
    parsed = JSON.parse(raw) as { status?: unknown; subject?: unknown };
  } catch {
    return {
      trusted: false,
      status: 'Unparseable',
      subject: '',
      reason: 'signature check produced output that could not be parsed',
    };
  }

  const status = typeof parsed.status === 'string' ? parsed.status : '';
  const subject = typeof parsed.subject === 'string' ? parsed.subject : '';

  if (status !== 'Valid') {
    return {
      trusted: false,
      status: status || 'Unknown',
      subject,
      reason: `code signature status is "${status || 'Unknown'}", not "Valid"`,
    };
  }

  const needle = expectedSubject.trim().toLowerCase();
  if (needle.length === 0) {
    return {
      trusted: false,
      status,
      subject,
      reason: 'no expected signer was configured, so a valid signature proves nothing about who signed it',
    };
  }

  if (!subject.toLowerCase().includes(needle)) {
    return {
      trusted: false,
      status,
      subject,
      reason: `signed by "${subject}", which does not match the expected publisher "${expectedSubject}"`,
    };
  }

  return { trusted: true, status, subject };
}

/** Single-quote a path for PowerShell, escaping embedded single quotes. */
export function quoteForPowerShell(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}
