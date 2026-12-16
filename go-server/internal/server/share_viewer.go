// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"net/http"
	"strings"
)

// SHARE VIEWER (P0-108, P3-123)
//
// Share is the one feature in a local-first product that is inherently not
// local, and it shipped with only its local half. GET /share/{id} returned
// application/json, the app has exactly two pages (/ and /artifacts), and there
// was no third -- so the flow copied a URL to the clipboard that showed its
// recipient a raw store dump.
//
// Password protection made that worse rather than better. The server accepts
// the password in an X-Share-Password header, and a browser cannot add a header
// by following a link, so ticking "Require password" produced a link that no
// browser could open at all. Verified live against the running binary before
// this file existed:
//
//	$ curl -i -H 'Accept: text/html' http://127.0.0.1:PORT/share/<id>
//	HTTP/1.1 401 Unauthorized
//	Detail: "This share is password-protected. Provide the password via the
//	         X-Share-Password header."
//
// A 401 whose remedy is "send a header" is not an authentication prompt, it is
// a dead end with instructions.
//
// So the missing half is here: the same URL serves a page to a browser and JSON
// to a program, and the page is what turns the header into something a person
// can satisfy -- it asks for the password and puts it on the fetch itself.
//
// WHY THE ASSETS ARE SEPARATE ROUTES. SecurityHeadersMiddleware sets
// `Content-Security-Policy: default-src 'self'` on every response, which blocks
// inline <script>, inline <style> AND style="" attributes. A single
// self-contained HTML string would therefore render as unstyled text with dead
// buttons. Serving the CSS and JS from /share/_viewer.css and /share/_viewer.js
// satisfies 'self' without weakening the policy for one route -- Go's mux gives
// a literal pattern precedence over "/share/{shareId}", and the auth
// middleware's existing "/share/" public prefix already covers them.

// wantsHTML reports whether this request came from a browser following a link
// rather than from a program asking for data.
//
// The test is "html is preferred over json", not "html appears anywhere":
// fetch() from the viewer sends Accept: application/json and must keep getting
// JSON from the identical URL, while a browser's Accept lists text/html first.
// A request that asks for neither (curl's default */*) keeps the old behaviour
// and gets JSON, so nothing scripted against this endpoint changes.
func wantsHTML(r *http.Request) bool {
	accept := r.Header.Get("Accept")
	if accept == "" {
		return false
	}
	html := strings.Index(accept, "text/html")
	if html < 0 {
		return false
	}
	jsonAt := strings.Index(accept, "application/json")
	return jsonAt < 0 || html < jsonAt
}

// serveShareViewer writes the viewer shell.
//
// It carries NO conversation data and does not touch the share store: it is the
// same bytes for a valid id, an expired id and one that never existed, so
// fetching it cannot be used to probe which share ids are real. Everything the
// page shows it fetches afterwards, through the same handler, with the same
// expiry and password checks applied.
func serveShareViewer(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(shareViewerHTML))
}

// handleShareViewerCSS serves the viewer's stylesheet.
func (s *Server) handleShareViewerCSS(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/css; charset=utf-8")
	_, _ = w.Write([]byte(shareViewerCSS))
}

// handleShareViewerJS serves the viewer's script.
func (s *Server) handleShareViewerJS(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
	_, _ = w.Write([]byte(shareViewerJS))
}

// handleFavicon answers the browser's unprompted /favicon.ico request.
//
// P4-32. Browsers request this on their own for any HTML page, and the share
// viewer is HTML served to a stranger. Before this existed the request fell
// through to JWTAuthMiddleware and came back 401, so every public share link
// printed an authentication error into the console of whoever opened it.
//
// 204 No Content, not 404: a 404 is still logged as a failed resource by
// Chrome, and "the console is clean" is the entire acceptance criterion. 204 is
// also the honest answer -- there is no icon here, and the server has no
// business inventing one for a page whose only job is to render a
// conversation. If RigRun ever ships a real icon this is the one place to
// serve it from.
//
// Registered on the bare method-less pattern so a HEAD, which is what some
// browsers actually send, is answered the same way.
func (s *Server) handleFavicon(w http.ResponseWriter, r *http.Request) {
	// Cache the emptiness. Without this the browser re-asks on every share
	// page load, which is a request per view for a guaranteed-empty answer.
	w.Header().Set("Cache-Control", "public, max-age=86400")
	w.WriteHeader(http.StatusNoContent)
}

const shareViewerHTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Shared conversation</title>
<link rel="stylesheet" href="/share/_viewer.css">
</head>
<body>
<main id="root">
  <p id="status" class="status">Loading the shared conversation&hellip;</p>

  <form id="password-form" class="password-form" hidden>
    <h1>This conversation is password protected</h1>
    <p class="muted">The person who shared it set a password. Ask them for it.</p>
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="off" autofocus>
    <p id="password-error" class="error" hidden>That password did not work.</p>
    <button type="submit">View conversation</button>
  </form>

  <article id="conversation" hidden>
    <div id="banner" class="banner"></div>
    <h1 id="title"></h1>
    <p id="meta" class="muted"></p>
    <div id="messages"></div>
    <footer id="disclosure" class="disclosure"></footer>
  </article>
</main>
<script src="/share/_viewer.js"></script>
</body>
</html>
`

const shareViewerCSS = `:root { color-scheme: light dark; }
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 2rem 1rem 4rem;
  font: 15px/1.7 -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
  background: #0f1419;
  color: #e6edf3;
}
@media (prefers-color-scheme: light) {
  body { background: #f6f8fa; color: #1f2328; }
}
#root { max-width: 46rem; margin: 0 auto; }
h1 { font-size: 1.4rem; margin: 0 0 .25rem; }
.muted { color: #8b98a5; font-size: .8rem; margin: 0 0 1.5rem; }
.status { color: #8b98a5; }
.error { color: #f85149; font-size: .8rem; }
.banner {
  font: 600 .75rem/1 ui-monospace, SFMono-Regular, Menlo, monospace;
  letter-spacing: .12em;
  text-align: center;
  padding: .5rem;
  margin-bottom: 1.5rem;
  border-radius: .375rem;
  background: #1f6f43;
  color: #fff;
}
.banner.warn { background: #8a5a00; }
.msg { margin: 0 0 1.25rem; padding: .875rem 1rem; border-radius: .625rem; border: 1px solid #30363d; }
.msg.user { background: #16202b; }
.msg.assistant { background: #131a21; }
.msg .who {
  font: 600 .7rem/1 ui-monospace, SFMono-Regular, Menlo, monospace;
  letter-spacing: .1em; text-transform: uppercase; color: #8b98a5;
  display: block; margin-bottom: .5rem;
}
.msg .body { white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; }
.msg .note { font-size: .75rem; color: #8b98a5; margin: .5rem 0 0; }
.msg .files { margin: .625rem 0 0; padding: 0; list-style: none; }
.msg .files li { font-size: .75rem; color: #8b98a5; }
@media (prefers-color-scheme: light) {
  .msg { border-color: #d0d7de; }
  .msg.user { background: #eef2f6; }
  .msg.assistant { background: #fff; }
}
.password-form { max-width: 22rem; }
.password-form label { display: block; font-size: .75rem; margin-bottom: .25rem; color: #8b98a5; }
.password-form input {
  width: 100%; padding: .5rem .625rem; border-radius: .375rem;
  border: 1px solid #30363d; background: #0b0f14; color: inherit; font: inherit;
}
.password-form button {
  margin-top: .75rem; padding: .5rem 1rem; border: 0; border-radius: .375rem;
  background: #4dacb0; color: #06121a; font: 600 .875rem/1.4 inherit; cursor: pointer;
}
.disclosure {
  margin-top: 2.5rem; padding-top: 1rem; border-top: 1px solid #30363d;
  font-size: .75rem; color: #8b98a5;
}
.disclosure ul { margin: .5rem 0 0; padding-left: 1.1rem; }
@media (prefers-color-scheme: light) {
  .password-form input { background: #fff; border-color: #d0d7de; }
  .disclosure { border-color: #d0d7de; }
}
`

// shareViewerJS builds the page with textContent only.
//
// Nothing in a shared conversation is trusted markup: it is text a model wrote
// and text a user pasted. innerHTML anywhere here would make every shared
// conversation a stored-XSS delivery vehicle aimed at whoever opens the link.
const shareViewerJS = `(function () {
  "use strict";

  var els = {
    status: document.getElementById("status"),
    form: document.getElementById("password-form"),
    password: document.getElementById("password"),
    passwordError: document.getElementById("password-error"),
    article: document.getElementById("conversation"),
    banner: document.getElementById("banner"),
    title: document.getElementById("title"),
    meta: document.getElementById("meta"),
    messages: document.getElementById("messages"),
    disclosure: document.getElementById("disclosure")
  };

  function show(el) { el.hidden = false; }
  function hide(el) { el.hidden = true; }

  function fail(text) {
    hide(els.form);
    hide(els.article);
    els.status.textContent = text;
    show(els.status);
  }

  function renderMessage(m) {
    var wrap = document.createElement("section");
    wrap.className = "msg " + (m.role === "user" ? "user" : "assistant");

    var who = document.createElement("span");
    who.className = "who";
    who.textContent = m.role === "user" ? "User" : (m.role === "assistant" ? "Assistant" : m.role);
    wrap.appendChild(who);

    var body = document.createElement("p");
    body.className = "body";
    var text = m.text || "";
    if (!text && m.tool_name) { text = "[tool: " + m.tool_name + "]"; }
    if (!text && m.output) { text = m.output; }
    body.textContent = text;
    wrap.appendChild(body);

    if (m.recovered_from_reasoning) {
      var note = document.createElement("p");
      note.className = "note";
      note.textContent = "This turn had no reply text; what is shown was recovered from the model's reasoning.";
      wrap.appendChild(note);
    }

    if (m.attachments && m.attachments.length) {
      var list = document.createElement("ul");
      list.className = "files";
      m.attachments.forEach(function (a) {
        var li = document.createElement("li");
        li.textContent = "Attached: " + a.name + (a.mime_type ? " (" + a.mime_type + ")" : "") +
          " - the file itself is not included in this link.";
        list.appendChild(li);
      });
      wrap.appendChild(list);
    }
    return wrap;
  }

  function renderDisclosure(conv) {
    var p = document.createElement("p");
    p.textContent = "What this link contains:";
    els.disclosure.appendChild(p);

    var ul = document.createElement("ul");
    var items = [
      "The messages on the thread that was open when it was shared - " + conv.messages.length + " of them.",
      "Read-only. Nothing typed here goes back to the sender."
    ];
    if (conv.branches_omitted > 0) {
      items.push(conv.branches_omitted + " alternative answer(s) the sender generated and navigated away from are NOT included.");
    }
    items.push("The model's reasoning, the sender's account id, the sender's system prompt and any attached files are NOT included.");
    items.forEach(function (t) {
      var li = document.createElement("li");
      li.textContent = t;
      ul.appendChild(li);
    });
    els.disclosure.appendChild(ul);
  }

  function render(conv) {
    hide(els.status);
    hide(els.form);

    var marking = (conv.classification || "unclassified").replace(/_/g, " ").toUpperCase();
    els.banner.textContent = marking;
    if (marking !== "UNCLASSIFIED") { els.banner.className = "banner warn"; }

    els.title.textContent = conv.title || "Shared conversation";
    var created = conv.created_at ? new Date(conv.created_at) : null;
    els.meta.textContent = "Shared read-only" + (conv.model ? " - model " + conv.model : "") +
      (created && !isNaN(created) ? " - created " + created.toLocaleDateString() : "");

    els.messages.textContent = "";
    (conv.messages || []).forEach(function (m) {
      els.messages.appendChild(renderMessage(m));
    });

    els.disclosure.textContent = "";
    renderDisclosure(conv);
    show(els.article);
    document.title = (conv.title || "Shared conversation") + " - RigRun";
  }

  function load(password) {
    var headers = { "Accept": "application/json" };
    if (password) { headers["X-Share-Password"] = password; }

    fetch(window.location.pathname, { headers: headers, credentials: "omit" })
      .then(function (res) {
        if (res.status === 401) {
          hide(els.status);
          hide(els.article);
          show(els.form);
          if (password) { show(els.passwordError); }
          els.password.value = "";
          els.password.focus();
          return null;
        }
        if (res.status === 404) { fail("This share link does not exist. It may have been revoked."); return null; }
        if (res.status === 410) { fail("This share link has expired."); return null; }
        if (!res.ok) { fail("The conversation could not be loaded (HTTP " + res.status + ")."); return null; }
        return res.json();
      })
      .then(function (data) {
        if (!data) { return; }
        if (!data.conversation) { fail("The shared conversation is no longer available."); return; }
        render(data.conversation);
      })
      .catch(function () {
        fail("The conversation could not be loaded. The computer that created this link may be offline.");
      });
  }

  els.form.addEventListener("submit", function (e) {
    e.preventDefault();
    hide(els.passwordError);
    var value = els.password.value;
    if (!value) { return; }
    load(value);
  });

  load("");
})();
`
