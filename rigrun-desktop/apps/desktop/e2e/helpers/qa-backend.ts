// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// The backend the QA configs start, and the two things every QA spec has to do
// with it: check who answered, and point the app at it.
//
// WHY THIS IS A HELPER AND NOT A SECOND COPY.
//
// qa-capture.spec.ts owned all of this privately. qa-dead-controls.spec.ts
// owned none of it -- it never seeded `rigrun_backend_url` at all, so the app
// it crawled fell back to the default :8787, found nothing there, and every
// measurement it took was of an app talking to a closed port. Copying the
// capture's block across would have made two declarations of the same port and
// the same identity check, free to disagree the first time either is touched;
// this repository has filed that defect enough times to know how it ends
// (playwright.ownership.ts, tools/qa/ports.json, and the `testIgnore` argument
// in the former's header are all the same lesson).
//
// So: one declaration, two readers.
import { expect, type Page } from '@playwright/test';
import PORTS from '../../../../tools/qa/ports.json';

// FINISH.md P0-1651. Read from the one file that declares every localhost port
// this repo's tooling binds. It used to be a literal 8099 written into
// qa-capture -- a port nothing in this repo binds and that ports.json has never
// heard of, so whatever happened to be listening became the subject of the
// capture. On the owner's box that was com.docker.backend.exe, answering 200
// {"service":"development-service","status":"healthy"}; on a stranger's box it
// is a closed port.
export const QA_BACKEND_PORT = Number(process.env.QA_BACKEND_PORT || PORTS.qaCaptureBackend.port);
export const QA_BACKEND_URL = `http://localhost:${QA_BACKEND_PORT}`;

/**
 * Refuse to run against a server we did not start. P0-1651, and the rule
 * tools/qa/ports.mjs already states in its own header: CHECK WHO ANSWERED.
 *
 * The stub identifies itself at `/__stub/hits` with its own label and port.
 * A stranger on this port does not, and neither does a closed port -- both are
 * reported as what they are, because a QA pass whose backend is unknown is a
 * 'could not check', not a pass, and whatever it produces is evidence about
 * somebody else's software.
 *
 * MEASURED, not assumed: the stub stamps `x-rigrun-stub-backend` on product
 * paths but deliberately NOT on `/__stub/hits`, which is namespaced so that
 * "the test asking what happened must not change what happened". So the
 * identity is read from that endpoint's BODY. Probing a product path instead
 * would carry the header and would also push a hit into the log the P0-61
 * spec asserts on.
 */
export async function assertBackendIsOurs(context: string): Promise<void> {
  let label: string | null = null;
  let detail = 'nothing is listening there';
  try {
    const res = await fetch(`${QA_BACKEND_URL}/__stub/hits`, {
      signal: AbortSignal.timeout(5000),
    });
    const body = await res.text().catch(() => '');
    try {
      const parsed = JSON.parse(body) as { label?: unknown; port?: unknown };
      if (typeof parsed.label === 'string' && parsed.port === QA_BACKEND_PORT) {
        label = parsed.label;
      } else {
        detail = `something answered ${res.status} with JSON that is not this stub's identity: ${body.slice(0, 200)}`;
      }
    } catch {
      detail = `something answered ${res.status} and it is not tools/qa/stub-backend.mjs: ${body.slice(0, 200)}`;
    }
  } catch (err) {
    detail = `${detail} (${err instanceof Error ? err.message : String(err)})`;
  }
  expect(
    label,
    `${context} is pointed at ${QA_BACKEND_URL} and that is not a backend this repo started: ` +
      `${detail}. Declared as PORTS.qaCaptureBackend and started by playwright.qa.config.ts. ` +
      'Refusing to report a measurement backed by an unknown server -- that is how :8099 ' +
      'produced a pass whose readiness probe was answered by Docker Desktop.',
  ).not.toBeNull();
}

/**
 * Point the app at the QA stub before it loads.
 *
 * Without this the static export falls back to its default of :8787
 * (`readBrowserBackendOverride()` in src/lib/api.ts reads exactly this key),
 * nothing answers, and the app renders its unreachable-backend shell. A crawl
 * or a capture taken there is a measurement of the offline state wearing the
 * name of the online one.
 *
 * Deliberately does NOT seed past onboarding: whether to do that is a decision
 * each pass makes for itself. qa-capture seeds it for every screen that is not
 * about the wizard; qa-dead-controls clicks through, because the wizard is part
 * of the product and a crawl that skipped it would never say if it broke.
 */
export async function pointAppAtQaBackend(page: Page): Promise<void> {
  await page.addInitScript((url: string) => {
    // AN INIT SCRIPT RUNS ON EVERY DOCUMENT, INCLUDING about:blank.
    //
    // qa-dead-controls resets each state by navigating to about:blank,
    // whose origin is opaque, so `localStorage` there throws
    // `Access is denied for this document`. Uncaught, that reaches the
    // spec's crash listener and is reported as the app throwing -- the
    // harness accusing the product of its own fault.
    //
    // Narrow, and it hides nothing: a seed that fails on a REAL document
    // leaves the app on its default :8787, nothing answers, and the
    // caller's own diagnosis names the unreachable-backend shell.
    try {
      localStorage.setItem('rigrun_backend_url', url);
    } catch {
      /* about:blank and friends have no storage; nothing to seed there */
    }
  }, QA_BACKEND_URL);
}
