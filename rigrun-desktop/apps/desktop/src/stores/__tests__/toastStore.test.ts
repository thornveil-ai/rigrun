// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { useToastStore } from '../toastStore';

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('toastStore — Zustand store for toast notifications', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useToastStore.getState().clearAll();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // --------------------------------------------------------------------------
  // Initial state
  // --------------------------------------------------------------------------

  describe('initial state', () => {
    it('should start with an empty toasts array', () => {
      const state = useToastStore.getState();
      expect(state.toasts).toEqual([]);
    });

    it('should have addToast, removeToast, and clearAll actions defined', () => {
      const state = useToastStore.getState();
      expect(typeof state.addToast).toBe('function');
      expect(typeof state.removeToast).toBe('function');
      expect(typeof state.clearAll).toBe('function');
    });
  });

  // --------------------------------------------------------------------------
  // addToast
  // --------------------------------------------------------------------------

  describe('addToast', () => {
    it('should add a toast with the correct type and message', () => {
      useToastStore.getState().addToast('success', 'Operation completed');

      const toasts = useToastStore.getState().toasts;
      expect(toasts).toHaveLength(1);
      expect(toasts[0].type).toBe('success');
      expect(toasts[0].message).toBe('Operation completed');
    });

    it('should return the generated toast ID', () => {
      const id = useToastStore.getState().addToast('info', 'Hello');

      expect(id).toBeTruthy();
      expect(typeof id).toBe('string');
      expect(id).toMatch(/^toast-/);
    });

    it('should add toasts of all four types: success, error, info, warning', () => {
      useToastStore.getState().addToast('success', 'Success msg');
      useToastStore.getState().addToast('error', 'Error msg');
      useToastStore.getState().addToast('info', 'Info msg');
      useToastStore.getState().addToast('warning', 'Warning msg');

      const toasts = useToastStore.getState().toasts;
      expect(toasts).toHaveLength(4);
      expect(toasts.map((t) => t.type)).toEqual(['success', 'error', 'info', 'warning']);
    });

    it('should set default duration of 5000ms', () => {
      useToastStore.getState().addToast('info', 'Default duration');

      const toasts = useToastStore.getState().toasts;
      expect(toasts[0].duration).toBe(5000);
    });

    it('should accept custom duration', () => {
      useToastStore.getState().addToast('warning', 'Custom', 10000);

      const toasts = useToastStore.getState().toasts;
      expect(toasts[0].duration).toBe(10000);
    });

    it('should generate unique IDs for multiple toasts', () => {
      const id1 = useToastStore.getState().addToast('info', 'First');
      const id2 = useToastStore.getState().addToast('info', 'Second');
      const id3 = useToastStore.getState().addToast('info', 'Third');

      expect(id1).not.toBe(id2);
      expect(id2).not.toBe(id3);
      expect(id1).not.toBe(id3);
    });

    it('should append new toasts to the end of the array', () => {
      useToastStore.getState().addToast('success', 'First');
      useToastStore.getState().addToast('error', 'Second');
      useToastStore.getState().addToast('info', 'Third');

      const messages = useToastStore.getState().toasts.map((t) => t.message);
      expect(messages).toEqual(['First', 'Second', 'Third']);
    });
  });

  // --------------------------------------------------------------------------
  // Auto-dismiss
  // --------------------------------------------------------------------------

  describe('auto-dismiss', () => {
    it('should auto-dismiss toast after the duration elapses', () => {
      useToastStore.getState().addToast('info', 'Will disappear', 3000);

      expect(useToastStore.getState().toasts).toHaveLength(1);

      vi.advanceTimersByTime(3000);

      expect(useToastStore.getState().toasts).toHaveLength(0);
    });

    it('should not auto-dismiss toast with duration 0 (persistent)', () => {
      useToastStore.getState().addToast('error', 'Stay forever', 0);

      vi.advanceTimersByTime(60000);

      expect(useToastStore.getState().toasts).toHaveLength(1);
    });

    it('should auto-dismiss at default 5000ms when no duration specified', () => {
      useToastStore.getState().addToast('success', 'Default');

      vi.advanceTimersByTime(4999);
      expect(useToastStore.getState().toasts).toHaveLength(1);

      vi.advanceTimersByTime(1);
      expect(useToastStore.getState().toasts).toHaveLength(0);
    });

    it('should dismiss only the expired toast when multiple exist', () => {
      useToastStore.getState().addToast('info', 'Short', 1000);
      useToastStore.getState().addToast('info', 'Long', 10000);

      vi.advanceTimersByTime(1000);

      const toasts = useToastStore.getState().toasts;
      expect(toasts).toHaveLength(1);
      expect(toasts[0].message).toBe('Long');
    });
  });

  // --------------------------------------------------------------------------
  // removeToast
  // --------------------------------------------------------------------------

  describe('removeToast', () => {
    it('should remove a specific toast by ID', () => {
      const id = useToastStore.getState().addToast('success', 'Remove me');

      useToastStore.getState().removeToast(id);

      expect(useToastStore.getState().toasts).toHaveLength(0);
    });

    it('should not affect other toasts when removing one', () => {
      useToastStore.getState().addToast('info', 'Keep me');
      const removeId = useToastStore.getState().addToast('error', 'Remove me');
      useToastStore.getState().addToast('success', 'Keep me too');

      useToastStore.getState().removeToast(removeId);

      const messages = useToastStore.getState().toasts.map((t) => t.message);
      expect(messages).toEqual(['Keep me', 'Keep me too']);
    });

    it('should handle removing non-existent toast ID gracefully', () => {
      useToastStore.getState().addToast('info', 'Stay');

      useToastStore.getState().removeToast('nonexistent-id');

      expect(useToastStore.getState().toasts).toHaveLength(1);
    });
  });

  // --------------------------------------------------------------------------
  // clearAll
  // --------------------------------------------------------------------------

  describe('clearAll', () => {
    it('should remove all toasts', () => {
      useToastStore.getState().addToast('success', 'First');
      useToastStore.getState().addToast('error', 'Second');
      useToastStore.getState().addToast('info', 'Third');

      expect(useToastStore.getState().toasts).toHaveLength(3);

      useToastStore.getState().clearAll();

      expect(useToastStore.getState().toasts).toEqual([]);
    });

    it('should handle clearAll on empty toasts array', () => {
      useToastStore.getState().clearAll();

      expect(useToastStore.getState().toasts).toEqual([]);
    });
  });
});
