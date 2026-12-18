// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package httputil

import (
	"net/http"
	"strings"
)

// A CAPABILITY THAT WAS NEVER REGISTERED (FINISH.md P0-442 / P0-354).
//
// THE DEFECT, measured: with no image-generation backend configured, RigRun
// does not register the `/v1/imagegen/*` routes at all, so Go's default mux
// answers the renderer with
//
//	404 page not found
//
// eleven bytes of plain text, no content type a client can branch on, no URN,
// no title. Every other absent capability in this product now answers with a
// typed problem document -- `urn:rigrun:error:sandbox:unavailable` when the
// container engine is down, `urn:rigrun:error:model:not_ready` when a model is
// loading -- and this one answers the same thing a TYPO answers.
//
// That is the whole row. "Image generation is not configured on this machine"
// and "you spelled the route wrong" are different facts with different
// remedies, and a bare 404 makes them indistinguishable to the client AND to
// the person reading the screen. A renderer cannot offer a control for a
// condition it cannot name.
//
// WHY A NAMESPACE HANDLER RATHER THAN A CHECK INSIDE EACH ROUTE. Because the
// routes do not exist. `imagegenapi.NewService(...).RegisterRoutes(mux)` is
// inside `if imagegenSvc != nil`, so there is no handler to add a check to --
// the condition is decided at wiring time, one frame above every handler. The
// answer has to be registered by the same `if`, on its `else`.
//
// AND IT IS A CLASS, NOT ONE ROUTE. `cmd/serve` registers four namespaces
// conditionally. Each one, when its condition is false, has answered `404 page
// not found` for its whole life. This constructor plus RegisterUnavailable is
// the general form, so the next conditional namespace inherits the behaviour
// instead of re-deciding it.
//
// THE DETAIL CARRIES NO HOMEWORK, which is the point of the row it belongs to.
// It does not name a product to install, a port to open or a page to visit --
// it says which capability is absent and what the rest of the product still
// does. The URN is the machine-readable half the renderer keys a control off;
// the English is the fallback for a client that does not know the URN, exactly
// as ProblemModelCannotSeeImages argues.

// CapabilityUnavailableType is the RFC 7807 type a client matches on to
// distinguish "this build has no such capability here" from "no such route".
const CapabilityUnavailableType = "urn:rigrun:error:capability:not_configured"

// ProblemCapabilityUnavailable is the answer for a request to a capability
// this server did not wire up.
//
// 501 NOT IMPLEMENTED rather than 404 or 503, and the choice is the row:
//
//	404 says the URL is wrong. It is not; the route is correct and the
//	    capability behind it is absent, which is what the old answer could
//	    not express.
//	503 says try again shortly. Nothing about waiting will make an
//	    unconfigured backend appear, so a Retry-After would be a lie.
//	501 says this server does not implement this, which is precisely true
//	    and is the one status whose semantics already mean "the route is
//	    real, the capability is not here".
//
// `capability` is what a person would call it ("Image generation"), and
// `stillWorks` names what the product can do instead -- empty when there is
// genuinely nothing, rather than an invented consolation.
func ProblemCapabilityUnavailable(capability, stillWorks, instance string) *ProblemDetails {
	detail := capability + " is not set up on this machine, so RigRun did not start it. " +
		"The request reached the right address; there is nothing behind it here."
	if s := strings.TrimSpace(stillWorks); s != "" {
		detail += " " + s
	}
	return &ProblemDetails{
		Type:     CapabilityUnavailableType,
		Title:    capability + " Is Not Set Up",
		Status:   http.StatusNotImplemented,
		Detail:   detail,
		Instance: instance,
	}
}

// RegisterUnavailable claims a route PREFIX for a capability that was not
// wired up, so every path under it answers a typed problem instead of the
// default mux's plain-text 404.
//
// Call it from the `else` of the same condition that decides whether to
// register the real routes. Registering both is a mux conflict and will panic
// at startup, which is the correct failure: two answers for one prefix is a
// wiring bug that must not reach a user.
//
// The prefixes must end in "/" -- that is what makes them SUBTREE patterns in
// net/http's mux, so `/v1/imagegen/anything` is covered. A prefix without the
// trailing slash matches one exact path and would leave every other route in
// the namespace still answering the bare 404, which is the defect with a
// smaller blast radius rather than a fix.
func RegisterUnavailable(mux *http.ServeMux, capability, stillWorks string, prefixes ...string) {
	for _, prefix := range prefixes {
		if !strings.HasSuffix(prefix, "/") {
			// A programming error, not a runtime condition. Panicking at
			// wiring time is loud and happens on every start; silently
			// registering the wrong pattern happens once and is found by a
			// user.
			panic("httputil.RegisterUnavailable: prefix must end in a slash to match a subtree: " + prefix)
		}
		answer := func(w http.ResponseWriter, r *http.Request) {
			instance := ""
			if r != nil && r.URL != nil {
				instance = r.URL.Path
			}
			WriteProblem(w, ProblemCapabilityUnavailable(capability, stillWorks, instance))
		}
		mux.HandleFunc(prefix, answer)
		// The COLLECTION path too. net/http treats "/v1/files/" as a subtree
		// and "/v1/files" as one exact path, and they are different patterns:
		// fileapi registers `GET /v1/files` (list) alongside
		// `GET /v1/files/{id}`, so a subtree registration alone would leave
		// the list endpoint answering the same bare 404 this exists to
		// remove. Found by reading the routes rather than by assuming the
		// shape -- the imagegen namespace has no bare form and fileapi does.
		mux.HandleFunc(strings.TrimSuffix(prefix, "/"), answer)
	}
}
