// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { useState, useCallback, type FormEvent } from 'react';
import { apiFetch } from '@/lib/api';

interface ForgotPasswordFormProps {
  onBack: () => void;
}

export function ForgotPasswordForm({ onBack }: ForgotPasswordFormProps) {
  const [email, setEmail] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);

  const handleSubmit = useCallback(
    async (e: FormEvent) => {
      e.preventDefault();
      if (!email.trim() || isLoading) return;

      setError(null);
      setIsLoading(true);

      try {
        // FINISH.md P0-254. This was '/auth/forgot-password'; the server has
        // never registered that path. It registers
        // POST /api/v1/auth/password/reset-request (authapi/service.go:146),
        // and the payload shape is identical -- only the spelling was wrong.
        // The catch below reports success on ANY error, so a 404 told every
        // user to go and check their email.
        await apiFetch('/auth/password/reset-request', {
          method: 'POST',
          body: JSON.stringify({ email: email.trim() }),
        });
        setSubmitted(true);
      } catch (err) {
        // Always show success to prevent email enumeration (SEC best practice).
        // The backend should also return 200 regardless, but we handle client-side too.
        setSubmitted(true);
      } finally {
        setIsLoading(false);
      }
    },
    [email, isLoading],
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

  if (submitted) {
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
              style={{ backgroundColor: 'color-mix(in srgb, var(--c-accent) 10%, transparent)' }}
            >
              <svg viewBox="0 0 24 24" fill="none" className="h-6 w-6" style={{ color: 'var(--c-accent)' }} stroke="currentColor" strokeWidth={1.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M21.75 6.75v10.5a2.25 2.25 0 01-2.25 2.25h-15a2.25 2.25 0 01-2.25-2.25V6.75m19.5 0A2.25 2.25 0 0019.5 4.5h-15a2.25 2.25 0 00-2.25 2.25m19.5 0v.243a2.25 2.25 0 01-1.07 1.916l-7.5 4.615a2.25 2.25 0 01-2.36 0L3.32 8.91a2.25 2.25 0 01-1.07-1.916V6.75" />
              </svg>
            </div>
          </div>

          <h1 className="mb-2 text-center text-xl font-bold" style={{ color: 'var(--c-text-primary)' }}>
            Check Your Email
          </h1>
          <p className="mb-6 text-center text-sm" style={{ color: 'var(--c-text-secondary)' }}>
            If an account exists for <strong style={{ color: 'var(--c-text-primary)' }}>{email}</strong>,
            you will receive a password reset link. Check your server logs if running locally.
          </p>

          <button
            type="button"
            onClick={onBack}
            className="onboard-btn w-full rounded-lg px-4 py-2.5 text-sm font-semibold outline-none"
            style={{
              backgroundColor: 'var(--c-accent)',
              color: 'var(--c-bg-primary)',
            }}
          >
            Back to Sign In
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
          Reset Password
        </h1>
        <p className="mb-6 text-center text-sm" style={{ color: 'var(--c-text-secondary)' }}>
          Enter your email address and we&apos;ll send you a reset link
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

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label
              htmlFor="reset-email"
              className="mb-1 block text-sm font-medium"
              style={{ color: 'var(--c-text-primary)' }}
            >
              Email Address
            </label>
            <input
              id="reset-email"
              type="email"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="user@example.mil"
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

          <button
            type="submit"
            disabled={!email.trim() || isLoading}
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
                Sending...
              </span>
            ) : (
              'Send Reset Link'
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
