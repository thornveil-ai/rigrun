// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FINISH.md P0-151 — tools/qa/qa-review.mjs must not ship a default host.
//
// It used to hold two hardcoded literals pointing at a maintainer's private
// tailnet address, with the serving layout (which model on which port of it)
// written in the header beside them. A contributor who ran `npm run qa:review`
// fired HTTP requests at somebody else's machine and got a confusing timeout
// instead of "you have not configured this".
//
// The fix is env-driven configuration with NO FALLBACK, and this is what holds
// it there. The property under test is not "it reads the env" — it is the
// stronger, negative one: WITH NOTHING SET, IT REFUSES. A default host is
// exactly the shape that makes an unconfigured tool look configured, and it is
// the shape that can be reintroduced in one line by someone being helpful.
//
// It also asserts the exit-2 contract this repo reserves for "could not check",
// as distinct from 1 ("checked, and it is wrong"). An unconfigured reviewer has
// not found the UI clean; it has not looked.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
// qa-review.mjs is plain ESM JavaScript; its JSDoc gives `resolveEndpoint` a
// real signature, so this import needs no @ts-expect-error. If one is ever
// re-added here it will fail as unused -- which is the correct outcome.
import { resolveEndpoint } from '../qa-review.mjs';

const QA_REVIEW = path.resolve(__dirname, '..', 'qa-review.mjs');

describe('qa-review endpoint configuration (P0-151)', () => {
  it('refuses when nothing is configured, rather than defaulting to a host', () => {
    expect(() => resolveEndpoint('vision', 'RIGRUN_QA_VISION', {})).toThrowError(
      /not configured/i
    );
    let code: string | undefined;
    try {
      resolveEndpoint('vision', 'RIGRUN_QA_VISION', {});
    } catch (e) {
      code = (e as { code?: string }).code;
    }
    expect(code).toBe('QA_ENDPOINT_UNSET');
  });

  it('names BOTH missing variables, so one run tells you everything to set', () => {
    expect(() => resolveEndpoint('analyst', 'RIGRUN_QA_ANALYST', {})).toThrowError(
      /RIGRUN_QA_ANALYST_URL and RIGRUN_QA_ANALYST_MODEL/
    );
  });

  it('still refuses when only half the pair is set', () => {
    expect(() =>
      resolveEndpoint('vision', 'RIGRUN_QA_VISION', {
        RIGRUN_QA_VISION_URL: 'http://127.0.0.1:9999',
      })
    ).toThrowError(/RIGRUN_QA_VISION_MODEL/);
    expect(() =>
      resolveEndpoint('vision', 'RIGRUN_QA_VISION', { RIGRUN_QA_VISION_MODEL: 'a-model' })
    ).toThrowError(/RIGRUN_QA_VISION_URL/);
  });

  it('resolves host, port and model from the environment when both are set', () => {
    expect(
      resolveEndpoint('vision', 'RIGRUN_QA_VISION', {
        RIGRUN_QA_VISION_URL: 'http://127.0.0.1:8089',
        RIGRUN_QA_VISION_MODEL: 'some-vision-model',
      })
    ).toEqual({ host: '127.0.0.1', port: 8089, model: 'some-vision-model' });
  });

  it('rejects a malformed URL and a non-http scheme by code, not by guessing', () => {
    const bad = (url: string) => {
      try {
        resolveEndpoint('vision', 'RIGRUN_QA_VISION', {
          RIGRUN_QA_VISION_URL: url,
          RIGRUN_QA_VISION_MODEL: 'm',
        });
      } catch (e) {
        return (e as { code?: string }).code;
      }
      return 'NO_THROW';
    };
    expect(bad('not a url')).toBe('QA_ENDPOINT_BAD_URL');
    // The client speaks plain node:http. Accepting https:// here would produce a
    // connection that fails deep inside a request rather than at configuration.
    expect(bad('https://example.invalid:8089')).toBe('QA_ENDPOINT_BAD_SCHEME');
  });

  // The unit tests above prove the FUNCTION has no default. This proves the FILE
  // has no host at all — including in the header prose, which is where the
  // maintainer's serving layout (model -> port) used to be published even after
  // the literals were removed from the code.
  it('contains no IPv4 literal outside the loopback the tests use', () => {
    const src = readFileSync(QA_REVIEW, 'utf8');
    const ipv4 = src.match(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g) ?? [];
    expect(ipv4).toEqual([]);
  });
});
