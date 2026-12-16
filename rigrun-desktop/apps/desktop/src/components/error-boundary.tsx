// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { type ErrorInfo, type ReactNode } from 'react';
import { captureException } from '@/lib/sentry';

// ---------------------------------------------------------------------------
// ErrorBoundary
//
// Reusable React error boundary (class component — required by React).
// Catches rendering errors in its subtree and displays a fallback UI
// instead of crashing the entire app with a white screen.
//
// Props:
//   - fallback:  custom fallback UI (ReactNode or render function)
//   - onError:   callback for error logging / telemetry
//   - onReset:   callback when user clicks "Try again"
//   - children:  the component subtree to protect
// ---------------------------------------------------------------------------

interface ErrorBoundaryProps {
  children: ReactNode;
  /** Static fallback UI, or a render function receiving the error + reset fn. */
  fallback?: ReactNode | ((error: Error, reset: () => void) => ReactNode);
  /** Called when an error is caught — use for logging / telemetry. */
  onError?: (error: Error, errorInfo: ErrorInfo) => void;
  /** Called when the user clicks the built-in "Try again" button. */
  onReset?: () => void;
  /** When this key changes, the error boundary automatically resets. Useful for
   *  route changes or other context transitions. */
  resetKey?: string | number;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
}

export class ErrorBoundary extends React.Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    this.props.onError?.(error, errorInfo);

    // Report to Sentry (no-op when DSN is not configured)
    captureException(error);

    // Always log to console for developer visibility
    console.error('[ErrorBoundary] Caught rendering error:', error, errorInfo);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    // Auto-reset when resetKey changes (e.g., route navigation)
    if (
      this.state.hasError &&
      prevProps.resetKey !== this.props.resetKey
    ) {
      this.setState({ hasError: false, error: null });
    }
  }

  private handleReset = (): void => {
    this.setState({ hasError: false, error: null });
    this.props.onReset?.();
  };

  render(): ReactNode {
    if (!this.state.hasError || !this.state.error) {
      return this.props.children;
    }

    const { fallback } = this.props;
    const { error } = this.state;

    // Render-function fallback
    if (typeof fallback === 'function') {
      return fallback(error, this.handleReset);
    }

    // Static ReactNode fallback
    if (fallback !== undefined) {
      return fallback;
    }

    // Default fallback UI — uses RigRun design system CSS variables
    return (
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: '12px',
          padding: '24px',
          borderRadius: '12px',
          border: '1px solid var(--c-border)',
          backgroundColor: 'var(--c-bg-surface)',
          color: 'var(--c-text-primary)',
          textAlign: 'center',
          maxWidth: '480px',
          margin: '16px auto',
        }}
        role="alert"
      >
        {/* Warning icon */}
        <svg
          width="32"
          height="32"
          viewBox="0 0 24 24"
          fill="none"
          stroke="var(--c-accent)"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
          <line x1="12" y1="9" x2="12" y2="13" />
          <line x1="12" y1="17" x2="12.01" y2="17" />
        </svg>

        <div>
          <p
            style={{
              fontSize: '14px',
              fontWeight: 600,
              color: 'var(--c-text-primary)',
              margin: '0 0 4px 0',
            }}
          >
            Something went wrong
          </p>
          <p
            style={{
              fontSize: '12px',
              color: 'var(--c-text-secondary)',
              margin: 0,
            }}
          >
            {error.message || 'An unexpected error occurred.'}
          </p>
        </div>

        <button
          type="button"
          onClick={this.handleReset}
          style={{
            padding: '6px 16px',
            borderRadius: '8px',
            border: '1px solid var(--c-border)',
            backgroundColor: 'transparent',
            color: 'var(--c-accent)',
            fontSize: '13px',
            fontWeight: 500,
            cursor: 'pointer',
            transition: 'background-color 150ms ease',
          }}
          onMouseEnter={(e) =>
            (e.currentTarget.style.backgroundColor = 'var(--c-bg-hover, rgba(77,172,176,0.1))')
          }
          onMouseLeave={(e) =>
            (e.currentTarget.style.backgroundColor = 'transparent')
          }
        >
          Try again
        </button>
      </div>
    );
  }
}

// ---------------------------------------------------------------------------
// MessageErrorFallback
//
// Minimal inline fallback for per-message error boundaries. Styled to blend
// with the message list without being visually jarring.
// ---------------------------------------------------------------------------

export function MessageErrorFallback() {
  return (
    <div
      style={{
        padding: '8px 16px',
        fontSize: '13px',
        fontStyle: 'italic',
        color: 'var(--c-text-secondary)',
        opacity: 0.7,
      }}
      role="alert"
    >
      [Message failed to render]
    </div>
  );
}
