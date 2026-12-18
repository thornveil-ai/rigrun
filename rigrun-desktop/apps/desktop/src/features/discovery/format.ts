// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Numbers and labels for the ledger. No user-facing words live here -- every
// one of these returns a fragment that a `t()` call in the .tsx interpolates,
// so the Arabic build gets "0.4 ثانية" and not "0.4s".
// ---------------------------------------------------------------------------

/** `1210` -> `"1.2"`. One decimal, because section 3.3's ledger prints `1.2s`. */
export function secondsFromMs(ms: number): string {
  return (ms / 1000).toFixed(1);
}

export interface AgePart {
  unit: 'seconds' | 'minutes' | 'hours' | 'days';
  count: number;
}

/**
 * Coarse age of a probe. Coarse on purpose: "probed 4 minutes ago" is the fact
 * a person needs, and a live-ticking seconds counter would make a settled
 * ledger look like it was doing something.
 */
export function ageOf(ms: number): AgePart {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return { unit: 'seconds', count: s };
  const m = Math.floor(s / 60);
  if (m < 60) return { unit: 'minutes', count: m };
  const h = Math.floor(m / 60);
  if (h < 24) return { unit: 'hours', count: h };
  return { unit: 'days', count: Math.floor(h / 24) };
}

/**
 * How an endpoint is printed.
 *
 * Section 3.3 shows friendly names ("Ollama :11434", "pyros proxy"). The frozen
 * section-9 shape carries no name field, and inventing one from a port number
 * is guessing -- the whole failure at the top of that document began with a
 * stored note that named `:8090` "the dead pyros proxy" when it was the live
 * one. So the label is derived from the URL and nothing else.
 *
 * `omitHost` is for rows already sitting under a peer heading that names the
 * machine, where repeating the host on four lines only adds noise.
 */
export function endpointLabel(endpoint: string, omitHost: boolean): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    // Not a URL we can parse. Print it verbatim -- a label we cannot derive is
    // not a label we may invent.
    return endpoint;
  }
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  if (omitHost) return `:${port}`;
  return `${url.hostname}:${port}`;
}

/** Stable DOM id fragment for an endpoint, for aria-describedby wiring. */
export function endpointKey(endpoint: string): string {
  return endpoint.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '');
}
