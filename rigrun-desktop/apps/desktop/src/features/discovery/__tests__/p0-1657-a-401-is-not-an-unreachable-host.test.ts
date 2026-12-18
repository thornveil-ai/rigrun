// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-1657 — A 401 IS NOT AN UNREACHABLE HOST.
//
// The same wrong sentence had four causes. P0-242, P0-365 and P0-1648 are the
// other three; this was the fourth, and the row's conclusion is the reason the
// fix is shaped the way it is: *"four causes and one string means the
// vocabulary needs one owner, not a fourth fix."*
//
// WHAT WAS MEASURED AT WAVE 68. The sentence is assembled from
// `locales/*/discovery.json`, which is why a grep of the .tsx tree for it
// comes back empty and the row can look closed when it is not:
//
//     transport.heading  "Could not reach the backend to run discovery"
//     transport.body     "{{url}} did not answer. {{detail}}"
//
// and `discovery-client.ts`'s `classify()` routed 401 into `transport`, whose
// own comment read "Network, timeout, auth, 5xx". The `{{detail}}` for a 401
// is `api.ts:1002`'s "Authentication required. Please sign in again." So the
// user read: the backend could not be reached, it did not answer, and please
// sign in again — three statements, two of them false, and the remedy
// impossible because this ledger renders on the setup wizard, where there is
// no sign-in.
//
// THE FIX IS A DISTINCTION IN THE TYPE, not a fourth patch to the sentence.
// `unauthorized` is its own `DiscoveryFailureKind`, so the renderer cannot
// silently fold it back in and a fifth cause cannot rejoin it without someone
// editing this union. The cases below assert the classification, the
// ordering that makes it reachable, and that the strings the user actually
// sees do not contradict themselves.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// The REAL httpTransport is driven through `getDiscoveryTransport()`, with only
// `apiFetch` replaced. That is deliberate and it is the correction to this
// file's own first draft, which asserted that the strings `status === 401` and
// `status === 403` appear in the source. They did — and a mutation to
// `if (false && (status === 401 || ...))` left all six cases GREEN, because a
// source scan proves a branch was WRITTEN, never that it RUNS. That is the
// vacuous-pass family, filed in this repository more than a dozen times, caught
// here only because the mutation was actually performed.
const { mockApiFetch } = vi.hoisted(() => ({ mockApiFetch: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: mockApiFetch,
    getFileApiBase: () => 'http://127.0.0.1:8787/v1',
    // mock-policy `must-name`. Spreading the real module is the rule
    // (P0-218: hand-listed doubles silently drop new exports), and the
    // cost of the rule is that `apiFetch` and `apiFetchRaw` are the only
    // two functions in lib/api.ts that call fetch(). Inheriting either
    // points a jsdom test at whatever backend is running on the machine.
    //
    // `discovery-client` does not currently call this one, which is
    // precisely why it is stubbed rather than left: a test that is safe
    // only because of a call the module happens not to make is safe by
    // coincidence. Throwing makes that future change loud.
    apiFetchRaw: () => {
      throw new Error(
        'p0-1657: apiFetchRaw reached the real transport. This test doubles apiFetch only; ' +
          'if discovery-client now uses apiFetchRaw, double it here rather than letting a ' +
          'jsdom test talk to a live backend.',
      );
    },
  };
});

// eslint-disable-next-line import/first
import { getDiscoveryTransport, resetDiscoveryTransport } from '../discovery-client';

/** An error shaped exactly as `apiFetch` rejects: an Error carrying `status`. */
function httpError(status: number, message: string): Error {
  const err = new Error(message) as Error & { status: number };
  err.status = status;
  return err;
}

const HERE = path.resolve(__dirname, '..');
const clientSrc = fs.readFileSync(path.join(HERE, 'discovery-client.ts'), 'utf8');
const ledgerSrc = fs.readFileSync(path.join(HERE, 'discovery-ledger.tsx'), 'utf8');

const LOCALES = path.resolve(__dirname, '../../../locales');
const en = JSON.parse(
  fs.readFileSync(path.join(LOCALES, 'en/discovery.json'), 'utf8'),
) as Record<string, string>;

describe('P0-1657: a 401 is not an unreachable host', () => {
  it('unauthorized is its own failure kind, not a comment on the transport arm', () => {
    expect(clientSrc).toMatch(/\|\s*'unauthorized'/);
    // The old arm described itself as covering auth. If that word comes back
    // to this line, the distinction has been quietly undone.
    const transportDoc = clientSrc.slice(
      Math.max(0, clientSrc.indexOf("| 'transport';") - 200),
      clientSrc.indexOf("| 'transport';"),
    );
    expect(
      transportDoc.toLowerCase(),
      'the transport arm again claims to cover auth. A 401 proves the host is UP; transport ' +
        'renders "could not reach" and "did not answer", which is the opposite.',
    ).not.toContain('auth,');
  });

  describe('driven through the real transport, not read out of the source', () => {
    beforeEach(() => {
      resetDiscoveryTransport();
      mockApiFetch.mockReset();
    });

    it('a 401 from the backend is classified unauthorized', async () => {
      mockApiFetch.mockRejectedValue(
        httpError(401, 'Authentication required. Please sign in again.'),
      );
      const res = await getDiscoveryTransport().latest();
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(
        res.failure.kind,
        'a 401 came back as ' +
          res.failure.kind +
          '. It is proof the host is UP and answering; the transport arm renders ' +
          '"Could not reach the backend to run discovery" and "{{url}} did not answer".',
      ).toBe('unauthorized');
    });

    it('a 403 is classified unauthorized too', async () => {
      mockApiFetch.mockRejectedValue(httpError(403, 'Forbidden'));
      const res = await getDiscoveryTransport().latest();
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.failure.kind).toBe('unauthorized');
    });

    it('the sweep path classifies it the same way — one fix, two doors', async () => {
      mockApiFetch.mockRejectedValue(httpError(401, 'Authentication required.'));
      const res = await getDiscoveryTransport().sweep([]);
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(
        res.failure.kind,
        'latest() and sweep() are two entry points to one classifier; fixing only the one a ' +
          'test happens to drive is the signature defect of this repository.',
      ).toBe('unauthorized');
    });

    it('a genuinely unreachable host is STILL transport', async () => {
      // The positive control. A fix that classified everything as unauthorized
      // would pass every case above and misdescribe the real outage.
      mockApiFetch.mockRejectedValue(new Error('fetch failed'));
      const res = await getDiscoveryTransport().latest();
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.failure.kind).toBe('transport');
    });

    it('404 is STILL unsupported — the arm that was already right', async () => {
      mockApiFetch.mockRejectedValue(httpError(404, 'not found'));
      const res = await getDiscoveryTransport().latest();
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.failure.kind).toBe('unsupported');
    });
  });

  it('the renderer has a branch for it, so the kind is not merely declared', () => {
    // Declaring the kind and never rendering it would produce a failure that
    // draws nothing at all — a worse outcome than the wrong sentence.
    expect(ledgerSrc).toContain("failure?.kind === 'unauthorized'");
    expect(ledgerSrc).toContain("t('unauthorized.heading')");
    expect(ledgerSrc).toContain("t('unauthorized.body'");
  });

  it('the sentence the user reads does not claim the backend was unreachable', () => {
    const heading = en['unauthorized.heading'];
    const body = en['unauthorized.body'];
    expect(heading, 'unauthorized.heading is missing from en/discovery.json').toBeTruthy();
    expect(body, 'unauthorized.body is missing from en/discovery.json').toBeTruthy();
    for (const [name, text] of [
      ['heading', heading],
      ['body', body],
    ] as const) {
      expect(
        text.toLowerCase(),
        `unauthorized.${name} says the backend could not be reached. It answered.`,
      ).not.toMatch(/could not reach|did not answer|unreachable/);
      expect(
        text.toLowerCase(),
        `unauthorized.${name} tells the user to sign in. This ledger renders on the setup ` +
          'wizard, where there is nothing to sign in to — that wrong remedy is half of what ' +
          'P0-1657 filed.',
      ).not.toMatch(/sign in/);
    }
    // And it must still say the true thing, or it is just a shorter wrong answer.
    expect(body.toLowerCase()).toMatch(/answered|refused/);
  });

  it('the transport strings are untouched — this is a new branch, not a reworded old one', () => {
    // The positive control. Editing transport.heading would make every case
    // above pass while leaving a genuinely unreachable host misdescribed.
    expect(en['transport.heading']).toBe('Could not reach the backend to run discovery');
    expect(en['transport.body']).toBe('{{url}} did not answer. {{detail}}');
  });

  it('every locale carries the new keys, or one language shows a raw key name', () => {
    const locales = fs
      .readdirSync(LOCALES, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .filter((n) => fs.existsSync(path.join(LOCALES, n, 'discovery.json')));
    expect(locales.length, 'no discovery locale files were found').toBeGreaterThan(1);
    const missing = locales.filter((loc) => {
      const d = JSON.parse(
        fs.readFileSync(path.join(LOCALES, loc, 'discovery.json'), 'utf8'),
      ) as Record<string, string>;
      return !d['unauthorized.heading'] || !d['unauthorized.body'];
    });
    expect(missing, `these locales lack the unauthorized strings: ${missing.join(', ')}`).toEqual([]);
  });
});
