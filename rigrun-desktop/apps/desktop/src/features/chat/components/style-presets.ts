// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Style Presets
//
// Response style presets for the style selector. When a preset is active,
// its `fragment` is prepended as a system-level instruction.
// "normal" is the default (no fragment).
// ---------------------------------------------------------------------------

export interface StylePreset {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  /** Instruction fragment prepended to the user prompt. Empty = no override. */
  readonly fragment: string;
}

export const STYLE_PRESETS: readonly StylePreset[] = [
  {
    id: 'normal',
    label: 'Normal',
    description: 'Balanced responses',
    fragment: '',
  },
  {
    id: 'learning',
    label: 'Learning',
    description: 'Explain concepts clearly with examples',
    fragment: 'Explain concepts clearly and thoroughly. Use examples and analogies to aid understanding. Break down complex topics into digestible parts.',
  },
  {
    id: 'concise',
    label: 'Concise',
    description: 'Brief, to-the-point answers',
    fragment: 'Be concise. Give short, direct answers without unnecessary elaboration.',
  },
  {
    id: 'explanatory',
    label: 'Explanatory',
    description: 'Detailed step-by-step explanations',
    fragment: 'Provide detailed, step-by-step explanations. Walk through your reasoning process. Be thorough and leave no assumptions unexplained.',
  },
  {
    id: 'formal',
    label: 'Formal',
    description: 'Professional tone',
    fragment: 'Use formal, professional language appropriate for official correspondence.',
  },
] as const;

export const DEFAULT_STYLE_ID = 'normal';

export function getStylePreset(id: string): StylePreset {
  return STYLE_PRESETS.find((p) => p.id === id) ?? STYLE_PRESETS[0];
}
