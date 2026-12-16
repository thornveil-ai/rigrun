// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from 'vitest';
import {
  conversationPath,
  conversationIdFromPath,
  isHomePath,
  homePath,
  APP_BASE_PATH,
} from '../url-utils';

// NEXT_PUBLIC_DEMO_MODE is compile-time inlined; in the test environment it
// is unset, so APP_BASE_PATH is ''. The basePath-stripping branches are
// covered indirectly via the exported constant contract below.

describe('conversationPath', () => {
  it('produces the canonical trailing-slash form', () => {
    expect(conversationPath('conv_abc123')).toBe('/c/conv_abc123/');
  });

  it('percent-encodes ids so reserved characters cannot break the path', () => {
    expect(conversationPath('a/b c')).toBe('/c/a%2Fb%20c/');
  });
});

describe('conversationIdFromPath', () => {
  it('parses the canonical slashed form', () => {
    expect(conversationIdFromPath('/c/conv_abc123/')).toBe('conv_abc123');
  });

  it('parses the slash-less form (pre-308 URL)', () => {
    expect(conversationIdFromPath('/c/conv_abc123')).toBe('conv_abc123');
  });

  it('round-trips encoded ids', () => {
    const id = 'a/b c';
    expect(conversationIdFromPath(conversationPath(id))).toBe(id);
  });

  it('returns null for non-conversation paths', () => {
    expect(conversationIdFromPath('/')).toBeNull();
    expect(conversationIdFromPath('/artifacts/')).toBeNull();
    expect(conversationIdFromPath('/c/')).toBeNull();
    expect(conversationIdFromPath('/c/a/b/')).toBeNull();
    expect(conversationIdFromPath('/index.html')).toBeNull();
  });

  it('returns null instead of throwing on malformed percent-encoding', () => {
    expect(conversationIdFromPath('/c/%E0%A4%A/')).toBeNull();
  });
});

describe('isHomePath', () => {
  it('accepts root and empty', () => {
    expect(isHomePath('/')).toBe(true);
    expect(isHomePath('')).toBe(true);
  });

  it('accepts /index.html (packaged Electron initial history entry)', () => {
    // window.ts loads app://…/index.html directly, so the first history
    // entry has this pathname; back-to-home must recognize it or the last
    // back press silently no-ops in the installed app.
    expect(isHomePath('/index.html')).toBe(true);
  });

  it('rejects conversation and feature routes', () => {
    expect(isHomePath('/c/conv_x/')).toBe(false);
    expect(isHomePath('/artifacts/')).toBe(false);
  });
});

describe('homePath', () => {
  it('is root when no basePath is configured', () => {
    expect(homePath()).toBe(APP_BASE_PATH ? `${APP_BASE_PATH}/` : '/');
  });
});
