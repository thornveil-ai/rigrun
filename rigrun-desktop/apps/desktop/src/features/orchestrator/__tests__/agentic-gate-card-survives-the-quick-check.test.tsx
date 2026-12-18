// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import '@/lib/i18n';
import { useBuildRunStore } from '@/stores/buildRunStore';
import { AgenticGateCard } from '../AgenticGateCard';
import type { AgenticGate } from '../api';

describe('AgenticGateCard quick-check resilience (B32)', () => {
  beforeEach(() => {
    useBuildRunStore.setState({
      agenticGate: null,
      agenticGateChecking: false,
      agenticGateError: null,
    });
  });

  it('draws the card when the stored answer has no have list', () => {
    const quickGate = {
      required: 3,
      distinct: 0,
      ready: false,
      unknown: true,
      have: null as unknown as AgenticGate['have'],
      dependencies: [
        { name: 'models', state: 'unknown', detail: 'Models were not checked in this quick check.' },
        { name: 'architect', state: 'missing', detail: 'No architect configured.' },
      ],
      cloud: { key_configured: false, roles_enabled: false },
      probed_at: new Date().toISOString(),
    } satisfies AgenticGate;

    useBuildRunStore.setState({ agenticGate: quickGate });

    render(<AgenticGateCard />);

    expect(screen.getByText('Can agentic build run?')).toBeInTheDocument();
    expect(screen.queryByText('You have 0 that answered')).toBeNull();
  });
});
