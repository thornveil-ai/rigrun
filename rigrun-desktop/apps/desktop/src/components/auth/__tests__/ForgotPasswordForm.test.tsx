// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const { mockApiFetch } = vi.hoisted(() => ({
  mockApiFetch: vi.fn(),
}));

// FINISH.md P0-218. Spread the real module, then override only the network.
//
// This mock used to hand-list the exports it wanted. When P3-318 joined
// `rolling_alias`, the code under test began calling `setRollingAliasHealth` --
// absent from all 71 hand-lists -- and vitest raised an UNHANDLED REJECTION
// instead of a failure, so a file could throw five times and still report PASS.
// importOriginal makes that drift impossible rather than merely detectable:
// every export that is not deliberately replaced below is the real one.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: mockApiFetch,
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    API_BASE: 'http://127.0.0.1:8787/api/v1',
    // P0-218: NOT in this file's original hand-list, and added deliberately.
    // Under `...actual` an export nobody names is the REAL one, and this is a
    // function that opens a socket. It throws rather than returning a benign
    // value so that an unstubbed call is a visible failure, not a quiet nothing.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

// ---------------------------------------------------------------------------
// Import after mocks
// ---------------------------------------------------------------------------

import { ForgotPasswordForm } from '../ForgotPasswordForm';

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ForgotPasswordForm', () => {
  const mockOnBack = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    mockApiFetch.mockReset();
  });

  // --------------------------------------------------------------------------
  // Rendering
  // --------------------------------------------------------------------------

  it('renders email input and submit button', () => {
    render(<ForgotPasswordForm onBack={mockOnBack} />);

    expect(screen.getByLabelText(/email address/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /send reset link/i })).toBeInTheDocument();
  });

  it('renders "Back to Sign In" link', () => {
    render(<ForgotPasswordForm onBack={mockOnBack} />);

    expect(screen.getByRole('button', { name: /back to sign in/i })).toBeInTheDocument();
  });

  it('submit button is disabled when email is empty', () => {
    render(<ForgotPasswordForm onBack={mockOnBack} />);

    const submitBtn = screen.getByRole('button', { name: /send reset link/i });
    expect(submitBtn).toBeDisabled();
  });

  // --------------------------------------------------------------------------
  // Submission
  // --------------------------------------------------------------------------

  it('calls apiFetch with correct payload on submit', async () => {
    mockApiFetch.mockResolvedValueOnce({ message: 'ok' });
    render(<ForgotPasswordForm onBack={mockOnBack} />);

    const emailInput = screen.getByLabelText(/email address/i);
    fireEvent.change(emailInput, { target: { value: 'user@example.mil' } });

    const submitBtn = screen.getByRole('button', { name: /send reset link/i });
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(mockApiFetch).toHaveBeenCalledWith('/auth/password/reset-request', {
        method: 'POST',
        body: JSON.stringify({ email: 'user@example.mil' }),
      });
    });
  });

  it('shows success message after successful submit', async () => {
    mockApiFetch.mockResolvedValueOnce({ message: 'ok' });
    render(<ForgotPasswordForm onBack={mockOnBack} />);

    const emailInput = screen.getByLabelText(/email address/i);
    fireEvent.change(emailInput, { target: { value: 'user@example.mil' } });

    const submitBtn = screen.getByRole('button', { name: /send reset link/i });
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(screen.getByText(/check your email/i)).toBeInTheDocument();
    });
  });

  it('shows success message even when API call fails (anti-enumeration)', async () => {
    mockApiFetch.mockRejectedValueOnce(new Error('Network error'));
    render(<ForgotPasswordForm onBack={mockOnBack} />);

    const emailInput = screen.getByLabelText(/email address/i);
    fireEvent.change(emailInput, { target: { value: 'bad@example.com' } });

    const submitBtn = screen.getByRole('button', { name: /send reset link/i });
    fireEvent.click(submitBtn);

    // Even on error, the form transitions to "submitted" state to prevent enumeration.
    await waitFor(() => {
      expect(screen.getByText(/check your email/i)).toBeInTheDocument();
    });
  });

  // --------------------------------------------------------------------------
  // Back button
  // --------------------------------------------------------------------------

  it('calls onBack when back link is clicked (form view)', () => {
    render(<ForgotPasswordForm onBack={mockOnBack} />);

    const backBtn = screen.getByRole('button', { name: /back to sign in/i });
    fireEvent.click(backBtn);

    expect(mockOnBack).toHaveBeenCalledTimes(1);
  });

  it('calls onBack when back button is clicked (success view)', async () => {
    mockApiFetch.mockResolvedValueOnce({ message: 'ok' });
    render(<ForgotPasswordForm onBack={mockOnBack} />);

    // Submit first to reach success view.
    const emailInput = screen.getByLabelText(/email address/i);
    fireEvent.change(emailInput, { target: { value: 'user@example.mil' } });
    fireEvent.click(screen.getByRole('button', { name: /send reset link/i }));

    await waitFor(() => {
      expect(screen.getByText(/check your email/i)).toBeInTheDocument();
    });

    // Now click the back button on the success view.
    fireEvent.click(screen.getByRole('button', { name: /back to sign in/i }));
    expect(mockOnBack).toHaveBeenCalledTimes(1);
  });

  // -------------------------------------------------------------------------
  // FINISH.md P0-254 -- the path this form sends is a path the server mounts.
  //
  // This test file used to pin the WRONG path. It asserted
  // '/auth/forgot-password', which the Go server has never registered, so it certified a
  // request that 404s in production -- and the component's catch block reports
  // success on any error, which is why nobody noticed.
  //
  // Pinning the string alone would only move the lie. This reads the Go source
  // and fails if EITHER side moves: the component's literal is asserted above,
  // and the registration is asserted here.
  // -------------------------------------------------------------------------
  it('sends a path authapi actually registers', () => {
    const go = readFileSync(
      resolve(__dirname, '../../../../../../../go-server/internal/server/authapi/service.go'),
      'utf8',
    );
    expect(go, 'COULD NOT CHECK: authapi/service.go did not read as expected.').toContain('mux.HandleFunc("POST /api/v1/auth/password/reset-request"');
  });
});
