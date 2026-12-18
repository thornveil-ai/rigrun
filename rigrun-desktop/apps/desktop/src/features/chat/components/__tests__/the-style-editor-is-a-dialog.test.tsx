// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

import { CustomStyleEditor } from '../custom-style-editor';
import { useCustomStylesStore } from '../../stores/customStylesStore';
import { __resetModalLayersForTest } from '@/hooks/use-modal-layer';

beforeEach(() => {
  __resetModalLayersForTest();
  useCustomStylesStore.setState({ showEditor: true, editingId: null, styles: [] });
});

afterEach(() => {
  cleanup();
  __resetModalLayersForTest();
});

describe('B52 — CustomStyleEditor is a modal dialog and explains empty custom styles', () => {
  it('the style editor is a dialog that Escape closes', () => {
    render(<CustomStyleEditor />);

    expect(screen.getByRole('dialog', { name: 'Create custom style' })).toBeTruthy();
    expect(screen.getByText(/No custom styles yet/)).toBeTruthy();
    expect(screen.getByText(/built-in styles cannot be changed/i)).toBeTruthy();

    fireEvent.keyDown(document.body, { key: 'Escape', bubbles: true });
    expect(useCustomStylesStore.getState().showEditor).toBe(false);
  });
});
