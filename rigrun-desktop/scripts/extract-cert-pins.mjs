#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * extract-cert-pins.mjs
 *
 * Connects to a RigRun server's HTTPS endpoint, grabs the peer certificate,
 * computes its SHA-256 fingerprint, and prints a value ready to paste into
 * the RIGRUN_CERT_PINS environment variable.
 *
 * Usage:
 *   node scripts/extract-cert-pins.mjs https://your-rigrun-host.example:4443
 *   node scripts/extract-cert-pins.mjs your-rigrun-host.example 4443
 *
 * Output (stdout, one line):
 *   sha256/<base64-hash>
 *
 * Multiple hosts can be passed as repeated args:
 *   node scripts/extract-cert-pins.mjs server1:4443 server2:4443
 * and the output is a comma-joined list suitable for RIGRUN_CERT_PINS.
 *
 * Exit codes:
 *   0  success, pins printed
 *   1  usage error
 *   2  connection error for at least one host
 */

import tls from 'node:tls';
import crypto from 'node:crypto';

function usage() {
  console.error('Usage: node scripts/extract-cert-pins.mjs <url-or-host[:port]> [...]');
  console.error('');
  console.error('Examples:');
  console.error('  node scripts/extract-cert-pins.mjs https://your-rigrun-host.example:4443');
  console.error('  node scripts/extract-cert-pins.mjs rigrun.example.com 443');
  process.exit(1);
}

function parseTarget(arg, nextArg) {
  // Accept URL form
  try {
    const u = new URL(arg);
    return {
      host: u.hostname,
      port: u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 443),
      consumed: 1,
    };
  } catch { /* not a URL */ }

  // host:port form
  if (arg.includes(':') && !arg.startsWith('[')) {
    const [h, p] = arg.split(':');
    return { host: h, port: Number(p), consumed: 1 };
  }

  // host port (two args)
  if (nextArg && /^\d+$/.test(nextArg)) {
    return { host: arg, port: Number(nextArg), consumed: 2 };
  }

  // Bare host -> default 443
  return { host: arg, port: 443, consumed: 1 };
}

async function fetchPin({ host, port }) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect(
      {
        host,
        port,
        servername: host,
        // We want the cert even if it's self-signed — pinning is the
        // trust model here, not CA validation.
        rejectUnauthorized: false,
        timeout: 5000,
      },
      () => {
        const cert = socket.getPeerCertificate(true);
        socket.end();
        if (!cert || !cert.raw) {
          reject(new Error(`No certificate received from ${host}:${port}`));
          return;
        }
        const hash = crypto.createHash('sha256').update(cert.raw).digest('base64');
        resolve({
          host,
          port,
          pin: `sha256/${hash}`,
          subject: cert.subject?.CN || '(no CN)',
          issuer: cert.issuer?.CN || '(no issuer CN)',
          validFrom: cert.valid_from,
          validTo: cert.valid_to,
        });
      },
    );
    socket.on('timeout', () => {
      socket.destroy();
      reject(new Error(`Timed out connecting to ${host}:${port}`));
    });
    socket.on('error', (err) => reject(new Error(`${host}:${port} — ${err.message}`)));
  });
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) usage();

  const targets = [];
  let i = 0;
  while (i < args.length) {
    const t = parseTarget(args[i], args[i + 1]);
    targets.push({ host: t.host, port: t.port });
    i += t.consumed;
  }

  const results = [];
  let anyFailed = false;
  for (const t of targets) {
    try {
      const r = await fetchPin(t);
      console.error(`✓ ${r.host}:${r.port}  CN=${r.subject}  issuer=${r.issuer}`);
      console.error(`  valid ${r.validFrom} → ${r.validTo}`);
      results.push(r.pin);
    } catch (err) {
      console.error(`✗ ${err.message}`);
      anyFailed = true;
    }
  }

  if (results.length === 0) {
    console.error('');
    console.error('No pins extracted.');
    process.exit(2);
  }

  // Print the pins in the format RIGRUN_CERT_PINS expects
  console.error('');
  console.error('Add the following to your environment (or systemd unit):');
  console.error('');
  console.log(`RIGRUN_CERT_PINS="${results.join(',')}"`);

  process.exit(anyFailed ? 2 : 0);
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});
