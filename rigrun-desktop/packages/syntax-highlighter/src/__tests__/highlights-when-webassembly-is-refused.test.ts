// @vitest-environment node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { highlight, disposeHighlighter } from '../index';

describe('B8: syntax highlighting without WebAssembly compilation', () => {
  beforeEach(() => {
    disposeHighlighter();
  });

  afterEach(() => {
    disposeHighlighter();
    vi.restoreAllMocks();
  });

  it('highlights JavaScript when the page may not compile WebAssembly', async () => {
    const instantiateSpy = vi
      .spyOn(WebAssembly, 'instantiate')
      .mockRejectedValue(new WebAssembly.CompileError("'unsafe-eval' is not an allowed source of script"));
    const compileSpy = vi
      .spyOn(WebAssembly, 'compile')
      .mockRejectedValue(new WebAssembly.CompileError("'unsafe-eval' is not an allowed source of script"));

    const result = await highlight({
      code: 'const x = 1;',
      language: 'javascript',
    });

    expect(result.grammarLoaded).toBe(true);
    expect(result.html).toMatch(/<span style="color:/);
    expect(instantiateSpy).not.toHaveBeenCalled();
    expect(compileSpy).not.toHaveBeenCalled();
  });
});
