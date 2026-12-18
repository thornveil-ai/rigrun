// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * P0-268, second half — THE INSTRUMENT.
 *
 * The row asked for "a run-time assertion that a rendered resource actually
 * rendered", generalising `naturalWidth > 0`, and warned that such a gate is
 * only worth its fixture: the one `/v1/files/**` e2e mock answered 200 with an
 * EMPTY BODY, so the image version of this idea would have passed the bug and
 * failed the fix.
 *
 * SO THIS ASKS THE BROWSER INSTEAD OF INSPECTING THE PIXELS. A generated
 * preview document carries a `securitypolicyviolation` listener that posts what
 * the policy refused back to the panel. There is no fixture to get wrong,
 * because the event is raised by the enforcement point itself.
 *
 * MEASURED, real headless Chromium, the byte-exact production policy from
 * `buildCspPolicy(false, [])`, and the REAL shipped `previewCspReporterScript`
 * / `withPreviewCspReporter` transpiled out of the module rather than retyped:
 *
 *   full document with head : img-src, media-src, object-src, script-src-elem
 *   full document, no head  : img-src, media-src, object-src, script-src-elem
 *   bare fragment           : img-src, media-src, object-src, script-src-elem
 *   empty token (no CSPRNG) : nothing reported, nothing sent
 *   messages rejected for a wrong source or a wrong token: 0
 *
 * All four inside `sandbox="allow-scripts"`, i.e. an OPAQUE origin — which is
 * the case that matters, because that is what the panels ship.
 *
 * WHAT THIS FILE PINS, and what it deliberately does not:
 *   - the injection shapes and the escaping, which are pure functions;
 *   - the authentication both ways (right token + right frame, or nothing);
 *   - that each panel renders the note when something was refused, and renders
 *     NOTHING when nothing was.
 * It does NOT re-run Chromium. jsdom raises no CSP violations at all, so an
 * end-to-end assertion here would pass for the wrong reason in both directions
 * — the same trap p3-97 and p0-246 document for key defaults. The Chromium
 * numbers above are the evidence; this file holds the wiring around them.
 */

import React, { useEffect } from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, act, cleanup } from '@testing-library/react';

vi.mock('@/lib/use-translation', () => ({
  useTranslation: () => ({
    t: (k: string, vars?: Record<string, unknown>) =>
      vars ? `${k}:${JSON.stringify(vars)}` : k,
  }),
  Trans: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));

import {
  previewCspReporterScript,
  withPreviewCspReporter,
  usePreviewBlockedResources,
  type BlockedResource,
} from '../preview-blocked-resources';
import { ContentPanelHTML } from '../content-panel-html';
import { ContentPanelArtifact } from '../content-panel-artifact';
import { useArtifactStore } from '@/stores/artifactStore';

afterEach(() => cleanup());

describe('P0-268 — the reporter goes into every document shape', () => {
  it('lands immediately after <head> when there is one', () => {
    const out = withPreviewCspReporter('<!doctype html><html><head><title>t</title></head><body>x</body></html>', 'tok-1');
    expect(out).toContain('<head><script>');
    // Before <title>, because a violation raised while parsing the head is
    // still a violation and a listener added afterwards never sees it.
    expect(out.indexOf('securitypolicyviolation')).toBeLessThan(out.indexOf('<title>'));
  });

  it('lands after <html> when the model wrote no head', () => {
    const out = withPreviewCspReporter('<!doctype html><html><body>x</body></html>', 'tok-1');
    expect(out).toContain('<html><script>');
    expect(out.indexOf('securitypolicyviolation')).toBeLessThan(out.indexOf('<body>'));
  });

  it('goes first for a bare fragment', () => {
    const out = withPreviewCspReporter('<p>x</p>', 'tok-1');
    expect(out.startsWith('<script>')).toBe(true);
  });

  it('injects nothing at all when there is no token', () => {
    // The no-CSPRNG path. A token that cannot be trusted is not a reason to
    // send unauthenticated messages, so the reporter is simply absent — and
    // the panel then correctly reports nothing rather than reporting wrongly.
    const html = '<p>x</p>';
    expect(withPreviewCspReporter(html, '')).toBe(html);
  });

  it('cannot be broken out of by a hostile token', () => {
    const script = previewCspReporterScript('a"</script><script>alert(1)</script>');
    expect(script).not.toContain('alert(1)');
    expect(script.match(/<script>/g) ?? []).toHaveLength(1);
    expect(script).toContain('__rigrunPreviewBlocked:"ascriptscriptalert1script"');
  });
});

// ---------------------------------------------------------------------------
// The hook's authentication, which is what makes a message from an opaque
// origin safe to believe.
// ---------------------------------------------------------------------------

function Harness({
  onState,
  resetKey,
}: {
  onState: (b: BlockedResource[], token: string) => void;
  resetKey?: unknown;
}) {
  const { token, blocked, frameRef } = usePreviewBlockedResources(resetKey);
  useEffect(() => {
    onState(blocked, token);
  }, [blocked, token, onState]);
  return <iframe ref={frameRef} title="probe" srcDoc="<p>x</p>" />;
}

function post(source: Window | null, data: unknown) {
  act(() => {
    window.dispatchEvent(new MessageEvent('message', { data, source: source as MessageEventSource }));
  });
}

describe('P0-268 — the panel believes only its own frame', () => {
  function mount(resetKey?: unknown) {
    let blocked: BlockedResource[] = [];
    let token = '';
    const view = render(
      <Harness
        resetKey={resetKey}
        onState={(b, t) => {
          blocked = b;
          token = t;
        }}
      />,
    );
    const frame = document.querySelector('iframe')!;
    return { view, frame, get blocked() { return blocked; }, get token() { return token; } };
  }

  it('accepts a violation from its own frame with its own token', () => {
    const h = mount();
    expect(h.token).toBeTruthy();
    post(h.frame.contentWindow, {
      __rigrunPreviewBlocked: h.token,
      directive: 'media-src',
      blockedURI: 'https://example.invalid/a.mp4',
    });
    expect(h.blocked).toEqual([
      { directive: 'media-src', blockedURI: 'https://example.invalid/a.mp4' },
    ]);
  });

  it('rejects the right token from the wrong window', () => {
    // The previewed content is hostile by assumption — it is text a model
    // produced. A token leaking would otherwise let any window write into this
    // panel's report.
    const h = mount();
    post(window, {
      __rigrunPreviewBlocked: h.token,
      directive: 'script-src',
      blockedURI: 'https://evil.invalid',
    });
    expect(h.blocked).toEqual([]);
  });

  it('rejects the wrong token from the right window', () => {
    const h = mount();
    post(h.frame.contentWindow, {
      __rigrunPreviewBlocked: 'not-the-token',
      directive: 'script-src',
      blockedURI: 'https://evil.invalid',
    });
    expect(h.blocked).toEqual([]);
  });

  it('ignores a message with no directive, and does not duplicate one', () => {
    const h = mount();
    post(h.frame.contentWindow, { __rigrunPreviewBlocked: h.token, blockedURI: 'x' });
    expect(h.blocked).toEqual([]);

    const msg = { __rigrunPreviewBlocked: h.token, directive: 'img-src', blockedURI: 'https://a.invalid/1.png' };
    post(h.frame.contentWindow, msg);
    post(h.frame.contentWindow, msg);
    expect(h.blocked).toHaveLength(1);
  });

  it('forgets what was blocked when the previewed content changes', () => {
    // Otherwise the note describes a document the user has already replaced.
    let blocked: BlockedResource[] = [];
    let token = '';
    const onState = (b: BlockedResource[], t: string) => {
      blocked = b;
      token = t;
    };
    const { rerender } = render(<Harness resetKey="v1" onState={onState} />);
    const frame = document.querySelector('iframe')!;
    post(frame.contentWindow, {
      __rigrunPreviewBlocked: token,
      directive: 'media-src',
      blockedURI: 'https://a.invalid/a.mp4',
    });
    expect(blocked).toHaveLength(1);

    act(() => {
      rerender(<Harness resetKey="v2" onState={onState} />);
    });
    expect(blocked).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// The panel that shows it.
// ---------------------------------------------------------------------------

describe('P0-268 — the HTML preview says what it was refused', () => {
  it('ships the reporter inside the frame it renders', () => {
    const { container } = render(<ContentPanelHTML data={{ html: '<p>hello</p>' }} />);
    const frame = container.querySelector('iframe')!;
    expect(frame.getAttribute('srcdoc')).toContain('securitypolicyviolation');
    expect(frame.getAttribute('srcdoc')).toContain('__rigrunPreviewBlocked');
  });

  it('renders no note while nothing has been refused', () => {
    render(<ContentPanelHTML data={{ html: '<p>hello</p>' }} />);
    expect(screen.queryByTestId('preview-blocked-note')).toBeNull();
  });

  it('names the directive and the resource once one is refused', () => {
    const { container } = render(<ContentPanelHTML data={{ html: '<p>hello</p>' }} />);
    const frame = container.querySelector('iframe')!;
    const srcdoc = frame.getAttribute('srcdoc')!;
    // The token the panel actually minted, read back out of the document it
    // generated — so this cannot pass against a panel that ships a different
    // token to the one it listens for.
    const token = /__rigrunPreviewBlocked:"([a-zA-Z0-9-]+)"/.exec(srcdoc)![1];

    post(frame.contentWindow, {
      __rigrunPreviewBlocked: token,
      directive: 'media-src',
      blockedURI: 'https://cdn.invalid/clip.mp4',
    });

    const note = screen.getByTestId('preview-blocked-note');
    expect(note.textContent).toContain('media-src');
    expect(note.textContent).toContain('https://cdn.invalid/clip.mp4');
    expect(note.textContent).toContain('preview.blocked.title');
  });
});

describe('P0-268 — the artifact HTML preview carries the same instrument', () => {
  // The second generated-HTML surface. `content-panel-artifact.tsx` has its
  // own srcDoc builder, so wiring one panel and not the other would leave half
  // the class silent — which is how the React preview stayed dead.
  function seedHtmlArtifact() {
    const st = useArtifactStore.getState();
    st.startArtifact({ artifact_id: 'h1', type: 'html', title: 'Page' }, 'c1', 'm1');
    st.appendContent({ artifact_id: 'h1', content: '<p>hi</p>' });
    st.completeArtifact({ artifact_id: 'h1', version: 1 });
  }

  afterEach(() => useArtifactStore.getState().reset());

  it('ships the reporter and renders no note until something is refused', () => {
    seedHtmlArtifact();
    const { container } = render(<ContentPanelArtifact data={{ artifactId: 'h1' }} />);
    const frame = container.querySelector('iframe')!;
    expect(frame.getAttribute('srcdoc')).toContain('securitypolicyviolation');
    expect(screen.queryByTestId('preview-blocked-note')).toBeNull();
  });

  it('names what the policy refused', () => {
    seedHtmlArtifact();
    const { container } = render(<ContentPanelArtifact data={{ artifactId: 'h1' }} />);
    const frame = container.querySelector('iframe')!;
    const token = /__rigrunPreviewBlocked:"([a-zA-Z0-9-]+)"/.exec(frame.getAttribute('srcdoc')!)![1];

    post(frame.contentWindow, {
      __rigrunPreviewBlocked: token,
      directive: 'object-src',
      blockedURI: 'https://cdn.invalid',
    });

    const note = screen.getByTestId('preview-blocked-note');
    expect(note.textContent).toContain('object-src');
    expect(note.textContent).toContain('https://cdn.invalid');
  });
});
