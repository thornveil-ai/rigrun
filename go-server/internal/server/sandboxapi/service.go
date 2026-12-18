// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package sandboxapi provides the extracted Sandbox v1 HTTP service.
//
// Handlers were originally on the monolithic *Server struct in
// sandbox_handlers.go.  The sandboxManager and sandboxPool fields remain
// on *Server so that codegen_handler.go can still call s.getSandboxManager().
// This extracted service receives its own direct references via the
// constructor.
package sandboxapi

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/envutil"
	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/sandbox"
	"github.com/thornveil-ai/rigrun/internal/server"
	"github.com/thornveil-ai/rigrun/internal/streaming"
)

// maxRequestBodySize is the IL5 security limit for request bodies (1 MiB).
const maxRequestBodySize = 1 << 20

// SERVICE

// SandboxManager is everything these handlers ask of a sandbox backend.
//
// P0-144. It exists because service_test.go could not construct a *Service at
// all: the field was the concrete *sandbox.Manager, whose every method shells
// out to the `docker` CLI. The test's answer was a `patchedService` that
// REIMPLEMENTED handleCreate, handleListFiles and handleDelete against an
// in-memory map — three copies of the product, asserted against themselves. The
// shipped handlers could have been deleted outright and TestCreateSandbox,
// TestCreateSandboxMissingConversationID, TestListSandboxFiles and
// TestDeleteSandbox would all still have passed.
//
// That is not a hypothetical: the copy had ALREADY diverged. It defaulted a
// missing classification to "UNCLASSIFIED" — the exact behaviour P3-217 removed
// from the real handler for handing the most permissive tier to a caller that
// expressed no marking — and it wrote plain `http.Error` text where the real
// handler writes RFC 7807 problem documents. A test asserting a 400 from its
// own copy says nothing about the 400 the product returns, or whether it
// returns one.
//
// The set is exactly the methods the handlers call, so a fake cannot be
// "complete" while the handlers use something it does not have.
//
// FINISH.md P0-353 added IsAvailable. The set used to be exactly the methods
// the handlers CALL, and that turned out to be one method short of the set the
// handlers NEED: eight refusal branches below asked `mgr == nil`, which is a
// question about wiring, when the question they exist to answer is whether
// Docker is reachable. *sandbox.Manager has answered the second question since
// manager.go:90 and codegen_handler.go:103 has been asking it the whole time —
// sandboxapi was the one consumer that had defined the seam too narrowly to
// ask. So the seam includes it now: a backend that cannot say whether it is
// usable cannot be refused on, and a refusal that cannot fire is not a refusal.
type SandboxManager interface {
	// ContainerEngine reports whether this backend can actually run a
	// container right now, in THREE values.
	//
	// FINISH.md P0-1500. This was `IsAvailable() bool`, and the bool merged two
	// states that need different words: EngineUnreachable is a fact about the
	// machine ("there is no container engine answering here") and EngineUnknown
	// is a fact about this server ("it asked and got nothing back"). Every
	// route here refuses for both — that part was already right, and is why
	// this package was not the security half of the row — but it refused with a
	// sentence that CLAIMED the first one. A refusal that misdescribes why is
	// the same defect as a verdict that misdescribes what, one surface further
	// out, and this package exists because of P0-194.
	ContainerEngine() sandbox.EngineStatus

	CreateSandbox(conversationID, classification string, config sandbox.SandboxConfig) (*sandbox.Sandbox, error)
	GetSandbox(id string) (*sandbox.Sandbox, error)
	StopSandbox(id string) error
	ExecuteCode(sandboxID string, req sandbox.ExecRequest) (*sandbox.ExecResult, error)
	ExecuteCodeStream(sandboxID string, req sandbox.ExecRequest, onOutput func(stream string, data string)) error
	UploadFile(sandboxID string, name string, content []byte) error
	ListOutputFiles(sandboxID string) ([]sandbox.OutputFile, error)
	DownloadFile(sandboxID, path string) ([]byte, error)
}

// Compile-time proof that the real manager still satisfies the seam. Without
// it, a method renamed on *sandbox.Manager would only be caught at the single
// call site in cmd/serve, and a test double could drift from the real thing
// while both still compiled.
var _ SandboxManager = (*sandbox.Manager)(nil)

// Service provides Sandbox v1 HTTP handlers.
type Service struct {
	manager SandboxManager
	pool    *sandbox.Pool
}

// unavailableProblem is the one refusal document every route in this file
// writes when container isolation cannot be provided.
//
// FINISH.md P0-353 and P0-194. What it replaced, measured on a box with the
// daemon stopped, was Docker's own stderr forwarded to the user inside an HTTP
// 500: an `open //./pipe/docker_engine` named-pipe path, `exit status 127`,
// and `Run 'docker run --help' for more information`. Three things wrong at
// once — a 500 for a condition the server knew about before the request
// arrived, a third party's internal diagnostics shown to a user, and a
// terminal instruction, which this product does not issue.
//
// The replacement text obeys the owner's rule for a degraded capability: say
// that it is degraded, say what that costs, and hand over no homework. It does
// NOT name Docker as something to go and install, because RigRun cannot
// install it and telling a user to is the punt-out P0-194 forbids. It names
// sandbox.host_execution because that is the setting that decides what still
// works, and it is reachable in the app.
func unavailableProblem(declined string) *httputil.ProblemDetails {
	return &httputil.ProblemDetails{
		Type:   "urn:rigrun:error:sandbox:unavailable",
		Title:  "Container Isolation Unavailable",
		Status: http.StatusServiceUnavailable,
		Detail: "Container isolation is not running on this machine, so " + declined +
			". Nothing was executed by this request. Code can still run without a container, " +
			"but on this machine rather than inside one — a weaker boundary, which is why it is " +
			"allowed only for the classifications sandbox.host_execution permits (UNCLASSIFIED " +
			"by default; SECRET and above never).",
	}
}

// unknownIsolationProblem is the SAME refusal for a different reason, and the
// reason is the whole point of it existing separately.
//
// FINISH.md P0-1500. Both states decline the request, so it would have been
// easy to leave one sentence covering them — which is what was here, and it
// said "Container isolation is not running on this machine". That is a claim
// about the user's computer, and when the engine has merely gone quiet it is a
// claim this server cannot support. It also reads as permanent, so a user with
// a container engine that is briefly busy is told to stop expecting isolation
// when the honest answer is "ask again".
func unknownIsolationProblem(declined string) *httputil.ProblemDetails {
	return &httputil.ProblemDetails{
		Type:   "urn:rigrun:error:sandbox:isolation_unknown",
		Title:  "Container Isolation Could Not Be Determined",
		Status: http.StatusServiceUnavailable,
		Detail: "This machine's container engine did not answer, so RigRun does not know whether " +
			"your code would be isolated and " + declined +
			". Nothing was executed by this request. Try again — the check usually answers in well " +
			"under a second.",
	}
}

// refuseIfUnavailable writes the 503 and reports true when the caller should
// stop. One place, so a route added later cannot answer this condition
// differently — and so the predicate is "can this backend run a container",
// not "was a manager wired in".
//
// P0-1500: still one predicate and still one place, but two sentences, because
// the two states it refuses are not the same fact. Retry-After is set on the
// unknown one only: a machine with no container engine will not grow one in a
// second, and telling a client to retry that forever is how a product teaches
// people to ignore it (P3-215's shape, in an error document).
func (svc *Service) refuseIfUnavailable(w http.ResponseWriter, declined string) bool {
	if svc.manager == nil {
		httputil.WriteProblem(w, unavailableProblem(declined))
		return true
	}
	switch svc.manager.ContainerEngine() {
	case sandbox.EngineReachable:
		return false
	case sandbox.EngineUnknown:
		w.Header().Set("Retry-After", "1")
		httputil.WriteProblem(w, unknownIsolationProblem(declined))
	default:
		httputil.WriteProblem(w, unavailableProblem(declined))
	}
	return true
}

// NewService creates a new Sandbox v1 service.
//
// A nil manager is the "Docker unavailable" case and every handler answers 503
// for it; see RegisterRoutes. Since P0-353 so is a NON-nil manager whose
// IsAvailable() is false, which is the case that actually ships: cmd/serve
// always constructs a manager and passes it in regardless of whether Docker
// answered, so `mgr == nil` was never the live predicate.
func NewService(mgr SandboxManager, pool *sandbox.Pool) *Service {
	// A (*sandbox.Manager)(nil) stored in an interface is NOT == nil, so every
	// `if mgr == nil` 503 branch below would be skipped on the way to a nil
	// dereference inside the manager. The seam introduced that trap, so the
	// seam closes it — once, here, rather than at eight call sites that would
	// each have to remember. TestTypedNilManagerIsStillNoManager holds this.
	if m, ok := mgr.(*sandbox.Manager); ok && m == nil {
		mgr = nil
	}
	return &Service{
		manager: mgr,
		pool:    pool,
	}
}

// RegisterRoutes registers all Sandbox v1 routes on the given mux.
//
// P0-81: every route here was behind the global JWT middleware and NOTHING
// else. No scope. Meanwhile fileapi gates an upload behind "files" and authapi
// gates a key behind "apikeys" — so uploading a JPEG needed a scope and
// executing arbitrary Python inside a container did not.
//
// The container is a genuine boundary (--network none, read-only rootfs, a pids
// limit) and that is precisely why the routes deserve a gate rather than excuse
// them from one: a boundary that contains the CODE says nothing about who may
// ask for code to be run, how much CPU they may spend, or what they may write
// into a shared volume. Isolation is not authorization.
//
// The scope is "tools", the same one POST /v1/tools/{name}/execute requires,
// because from a caller's point of view these are the same capability reached
// two ways — and the finding this file is answering is a product that let one
// spelling of a capability past a control the other spelling had to satisfy.
func (svc *Service) RegisterRoutes(mux *http.ServeMux) {
	// The gate. Named rather than repeated so that a route added below without
	// it reads as an omission instead of as a style choice.
	sandboxScope := httputil.RequireScopeOrAdmin("tools")

	// T-15: Per-user rate limit for sandbox creation (5 per minute)
	sandboxLimiter := server.NewRateLimiter(5, time.Minute)
	mux.Handle("POST /v1/sandbox", sandboxScope(
		server.RateLimitMiddleware(sandboxLimiter)(http.HandlerFunc(svc.handleCreateSandbox))))

	mux.Handle("POST /v1/sandbox/{id}/exec", sandboxScope(http.HandlerFunc(svc.handleSandboxExec)))
	mux.Handle("POST /v1/sandbox/{id}/exec/stream", sandboxScope(http.HandlerFunc(svc.handleSandboxExecStream)))
	mux.Handle("POST /v1/sandbox/{id}/upload", sandboxScope(http.HandlerFunc(svc.handleSandboxUpload)))
	mux.Handle("GET /v1/sandbox/{id}/files", sandboxScope(http.HandlerFunc(svc.handleSandboxListFiles)))
	mux.Handle("GET /v1/sandbox/{id}/files/{name...}", sandboxScope(http.HandlerFunc(svc.handleSandboxDownloadFile)))
	mux.Handle("DELETE /v1/sandbox/{id}", sandboxScope(http.HandlerFunc(svc.handleDeleteSandbox)))
}

// REQUEST / RESPONSE TYPES

// CreateSandboxRequest is the request body for POST /v1/sandbox.
type CreateSandboxRequest struct {
	ConversationID string `json:"conversation_id"`
	// Classification is REQUIRED. P3-217: it used to default to UNCLASSIFIED
	// when omitted, which handed the most permissive tier -- network access, and
	// eligibility for host execution -- to a caller that expressed no marking at
	// all. Absence is refused; "UNCLASSIFIED" must be said out loud.
	Classification string `json:"classification"`
	Image          string `json:"image,omitempty"`
	Memory         string `json:"memory,omitempty"`
	CPUs           string `json:"cpus,omitempty"`
	Timeout        int    `json:"timeout,omitempty"` // seconds
}

// CreateSandboxResponse is the response body for POST /v1/sandbox.
type CreateSandboxResponse struct {
	SandboxID      string `json:"sandbox_id"`
	ContainerID    string `json:"container_id"`
	Status         string `json:"status"`
	Classification string `json:"classification"`
	NetworkMode    string `json:"network_mode"`
}

// SandboxExecRequest is the request body for POST /v1/sandbox/{id}/exec.
type SandboxExecRequest struct {
	Code     string   `json:"code"`
	Language string   `json:"language"` // "python" or "javascript"
	Timeout  int      `json:"timeout"`  // seconds, max 300
	Files    []string `json:"files,omitempty"`
}

// SandboxExecResponse is the response body for POST /v1/sandbox/{id}/exec.
type SandboxExecResponse struct {
	ExitCode    int                  `json:"exit_code"`
	Stdout      string               `json:"stdout"`
	Stderr      string               `json:"stderr"`
	OutputFiles []sandbox.OutputFile `json:"output_files,omitempty"`
	DurationMs  int64                `json:"duration_ms"`
	Truncated   bool                 `json:"truncated"`
}

// HELPERS

// getUserID extracts the current user ID from the request.
//
// SECURITY: Reads user ID from the authenticated JWT subject claim in the
// request context. Falls back to X-User-ID header only when BOTH
// RIGRUN_DEV_MODE and RIGRUN_ALLOW_HEADER_AUTH are set.
// Returns "" when no identity is available (unauthenticated).
func getUserID(r *http.Request) string {
	if claims := httputil.ClaimsFromContext(r.Context()); claims != nil && claims.Subject != "" {
		return claims.Subject
	}
	// T-10: Header-based identity requires BOTH dev mode AND explicit allow flag.
	// M-7: Further restricted to localhost-only to prevent remote bypass.
	if envutil.OptIn("RIGRUN_DEV_MODE") && envutil.OptIn("RIGRUN_ALLOW_HEADER_AUTH") {
		if hdr := r.Header.Get("X-User-ID"); hdr != "" {
			clientIP := server.GetClientIP(r)
			if clientIP == "127.0.0.1" || clientIP == "::1" || clientIP == "localhost" {
				log.Printf("SECURITY_WARNING | user_id from header (dev mode + header auth enabled + localhost) path=%s", r.URL.Path)
				return hdr
			}
			log.Printf("SECURITY_BLOCKED | header auth rejected for non-localhost ip=%s path=%s", clientIP, r.URL.Path)
		}
	}
	return ""
}

// checkSandboxOwnership verifies the requesting user owns the sandbox.
// Returns true if access is allowed, or writes a 403 and returns false.
func (svc *Service) checkSandboxOwnership(w http.ResponseWriter, r *http.Request, sb *sandbox.Sandbox) bool {
	userID := getUserID(r)
	if userID == "" {
		// No authenticated user — allow (auth middleware handles access control)
		return true
	}
	if sb.CreatedBy == "" {
		// Legacy sandbox without ownership info — allow
		return true
	}
	if sb.CreatedBy != userID {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "urn:rigrun:error:authorization:forbidden",
			Title:  "Forbidden",
			Status: http.StatusForbidden,
			Detail: "You do not have permission to access this sandbox.",
		})
		return false
	}
	return true
}

// truncateContainerID returns first 12 chars of a container ID.
func truncateContainerID(id string) string {
	if len(id) > 12 {
		return id[:12]
	}
	return id
}

// emitSSEEvent sends a named SSE event for sandbox execution progress.
// P0-212: it rolls the write deadline forward BEFORE writing. Without that,
// every frame this function emits races an absolute deadline measured from
// the start of the request, and a long execution dies mid-output.
func emitSSEEvent(w http.ResponseWriter, flusher http.Flusher, eventName string, data map[string]interface{}) error {
	jsonData, err := json.Marshal(data)
	if err != nil {
		return err
	}
	streaming.ExtendWriteDeadline(w)
	if _, err := fmt.Fprintf(w, "event: %s\ndata: %s\n\n", eventName, jsonData); err != nil {
		return err
	}
	flusher.Flush()
	return nil
}

// POST /v1/sandbox — Create sandbox

func (svc *Service) handleCreateSandbox(w http.ResponseWriter, r *http.Request) {
	mgr := svc.manager

	r.Body = http.MaxBytesReader(w, r.Body, maxRequestBodySize)

	var req CreateSandboxRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "about:blank",
			Title:  "Invalid Request",
			Status: http.StatusBadRequest,
			Detail: "Request body must be valid JSON: " + err.Error(),
		})
		return
	}

	if req.ConversationID == "" {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "about:blank",
			Title:  "Invalid Request",
			Status: http.StatusBadRequest,
			Detail: "conversation_id is required",
		})
		return
	}

	// P3-217: an absent marking is absent, not UNCLASSIFIED.
	//
	// This used to read `if classification == "" { classification =
	// "UNCLASSIFIED" }`, which is the same defect as httputil.GetUserID
	// returning "anonymous": a request that carried NO decision was given a
	// concrete value, and the value it was given was the most permissive one
	// available. That marking is not cosmetic here -- it is the input to
	// sandbox.SecurityArgsForClassification, where tierUnclassified is the tier
	// that gets `--network bridge`, and to
	// AuthorizeHostExecutionForClassification, the gate on running
	// caller-supplied code in a process on this machine. So a caller that said
	// nothing about classification was granted network access and host
	// execution on the strength of a default it never asked for.
	//
	// classifyForExecution already blocks an UNKNOWN marking fail-closed.
	// Absence was the one input treated more leniently than a marking nobody
	// recognises, which is exactly backwards.
	//
	// This does NOT backfill from anywhere -- not from the conversation, not
	// from a header. 33B's export gate established that a marking is not
	// invented on read, and inventing one here would be the same mistake with
	// a container attached. The client states the marking or gets a 400 saying
	// so.
	classification := strings.TrimSpace(req.Classification)
	if classification == "" {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "about:blank",
			Title:  "Invalid Request",
			Status: http.StatusBadRequest,
			Detail: "classification is required: a sandbox runs caller-supplied code, and the marking decides whether it gets network access and whether it may run on the host at all. Send \"UNCLASSIFIED\" explicitly if that is the intent.",
		})
		return
	}

	// T-14: Validate sandbox request parameters.
	//
	// FINISH.md P3-1860. THE LIST USED TO NAME NEITHER OF THE REAL IMAGES. It
	// admitted `rigrun/sandbox-python:latest` and `rigrun/sandbox-node:latest`
	// -- two names that appear NOWHERE else in this repository, are built by
	// nothing, and are served by no registry -- and it did NOT admit
	// `rigrun-sandbox:latest`, which is the image the product actually runs.
	//
	// It passed every test because `""` is also allowed and no caller in this
	// tree sends `image` at all, so only the default path was ever exercised.
	// The named entries were therefore a reachable path to a GUARANTEED
	// failure: a caller taking the allowlist at its word and asking for one of
	// them reached `docker run`, which answered
	//
	//     pull access denied for rigrun/sandbox-python, repository does not exist
	//
	// while a caller naming the image this server ships got a 400 telling them
	// it was not allowed.
	//
	// DERIVED, NOT RESTATED. The list is built from sandbox.DefaultImageName so
	// it cannot drift from the thing it is describing -- the drift is what
	// produced the four spellings this row counts.
	//
	// The public base images are gone too, and that is the round-trip rule
	// rather than tidiness: `python:3.12-slim` and `node:20-slim` have never
	// been started under this product's hardening (--read-only, --cap-drop ALL,
	// --user 1000:1000, a tmpfs over the work dir) and no completed execution
	// through any of them exists anywhere in this repository. An image is
	// offered when a round-trip through it has been proven, and not before.
	allowedImages := map[string]bool{
		"":                       true, // default; resolves to DefaultImageName
		sandbox.DefaultImageName: true,
	}
	if req.Image != "" && !allowedImages[req.Image] {
		allowed := make([]string, 0, len(allowedImages))
		for name := range allowedImages {
			if name != "" {
				allowed = append(allowed, strconv.Quote(name))
			}
		}
		sort.Strings(allowed)
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "about:blank",
			Title:  "Invalid Request",
			Status: http.StatusBadRequest,
			// The allowed names are NAMED. A refusal that says only "not in
			// the allowed image list" is the shape that let two fictional
			// entries sit here unread for the life of the file.
			Detail: fmt.Sprintf("image %q is not one this server can run. Allowed: %s, or omit the field to use the default.",
				req.Image, strings.Join(allowed, ", ")),
		})
		return
	}

	// Validate memory cap (max 2GB)
	if req.Memory != "" {
		mem := req.Memory
		if strings.HasSuffix(mem, "g") || strings.HasSuffix(mem, "G") {
			// e.g. "2g" or "2G" — check numeric value
			numStr := strings.TrimRight(mem, "gGmMbB")
			if num, err := strconv.Atoi(numStr); err != nil || num > 2 {
				httputil.WriteProblem(w, &httputil.ProblemDetails{
					Type:   "about:blank",
					Title:  "Invalid Request",
					Status: http.StatusBadRequest,
					Detail: "memory must not exceed 2g",
				})
				return
			}
		}
	}

	// Validate CPUs cap (max 4)
	if req.CPUs != "" {
		if cpuVal, err := strconv.ParseFloat(req.CPUs, 64); err != nil || cpuVal > 4.0 || cpuVal <= 0 {
			httputil.WriteProblem(w, &httputil.ProblemDetails{
				Type:   "about:blank",
				Title:  "Invalid Request",
				Status: http.StatusBadRequest,
				Detail: "cpus must be between 0 and 4",
			})
			return
		}
	}

	// Validate timeout cap (max 600 seconds / 10 minutes)
	if req.Timeout > 600 {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "about:blank",
			Title:  "Invalid Request",
			Status: http.StatusBadRequest,
			Detail: "timeout must not exceed 600 seconds",
		})
		return
	}

	// Build config from request (with defaults)
	config := sandbox.DefaultSandboxConfig()
	if req.Image != "" {
		config.Image = req.Image
	}
	if req.Memory != "" {
		config.Memory = req.Memory
	}
	if req.CPUs != "" {
		config.CPUs = req.CPUs
	}
	if req.Timeout > 0 {
		config.Timeout = time.Duration(req.Timeout) * time.Second
	}

	// Availability is asked HERE rather than at the top of the handler, and the
	// order is load-bearing: 400 is a statement about the REQUEST and 503 about
	// the SERVER, so a malformed request has to be told it is malformed even on
	// a machine that could not have served a well-formed one. Checking first
	// broke TestAbsentClassificationIsRefusedNotDefaulted -- on every laptop
	// without Docker, P3-217's "an absent marking is refused" answered 503 and
	// the caller never learned its request carried no classification. A
	// degradation must not swallow a security contract.
	if svc.refuseIfUnavailable(w, "no sandbox was created") {
		return
	}

	// Use pool if available, otherwise direct creation
	var sb *sandbox.Sandbox
	var err error

	if svc.pool != nil {
		sb, err = svc.pool.Acquire(req.ConversationID, classification)
	} else {
		sb, err = mgr.CreateSandbox(req.ConversationID, classification, config)
	}

	// Set ownership to requesting user
	if sb != nil {
		userID := getUserID(r)
		if userID != "" {
			sb.CreatedBy = userID
		}
	}

	if err != nil {
		log.Printf("SANDBOX_CREATE_ERROR | conversation=%s error=%v", req.ConversationID, err)

		// FINISH.md P0-1631. THE CASE EVERY USER OF THIS PRODUCT HIT, and the
		// one whose refusal document was Docker's stderr.
		//
		// Before image.go this branch was unreachable because nothing knew the
		// image was missing: the create shelled out, Docker answered "pull
		// access denied for rigrun-sandbox, repository does not exist ... Run
		// 'docker run --help' for more information", and `Detail: err.Error()`
		// below forwarded all of it — a third party's diagnostics and a
		// terminal instruction — inside an HTTP 500, for a condition the server
		// knew about before the request arrived.
		//
		// It is a DIFFERENT DOCUMENT from unavailableProblem for the reason
		// P0-1500 gives for splitting that one: both refuse, and they are not
		// the same fact. "This machine cannot run containers" is a claim about
		// the user's computer. "RigRun is still preparing the container" is a
		// claim about RigRun, it is true for about 91 seconds once per machine,
		// and it resolves itself.
		if errors.Is(err, sandbox.ErrImageAbsent) {
			w.Header().Set("Retry-After", "30")
			httputil.WriteProblem(w, &httputil.ProblemDetails{
				Type:   "urn:rigrun:error:sandbox:preparing",
				Title:  "Container Still Being Prepared",
				Status: http.StatusServiceUnavailable,
				Detail: "RigRun is preparing the container it runs code in. This happens once on " +
					"this machine, takes a minute or two, and needs nothing from you. Nothing was " +
					"executed by this request.",
			})
			return
		}

		// FINISH.md P0-2083 -- A REFUSAL DOCUMENT WRITTEN FOR ONE CAUSE LEAVES
		// err.Error() STANDING FOR ALL THE OTHERS.
		//
		// P0-1631 closed ErrImageAbsent above with a written document and the
		// row was marked done. Every OTHER create failure still ended at
		// `Detail: err.Error()`, and CreateSandbox wrapped the engine's raw
		// stderr into that error -- so `pull access denied ... Run 'docker run
		// --help' for more information` travelled inside an HTTP 500. The fix
		// is not one more branch: it is enumerating the causes CreateSandbox
		// can actually return, which is what the row asked for.
		//
		// The full set, read off internal/sandbox/manager.go's CreateSandbox:
		//
		//	ErrImageAbsent            handled above, 503 + a written document
		//	ErrEngineNoAnswer         the engine did not reply inside 30 s
		//	ErrEngineRefused          the engine replied and declined
		//	"classification policy: " SecurityArgsForClassification, first-party
		//	"sandbox limit reached"   this product's own limit, first-party
		//	entropy failure           generateSandboxID; rare and ours
		//
		// The two first-party classes keep forwarding their text, because those
		// sentences are written in this repository and are the most useful
		// thing to say. The two ENGINE classes get documents. The default arm
		// no longer forwards anything: an error nobody anticipated is exactly
		// the one most likely to carry a stranger's words.
		switch {
		case errors.Is(err, sandbox.ErrEngineNoAnswer):
			// Not a verdict about the machine. P0-1500's distinction, carried
			// to the user: a non-answer is a timeout, and a container may even
			// now be starting.
			w.Header().Set("Retry-After", "10")
			httputil.WriteProblem(w, &httputil.ProblemDetails{
				Type:   "urn:rigrun:error:sandbox:engine_no_answer",
				Title:  "Container Engine Did Not Answer",
				Status: http.StatusServiceUnavailable,
				Detail: "RigRun asked the container engine to start a container and got no " +
					"reply within 30 seconds. Nothing was executed, and this is not a " +
					"statement that containers are unavailable on this machine -- the " +
					"engine may still be starting. The same request will work once it " +
					"answers.",
			})
			return

		case errors.Is(err, sandbox.ErrEngineRefused):
			// The engine answered and declined. The reason is real diagnostic
			// information and it belongs in the log, which already has it
			// (SANDBOX_CREATE_REFUSED): it is a third party's text, it can name
			// internal paths, and it ends in a terminal instruction.
			httputil.WriteProblem(w, &httputil.ProblemDetails{
				Type:   "urn:rigrun:error:sandbox:engine_refused",
				Title:  "Container Could Not Be Started",
				Status: http.StatusServiceUnavailable,
				Detail: "The container engine on this machine declined to start the " +
					"container RigRun runs code in. Nothing was executed and nothing is " +
					"wrong with the code that was sent. Settings -> Capabilities reports " +
					"what RigRun last observed about containers here.",
			})
			return

		case strings.Contains(err.Error(), "classification") || strings.Contains(err.Error(), "not permitted"):
			httputil.WriteProblem(w, &httputil.ProblemDetails{
				Type:   "urn:rigrun:error:sandbox:create_failed",
				Title:  "Sandbox Creation Failed",
				Status: http.StatusForbidden,
				Detail: err.Error(),
			})
			return

		case strings.Contains(err.Error(), "limit reached"):
			httputil.WriteProblem(w, &httputil.ProblemDetails{
				Type:   "urn:rigrun:error:sandbox:create_failed",
				Title:  "Sandbox Creation Failed",
				Status: http.StatusTooManyRequests,
				Detail: err.Error(),
			})
			return

		default:
			// The cause is in SANDBOX_CREATE_ERROR above, logged before this
			// switch. It is deliberately not repeated here: this arm is reached
			// by errors nobody enumerated, and an unenumerated error is the one
			// most likely to be a stranger's.
			httputil.WriteProblem(w, &httputil.ProblemDetails{
				Type:   "urn:rigrun:error:sandbox:create_failed",
				Title:  "Sandbox Creation Failed",
				Status: http.StatusInternalServerError,
				Detail: "RigRun could not create the container for this request, and nothing " +
					"was executed. This is not a problem with the code that was sent.",
			})
			return
		}
	}

	log.Printf("AUDIT | action=sandbox.create user=%s sandbox_id=%s conversation=%s classification=%s",
		getUserID(r), sb.ID, req.ConversationID, sb.Classification)

	httputil.WriteJSON(w, http.StatusCreated, CreateSandboxResponse{
		SandboxID:      sb.ID,
		ContainerID:    truncateContainerID(sb.ContainerID),
		Status:         sb.Status,
		Classification: sb.Classification,
		NetworkMode:    sb.Config.NetworkMode,
	})
}

// POST /v1/sandbox/{id}/exec — Execute code

func (svc *Service) handleSandboxExec(w http.ResponseWriter, r *http.Request) {
	mgr := svc.manager
	sandboxID := r.PathValue("id")
	if sandboxID == "" {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "about:blank",
			Title:  "Invalid Request",
			Status: http.StatusBadRequest,
			Detail: "sandbox ID is required",
		})
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, maxRequestBodySize)

	var req SandboxExecRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "about:blank",
			Title:  "Invalid Request",
			Status: http.StatusBadRequest,
			Detail: "Request body must be valid JSON: " + err.Error(),
		})
		return
	}

	if req.Code == "" {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "about:blank",
			Title:  "Invalid Request",
			Status: http.StatusBadRequest,
			Detail: "code is required",
		})
		return
	}

	if req.Language == "" {
		req.Language = "python"
	}

	// Enforce timeout limits
	if req.Timeout <= 0 {
		req.Timeout = 60
	}
	if req.Timeout > 300 {
		req.Timeout = 300
	}

	// Look up the sandbox to get its classification for validation
	// Availability is asked after the request has been checked for shape and
	// before the first call into the backend. See handleCreateSandbox: 400 is
	// about the request, 503 about the server, and a degradation must not
	// swallow a request-validation contract.
	if svc.refuseIfUnavailable(w, "the code was not run in one") {
		return
	}

	sb, err := mgr.GetSandbox(sandboxID)
	if err != nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "urn:rigrun:error:sandbox:not_found",
			Title:  "Sandbox Not Found",
			Status: http.StatusNotFound,
			Detail: err.Error(),
		})
		return
	}

	// Ownership check
	if !svc.checkSandboxOwnership(w, r, sb) {
		return
	}

	// Validate code before execution
	if err := sandbox.ValidateCode(req.Code, req.Language, sb.Classification); err != nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "urn:rigrun:error:sandbox:validation_failed",
			Title:  "Code Validation Failed",
			Status: http.StatusBadRequest,
			Detail: err.Error(),
		})
		return
	}

	// Execute code
	execReq := sandbox.ExecRequest{
		Code:     req.Code,
		Language: req.Language,
		Timeout:  req.Timeout,
		Files:    req.Files,
	}

	log.Printf("AUDIT | action=sandbox.exec user=%s sandbox_id=%s language=%s", getUserID(r), sandboxID, req.Language)

	result, err := mgr.ExecuteCode(sandboxID, execReq)
	if err != nil {
		log.Printf("SANDBOX_EXEC_ERROR | id=%s error=%v", sandboxID, err)
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "urn:rigrun:error:sandbox:exec_failed",
			Title:  "Execution Failed",
			Status: http.StatusInternalServerError,
			Detail: err.Error(),
		})
		return
	}

	httputil.WriteJSON(w, http.StatusOK, SandboxExecResponse{
		ExitCode:    result.ExitCode,
		Stdout:      result.Stdout,
		Stderr:      result.Stderr,
		OutputFiles: result.OutputFiles,
		DurationMs:  result.Duration.Milliseconds(),
		Truncated:   result.Truncated,
	})
}

// POST /v1/sandbox/{id}/exec/stream — Execute code (SSE streaming)

func (svc *Service) handleSandboxExecStream(w http.ResponseWriter, r *http.Request) {
	mgr := svc.manager
	sandboxID := r.PathValue("id")
	if sandboxID == "" {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "about:blank",
			Title:  "Invalid Request",
			Status: http.StatusBadRequest,
			Detail: "sandbox ID is required",
		})
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, maxRequestBodySize)

	var req SandboxExecRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "about:blank",
			Title:  "Invalid Request",
			Status: http.StatusBadRequest,
			Detail: "Request body must be valid JSON: " + err.Error(),
		})
		return
	}

	if req.Code == "" {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "about:blank",
			Title:  "Invalid Request",
			Status: http.StatusBadRequest,
			Detail: "code is required",
		})
		return
	}

	if req.Language == "" {
		req.Language = "python"
	}
	if req.Timeout <= 0 {
		req.Timeout = 60
	}
	if req.Timeout > 300 {
		req.Timeout = 300
	}

	// Validate sandbox exists and get classification
	// Availability is asked after the request has been checked for shape and
	// before the first call into the backend. See handleCreateSandbox: 400 is
	// about the request, 503 about the server, and a degradation must not
	// swallow a request-validation contract.
	if svc.refuseIfUnavailable(w, "the code was not run in one") {
		return
	}

	sb, err := mgr.GetSandbox(sandboxID)
	if err != nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "urn:rigrun:error:sandbox:not_found",
			Title:  "Sandbox Not Found",
			Status: http.StatusNotFound,
			Detail: err.Error(),
		})
		return
	}

	// Ownership check
	if !svc.checkSandboxOwnership(w, r, sb) {
		return
	}

	// Validate code
	if err := sandbox.ValidateCode(req.Code, req.Language, sb.Classification); err != nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "urn:rigrun:error:sandbox:validation_failed",
			Title:  "Code Validation Failed",
			Status: http.StatusBadRequest,
			Detail: err.Error(),
		})
		return
	}

	// Set up SSE
	flusher, ok := w.(http.Flusher)
	if !ok {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(fmt.Errorf("streaming not supported")))
		return
	}

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	flusher.Flush()

	// P0-212: take this stream off the absolute WriteTimeout.
	//
	// req.Timeout is clamped to 300 seconds above -- the SAME value as
	// http.Server.WriteTimeout, which is measured from the start of the request
	// and therefore always expires first. A sandbox execution allowed to run for
	// its full permitted time could not deliver its own completion event.
	streaming.BeginStream(w, "sandbox-exec")

	start := time.Now()

	// The heartbeat ticker writes from a different goroutine than the exec
	// callback, so every frame goes through this mutex. Same mechanism and same
	// order as the chat handler: rearm, then write.
	var sseMu sync.Mutex
	emit := func(eventName string, data map[string]interface{}) error {
		sseMu.Lock()
		defer sseMu.Unlock()
		return emitSSEEvent(w, flusher, eventName, data)
	}

	// A compile step, a package install or a long computation produces NOTHING
	// on stdout for minutes at a time -- exactly the shape that killed chat.
	// Arming without this would be worse than leaving it alone: an armed
	// 90-second window with nothing to rearm it expires sooner than the 300s it
	// replaced.
	ctx := r.Context()
	heartbeatDone := make(chan struct{})
	heartbeatStopped := make(chan struct{})
	go func() {
		defer close(heartbeatStopped)
		defer func() {
			if rec := recover(); rec != nil {
				log.Printf("HEARTBEAT_PANIC | stream=sandbox-exec id=%s recovered=%v", sandboxID, rec)
			}
		}()
		ticker := time.NewTicker(streaming.DefaultHeartbeatInterval)
		defer ticker.Stop()
		for {
			select {
			case <-heartbeatDone:
				return
			case <-ctx.Done():
				return
			case <-ticker.C:
				sseMu.Lock()
				streaming.ExtendWriteDeadline(w)
				_, hbErr := fmt.Fprint(w, ": heartbeat\n\n")
				if hbErr == nil {
					flusher.Flush()
				}
				sseMu.Unlock()
				if hbErr != nil {
					return
				}
			}
		}
	}()
	// Stop the heartbeat and WAIT for it to be gone.
	//
	// close() alone only ASKS. A ticker already inside the locked write section
	// would finish that write after this handler had returned, against a
	// ResponseWriter net/http has taken back. The chat handler drains with a
	// bare mutex lock/unlock, which is sufficient THERE because it keeps writing
	// afterwards under the same mutex; these handlers return immediately, so
	// "idle" is not enough and they wait for the goroutine to exit.
	defer func() {
		close(heartbeatDone)
		<-heartbeatStopped
	}()

	// Emit sandbox_start event
	if err := emit("sandbox_start", map[string]interface{}{
		"sandbox_id": sandboxID,
		"language":   req.Language,
	}); err != nil {
		log.Printf("SANDBOX_STREAM_WRITE_ERR | id=%s event=sandbox_start err=%v", sandboxID, err)
		return
	}

	// Execute with streaming callback
	execReq := sandbox.ExecRequest{
		Code:     req.Code,
		Language: req.Language,
		Timeout:  req.Timeout,
		Files:    req.Files,
	}

	execErr := mgr.ExecuteCodeStream(sandboxID, execReq, func(stream, data string) {
		eventName := "sandbox_stdout"
		if stream == "stderr" {
			eventName = "sandbox_stderr"
		}
		if err := emit(eventName, map[string]interface{}{
			"sandbox_id": sandboxID,
			"data":       data,
		}); err != nil {
			log.Printf("SANDBOX_STREAM_WRITE_ERR | id=%s event=%s err=%v", sandboxID, eventName, err)
		}
	})

	duration := time.Since(start)

	if execErr != nil {
		if err := emit("sandbox_error", map[string]interface{}{
			"sandbox_id": sandboxID,
			"error":      execErr.Error(),
		}); err != nil {
			log.Printf("SANDBOX_STREAM_WRITE_ERR | id=%s event=sandbox_error err=%v", sandboxID, err)
		}
	}

	// List output files and emit events for each
	outputFiles, err := mgr.ListOutputFiles(sandboxID)
	if err == nil {
		for _, f := range outputFiles {
			if err := emit("sandbox_output", map[string]interface{}{
				"sandbox_id": sandboxID,
				"file":       f,
			}); err != nil {
				log.Printf("SANDBOX_STREAM_WRITE_ERR | id=%s event=sandbox_output err=%v", sandboxID, err)
			}
		}
	}

	// Emit completion
	exitCode := 0
	if execErr != nil {
		exitCode = 1
	}
	// The write that used to be guaranteed to fail on a long execution: it
	// happens LAST, after the absolute deadline had already passed.
	if err := emit("sandbox_complete", map[string]interface{}{
		"sandbox_id": sandboxID,
		"exit_code":  exitCode,
		"duration":   duration.Milliseconds(),
	}); err != nil {
		log.Printf("SANDBOX_STREAM_WRITE_ERR | id=%s event=sandbox_complete err=%v", sandboxID, err)
	}
}

// POST /v1/sandbox/{id}/upload — Upload file

func (svc *Service) handleSandboxUpload(w http.ResponseWriter, r *http.Request) {
	mgr := svc.manager
	sandboxID := r.PathValue("id")
	if sandboxID == "" {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "about:blank",
			Title:  "Invalid Request",
			Status: http.StatusBadRequest,
			Detail: "sandbox ID is required",
		})
		return
	}

	// Parse multipart form (max 50MB)
	if err := r.ParseMultipartForm(50 * 1024 * 1024); err != nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "about:blank",
			Title:  "Invalid Request",
			Status: http.StatusBadRequest,
			Detail: "Failed to parse multipart form: " + err.Error(),
		})
		return
	}

	file, header, err := r.FormFile("file")
	if err != nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "about:blank",
			Title:  "Invalid Request",
			Status: http.StatusBadRequest,
			Detail: "file field is required: " + err.Error(),
		})
		return
	}
	defer file.Close()

	// NOTE: This reads the entire file into memory (up to 50 MB). An
	// io.LimitReader caps the maximum allocation to prevent OOM from oversized
	// uploads, but for large files memory pressure is still significant.
	// TODO(perf): Stream the file directly to the sandbox filesystem via
	// io.Copy instead of buffering the full contents. Deferred because the
	// current UploadFile API accepts []byte; changing it to accept an
	// io.Reader requires coordinating with the sandbox manager interface.
	content, err := io.ReadAll(io.LimitReader(file, 50*1024*1024)) // 50MB limit matching multipart limit
	if err != nil {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	// Sanitize filename to prevent path traversal via crafted filenames.
	safeFilename := filepath.Base(header.Filename)

	// Availability is asked after the request has been checked for shape and
	// before the first call into the backend. See handleCreateSandbox: 400 is
	// about the request, 503 about the server, and a degradation must not
	// swallow a request-validation contract.
	if svc.refuseIfUnavailable(w, "the file was not uploaded into one") {
		return
	}

	if err := mgr.UploadFile(sandboxID, safeFilename, content); err != nil {
		log.Printf("SANDBOX_UPLOAD_ERROR | id=%s filename=%s error=%v", sandboxID, safeFilename, err)
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "urn:rigrun:error:sandbox:upload_failed",
			Title:  "Upload Failed",
			Status: http.StatusInternalServerError,
			Detail: err.Error(),
		})
		return
	}

	httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
		"sandbox_id": sandboxID,
		"filename":   safeFilename,
		"size_bytes": len(content),
		"uploaded":   true,
	})
}

// GET /v1/sandbox/{id}/files — List output files

func (svc *Service) handleSandboxListFiles(w http.ResponseWriter, r *http.Request) {
	mgr := svc.manager
	sandboxID := r.PathValue("id")
	if sandboxID == "" {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "about:blank",
			Title:  "Invalid Request",
			Status: http.StatusBadRequest,
			Detail: "sandbox ID is required",
		})
		return
	}

	// Availability is asked after the request has been checked for shape and
	// before the first call into the backend. See handleCreateSandbox: 400 is
	// about the request, 503 about the server, and a degradation must not
	// swallow a request-validation contract.
	if svc.refuseIfUnavailable(w, "there are no sandbox output files to list") {
		return
	}

	files, err := mgr.ListOutputFiles(sandboxID)
	if err != nil {
		status := http.StatusInternalServerError
		if strings.Contains(err.Error(), "not found") {
			status = http.StatusNotFound
		}
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "urn:rigrun:error:sandbox:list_files_failed",
			Title:  "List Files Failed",
			Status: status,
			Detail: err.Error(),
		})
		return
	}

	httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
		"sandbox_id": sandboxID,
		"files":      files,
	})
}

// GET /v1/sandbox/{id}/files/{name...} — Download output file

func (svc *Service) handleSandboxDownloadFile(w http.ResponseWriter, r *http.Request) {
	mgr := svc.manager
	sandboxID := r.PathValue("id")
	fileName := r.PathValue("name")
	if sandboxID == "" || fileName == "" {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "about:blank",
			Title:  "Invalid Request",
			Status: http.StatusBadRequest,
			Detail: "sandbox ID and file name are required",
		})
		return
	}

	// Get sandbox to determine workspace path
	// Availability is asked after the request has been checked for shape and
	// before the first call into the backend. See handleCreateSandbox: 400 is
	// about the request, 503 about the server, and a degradation must not
	// swallow a request-validation contract.
	if svc.refuseIfUnavailable(w, "there is no sandbox file to download") {
		return
	}

	sb, err := mgr.GetSandbox(sandboxID)
	if err != nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "urn:rigrun:error:sandbox:not_found",
			Title:  "Sandbox Not Found",
			Status: http.StatusNotFound,
			Detail: err.Error(),
		})
		return
	}

	// IL5 SECURITY: Prevent path traversal via "..", URL-encoded sequences, and
	// directory separators. Use filepath.Clean + prefix check to guarantee the
	// resolved path stays within the sandbox workspace root.
	decodedName := fileName
	// Block URL-encoded traversal sequences (e.g. %2e%2e%2f)
	if strings.Contains(decodedName, "%") {
		// Reject any percent-encoded characters outright — filenames must be literal
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "about:blank",
			Title:  "Invalid Request",
			Status: http.StatusBadRequest,
			Detail: "file name must not contain percent-encoded characters",
		})
		return
	}
	if strings.Contains(decodedName, "..") || strings.Contains(decodedName, "\\") {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "about:blank",
			Title:  "Invalid Request",
			Status: http.StatusBadRequest,
			Detail: "file name must not contain path traversal sequences or backslashes",
		})
		return
	}

	// Normalize and verify the path stays within the sandbox root
	sandboxRoot := filepath.Clean(sb.Config.WorkDir)
	filePath := filepath.Clean(filepath.Join(sandboxRoot, decodedName))
	if !strings.HasPrefix(filePath, sandboxRoot+string(os.PathSeparator)) && filePath != sandboxRoot {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "about:blank",
			Title:  "Invalid Request",
			Status: http.StatusBadRequest,
			Detail: "file path escapes sandbox root",
		})
		return
	}

	content, err := mgr.DownloadFile(sandboxID, filePath)
	if err != nil {
		log.Printf("SANDBOX_DOWNLOAD_ERROR | id=%s file=%s error=%v", sandboxID, fileName, err)
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "urn:rigrun:error:sandbox:download_failed",
			Title:  "Download Failed",
			Status: http.StatusInternalServerError,
			Detail: err.Error(),
		})
		return
	}

	// Set content type and disposition
	mimeType := sandbox.GuessMIMEType(fileName)
	w.Header().Set("Content-Type", mimeType)
	w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=%q", fileName))
	w.Header().Set("Content-Length", fmt.Sprintf("%d", len(content)))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(content)
}

// DELETE /v1/sandbox/{id} — Delete sandbox

func (svc *Service) handleDeleteSandbox(w http.ResponseWriter, r *http.Request) {
	mgr := svc.manager
	sandboxID := r.PathValue("id")
	if sandboxID == "" {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "about:blank",
			Title:  "Invalid Request",
			Status: http.StatusBadRequest,
			Detail: "sandbox ID is required",
		})
		return
	}

	// Ownership check: look up sandbox before deleting
	// Availability is asked after the request has been checked for shape and
	// before the first call into the backend. See handleCreateSandbox: 400 is
	// about the request, 503 about the server, and a degradation must not
	// swallow a request-validation contract.
	if svc.refuseIfUnavailable(w, "there is no sandbox to delete") {
		return
	}

	if sb, err := mgr.GetSandbox(sandboxID); err == nil {
		if !svc.checkSandboxOwnership(w, r, sb) {
			return
		}
	}

	if err := mgr.StopSandbox(sandboxID); err != nil {
		status := http.StatusInternalServerError
		if strings.Contains(err.Error(), "not found") {
			status = http.StatusNotFound
		}
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "urn:rigrun:error:sandbox:delete_failed",
			Title:  "Delete Failed",
			Status: status,
			Detail: err.Error(),
		})
		return
	}

	log.Printf("AUDIT | action=sandbox.delete user=%s sandbox_id=%s", getUserID(r), sandboxID)

	httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
		"sandbox_id": sandboxID,
		"deleted":    true,
	})
}
