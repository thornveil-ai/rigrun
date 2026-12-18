// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { useState, useCallback, type FormEvent } from 'react';
import type { AuthState } from '@rigrun/auth';

interface LoginFormProps {
  authState: AuthState;
  error: string | null;
  onLogin: (email: string, password: string) => void;
  onMFASubmit: (code: string) => void;
  onForgotPassword?: () => void;
}

export function LoginForm({
  authState,
  error,
  onLogin,
  onMFASubmit,
  onForgotPassword,
}: LoginFormProps) {
  // T-33: Dev credentials removed — NEXT_PUBLIC_ vars are compiled into client bundle.
  // In development, manually enter credentials or use a .env.local file with non-NEXT_PUBLIC_ vars.
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [mfaCode, setMfaCode] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  // AUTH-H04: Client-side password validation errors
  const [validationErrors, setValidationErrors] = useState<string[]>([]);

  const isLoading = authState === 'authenticating';
  const isMfaRequired = authState === 'mfa_required';

  const handleLoginSubmit = useCallback(
    (e: FormEvent) => {
      e.preventDefault();
      if (!email.trim() || !password.trim() || isLoading) return;

      // BUG FIX: Do NOT validate password complexity on login.
      // Legacy users may have passwords that don't meet current rules.
      // Complexity validation belongs on registration/change-password forms only.
      setValidationErrors([]);
      onLogin(email.trim(), password);
      // Clear password from local state after passing to handler
      setPassword('');
    },
    [email, password, isLoading, onLogin],
  );

  const handleMFASubmit = useCallback(
    (e: FormEvent) => {
      e.preventDefault();
      if (!mfaCode.trim() || isLoading) return;
      onMFASubmit(mfaCode.trim());
    },
    [mfaCode, isLoading, onMFASubmit],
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

  // Shared error box component
  const errorBox = (message: string) => (
    <div
      className="mb-4 rounded-md px-4 py-3 text-sm"
      style={{
        border: '1px solid color-mix(in srgb, hsl(var(--destructive)) 30%, transparent)',
        backgroundColor: 'color-mix(in srgb, hsl(var(--destructive)) 8%, transparent)',
        color: 'hsl(var(--destructive))',
      }}
    >
      {message}
    </div>
  );

  if (isMfaRequired) {
    return (
      <div className="flex min-h-screen items-center justify-center px-4" style={{ backgroundColor: 'var(--c-bg-primary)' }}>
        <div
          key="mfa"
          className="fade-in w-full max-w-md rounded-lg p-8 shadow-large"
          style={{ border: '1px solid var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}
        >
          {brandingHeader}

          <h1 className="mb-2 text-center text-xl font-bold" style={{ color: 'var(--c-text-primary)' }}>
            Two-Factor Authentication
          </h1>
          <p className="mb-6 text-center text-sm" style={{ color: 'var(--c-text-secondary)' }}>
            Enter the 6-digit code from your authenticator app
          </p>

          {error && errorBox(error)}

          <form onSubmit={handleMFASubmit} className="space-y-4">
            <div>
              <label
                htmlFor="mfa-code"
                className="mb-1 block text-sm font-medium"
                style={{ color: 'var(--c-text-primary)' }}
              >
                Verification Code
              </label>
              <input
                id="mfa-code"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                pattern="[0-9]{6}"
                value={mfaCode}
                onChange={(e) =>
                  setMfaCode(e.target.value.replace(/\D/g, '').slice(0, 6))
                }
                placeholder="000000"
                className="input-glow w-full rounded-md px-4 py-3 text-center text-2xl tracking-[0.5em] outline-none"
                style={{
                  border: '1px solid var(--c-border)',
                  backgroundColor: 'var(--c-bg-secondary)',
                  color: 'var(--c-text-primary)',
                }}
                autoFocus
                disabled={isLoading}
              />
            </div>

            <button
              type="submit"
              disabled={mfaCode.length !== 6 || isLoading}
              className="onboard-btn w-full rounded-lg px-4 py-3 text-sm font-semibold outline-none disabled:cursor-not-allowed disabled:opacity-50"
              style={{
                backgroundColor: 'var(--c-accent)',
                color: 'var(--c-bg-primary)',
              }}
            >
              {isLoading ? 'Verifying...' : 'Verify'}
            </button>
          </form>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen items-center justify-center px-4" style={{ backgroundColor: 'var(--c-bg-primary)' }}>
      <div
        key="login"
        className="fade-in w-full max-w-md rounded-lg p-8 shadow-large"
        style={{ border: '1px solid var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}
      >
        {brandingHeader}

        <h1 className="mb-2 text-center text-xl font-bold" style={{ color: 'var(--c-text-primary)' }}>
          Sign In
        </h1>
        <p className="mb-6 text-center text-sm" style={{ color: 'var(--c-text-secondary)' }}>
          Local-First AI Assistant
        </p>

        {error && errorBox(error)}

        {/* AUTH-H04: Show client-side password validation errors */}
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

        <form onSubmit={handleLoginSubmit} className="space-y-4">
          <div>
            <label
              htmlFor="email"
              className="mb-1 block text-sm font-medium"
              style={{ color: 'var(--c-text-primary)' }}
            >
              Username or Email Address
            </label>
            {/*
              FINISH.md P0-1629. This was `type="email"`, and that made the
              account the product issues itself impossible to type here.

              A fresh install has exactly ONE account: `local-owner`, minted by
              `go-server/internal/server/localowner/localowner.go:43`. The login
              endpoint takes a `username` and only checks it is non-empty
              (`authapi/service.go:409`) -- it has never wanted an email. But
              HTML5 constraint validation runs on submit, `local-owner` is not a
              valid email address, so the browser CANCELLED the submit event:
              the button was enabled, the click did nothing, no request was
              made, and no error appeared. Measured at HEAD -- checkValidity()
              false, form invalid, `onLogin` called zero times.

              That is the recovery path for every state [[P0-161]], [[P0-171]]
              and [[P0-175]] leave a user in, so a stranger who signs out has
              nothing they can type to get back in.

              `type="text"` because the field accepts both forms. The browser
              guard that was legitimate -- refusing an EMPTY identity -- lives on
              the submit button's `disabled` and is unaffected.
            */}
            <input
              id="email"
              type="text"
              autoComplete="username"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="local-owner or user@example.mil"
              className="input-glow w-full rounded-md px-4 py-2.5 outline-none"
              style={{
                border: '1px solid var(--c-border)',
                backgroundColor: 'var(--c-bg-secondary)',
                color: 'var(--c-text-primary)',
              }}
              autoFocus
              disabled={isLoading}
            />
          </div>

          <div>
            <label
              htmlFor="password"
              className="mb-1 block text-sm font-medium"
              style={{ color: 'var(--c-text-primary)' }}
            >
              Password
            </label>
            <div className="input-glow relative rounded-md" style={{ border: '1px solid var(--c-border)' }}>
              <input
                id="password"
                type={showPassword ? 'text' : 'password'}
                autoComplete="current-password"
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  // Clear validation errors as user types
                  if (validationErrors.length > 0) {
                    setValidationErrors([]);
                  }
                }}
                placeholder="Enter your password"
                className="w-full rounded-md px-4 py-2.5 pr-12 outline-none"
                style={{
                  border: 'none',
                  backgroundColor: 'var(--c-bg-secondary)',
                  color: 'var(--c-text-primary)',
                }}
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
                  /* Eye-off icon */
                  <svg viewBox="0 0 20 20" fill="currentColor" className="h-4 w-4">
                    <path d="M3.28 2.22a.75.75 0 00-1.06 1.06l14.5 14.5a.75.75 0 101.06-1.06l-1.745-1.745a10.029 10.029 0 003.3-4.38 1.651 1.651 0 000-1.185A10.004 10.004 0 009.999 3a9.956 9.956 0 00-4.744 1.194L3.28 2.22zM7.752 6.69l1.092 1.092a2.5 2.5 0 013.374 3.373l1.092 1.092a4 4 0 00-5.558-5.558z" />
                    <path d="M10.748 13.93l2.523 2.523A9.987 9.987 0 0110 17a10.004 10.004 0 01-9.335-6.41 1.651 1.651 0 010-1.186A10.007 10.007 0 014.052 5.11L5.22 6.28a8.004 8.004 0 00-3.16 3.246.164.164 0 000 .093 8.004 8.004 0 0015.878.001.164.164 0 000-.094 8.01 8.01 0 00-1.685-2.596l-1.063-1.063A4 4 0 0110.748 13.93z" />
                  </svg>
                ) : (
                  /* Eye icon */
                  <svg viewBox="0 0 20 20" fill="currentColor" className="h-4 w-4">
                    <path d="M10 12.5a2.5 2.5 0 100-5 2.5 2.5 0 000 5z" />
                    <path fillRule="evenodd" d="M.664 10.59a1.651 1.651 0 010-1.186A10.004 10.004 0 0110 3c4.257 0 7.893 2.66 9.336 6.41.147.381.146.804 0 1.186A10.004 10.004 0 0110 17c-4.257 0-7.893-2.66-9.336-6.41zM14 10a4 4 0 11-8 0 4 4 0 018 0z" clipRule="evenodd" />
                  </svg>
                )}
              </button>
            </div>
          </div>

          <button
            type="submit"
            disabled={!email.trim() || !password.trim() || isLoading}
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
                Signing in...
              </span>
            ) : (
              'Sign In'
            )}
          </button>
        </form>

        {onForgotPassword && (
          <div className="mt-4 text-center">
            <button
              type="button"
              onClick={onForgotPassword}
              className="text-sm transition-opacity duration-150 hover:opacity-80 hover:underline"
              style={{ color: 'var(--c-accent)' }}
            >
              Forgot Password?
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
