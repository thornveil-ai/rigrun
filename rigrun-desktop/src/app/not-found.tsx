// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import Link from 'next/link';

/**
 * Custom 404 page. FIX PW-4: Provides navigation back to the app instead of
 * the generic Next.js 404 that strands the user.
 */
export default function NotFound() {
  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        minHeight: '100vh',
        backgroundColor: 'var(--c-bg-primary)',
        color: 'var(--c-text-primary)',
        fontFamily: 'var(--font-sans, system-ui, sans-serif)',
        padding: '1rem',
      }}
    >
      <h1
        style={{
          fontSize: '6rem',
          fontWeight: 700,
          lineHeight: 1,
          marginBottom: '0.5rem',
          color: 'var(--c-text-secondary)',
        }}
      >
        404
      </h1>
      <p
        style={{
          fontSize: '1.25rem',
          marginBottom: '2rem',
          color: 'var(--c-text-secondary)',
        }}
      >
        This page could not be found.
      </p>
      <Link
        href="/"
        style={{
          padding: '0.625rem 1.5rem',
          borderRadius: '0.5rem',
          backgroundColor: 'var(--c-accent)',
          color: 'var(--c-bg-primary)',
          fontWeight: 600,
          fontSize: '0.875rem',
          textDecoration: 'none',
          transition: 'opacity 150ms',
        }}
      >
        Return to RigRun
      </Link>
    </div>
  );
}
