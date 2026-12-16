// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const { mockApiFetch, mockValidatePassword } = vi.hoisted(() => ({
  mockApiFetch: vi.fn(),
  mockValidatePassword: vi.fn(),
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

vi.mock('@rigrun/auth', () => ({
  validatePassword: mockValidatePassword,
}));

// ---------------------------------------------------------------------------
// Import after mocks
// ---------------------------------------------------------------------------

import { ResetPasswordForm } from '../ResetPasswordForm';

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ResetPasswordForm', () => {
  const mockOnComplete = vi.fn();
  const mockOnBack = vi.fn();
  const testToken = 'test-reset-token-abc123';

  beforeEach(() => {
    vi.clearAllMocks();
    mockApiFetch.mockReset();
    // Default: password passes validation.
    mockValidatePassword.mockReturnValue({ valid: true, errors: [] });
  });

  // --------------------------------------------------------------------------
  // Rendering
  // --------------------------------------------------------------------------

  it('renders password inputs and submit button', () => {
    render(
      <ResetPasswordForm token={testToken} onComplete={mockOnComplete} onBack={mockOnBack} />,
    );

    expect(screen.getByLabelText(/new password/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/confirm password/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /reset password/i })).toBeInTheDocument();
  });

  it('renders "Back to Sign In" link', () => {
    render(
      <ResetPasswordForm token={testToken} onComplete={mockOnComplete} onBack={mockOnBack} />,
    );

    expect(screen.getByRole('button', { name: /back to sign in/i })).toBeInTheDocument();
  });

  it('submit button is disabled when fields are empty', () => {
    render(
      <ResetPasswordForm token={testToken} onComplete={mockOnComplete} onBack={mockOnBack} />,
    );

    const submitBtn = screen.getByRole('button', { name: /reset password/i });
    expect(submitBtn).toBeDisabled();
  });

  // --------------------------------------------------------------------------
  // Validation errors — passwords do not match
  // --------------------------------------------------------------------------

  it('shows validation error when passwords do not match', async () => {
    render(
      <ResetPasswordForm token={testToken} onComplete={mockOnComplete} onBack={mockOnBack} />,
    );

    fireEvent.change(screen.getByLabelText(/new password/i), {
      target: { value: 'StrongPwd123!' },
    });
    fireEvent.change(screen.getByLabelText(/confirm password/i), {
      target: { value: 'DifferentPwd456!' },
    });

    fireEvent.click(screen.getByRole('button', { name: /reset password/i }));

    await waitFor(() => {
      expect(screen.getByText(/passwords do not match/i)).toBeInTheDocument();
    });

    // apiFetch should NOT have been called.
    expect(mockApiFetch).not.toHaveBeenCalled();
  });

  // --------------------------------------------------------------------------
  // Validation errors — password policy
  // --------------------------------------------------------------------------

  it('shows validation errors when password fails policy', async () => {
    mockValidatePassword.mockReturnValue({
      valid: false,
      errors: ['password must be at least 12 characters'],
    });

    render(
      <ResetPasswordForm token={testToken} onComplete={mockOnComplete} onBack={mockOnBack} />,
    );

    const pwd = 'short';
    fireEvent.change(screen.getByLabelText(/new password/i), { target: { value: pwd } });
    fireEvent.change(screen.getByLabelText(/confirm password/i), { target: { value: pwd } });

    fireEvent.click(screen.getByRole('button', { name: /reset password/i }));

    await waitFor(() => {
      expect(screen.getByText(/password must be at least 12 characters/i)).toBeInTheDocument();
    });

    expect(mockApiFetch).not.toHaveBeenCalled();
  });

  // --------------------------------------------------------------------------
  // Successful submission
  // --------------------------------------------------------------------------

  it('calls apiFetch with correct payload on valid submit', async () => {
    mockApiFetch.mockResolvedValueOnce({ message: 'ok' });

    render(
      <ResetPasswordForm token={testToken} onComplete={mockOnComplete} onBack={mockOnBack} />,
    );

    const pwd = 'StrongNewPwd123!';
    fireEvent.change(screen.getByLabelText(/new password/i), { target: { value: pwd } });
    fireEvent.change(screen.getByLabelText(/confirm password/i), { target: { value: pwd } });

    fireEvent.click(screen.getByRole('button', { name: /reset password/i }));

    await waitFor(() => {
      expect(mockApiFetch).toHaveBeenCalledWith('/auth/password/reset', {
        method: 'POST',
        body: JSON.stringify({ token: testToken, new_password: pwd }),
      });
    });
  });

  it('shows success state and Sign In button after successful reset', async () => {
    mockApiFetch.mockResolvedValueOnce({ message: 'ok' });

    render(
      <ResetPasswordForm token={testToken} onComplete={mockOnComplete} onBack={mockOnBack} />,
    );

    const pwd = 'StrongNewPwd123!';
    fireEvent.change(screen.getByLabelText(/new password/i), { target: { value: pwd } });
    fireEvent.change(screen.getByLabelText(/confirm password/i), { target: { value: pwd } });

    fireEvent.click(screen.getByRole('button', { name: /reset password/i }));

    await waitFor(() => {
      expect(screen.getByText(/password reset complete/i)).toBeInTheDocument();
    });

    expect(screen.getByRole('button', { name: /sign in/i })).toBeInTheDocument();
  });

  it('calls onComplete when Sign In button is clicked in success state', async () => {
    mockApiFetch.mockResolvedValueOnce({ message: 'ok' });

    render(
      <ResetPasswordForm token={testToken} onComplete={mockOnComplete} onBack={mockOnBack} />,
    );

    const pwd = 'StrongNewPwd123!';
    fireEvent.change(screen.getByLabelText(/new password/i), { target: { value: pwd } });
    fireEvent.change(screen.getByLabelText(/confirm password/i), { target: { value: pwd } });

    fireEvent.click(screen.getByRole('button', { name: /reset password/i }));

    await waitFor(() => {
      expect(screen.getByText(/password reset complete/i)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /sign in/i }));
    expect(mockOnComplete).toHaveBeenCalledTimes(1);
  });

  // --------------------------------------------------------------------------
  // API error
  // --------------------------------------------------------------------------

  it('shows error message when API call fails', async () => {
    mockApiFetch.mockRejectedValueOnce(new Error('Token expired'));

    render(
      <ResetPasswordForm token={testToken} onComplete={mockOnComplete} onBack={mockOnBack} />,
    );

    const pwd = 'StrongNewPwd123!';
    fireEvent.change(screen.getByLabelText(/new password/i), { target: { value: pwd } });
    fireEvent.change(screen.getByLabelText(/confirm password/i), { target: { value: pwd } });

    fireEvent.click(screen.getByRole('button', { name: /reset password/i }));

    await waitFor(() => {
      expect(screen.getByText(/token expired/i)).toBeInTheDocument();
    });
  });

  // --------------------------------------------------------------------------
  // Back button
  // --------------------------------------------------------------------------

  it('calls onBack when back link is clicked', () => {
    render(
      <ResetPasswordForm token={testToken} onComplete={mockOnComplete} onBack={mockOnBack} />,
    );

    fireEvent.click(screen.getByRole('button', { name: /back to sign in/i }));
    expect(mockOnBack).toHaveBeenCalledTimes(1);
  });

  // -------------------------------------------------------------------------
  // FINISH.md P0-254 -- the path this form sends is a path the server mounts.
  //
  // This test file used to pin the WRONG path. It asserted
  // '/auth/reset-password', which the Go server has never registered, so it certified a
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
    expect(go, 'COULD NOT CHECK: authapi/service.go did not read as expected.').toContain('mux.HandleFunc("POST /api/v1/auth/password/reset"');
  });
});
