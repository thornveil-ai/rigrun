// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { useState, useCallback, type FormEvent } from 'react';
import { validatePassword } from '@rigrun/auth';
import { apiFetch } from '@/lib/api';

interface ResetPasswordFormProps {
  token: string;
  onComplete: () => void;
  onBack: () => void;
}

export function ResetPasswordForm({ token, onComplete, onBack }: ResetPasswordFormProps) {
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [validationErrors, setValidationErrors] = useState<string[]>([]);
  const [success, setSuccess] = useState(false);

  const handleSubmit = useCallback(
    async (e: FormEvent) => {
      e.preventDefault();
      if (isLoading) return;

      // Client-side validation
      if (password !== confirmPassword) {
        setValidationErrors(['Passwords do not match']);
        return;
      }

      const result = validatePassword(password);
      if (!result.valid) {
        setValidationErrors(result.errors);
        return;
      }

      setError(null);
      setValidationErrors([]);
      setIsLoading(true);

      try {
        // FINISH.md P0-254. Was '/auth/reset-password'; the server registers
        // POST /api/v1/auth/password/reset (authapi/service.go:147). Same
        // {token, new_password} payload -- only the path was wrong, so every
        // reset link ended in "The link may have expired."
        await apiFetch('/auth/password/reset', {
          method: 'POST',
          body: JSON.stringify({ token, new_password: password }),
        });
        // Clear password from state immediately
        setPassword('');
        setConfirmPassword('');
        setSuccess(true);
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : 'Failed to reset password. The link may have expired.',
        );
      } finally {
        setIsLoading(false);
      }
    },
    [password, confirmPassword, token, isLoading],
  );

  // Shared branding header
  const brandingHeader = (
    <div className="mb-6 flex flex-col items-center">
      <div
        className="mb-3 flex h-14 w-14 items-center justify-center rounded-2xl"
        style={{ backgroundColor: 'color-mix(in srgb, var(--c-accent) 10%, transparent)' }}
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          className="h-8 w-8"
          style={{ color: 'var(--c-accent)' }}
          stroke="currentColor"
          strokeWidth={1.5}
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M12 2L2 7l10 5 10-5-10-5Z" />
          <path d="M2 17l10 5 10-5" />
          <path d="M2 12l10 5 10-5" />
        </svg>
      </div>
      <span className="text-lg font-bold" style={{ color: 'var(--c-text-primary)' }}>RigRun</span>
    </div>
  );

  if (success) {
    return (
      <div className="flex min-h-screen items-center justify-center px-4" style={{ backgroundColor: 'var(--c-bg-primary)' }}>
        <div
          className="fade-in w-full max-w-md rounded-lg p-8 shadow-large"
          style={{ border: '1px solid var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}
        >
          {brandingHeader}

          <div className="mb-4 flex justify-center">
            <div
              className="flex h-12 w-12 items-center justify-center rounded-full"
              style={{ backgroundColor: 'color-mix(in srgb, #22c55e 10%, transparent)' }}
            >
              <svg viewBox="0 0 24 24" fill="none" className="h-6 w-6" style={{ color: '#22c55e' }} stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
              </svg>
            </div>
          </div>

          <h1 className="mb-2 text-center text-xl font-bold" style={{ color: 'var(--c-text-primary)' }}>
            Password Reset Complete
          </h1>
          <p className="mb-6 text-center text-sm" style={{ color: 'var(--c-text-secondary)' }}>
            Your password has been updated. You can now sign in with your new password.
          </p>

          <button
            type="button"
            onClick={onComplete}
            className="onboard-btn w-full rounded-lg px-4 py-2.5 text-sm font-semibold outline-none"
            style={{
              backgroundColor: 'var(--c-accent)',
              color: 'var(--c-bg-primary)',
            }}
          >
            Sign In
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen items-center justify-center px-4" style={{ backgroundColor: 'var(--c-bg-primary)' }}>
      <div
        className="fade-in w-full max-w-md rounded-lg p-8 shadow-large"
        style={{ border: '1px solid var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}
      >
        {brandingHeader}

        <h1 className="mb-2 text-center text-xl font-bold" style={{ color: 'var(--c-text-primary)' }}>
          Set New Password
        </h1>
        <p className="mb-6 text-center text-sm" style={{ color: 'var(--c-text-secondary)' }}>
          Choose a strong password for your account
        </p>

        {error && (
          <div
            className="mb-4 rounded-md px-4 py-3 text-sm"
            style={{
              border: '1px solid color-mix(in srgb, hsl(var(--destructive)) 30%, transparent)',
              backgroundColor: 'color-mix(in srgb, hsl(var(--destructive)) 8%, transparent)',
              color: 'hsl(var(--destructive))',
            }}
          >
            {error}
          </div>
        )}

        {validationErrors.length > 0 && (
          <div
            className="mb-4 rounded-md px-4 py-3 text-sm"
            style={{
              border: '1px solid color-mix(in srgb, hsl(var(--destructive)) 30%, transparent)',
              backgroundColor: 'color-mix(in srgb, hsl(var(--destructive)) 8%, transparent)',
              color: 'hsl(var(--destructive))',
            }}
          >
            <p className="mb-1 font-medium">Password does not meet requirements:</p>
            <ul className="list-inside list-disc space-y-0.5">
              {validationErrors.map((err, i) => (
                <li key={i}>{err}</li>
              ))}
            </ul>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label
              htmlFor="new-password"
              className="mb-1 block text-sm font-medium"
              style={{ color: 'var(--c-text-primary)' }}
            >
              New Password
            </label>
            <div className="input-glow relative rounded-md" style={{ border: '1px solid var(--c-border)' }}>
              <input
                id="new-password"
                type={showPassword ? 'text' : 'password'}
                autoComplete="new-password"
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  if (validationErrors.length > 0) setValidationErrors([]);
                }}
                placeholder="Enter new password"
                className="w-full rounded-md px-4 py-2.5 pr-12 outline-none"
                style={{
                  border: 'none',
                  backgroundColor: 'var(--c-bg-secondary)',
                  color: 'var(--c-text-primary)',
                }}
                autoFocus
                disabled={isLoading}
              />
              <button
                type="button"
                onClick={() => setShowPassword(!showPassword)}
                className="absolute right-3 top-1/2 -translate-y-1/2 transition-opacity duration-150 hover:opacity-80"
                style={{ color: 'var(--c-text-secondary)' }}
                tabIndex={0}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
              >
                {showPassword ? (
                  <svg viewBox="0 0 20 20" fill="currentColor" className="h-4 w-4">
                    <path d="M3.28 2.22a.75.75 0 00-1.06 1.06l14.5 14.5a.75.75 0 101.06-1.06l-1.745-1.745a10.029 10.029 0 003.3-4.38 1.651 1.651 0 000-1.185A10.004 10.004 0 009.999 3a9.956 9.956 0 00-4.744 1.194L3.28 2.22zM7.752 6.69l1.092 1.092a2.5 2.5 0 013.374 3.373l1.092 1.092a4 4 0 00-5.558-5.558z" />
                    <path d="M10.748 13.93l2.523 2.523A9.987 9.987 0 0110 17a10.004 10.004 0 01-9.335-6.41 1.651 1.651 0 010-1.186A10.007 10.007 0 014.052 5.11L5.22 6.28a8.004 8.004 0 00-3.16 3.246.164.164 0 000 .093 8.004 8.004 0 0015.878.001.164.164 0 000-.094 8.01 8.01 0 00-1.685-2.596l-1.063-1.063A4 4 0 0110.748 13.93z" />
                  </svg>
                ) : (
                  <svg viewBox="0 0 20 20" fill="currentColor" className="h-4 w-4">
                    <path d="M10 12.5a2.5 2.5 0 100-5 2.5 2.5 0 000 5z" />
                    <path fillRule="evenodd" d="M.664 10.59a1.651 1.651 0 010-1.186A10.004 10.004 0 0110 3c4.257 0 7.893 2.66 9.336 6.41.147.381.146.804 0 1.186A10.004 10.004 0 0110 17c-4.257 0-7.893-2.66-9.336-6.41zM14 10a4 4 0 11-8 0 4 4 0 018 0z" clipRule="evenodd" />
                  </svg>
                )}
              </button>
            </div>
          </div>

          <div>
            <label
              htmlFor="confirm-password"
              className="mb-1 block text-sm font-medium"
              style={{ color: 'var(--c-text-primary)' }}
            >
              Confirm Password
            </label>
            <input
              id="confirm-password"
              type={showPassword ? 'text' : 'password'}
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(e) => {
                setConfirmPassword(e.target.value);
                if (validationErrors.length > 0) setValidationErrors([]);
              }}
              placeholder="Confirm new password"
              className="input-glow w-full rounded-md px-4 py-2.5 outline-none"
              style={{
                border: '1px solid var(--c-border)',
                backgroundColor: 'var(--c-bg-secondary)',
                color: 'var(--c-text-primary)',
              }}
              disabled={isLoading}
            />
          </div>

          <div className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
            Must be 12-128 characters with at least 3 of: uppercase, lowercase, digit, special character.
          </div>

          <button
            type="submit"
            disabled={!password.trim() || !confirmPassword.trim() || isLoading}
            className="onboard-btn w-full rounded-lg px-4 py-2.5 text-sm font-semibold outline-none disabled:cursor-not-allowed disabled:opacity-50"
            style={{
              backgroundColor: 'var(--c-accent)',
              color: 'var(--c-bg-primary)',
            }}
          >
            {isLoading ? (
              <span className="flex items-center justify-center gap-2">
                <span
                  className="h-4 w-4 animate-spin rounded-full border-2 border-t-transparent"
                  style={{ borderColor: 'var(--c-bg-primary)', borderTopColor: 'transparent' }}
                />
                Resetting...
              </span>
            ) : (
              'Reset Password'
            )}
          </button>
        </form>

        <div className="mt-4 text-center">
          <button
            type="button"
            onClick={onBack}
            className="text-sm transition-opacity duration-150 hover:opacity-80 hover:underline"
            style={{ color: 'var(--c-accent)' }}
          >
            Back to Sign In
          </button>
        </div>
      </div>
    </div>
  );
}
