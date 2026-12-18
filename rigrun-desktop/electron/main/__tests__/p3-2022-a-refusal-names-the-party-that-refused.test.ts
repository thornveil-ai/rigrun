// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P3-2022 -- "the unreachable copy names the wrong party".
//
// With the session proxy pointed at a dead port, `setup:install-plan` correctly
// returns `unreachable`, and the underlying failure is
// `net::ERR_PROXY_CONNECTION_FAILED`. ollama.com answered nothing because
// nothing ASKED it: the PROXY refused. The transport had that string and threw
// it away, so the user was told to check a connection that was working, with no
// hint that an administrator's proxy is the thing that is down.
//
// This is the P0-1631 shape one layer along -- a message describing the
// dependency it probed rather than the thing that failed.
//
// WHAT THIS FILE CAN AND CANNOT CHECK, said rather than implied. It drives the
// CLASSIFIER against the exact strings Chromium emits. It cannot prove Chromium
// emits them, because that needs a real proxy on the bench; the strings below
// are Chromium's documented net error names, and if one is ever renamed the
// classifier silently returns 'network' and the user gets the old sentence
// back. That is a degradation to the previous behaviour rather than a new
// wrong answer, which is why it is the acceptable failure mode here.

import { describe, it, expect } from 'vitest';
import { classifyUnreachable } from '../ipc/setup';

describe('P3-2022: a refusal names the party that refused', () => {
  it('calls it a proxy when the proxy is what did not answer', () => {
    // The exact shape Electron's net module raises. The `net::` prefix and the
    // surrounding prose are both real: the message is not just the code.
    expect(
      classifyUnreachable('net::ERR_PROXY_CONNECTION_FAILED'),
      'the measured failure from the row, classified as a connection problem',
    ).toBe('proxy');
  });

  it('covers the whole proxy family, not just the one that was measured', () => {
    for (const code of [
      'net::ERR_TUNNEL_CONNECTION_FAILED',
      'net::ERR_PROXY_AUTH_UNSUPPORTED',
      'net::ERR_PROXY_AUTH_REQUESTED',
      'net::ERR_MANDATORY_PROXY_CONFIGURATION_FAILED',
    ]) {
      expect(classifyUnreachable(code), code).toBe('proxy');
    }
  });

  it('calls everything else a network problem, including nothing at all', () => {
    // `null` is the 15 s timeout and the redirect-limit paths, which raise no
    // error object. The old single sentence is right for all of these, and
    // "we could not tell" must resolve to it rather than to a proxy claim.
    for (const code of [
      null,
      '',
      'net::ERR_NAME_NOT_RESOLVED',
      'net::ERR_CONNECTION_REFUSED',
      'net::ERR_INTERNET_DISCONNECTED',
      'net::ERR_CONNECTION_TIMED_OUT',
    ]) {
      expect(classifyUnreachable(code), String(code)).toBe('network');
    }
  });

  it('does not mistake an unrelated message that happens to contain "proxy"', () => {
    // FALSIFICATION. A substring match on the word would call this a proxy
    // failure, which is how a classifier becomes confidently wrong.
    expect(classifyUnreachable('net::ERR_NAME_NOT_RESOLVED for proxy.example.com')).toBe('network');
  });
});
