// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { useState, useCallback, useEffect, useRef, type FormEvent } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import type { MFAEnrollmentData } from '@rigrun/auth';

type EnrollmentStep = 'scan' | 'verify' | 'backup';

interface MFAEnrollmentProps {
  enrollmentData: MFAEnrollmentData;
  onVerify: (code: string) => Promise<boolean>;
  onComplete: () => void;
  onCancel?: () => void;
}

export function MFAEnrollment({
  enrollmentData,
  onVerify,
  onComplete,
  onCancel,
}: MFAEnrollmentProps) {
  const [step, setStep] = useState<EnrollmentStep>('scan');
  const [verifyCode, setVerifyCode] = useState('');
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [isVerifying, setIsVerifying] = useState(false);
  const [secretCopied, setSecretCopied] = useState(false);
  const [backupsCopied, setBackupsCopied] = useState(false);
  const secretTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const backupsTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  // Cleanup timers on unmount
  useEffect(() => {
    return () => {
      if (secretTimerRef.current) clearTimeout(secretTimerRef.current);
      if (backupsTimerRef.current) clearTimeout(backupsTimerRef.current);
    };
  }, []);

  // Hover states
  const [copySecretHover, setCopySecretHover] = useState(false);
  const [cancelBtnHover, setCancelBtnHover] = useState(false);
  const [nextBtnHover, setNextBtnHover] = useState(false);
  const [backBtnHover, setBackBtnHover] = useState(false);
  const [verifyBtnHover, setVerifyBtnHover] = useState(false);
  const [copyBackupsHover, setCopyBackupsHover] = useState(false);
  const [doneBtnHover, setDoneBtnHover] = useState(false);

  const handleCopySecret = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(enrollmentData.secret);
      setSecretCopied(true);
      if (secretTimerRef.current) clearTimeout(secretTimerRef.current);
      secretTimerRef.current = setTimeout(() => setSecretCopied(false), 2000);
    } catch {
      // Clipboard API may not be available
    }
  }, [enrollmentData.secret]);

  const handleCopyBackupCodes = useCallback(async () => {
    try {
      const text = enrollmentData.backup_codes.join('\n');
      await navigator.clipboard.writeText(text);
      setBackupsCopied(true);
      if (backupsTimerRef.current) clearTimeout(backupsTimerRef.current);
      backupsTimerRef.current = setTimeout(() => setBackupsCopied(false), 2000);
    } catch {
      // Clipboard API may not be available
    }
  }, [enrollmentData.backup_codes]);

  const handleVerifySubmit = useCallback(
    async (e: FormEvent) => {
      e.preventDefault();
      if (verifyCode.length !== 6 || isVerifying) return;

      setIsVerifying(true);
      setVerifyError(null);

      try {
        const success = await onVerify(verifyCode);
        if (success) {
          setStep('backup');
        } else {
          setVerifyError('Invalid code. Please try again.');
        }
      } catch {
        setVerifyError('Verification failed. Please try again.');
      } finally {
        setIsVerifying(false);
      }
    },
    [verifyCode, isVerifying, onVerify],
  );

  const stepNumber = step === 'scan' ? 1 : step === 'verify' ? 2 : 3;

  return (
    <div className="flex min-h-screen items-center justify-center px-4" style={{ backgroundColor: 'var(--c-bg-primary)' }}>
      <div
        className="w-full max-w-lg rounded-lg p-8 shadow-large"
        style={{ border: '1px solid var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}
      >
        <h1 className="mb-2 text-center text-2xl font-bold" style={{ color: 'var(--c-text-primary)' }}>
          Set Up Two-Factor Authentication
        </h1>

        {/* Step indicator */}
        <div className="mb-8 flex items-center justify-center gap-2">
          {(['scan', 'verify', 'backup'] as const).map((s, i) => (
            <div key={s} className="flex items-center gap-2">
              <div
                className="flex h-8 w-8 items-center justify-center rounded-full text-sm font-semibold"
                style={
                  i + 1 <= stepNumber
                    ? { backgroundColor: 'var(--c-accent)', color: 'var(--c-bg-primary)' }
                    : { backgroundColor: 'var(--c-bg-secondary)', color: 'var(--c-text-secondary)' }
                }
              >
                {i + 1}
              </div>
              {i < 2 && (
                <div
                  className="h-0.5 w-8"
                  style={{
                    backgroundColor: i + 1 < stepNumber ? 'var(--c-accent)' : 'var(--c-bg-secondary)',
                  }}
                />
              )}
            </div>
          ))}
        </div>

        {/* Step 1: Scan QR */}
        {step === 'scan' && (
          <div className="space-y-6">
            <p className="text-center text-sm" style={{ color: 'var(--c-text-secondary)' }}>
              Scan this QR code with your authenticator app (Google Authenticator,
              Authy, etc.)
            </p>

            <div
              className="mx-auto flex h-48 w-48 items-center justify-center rounded-lg p-2"
              style={{ border: '1px solid var(--c-border)', backgroundColor: '#ffffff' }}
            >
              <QRCodeSVG value={enrollmentData.uri} size={160} level="M" />
            </div>

            <div className="space-y-2">
              <p className="text-center text-xs" style={{ color: 'var(--c-text-secondary)' }}>
                Or enter this secret manually:
              </p>
              <div className="flex items-center gap-2">
                <code
                  className="flex-1 rounded-md px-3 py-2 text-center font-mono text-sm tracking-wider"
                  style={{
                    border: '1px solid var(--c-border)',
                    backgroundColor: 'var(--c-bg-secondary)',
                    color: 'var(--c-text-primary)',
                  }}
                >
                  {enrollmentData.secret}
                </code>
                <button
                  type="button"
                  onClick={handleCopySecret}
                  onMouseEnter={() => setCopySecretHover(true)}
                  onMouseLeave={() => setCopySecretHover(false)}
                  className="rounded-md px-3 py-2 text-sm transition-colors"
                  style={{
                    border: '1px solid var(--c-border)',
                    backgroundColor: copySecretHover ? 'var(--c-bg-hover)' : 'var(--c-bg-secondary)',
                    color: 'var(--c-text-primary)',
                  }}
                >
                  {secretCopied ? 'Copied' : 'Copy'}
                </button>
              </div>
            </div>

            <div className="flex gap-3">
              {onCancel && (
                <button
                  type="button"
                  onClick={onCancel}
                  onMouseEnter={() => setCancelBtnHover(true)}
                  onMouseLeave={() => setCancelBtnHover(false)}
                  className="flex-1 rounded-md px-4 py-2.5 text-sm font-medium transition-colors"
                  style={{
                    border: '1px solid var(--c-border)',
                    color: 'var(--c-text-primary)',
                    backgroundColor: cancelBtnHover ? 'var(--c-bg-secondary)' : undefined,
                  }}
                >
                  Cancel
                </button>
              )}
              <button
                type="button"
                onClick={() => setStep('verify')}
                onMouseEnter={() => setNextBtnHover(true)}
                onMouseLeave={() => setNextBtnHover(false)}
                className="flex-1 rounded-md px-4 py-2.5 text-sm font-semibold transition-colors"
                style={{
                  backgroundColor: nextBtnHover ? 'var(--c-accent-hover)' : 'var(--c-accent)',
                  color: 'var(--c-bg-primary)',
                }}
              >
                Next
              </button>
            </div>
          </div>
        )}

        {/* Step 2: Verify */}
        {step === 'verify' && (
          <div className="space-y-6">
            <p className="text-center text-sm" style={{ color: 'var(--c-text-secondary)' }}>
              Enter the 6-digit code from your authenticator app to verify setup
            </p>

            {verifyError && (
              <div
                className="rounded-md px-4 py-3 text-sm"
                style={{
                  border: '1px solid rgba(239, 68, 68, 0.3)',
                  backgroundColor: 'rgba(239, 68, 68, 0.1)',
                  color: 'var(--c-danger)',
                }}
              >
                {verifyError}
              </div>
            )}

            <form onSubmit={handleVerifySubmit} className="space-y-4">
              <label htmlFor="mfa-verify-code" className="sr-only">Verification Code</label>
              <input
                id="mfa-verify-code"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                pattern="[0-9]{6}"
                value={verifyCode}
                onChange={(e) =>
                  setVerifyCode(e.target.value.replace(/\D/g, '').slice(0, 6))
                }
                placeholder="000000"
                className="w-full rounded-md px-4 py-3 text-center text-2xl tracking-[0.5em] outline-none"
                style={{
                  border: '1px solid var(--c-border)',
                  backgroundColor: 'var(--c-bg-secondary)',
                  color: 'var(--c-text-primary)',
                }}
                autoFocus
                disabled={isVerifying}
                aria-label="6-digit verification code"
              />

              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={() => setStep('scan')}
                  onMouseEnter={() => setBackBtnHover(true)}
                  onMouseLeave={() => setBackBtnHover(false)}
                  className="flex-1 rounded-md px-4 py-2.5 text-sm font-medium transition-colors"
                  style={{
                    border: '1px solid var(--c-border)',
                    color: 'var(--c-text-primary)',
                    backgroundColor: backBtnHover ? 'var(--c-bg-secondary)' : undefined,
                  }}
                >
                  Back
                </button>
                <button
                  type="submit"
                  disabled={verifyCode.length !== 6 || isVerifying}
                  onMouseEnter={() => setVerifyBtnHover(true)}
                  onMouseLeave={() => setVerifyBtnHover(false)}
                  className="flex-1 rounded-md px-4 py-2.5 text-sm font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50"
                  style={{
                    backgroundColor: verifyBtnHover ? 'var(--c-accent-hover)' : 'var(--c-accent)',
                    color: 'var(--c-bg-primary)',
                  }}
                >
                  {isVerifying ? 'Verifying...' : 'Verify'}
                </button>
              </div>
            </form>
          </div>
        )}

        {/* Step 3: Backup Codes */}
        {step === 'backup' && (
          <div className="space-y-6">
            <p className="text-center text-sm" style={{ color: 'var(--c-text-secondary)' }}>
              Save these backup codes in a secure location. Each code can only be
              used once.
            </p>

            <div className="rounded-md p-4" style={{ border: '1px solid var(--c-border)', backgroundColor: 'var(--c-bg-secondary)' }}>
              <div className="grid grid-cols-2 gap-2">
                {enrollmentData.backup_codes.map((code, i) => (
                  <code
                    key={i}
                    className="rounded px-3 py-1.5 text-center font-mono text-sm"
                    style={{ backgroundColor: 'var(--c-bg-surface)', color: 'var(--c-text-primary)' }}
                  >
                    {code}
                  </code>
                ))}
              </div>
            </div>

            <button
              type="button"
              onClick={handleCopyBackupCodes}
              onMouseEnter={() => setCopyBackupsHover(true)}
              onMouseLeave={() => setCopyBackupsHover(false)}
              className="w-full rounded-md px-4 py-2.5 text-sm font-medium transition-colors"
              style={{
                border: '1px solid var(--c-border)',
                color: 'var(--c-text-primary)',
                backgroundColor: copyBackupsHover ? 'var(--c-bg-secondary)' : undefined,
              }}
            >
              {backupsCopied ? 'Copied All Codes' : 'Copy All Codes'}
            </button>

            <div className="rounded-md border border-security-consentAmber/30 bg-security-consentAmber/10 px-4 py-3 text-sm text-security-consentAmberDark">
              Warning: These codes will not be shown again. Store them securely.
            </div>

            <button
              type="button"
              onClick={onComplete}
              onMouseEnter={() => setDoneBtnHover(true)}
              onMouseLeave={() => setDoneBtnHover(false)}
              className="w-full rounded-md px-4 py-2.5 text-sm font-semibold transition-colors"
              style={{
                backgroundColor: doneBtnHover ? 'var(--c-accent-hover)' : 'var(--c-accent)',
                color: 'var(--c-bg-primary)',
              }}
            >
              Done
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
