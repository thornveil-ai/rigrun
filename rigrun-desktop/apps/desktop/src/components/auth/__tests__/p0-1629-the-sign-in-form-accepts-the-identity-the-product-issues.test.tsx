// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-1629.
//
// The server provisions its own owner account on first run and calls it
// `local-owner` (`go-server/internal/server/localowner/localowner.go:43`,
// `const Username = "local-owner"`). That is the ONLY account a fresh install
// has. `POST /v1/auth/login` takes a `username`, never an email -- it checks
// only that the field is non-empty (`authapi/service.go:409`).
//
// The sign-in form declared that field `type="email"`. HTML5 constraint
// validation runs on submit, `local-owner` is not a valid email address, and
// the browser CANCELS the submit event -- so `onLogin` is never called, the
// auth state machine never leaves `unauthenticated`, and no request is made.
// The product's own identity was unusable in the product's own form.
//
// These tests drive the component, not the validator: they type the identity
// and press the button, and assert what reached `onLogin`.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

import { LoginForm } from '../LoginForm';

describe('the sign-in form accepts the identity the product issues', () => {
  const onLogin = vi.fn();
  const onMFASubmit = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  function renderForm() {
    return render(
      <LoginForm
        authState="unauthenticated"
        error={null}
        onLogin={onLogin}
        onMFASubmit={onMFASubmit}
      />,
    );
  }

  // The round trip: type what the product issued, press the button that exists,
  // and assert the handler received it.
  it('submits `local-owner` -- the account a fresh install actually has', async () => {
    renderForm();

    const identity = screen.getByLabelText(/username or email/i) as HTMLInputElement;
    const password = screen.getByLabelText(/^password$/i) as HTMLInputElement;

    fireEvent.change(identity, { target: { value: 'local-owner' } });
    fireEvent.change(password, { target: { value: 'a-47-character-machine-password' } });

    // The browser refuses to fire `submit` on a form holding an input that
    // fails constraint validation, so asserting validity here is asserting the
    // exact gate that blocked the real user.
    expect(identity.checkValidity()).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: /^sign in$/i }));

    await waitFor(() => {
      expect(onLogin).toHaveBeenCalledWith('local-owner', 'a-47-character-machine-password');
    });
  });

  // The other direction. Removing a type is only correct if it removes a
  // restriction and nothing else -- an operator signing in to a server they run
  // types an email, and that must still work.
  it('still submits an ordinary email address', async () => {
    renderForm();

    const identity = screen.getByLabelText(/username or email/i) as HTMLInputElement;
    const password = screen.getByLabelText(/^password$/i) as HTMLInputElement;

    fireEvent.change(identity, { target: { value: 'operator@example.mil' } });
    fireEvent.change(password, { target: { value: 'correct horse battery staple' } });

    expect(identity.checkValidity()).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: /^sign in$/i }));

    await waitFor(() => {
      expect(onLogin).toHaveBeenCalledWith('operator@example.mil', 'correct horse battery staple');
    });
  });

  // NO SILENT WIDENING. The submit button stays disabled on an empty field --
  // the guard that IS legitimate must survive the removal of the one that was
  // not.
  it('still refuses an empty identity', () => {
    renderForm();

    const password = screen.getByLabelText(/^password$/i) as HTMLInputElement;
    fireEvent.change(password, { target: { value: 'anything' } });

    const button = screen.getByRole('button', { name: /^sign in$/i }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);

    fireEvent.click(button);
    expect(onLogin).not.toHaveBeenCalled();
  });

  // The pin. `local-owner` is a cross-module constant: the Go server mints it
  // and this form has to be able to type it. If the server ever renames the
  // account, this fails here rather than in a stranger's first run.
  it('is pinned to the username the Go server actually provisions', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');

    const source = readFileSync(
      resolve(__dirname, '../../../../../../../go-server/internal/server/localowner/localowner.go'),
      'utf-8',
    );

    expect(source).toContain('const Username = "local-owner"');
  });
});
