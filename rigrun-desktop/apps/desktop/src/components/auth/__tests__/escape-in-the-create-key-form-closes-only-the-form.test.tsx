// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React, { useRef } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup, fireEvent } from '@testing-library/react';

const apiFetch = vi.fn();
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetch(...args),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { APIKeyManager } from '../APIKeyManager';
import { useFocusTrap } from '@/hooks/use-focus-trap';
import { useModalEscape, __resetModalLayersForTest } from '@/hooks/use-modal-layer';

function SettingsHarness({ onParentClose }: { onParentClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const layer = useFocusTrap(ref, true);
  useModalEscape(true, onParentClose, layer);
  return (
    <div ref={ref} role="dialog" aria-label="Settings">
      <APIKeyManager embedded />
    </div>
  );
}

beforeEach(() => {
  __resetModalLayersForTest();
  apiFetch.mockReset();
  apiFetch.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  __resetModalLayersForTest();
});

describe('B51 — Escape in APIKeyManager dialogs closes only the inner dialog', () => {
  it('Escape closes the form and leaves the dialog behind it open', async () => {
    const onParentClose = vi.fn();
    render(<SettingsHarness onParentClose={onParentClose} />);

    await waitFor(() => expect(screen.getByText('Create New Key')).toBeTruthy());
    fireEvent.click(screen.getByText('Create New Key'));
    await waitFor(() => expect(screen.getByText('Create New API Key')).toBeTruthy());

    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: 'Escape',
      bubbles: true,
    });

    await waitFor(() => expect(screen.queryByText('Create New API Key')).toBeNull());
    expect(onParentClose).not.toHaveBeenCalled();
  });
});
