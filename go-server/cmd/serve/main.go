// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// cmd/serve starts the RigRun HTTP API server for desktop/mobile clients.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"github.com/thornveil-ai/rigrun/internal/orchestrator"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"path/filepath"

	"github.com/thornveil-ai/rigrun/internal/auditid"
	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/cloud"
	"github.com/thornveil-ai/rigrun/internal/config"
	"github.com/thornveil-ai/rigrun/internal/detect"
	"github.com/thornveil-ai/rigrun/internal/envutil"
	"github.com/thornveil-ai/rigrun/internal/feedback"
	"github.com/thornveil-ai/rigrun/internal/files"
	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/imagegen"
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/memory"
	"github.com/thornveil-ai/rigrun/internal/modelpool"
	"github.com/thornveil-ai/rigrun/internal/router"
	"github.com/thornveil-ai/rigrun/internal/sandbox"
	"github.com/thornveil-ai/rigrun/internal/security"
	"github.com/thornveil-ai/rigrun/internal/server"
	"github.com/thornveil-ai/rigrun/internal/server/authapi"
	"github.com/thornveil-ai/rigrun/internal/server/connectors"
	"github.com/thornveil-ai/rigrun/internal/server/elite"
	"github.com/thornveil-ai/rigrun/internal/server/fileapi"
	"github.com/thornveil-ai/rigrun/internal/server/folders"
	"github.com/thornveil-ai/rigrun/internal/server/imagegenapi"
	"github.com/thornveil-ai/rigrun/internal/server/localowner"
	"github.com/thornveil-ai/rigrun/internal/server/memoryprofile"
	"github.com/thornveil-ai/rigrun/internal/server/projects"
	"github.com/thornveil-ai/rigrun/internal/server/routingapi"
	"github.com/thornveil-ai/rigrun/internal/server/sandboxapi"
	"github.com/thornveil-ai/rigrun/internal/server/skillsapi"
	"github.com/thornveil-ai/rigrun/internal/storage"
	"github.com/thornveil-ai/rigrun/internal/streaming"
	"github.com/thornveil-ai/rigrun/internal/training"
)

// lastN returns the last n characters of s (all of s when shorter),
// used to log a key suffix without a slice-bounds panic on short keys.
func lastN(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[len(s)-n:]
}

func watchParentPipe(r io.Reader) <-chan struct{} {
	ch := make(chan struct{})
	go func() {
		_, _ = io.Copy(io.Discard, r)
		close(ch)
	}()
	return ch
}

func main() {
	portFlag := flag.Int("port", DefaultBackendPort, "HTTP server port (or set "+BackendPortEnvVar+")")
	noAuth := flag.Bool("no-auth", false, "Disable authentication (development only)")
	flag.Parse()

	// FINISH.md P0-189. TWO port mechanisms existed and only the flag worked.
	//
	// RIGRUN_BACKEND_PORT is the documented one — electron/main/backend-port.ts
	// reads it, README and the desktop's own error messages name it, and every
	// scratch harness sets it to stay off 8787 where a live server of the
	// owner's may be listening. This binary ignored it completely, so a caller
	// that set it and launched rigrun-server directly bound 8787 anyway, with no
	// error and no log line. See port.go for the precedence rules and for why an
	// unusable value is fatal here while the rolling-memory alias merely warns.
	//
	// flag.Visit, not `*portFlag != DefaultBackendPort`: the flag's default IS
	// 8787, so a comparison cannot tell "the operator asked for 8787" from
	// "nobody asked for anything", and those two need different answers when the
	// environment also has an opinion.
	portFlagSet := false
	flag.Visit(func(f *flag.Flag) {
		if f.Name == "port" {
			portFlagSet = true
		}
	})
	// P0-342: RIGRUN_PORT is honoured as an alias of RIGRUN_BACKEND_PORT, and
	// the two disagreeing is fatal. See resolveEnvPort.
	envPortRaw, envPortName, aliasErr := resolveEnvPort(os.Getenv(BackendPortEnvVar), os.Getenv(AliasPortEnvVar))
	if aliasErr != nil {
		log.Fatalf("FATAL: %v", aliasErr)
	}
	portDecided, portErr := resolveListenPort(portFlagSet, *portFlag, envPortRaw, envPortName)
	if portErr != nil {
		log.Fatalf("FATAL: %v", portErr)
	}
	port := &portDecided.Port
	// Said once, before anything else is opened, naming the MECHANISM as well as
	// the number. "Starting on port 8787" was true throughout the defect and is
	// exactly what made it invisible.
	log.Printf("SERVER_PORT | %s (source=%s)", portDecided.Detail, portDecided.Source)

	// P0-342 / P0-453. A RIGRUN_* variable that is set and that this binary does
	// not read is named HERE -- beside the port decision, at the top of startup,
	// before the several hundred lines of service wiring that would otherwise
	// bury it.
	//
	// A WARNING AND NOT A REFUSAL, on measured grounds: the desktop passes its
	// whole environment to the server process it spawns and sets ~27 RIGRUN_*
	// names this binary never reads, so refusing would make the packaged app
	// unstartable because of a variable meant for another process. Those names
	// are recognised and silent; see internal/envutil/envvars.go, where the list
	// is derived from the source and gated in both directions rather than
	// hand-maintained.
	for _, name := range envutil.UnrecognisedEnvVars(os.Environ()) {
		if suggestion, ok := envutil.NearestKnownEnvVar(name); ok {
			log.Printf("ENV_UNRECOGNISED | %s is set and this server does not read it. Did you mean %s?", name, suggestion)
			continue
		}
		log.Printf("ENV_UNRECOGNISED | %s is set and this server does not read it. It is having no effect.", name)
	}

	// FINISH.md P0-63(2). This binary took a subcommand, ignored it, and started
	// a server.
	//
	// `rigrun-server audit verify-integrity` printed "Starting RigRun API server
	// on port 8787..." and went on to open the data directory, the audit log and
	// every store — an operator following CAPABILITY-SHEET, CLAIMS-EVIDENCE or
	// RUNBOOK, all of which cite `rigrun audit verify-integrity` while the only
	// documented build command is `go build -o rigrun-server ./cmd/serve`. Worse
	// than useless: Go's flag package stops parsing at the first non-flag
	// argument, so the `-port` that followed the subcommand was not read either
	// and the server bound the DEFAULT port. On a machine already running RigRun
	// that is a second process pointed at the first one's profile — the same
	// family as P0-61, reached from the command line instead of the browser.
	//
	// The CLI is a different binary built from the module root. Naming it here
	// is the whole repair: the trap was never that the wrong binary exists, it
	// was that the wrong binary answered.
	if extra := flag.Args(); len(extra) > 0 {
		log.Fatalf(
			"FATAL: %q is not an option this server understands, and it is NOT a subcommand.\n"+
				"rigrun-server only serves HTTP; it has no subcommands, and starting it by\n"+
				"accident would open the audit log and data directory of whatever profile it\n"+
				"inherited.\n\n"+
				"The administration CLI (audit, verify, consent, classify, backup, doctor …)\n"+
				"is a SEPARATE binary built from the module root:\n\n"+
				"    cd go-server && go build -o rigrun .\n"+
				"    ./rigrun consent accept          # AC-8, required once per profile\n"+
				"    ./rigrun %s\n\n"+
				"Options for this server go before any other argument: rigrun-server -port 8788",
			extra[0], strings.Join(extra, " "))
	}

	// P0-66: establish which profile this process owns, FIRST, and refuse to
	// start if it cannot.
	//
	// This call is here for its ERROR, not its value -- the value is resolved
	// again where the file store is built, and envutil.DataDir is idempotent
	// once a root is pinned. It runs before FIPS, before the config profile
	// check, before the audit logger, because every one of those opens or
	// signs something inside a profile, and a process that has not established
	// which profile it owns has no business doing any of them. The three
	// contaminating records of P0-35 were written by a binary that got as far
	// as SERVER_STARTUP before anyone asked the question.
	//
	// Not a warning. A server that cannot say whose data it is about to touch
	// is exactly the process this whole item exists to stop.
	if profileRoot, profileErr := envutil.DataDir(); profileErr != nil {
		log.Fatalf("FATAL: %v", profileErr)
	} else {
		log.Printf("Profile root: %s", profileRoot)
	}

	// SC-13: FIPS runtime verification
	// Check if FIPS mode is required via environment variable
	if envutil.Flag("RIGRUN_FIPS_MODE") {
		if err := security.VerifyFIPSRuntime(true); err != nil {
			log.Fatalf("FIPS CRITICAL: %v", err)
		}
		log.Println("FIPS mode verified: AES-256-GCM self-test passed (SC-13)")
	}

	// P0-33: refuse to start if the configuration contradicts its own declared
	// deployment profile.
	//
	// Config.ValidateSecurityProfile encodes the IL5 invariants — MFA enabled
	// and required (IA-2(1)), audit encryption (SC-28), upload scanning
	// (SI-3) — and until now had ZERO non-test callers. An operator could set
	// deployment_profile = "il5", leave MFA off, and the binary would come up
	// and serve as though it were IL5. A deployment profile that validates
	// nothing is the same defect class as a compliance endpoint that asserts
	// its own answer.
	//
	// This is deliberately FATAL and deliberately BEFORE any subsystem is
	// built. A warning is what the defect already looked like from the
	// outside: the operator declared a posture, the binary did not supply it,
	// and nothing stopped. It runs early so a box that cannot be IL5 never
	// opens a socket, never writes an audit record, and never accepts one
	// request under a posture it is not in.
	//
	// Only a *config.ProfileViolationError is fatal. An unreadable or
	// malformed config file keeps the tolerant treatment it has always had
	// further down (the routing-budget load logs and carries on with
	// defaults); turning that fatal too would be a separate decision, and one
	// that would brick a running host over a stray character.
	if _, cfgErr := config.Load(); cfgErr != nil {
		var violation *config.ProfileViolationError
		if errors.As(cfgErr, &violation) {
			log.Fatalf("FATAL: deployment profile not satisfied: %v\n"+
				"The configuration declares deployment_profile = %q but does not meet it. "+
				"Set %s, or change deployment_profile, then start again. "+
				"Refusing to serve under a security posture this host is not in.",
				violation, violation.Profile, violation.Field)
		}
	}

	// Propagate build version to security package (used by backup metadata).
	security.Version = server.Version

	// NOTE: Application logs (via log.Printf) are written to stderr with no
	// built-in rotation. In production, use logrotate(8), journald, or a
	// container log driver to manage app log rotation and retention. The audit
	// log (security.AuditLogger) has its own file-based rotation.
	log.Printf("Starting RigRun API server on port %d...", *port)

	// Initialize the audit logger with HMAC chain protection (AU-9) FIRST —
	// before any subsystem init. Several components (e.g. the lockout
	// manager) capture security.GlobalAuditLogger() at construction time;
	// if the protected logger is installed later, they keep an unprotected
	// lazily-created instance forever and runtime audit events never enter
	// the HMAC chain. Order matters more than it looks.
	// A failed logger construction is FATAL, not a warning: continuing
	// would let the first GlobalAuditLogger() call lazily build an
	// UNPROTECTED instance and every runtime audit event would silently
	// live outside the tamper-evident chain — the exact failure mode this
	// wiring exists to prevent, and inconsistent with FATALing when only
	// the HMAC key is missing (PR#46 review).
	auditLogger, err := security.NewAuditLogger("")
	if err != nil {
		log.Fatalf("FATAL: audit logger unavailable: %v\nAU-9 requires the tamper-evident audit chain; refusing to start without it.", err)
	}
	// AU-9 (P0-63): make sure a DURABLE signing key exists before asking for the
	// protector. Without one the server could not start at all, so the README
	// told operators to mint a key per shell — and a key that changes every
	// session makes every record of the previous session report itself as
	// forged. See cmd/serve/audit_key.go for the full argument.
	keyOrigin, keyErr := ensureAuditHMACKey(auditLogger.Path())
	if keyErr != nil {
		log.Fatalf("FATAL: %v\nAU-9 requires a durable audit signing key; refusing to start without one.", keyErr)
	}
	auditProtector, protErr := security.NewAuditProtector(auditLogger.Path())
	if protErr != nil {
		log.Fatalf("FATAL: audit HMAC chain required but unavailable: %v\nSet RIGRUN_AUDIT_HMAC_KEY or provide key file. See go-server/docs/RUNBOOK.md", protErr)
	}
	log.Printf("Audit HMAC key source: %s", keyOrigin)
	auditLogger.WithProtector(auditProtector)
	security.SetGlobalAuditLogger(auditLogger)
	log.Println("Audit HMAC chain protection enabled (AU-9)")

	// AU-5 (FINISH.md P0-220): enforcement without notification.
	//
	// haltOnFailure is true by default, so an audit write failure already
	// blocks audited operations. SetOnFailure had no caller anywhere, so the
	// callback was nil and the event that says "the audit log itself is
	// failing" reached one stderr line and stopped. This installs the two
	// destinations that do not depend on the audit writer -- a sidecar alert
	// file and an incident record. FATAL on failure for the same reason the
	// protector is: a server that believes it has AU-5 alerting and does not
	// is worse than one that refuses to start.
	if err := security.InstallAuditFailureNotifier(auditLogger); err != nil {
		log.Fatalf("FATAL: AU-5 audit failure alerting could not be installed: %v", err)
	}

	// AU-3: the server's own startup has no human actor, and the record says
	// so with auditid.System rather than leaving the user column blank.
	//
	// The blank column is the ambiguity this closes: after P0-30 a "-" in a
	// record means a call site that never supplied an identity, and
	// auditid.Unknown means one that tried and could not. Neither is true of
	// this event -- nobody caused it but the process itself, and that is a
	// complete answer rather than a missing one.
	//
	// Note what this file deliberately does NOT do: call
	// auditLogger.SetCurrentUserID. This process serves many users at once and
	// that setter is process-wide; see internal/auditid.
	_ = auditid.LogSystemEvent("", "SERVER_STARTUP", map[string]string{
		"port": strconv.Itoa(*port),
		// FINISH.md P0-189. The number alone cannot distinguish "the operator
		// asked for this" from "nothing was honoured and the default applied",
		// and that distinction is the entire item.
		"port_source": string(portDecided.Source),
	})

	// P0-161: OPEN THE PORT NOW, and say what is happening on it.
	//
	// Everything above this line is a refusal — the profile guard, FIPS, the
	// deployment-profile check, the audit chain — and every one of them exists
	// so that a process which cannot establish its own preconditions never opens
	// a socket. So the bind goes immediately below the last of them, and
	// immediately ABOVE the first expensive thing.
	//
	// It is worth being exact about how expensive. Measured on a fresh profile
	// on the author's workstation, with the binary already warm in page cache:
	//
	//	 0.0s  this line
	//	47.0s  resolveChatBackend — a model-server sweep whose duration is set
	//	       by how long OTHER machines take to answer
	//	 6.0s  sandbox manager — probing for Docker
	//	 1.8s  everything else: fourteen stores, the handler chain, the users
	//	       file, the local-owner credential
	//	54.8s  first 200 from /health
	//
	// None of that changes here, and deliberately so: this item does not make
	// startup fast, it makes it VISIBLE. Before this line existed a client saw
	// ECONNREFUSED for 54.8 seconds, which is byte-for-byte what it sees when
	// the server is never going to exist at all; the desktop app therefore gave
	// up after 30 and tried to sign in to a server that was not listening. Now
	// the socket is open in milliseconds, every request is answered with the
	// phase that is running and how long it has been running, and readiness is
	// a transition a client can wait for instead of a deadline it has to guess.
	//
	// FATAL on failure, and this is the one behaviour change to notice: the
	// bind error surfaces HERE rather than after ~55 seconds of initialisation.
	// A port collision used to be discovered at the very end, after the process
	// had opened the profile and written audit records; it is discovered before
	// any of that now, which is strictly better and is what backend-process.ts's
	// port resolver already assumed was happening.
	bootGate, bootErr := server.BindEarly(*port, *noAuth)
	if bootErr != nil {
		log.Fatalf("FATAL: %v\nThe server could not open its port, so nothing else is worth starting.", bootErr)
	}

	// Initialize conversation store (legacy /v1/ endpoints)
	convStore, err := storage.NewConversationStore()
	if err != nil {
		log.Printf("Warning: conversation store unavailable: %v", err)
	}

	// Initialize chat engine store + service (/api/v1/ endpoints)
	chatStore, err := chat.NewChatStore()
	if err != nil {
		log.Fatalf("Failed to initialize chat store: %v", err)
	}
	chatService := chat.NewService(chatStore)

	// Initialize template store
	templateStore, err := chat.NewFileTemplateStore()
	if err != nil {
		log.Printf("Warning: template store unavailable: %v", err)
	}

	// Initialize inference backend (Ollama by default, configurable via RIGRUN_MODEL_BACKEND)
	backendCfg := backend.ConfigFromEnv()

	// FINISH.md P0-342, the half an unknown-variable report cannot reach.
	//
	// 51D lost a run to RIGRUN_OLLAMA_URL and RIGRUN_BACKEND_URL being two
	// variables for what reads like one thing. NEITHER IS UNKNOWN, so naming
	// unrecognised variables -- which is what the row proposed -- would have
	// said nothing at all about it. They are two real variables that answer two
	// different questions:
	//
	//	RIGRUN_BACKEND_URL   where CHAT goes            (backend.ConfigFromEnv)
	//	RIGRUN_OLLAMA_URL    where the HEALTH MONITOR probes (below, ~line 990)
	//
	// Set only the second and chat stays on the built-in address while the
	// health page looks right, which is exactly the state that cost the run.
	//
	// So the server states the configuration IN FORCE rather than listing what
	// is not: one line naming the chat address and the mechanism that chose it,
	// in the same shape as SERVER_PORT. A statement of what IS covers both the
	// guessed name and the misread one; a list of what is NOT covers only the
	// first.
	if v := strings.TrimSpace(os.Getenv("RIGRUN_BACKEND_URL")); v != "" {
		log.Printf("CHAT_BACKEND | chat requests go to %s, set by RIGRUN_BACKEND_URL (backend=%s)",
			backendCfg.BaseURL, backendCfg.Type)
	} else {
		log.Printf("CHAT_BACKEND | chat requests go to %s, the built-in default for backend=%s -- "+
			"RIGRUN_BACKEND_URL is not set", backendCfg.BaseURL, backendCfg.Type)
		if probe := strings.TrimSpace(os.Getenv("RIGRUN_OLLAMA_URL")); probe != "" && probe != backendCfg.BaseURL {
			log.Printf("CHAT_BACKEND | RIGRUN_OLLAMA_URL is set to %s, but that variable points the "+
				"HEALTH MONITOR, not chat. Chat is set by RIGRUN_BACKEND_URL.", probe)
		}
	}
	// Chat should use a model the user already has.
	//
	// Chat and the agentic build stack are configured separately, and that
	// caught a real user on this machine: three local models configured and
	// reachable for builds, an OpenRouter key set for the architect, and
	// clicking a suggestion chip returned "request failed" — because chat
	// resolves neither of those. It falls back to a fixed local address, and
	// with nothing listening there the first message a new user sends fails.
	//
	// Being told to set an environment variable before launching the app you
	// are already inside is not configuration, it is a workaround. So: if the
	// configured backend does not answer, use one that does.
	//
	// THE SINGLE MOST EXPENSIVE THING THIS PROCESS DOES (47s measured, P0-161),
	// because when the configured address does not answer this sweeps for one
	// that does and makes every advertised model complete a chat round-trip.
	// Named on the wire so a client can render what it is waiting for.
	bootGate.Phase("resolving-chat-backend",
		"looking for a model server that answers, starting with "+backendCfg.BaseURL)
	//
	// P0-174: AND IT IS NO LONGER ON THIS PATH.
	//
	// Measured on a fresh profile on this workstation, with a local Ollama
	// serving four models and nothing on the configured address:
	//
	//	CHAT_BACKEND_UNREACHABLE at  0.0s
	//	CHAT_BACKEND_RESOLVED    at 60.0s   <- the sweep ran its budget out
	//	/health 200              at 71.5s
	//
	// 60 of those 71.5 seconds were one call, and its duration was set by how
	// many model servers were reachable and how slowly they answered -- which
	// is to say, by OTHER PEOPLE'S HARDWARE. That is the defect. A shorter
	// budget would not fix it; it would be the same defect with a smaller
	// number, and it would also turn a BROKEN endpoint back into an ABSENT one,
	// which is the regression P0-135 exists to prevent.
	//
	// What stays synchronous is the one bounded question whose answer this
	// process cannot change afterwards: does the CONFIGURED address answer? It
	// is a single 2-second probe of one address, not a sweep, and it decides
	// which backend type gets built. Everything expensive -- the saved build
	// stack, the local sweep, the chat round-trip every advertised model has to
	// pass -- runs behind it in a goroutine, and adopts what it finds by
	// retargeting the backend that is already serving (see
	// internal/backend/chat_retarget.go for why it retargets rather than
	// swaps).
	chatStatus := server.NewChatBackendStatus(backendCfg.BaseURL, backendCfg.DefaultModel)

	// P0-182. Created HERE, before anything searches for a model server,
	// because the background sweep may find one after boot and the classifier
	// built from it has to land somewhere the Server will read. The Server does
	// not exist yet; this does. See internal/server/classifier_slot.go.
	classifierSlot := server.NewClassifierSlot(nil)

	b, err := backend.New(backendCfg)
	if err != nil {
		log.Fatalf("Failed to create backend: %v", err)
	}
	log.Printf("Backend initialized: %s (%s)", backendCfg.Type, backendCfg.BaseURL)

	// models is what the chat backend is serving, when anything answered. It
	// stays empty when the search is still running, and that is not a
	// degradation being hidden: at this instant no model server has been proved
	// to exist, so the LLM query classifier below genuinely has no model to use
	// and says so in its own log line rather than pretending.
	var models []llm.ModelInfo
	configuredAnswered, startChatBackendSearch := startChatBackendResolution(
		b, backendCfg, chatStatus, searchForChatBackend)
	if configuredAnswered {
		// Listing models talks to the network, so it only runs when something
		// has already proved it is there. On a dead address this used to be a
		// further 5 seconds of startup spent learning nothing.
		models = logAvailableModels(b)
	}

	bootGate.Phase("opening-stores", "opening the data stores in this profile")

	// Initialize file store for document generation output
	// envutil.DataDir is the ONE resolver for RIGRUN_DATA_DIR (P5-26). This
	// block used to be it, which is why every store that resolved its own path
	// -- the feedback database above all -- never saw the variable.
	// P0-66: FATAL, not a fallback. This used to log the error and carry on
	// with a temp directory, which is the worst of both: the run believes it
	// has a profile, the operator gets one line in a log they are not reading,
	// and the state lands somewhere nothing else will look. It also silently
	// DEFEATED the profile guard -- the guard's whole job is to stop a process
	// that cannot say which profile it owns, and swallowing its error is
	// exactly that process continuing.
	dataDir, dataDirErr := envutil.DataDir()
	if dataDirErr != nil {
		log.Fatalf("FATAL: %v\nRefusing to start without a profile: a server that cannot say which profile it owns must not open one.", dataDirErr)
	}
	fileStoragePath := filepath.Join(dataDir, "files")
	fileStore, err := files.NewFileMetadataStore(filepath.Join(dataDir, "file_metadata"))
	if err != nil {
		log.Printf("Warning: file store unavailable: %v", err)
	} else {
		if mkdirErr := os.MkdirAll(fileStoragePath, 0755); mkdirErr != nil {
			log.Fatalf("FATAL: failed to create file storage directory %s: %v", fileStoragePath, mkdirErr)
		}
		log.Printf("File store initialized at %s", fileStoragePath)
	}

	// Initialize LLM-assisted query classifier.
	// Uses the smallest available model (1B-3B) for ~100ms classification calls.
	// Falls back to keyword matching if no suitable model is found.
	//
	// Multi-model support: If RIGRUN_CLASSIFIER_URL is set, create a dedicated
	// LlamaCppClient for the classifier model (separate llama-server instance).
	// This avoids VRAM contention with the main 122B model.
	classifierSlot.Set(buildLLMClassifier(b, models, backendCfg.Timeout))

	// P0-182. The search starts HERE rather than inside
	// startChatBackendResolution, so that the boot-time classifier decision is
	// already made when the first adoption can land — otherwise the two race
	// and an unconditional boot-time Set could overwrite a classifier the sweep
	// had just installed.
	//
	// The delay this adds is the few local operations between the probe above
	// and this line (a directory resolve and a mkdir): no network, no model
	// listing — in the case where a search is running at all, `models` is empty
	// so nothing above this line talks to anything. P0-174's guarantee that the
	// server does not WAIT for the sweep is untouched.
	if startChatBackendSearch != nil {
		startChatBackendSearch(func(adopted []llm.ModelInfo) {
			if classifierSlot.SetIfEmpty(buildLLMClassifier(b, adopted, backendCfg.Timeout)) {
				log.Printf("LLM classifier: re-initialised after a model server was adopted — " +
					"routing is no longer keyword-only")
			}
		})
	}

	// Warm up the default chat model in the background (loads into VRAM).
	// Uses NumPredict=1 to minimize generation — just triggers the model load.
	go func() {
		// P0-182 moved the classifier build into buildLLMClassifier, which is
		// where `defaultChatModel` used to be computed. Asked directly here so
		// the warmup names the model the backend is actually serving.
		warmupModel := b.GetDefaultModel()
		log.Printf("MODEL_WARMUP | loading %s into VRAM...", warmupModel)
		warmupCtx, warmupCancel := context.WithTimeout(context.Background(), 120*time.Second)
		defer warmupCancel()
		msgs := []llm.Message{llm.NewUserMessage("hi")}
		opts := &llm.Options{NumPredict: 1, NumCtx: 128}
		_, err := b.ChatWithOptions(warmupCtx, warmupModel, msgs, opts)
		if err != nil {
			log.Printf("MODEL_WARMUP | %s failed: %v (will load on first request)", warmupModel, err)
		} else {
			log.Printf("MODEL_WARMUP | %s loaded and ready", warmupModel)
		}
	}()

	// Initialize v1 template store (Stage 11 Wave 2 — storage-backed)
	templateStoreV1, err := storage.NewTemplateStore()
	if err != nil {
		log.Printf("Warning: v1 template store unavailable: %v", err)
	} else {
		log.Printf("V1 template store initialized")
	}

	// Initialize skills store (CRUD handlers extracted to internal/server/skillsapi/,
	// but Server still needs read access for chat skill injection)
	skillsStore, err := storage.NewSkillStore()
	if err != nil {
		log.Printf("Warning: skills store unavailable: %v", err)
		// FINISH.md P0-2703. This branch is the only place that knows, and it
		// used to write to stdout and move on. /health said "ok".
		server.RecordStartupDegradation("skills",
			"The built-in skills library is unavailable, so no skills are listed or applied.", err)
	} else {
		if err := skillsStore.SeedBuiltInSkills(); err != nil {
			log.Printf("Warning: failed to seed built-in skills: %v", err)
			server.RecordStartupDegradation("skills",
				"The built-in skills could not be written, so the skills library is empty.", err)
		}
		log.Printf("Skills store initialized")
	}

	// Initialize memory profile store (handlers extracted to internal/server/memoryprofile/)
	memoryProfileStore, err := storage.NewMemoryProfileStore()
	if err != nil {
		log.Printf("Warning: memory profile store unavailable: %v", err)
		server.RecordStartupDegradation("memory_profile",
			"What RigRun remembers about you is not being stored.", err)
	} else {
		log.Printf("Memory profile store initialized")
	}

	toolSettingsStore, err := storage.NewToolSettingsStore()
	if err != nil {
		log.Printf("Warning: tool settings store unavailable: %v", err)
	} else {
		log.Printf("Tool settings store initialized")
	}

	// Initialize connector store (handlers extracted to internal/server/connectors/)
	connectorStore, err := storage.NewConnectorStore()
	if err != nil {
		log.Printf("Warning: connector store unavailable: %v", err)
		server.RecordStartupDegradation("connectors",
			"The connector library is unavailable, so no connectors are listed or usable.", err)
	} else {
		if err := connectorStore.SeedBuiltInConnectors(); err != nil {
			log.Printf("Warning: failed to seed built-in connectors: %v", err)
			server.RecordStartupDegradation("connectors",
				"The built-in connectors could not be written, so the connector library is empty.", err)
		}
		log.Printf("Connector store initialized")
	}

	// Initialize project store
	projectStore, err := storage.NewProjectStore()
	if err != nil {
		log.Printf("Warning: project store unavailable: %v", err)
		server.RecordStartupDegradation("projects",
			"Projects cannot be created or opened.", err)
	} else {
		log.Printf("Project store initialized")
	}

	// Initialize project document store
	projectDocStore, err := storage.NewProjectDocumentStore(filepath.Join(dataDir, "project_docs"))
	if err != nil {
		log.Printf("Warning: project document store unavailable: %v", err)
	} else {
		log.Printf("Project document store initialized")
	}

	// Initialize research session store
	researchStore, err := storage.NewResearchSessionStore()
	if err != nil {
		log.Printf("Warning: research session store unavailable: %v", err)
	} else {
		log.Printf("Research session store initialized")
	}

	// Initialize feedback store (SQLite-backed, for Elite training pipeline)
	feedbackStore, err := feedback.NewStore("")
	if err != nil {
		log.Printf("Warning: feedback store unavailable: %v", err)
		server.RecordStartupDegradation("feedback",
			"Ratings and corrections are not being stored.", err)
	} else {
		log.Printf("Feedback store initialized (SQLite)")
	}

	// Initialize dataset builder (requires feedback store; resolves rated turns from chat store at build time)
	var datasetBuilder *training.DatasetBuilder
	if feedbackStore != nil {
		datasetBuilder = training.NewDatasetBuilder(feedbackStore).WithTurnResolver(server.NewChatTurnResolver(chatService))
		log.Printf("Dataset builder initialized")
	}

	// Initialize fine-tuning trainer (requires backend + dataset builder)
	var trainer *training.Trainer
	if datasetBuilder != nil {
		trainer, err = training.NewTrainer(b, datasetBuilder, "")
		if err != nil {
			log.Printf("Warning: trainer unavailable: %v", err)
		} else {
			log.Printf("Training pipeline initialized")
		}
	}

	// Initialize model quality evaluator (optional — needs test prompts file)
	var evaluator *training.Evaluator
	exePath, exeErr := os.Executable()
	if exeErr != nil {
		log.Printf("Warning: could not determine executable path: %v", exeErr)
		exePath = "."
	}
	promptsPath := os.Getenv("RIGRUN_TEST_PROMPTS")
	if promptsPath == "" {
		// Try relative to executable, then relative to data dir
		candidates := []string{
			filepath.Join(filepath.Dir(exePath), "tests", "model-quality", "test-prompts.json"),
			filepath.Join(filepath.Dir(exePath), "data", "test-prompts.json"),
			"/opt/rigrun/data/test-prompts.json",
		}
		for _, c := range candidates {
			if _, err := os.Stat(c); err == nil {
				promptsPath = c
				break
			}
		}
		if promptsPath == "" {
			promptsPath = candidates[0] // fallback for error message
		}
	}
	evaluator, err = training.NewEvaluator(b, promptsPath)
	if err != nil {
		log.Printf("Warning: evaluator unavailable: %v", err)
		evaluator = nil
	} else {
		log.Printf("Evaluator initialized (%d prompts)", evaluator.PromptCount())
	}

	// Initialize sandbox manager (requires Docker — gracefully unavailable on laptop)
	//
	// Second-most expensive step on a machine without Docker (6s measured,
	// P0-161): IsAvailable() waits on a daemon that is not there.
	//
	// CORRECTED, P0-1500. That 6 s was `docker info`; the probe is now `docker
	// version` at 183 ms median / 409 ms p100 over 60 fresh processes, bounded
	// by a 5 s budget that WaitDelay makes real. On a machine with no engine
	// the CLI refuses immediately, so this step is now milliseconds there.
	//
	// IsAvailable is read here only to LOG what the boot probe found. Nothing
	// branches on it any more — see the block below.
	//
	// The comment that used to sit here cited "P3-1701" for the boot-time-only
	// pool decision. THAT ROW HAS NEVER EXISTED: a scan of FINISH.md for the id
	// returns nothing, and no gate in this repository checks a row id cited in
	// source (check-dangling-refs.mjs covers .md paths and npm scripts only).
	// It is the same shape WAVES.md records against the lead — a lane briefed
	// on P0-1460, a row that never existed — so the citation is removed rather
	// than carried, and the gap it named is described instead.
	bootGate.Phase("probing-sandbox", "checking whether Docker is available for the code sandbox")
	sandboxMgr := sandbox.NewManager(sandbox.DefaultManagerConfig())

	// FINISH.md P0-1631, AND IT CLOSES THE BOOT-TIME-ONLY POOL DECISION.
	//
	// The pool used to be created ONLY if the boot-time probe said the engine
	// was up, and that comment recorded the cost as "a performance loss, not a
	// correctness one". That stopped being true the moment the pool became the
	// thing that PROVISIONS the sandbox image and refreshes the capability
	// reading: with no pool there is no build, so a user who starts Docker
	// after RigRun never gets a working Code Mode for the life of the process —
	// and "install Docker" silently grows a "then restart RigRun", which is
	// exactly the homework P0-194 forbids and the staleness P0-432 removed.
	//
	// So the pool is always created and decides per tick. The cost on a machine
	// with no container engine is one goroutine reading a cached bit every 30 s
	// (Pool.tick returns immediately unless ContainerEngine() is Reachable);
	// no subprocess is spawned by that check.
	sandboxPool := sandbox.NewPool(sandboxMgr, 2)
	if sandboxMgr.IsAvailable() {
		log.Printf("Sandbox manager initialized (Docker available)")
	} else {
		log.Printf("Sandbox manager initialized (Docker not answering yet — the pool re-checks " +
			"every 30s, so starting Docker later does not require restarting RigRun)")
	}

	// Initialize vision backend (optional — requires separate llama-server with --mmproj)
	var visionBackend backend.FullBackend
	var visionModelName string
	if visionURL := os.Getenv("RIGRUN_VISION_URL"); visionURL != "" {
		visionModelName = os.Getenv("RIGRUN_VISION_MODEL")
		if visionModelName == "" {
			visionModelName = "gemma4:e4b"
		}
		visionBackendCfg := backend.Config{
			Type:         backend.BackendLlamaCpp,
			BaseURL:      visionURL,
			DefaultModel: visionModelName,
			Timeout:      backendCfg.Timeout,
		}
		visionBackend, err = backend.New(visionBackendCfg)
		if err != nil {
			log.Printf("Warning: vision backend failed: %v (vision queries will use main model)", err)
			visionBackend = nil
		} else {
			log.Printf("Vision backend initialized: %s (model: %s)", visionURL, visionModelName)
		}
	} else {
		log.Println("Vision backend: not configured (set RIGRUN_VISION_URL to enable)")
	}

	// Initialize SGLang backend (optional — MTP speculative decoding for 2-3x throughput).
	// SGLang serves the same model via OpenAI-compatible API on a separate port.
	// It cannot run simultaneously with llama-server (both need full GPU VRAM).
	var sglangBackend backend.FullBackend
	if sglangURL := os.Getenv("RIGRUN_SGLANG_URL"); sglangURL != "" {
		sglangModel := os.Getenv("RIGRUN_SGLANG_MODEL")
		if sglangModel == "" {
			sglangModel = "gemma4:31b"
		}
		sglangCfg := backend.Config{
			Type:         backend.BackendLlamaCpp, // SGLang is OpenAI-compatible
			BaseURL:      sglangURL,
			DefaultModel: sglangModel,
			Timeout:      backendCfg.Timeout,
		}
		sglangBackend, err = backend.New(sglangCfg)
		if err != nil {
			log.Printf("Warning: SGLang backend failed: %v (complex queries will use main backend)", err)
			sglangBackend = nil
		} else {
			log.Printf("SGLang backend initialized: %s (model: %s, MTP speculative decoding)", sglangURL, sglangModel)
		}
	} else {
		log.Println("SGLang backend: not configured (set RIGRUN_SGLANG_URL to enable)")
	}

	// Initialize image generation service (optional — requires ComfyUI or SD WebUI)
	comfyURL := os.Getenv("RIGRUN_COMFYUI_URL")
	sdwebuiURL := os.Getenv("RIGRUN_SDWEBUI_URL")
	var imagegenSvc *imagegen.Service
	if comfyURL != "" || sdwebuiURL != "" {
		// FINISH.md P0-307. ONLY WHAT THE OPERATOR SET.
		//
		// This used to start from DefaultConfig(), which carried both
		// conventional localhost addresses, and then overwrite whichever the
		// environment named. The other one survived, so setting
		// RIGRUN_COMFYUI_URL alone still produced a config with an SD WebUI
		// endpoint in it, and NewService registers a provider for any non-empty
		// URL. The two env vars are read independently on purpose; the config
		// now reflects that.
		imagegenCfg := imagegen.Config{
			ComfyUIURL: comfyURL,
			SDWebUIURL: sdwebuiURL,
		}
		// FINISH.md P0-308. THIS ARGUMENT WAS `nil`, AND nil WAS A PANIC WITH A
		// DELAY ON IT: both providers dereference the store at the END of a
		// successful generation, so a correctly configured ComfyUI answered
		// 200, emitted imagegen_start, and then died mid-SSE. Wave 50 made
		// NewService refuse to register a provider without a store, which
		// turned the crash into an honest "provider not configured" -- true,
		// but not a working feature.
		//
		// It is a real store now. imagegenapi.UserScopedFileStore writes into
		// the SAME per-user namespace as uploads, so a generated image is
		// listed, downloadable, deletable, quota-counted and wiped by the
		// machinery that already exists. See imagegen.FileStorer for the
		// ownership argument.
		//
		// Every failure below leaves imagegenSvc nil, which is the state the
		// rest of this process already handles: the real routes are not
		// registered and the namespace answers
		// urn:rigrun:error:capability:not_configured with a 501 instead
		// (P0-442 -- this comment claimed 503 and the truth was a bare
		// `404 page not found`, which is what a MISSPELLED route answers).
		// It says why, because "image generation is missing" with no line in
		// the log is how a configured feature silently is not one.
		if fileStore == nil {
			log.Printf("Image generation: DISABLED. The file metadata store is unavailable, and a generated image that cannot be recorded cannot be listed, downloaded or deleted by the user who asked for it.")
		} else if uploadPolicy, policyErr := fileapi.ResolveUploadPolicy(); policyErr != nil {
			// The SAME resolver the upload path uses, not a second read of
			// cfg.Files.StorageQuotaBytes. A private read would ignore
			// RIGRUN_FILES_STORAGE_QUOTA_BYTES and give one setting two
			// answers -- the defect class P0-320 is about, and here it would
			// mean generated images were capped differently from uploads.
			log.Printf("Image generation: DISABLED. The upload policy will not resolve, and generated images are written against the same per-user quota as uploads: %v", policyErr)
		} else if igStore, storeErr := imagegenapi.NewUserScopedFileStore(fileStore, fileStoragePath, uploadPolicy.QuotaBytes); storeErr != nil {
			log.Printf("Image generation: DISABLED. %v", storeErr)
		} else {
			imagegenSvc = imagegen.NewService(imagegenCfg, igStore)
			log.Printf("Image generation service initialized | storage=%s quota_bytes=%d quota_source=%s", fileStoragePath, uploadPolicy.QuotaBytes, uploadPolicy.QuotaSource)
		}
	} else {
		log.Printf("Image generation: not configured (set RIGRUN_COMFYUI_URL or RIGRUN_SDWEBUI_URL)")
	}

	// Initialize folder store (handlers extracted to internal/server/folders/)
	folderStore, err := storage.NewFolderStore()
	if err != nil {
		log.Printf("Warning: folder store unavailable: %v", err)
	} else {
		log.Printf("Folder store initialized")
	}

	// Initialize share store
	shareStore, err := storage.NewShareStore()
	if err != nil {
		log.Printf("Warning: share store unavailable: %v", err)
	} else {
		log.Printf("Share store initialized")
	}

	// Initialize session store
	sessionStorePath := filepath.Join(dataDir, "sessions.json")
	sessionStore, err := auth.NewSessionStore(sessionStorePath)
	if err != nil {
		log.Printf("Warning: session store unavailable: %v", err)
	} else {
		sessionStore.TerminateAllSessions()
		log.Printf("Session store initialized")
	}

	// API key store. Fatal on failure, deliberately.
	//
	// This is the credential store for every non-interactive client (scripts,
	// the OpenAI-compatible endpoints, anything that cannot hold a session).
	// A server that comes up without it accepts no API keys at all, and the
	// only symptom is a 401 on a key the user is looking at in the UI. That was
	// the previous behaviour — nil was passed here — so the failure mode being
	// refused is the exact defect this fixes, not a hypothetical one. If the
	// store cannot be opened, say which file and stop.
	apiKeyStorePath := filepath.Join(dataDir, "auth", "apikeys.json")
	// P0-41: this used to be auth.NewAuthAuditLogger(log.Default()), which sent
	// every API key create/revoke record to STDERR under an HMAC key generated
	// fresh on each process start. Those are AU-2 audit records; they now enter
	// the same chained audit log as everything else. Fatal on failure -- a
	// server that cannot audit key issuance must not issue keys.
	authAudit, err := auth.NewAuthAuditLogger(auditLogger)
	if err != nil {
		log.Fatalf("FATAL: auth audit logger unavailable: %v", err)
	}
	apiKeyStore, err := auth.OpenAPIKeyStore(apiKeyStorePath, authAudit)
	if err != nil {
		log.Printf("Manage the API key store at %s — deleting that file starts over and revokes every existing API key.", apiKeyStorePath)
		log.Fatalf("FATAL: API key store unavailable: %v", err)
	}
	log.Printf("API key store initialized at %s", apiKeyStorePath)

	// Initialize streaming metrics
	streamMetrics := streaming.NewStreamMetrics()

	// P1-8: the per-user concurrent stream cap is configuration, not a
	// constant. WithMaxPerUser existed and had no caller, so every deployment
	// silently ran on the compiled-in default. A bad value is fatal rather
	// than ignored — running with a limit the operator did not ask for, while
	// the startup log implies otherwise, is the failure this ledger is about.
	maxStreamsPerUser, maxStreamsSource, err := streaming.ResolveMaxPerUser()
	if err != nil {
		log.Fatalf("FATAL: %v", err)
	}
	streamRegistry := streaming.NewStreamRegistry(streamMetrics,
		streaming.WithMaxPerUser(maxStreamsPerUser))
	// M-21: Start background cleanup for expired streams (was never called).
	streamCleanupCtx, streamCleanupCancel := context.WithCancel(context.Background())
	defer streamCleanupCancel()
	streamRegistry.StartCleanup(streamCleanupCtx)
	log.Printf("Streaming | max concurrent streams per user=%d source=%s | idle reap=%ds max duration=%ds | inspect at GET /v1/streams, cancel with DELETE /v1/streams/{id}",
		maxStreamsPerUser, maxStreamsSource,
		streamRegistry.IdleTimeoutSeconds(), streamRegistry.MaxDurationSeconds())

	// Offline / air-gap posture (IL5 SC-7). Read HERE at startup, because this
	// is what decides whether the OpenRouter cloud client is constructed at
	// all: when the posture is on, no client is built, so no request can
	// egress even if a key is present in the environment.
	//
	// RIGRUN_OFFLINE was once documented but inert, because these flags were
	// parsed in internal/config and cmd/serve did not consult it. It does now
	// -- for the budget settings below, and (P0-85) for routing.paranoid_mode.
	offlineMode := envutil.Flag("RIGRUN_OFFLINE") || envutil.Flag("RIGRUN_NO_NETWORK") || envutil.Flag("RIGRUN_PARANOID")
	// P0-85: whether the ENVIRONMENT declared it, as opposed to the user having
	// saved it. The distinction is load-bearing below: an operator's command
	// line pins the posture and no request may turn it off, while a saved
	// setting is the user's own and they may change their mind.
	offlinePinnedByEnv := offlineMode

	// P0-85: THE PERSISTED SETTING, WHICH THIS PROCESS NEVER READ.
	//
	// routing.paranoid_mode has always been honoured by `rigrun chat` and
	// `rigrun ask`. It was never read here -- so the CLI respected a saved
	// air-gap posture and the HTTP server the desktop app talks to did not.
	// The desktop respawns this process on every launch, which made the
	// consequence exact: turn Air-gapped Mode on, quit, relaunch, and it is
	// off, with the card still promising that no data leaves the machine.
	//
	// Read here rather than after the server is built because this flag also
	// decides whether the OpenRouter client is constructed at all. A posture
	// engaged after construction leaves a configured cloud client sitting in
	// the process with a live key in it.
	if fileCfg, cfgErr := config.Load(); cfgErr == nil && fileCfg != nil && fileCfg.Routing.ParanoidMode {
		if !offlineMode {
			log.Println("SC-7: air-gapped mode restored from ~/.rigrun/config.toml (routing.paranoid_mode = true)")
		}
		offlineMode = true
	}

	// Initialize OpenRouter cloud client if API key is set
	// Check multiple env var names for compatibility
	apiKey := os.Getenv("OPENROUTER_API_KEY")
	if apiKey == "" {
		apiKey = os.Getenv("RIGRUN_OPENROUTER_KEY")
	}
	if apiKey == "" {
		apiKey = os.Getenv("RIGRUN_CLOUD_API_KEY")
	}
	var cloudClient *cloud.OpenRouterClient
	if offlineMode {
		if apiKey != "" {
			log.Println("OFFLINE/PARANOID: cloud API key present but IGNORED — cloud routing disabled (SC-7)")
		} else {
			log.Println("OFFLINE/PARANOID: cloud routing disabled (SC-7)")
		}
	} else if apiKey != "" {
		cloudClient = cloud.NewOpenRouterClient(apiKey)
		log.Printf("OpenRouter cloud client configured (key: ...%s)", lastN(apiKey, 4))

		testCtx, testCancel := context.WithTimeout(context.Background(), 5*time.Second)
		_, err := cloudClient.ListModels(testCtx)
		testCancel()
		if err != nil {
			log.Printf("Warning: OpenRouter connectivity test failed: %v", err)
		} else {
			log.Println("OpenRouter cloud client verified")
		}
	} else {
		log.Println("OpenRouter not configured (set OPENROUTER_API_KEY to enable cloud routing)")
	}

	// Set up login authentication (user store + JWT + refresh tokens)
	userStore := auth.NewUserStore()
	revocationSet := auth.NewRevocationSet()
	jwtSvc, err := auth.NewJWTService(auth.JWTConfig{
		Issuer:          "rigrun",
		AccessTokenTTL:  1 * time.Hour,
		RefreshTokenTTL: 24 * time.Hour,
	})
	if err != nil {
		// Fatal unless the operator explicitly asked for no auth.
		//
		// This was a warning, and the server carried on with a nil jwtSvc — which
		// the middleware selection then treated as "no auth wanted" and answered
		// by injecting Role: "admin" into every request. A failure to generate an
		// RSA key turned the server into an unauthenticated admin API, and the
		// -no-auth loopback guardrail below did not fire because it is bound to
		// the flag rather than to the outcome.
		//
		// Refusing to start is the only safe answer: an operator who wanted an
		// open server has a flag for saying so.
		if !*noAuth {
			log.Fatalf("JWT service unavailable and authentication is required: %v", err)
		}
		log.Printf("Warning: JWT service unavailable, continuing because -no-auth was set: %v", err)
	}

	// Memory vector store backs GET /v1/memory (list/search). Without it the
	// endpoint returns 503 "memory services not initialized" and the desktop
	// Memory panel errors. Persisted under <dataDir>/memory; starts empty and
	// fills as conversations/research are indexed.
	vectorStore, err := memory.NewVectorStore(filepath.Join(dataDir, "memory"))
	if err != nil {
		log.Printf("Warning: memory vector store unavailable: %v", err)
		vectorStore = nil
	} else {
		log.Printf("Memory vector store initialized")
	}

	// Embedding service — activates the semantic half of the memory
	// pipeline: context injection into chat, POST /api/v1/memory/search,
	// and post-chat fact write-back. Embeddings run against a LOCAL
	// Ollama (default http://127.0.0.1:11434, model nomic-embed-text)
	// independent of the chat backend, because vLLM/llama.cpp chat hosts
	// generally don't serve embedding models. Every memory path fails
	// open: if the embed host or model is missing, chat proceeds without
	// memory and logs MEMORY_*_ERR. Override with RIGRUN_EMBED_URL /
	// RIGRUN_EMBED_MODEL.
	//
	// RIGRUN_MEMORY_DISABLE (1/true/yes/on) disables all semantic memory
	// PROCESSING — no embedding, no chat context injection, no write-back,
	// and /api/v1/memory/search returns 503. The vector store itself stays
	// wired so GET /v1/memory can still list/delete previously stored
	// records (an operator turning memory off should be able to see and
	// purge what was stored, not be locked out of it).
	var embedSvc *memory.EmbeddingService
	if !envutil.Flag("RIGRUN_MEMORY_DISABLE") && vectorStore != nil {
		embedURL := os.Getenv("RIGRUN_EMBED_URL")
		if embedURL == "" {
			embedURL = "http://127.0.0.1:11434"
		}
		embedCfg := memory.DefaultEmbeddingConfig()
		if m := os.Getenv("RIGRUN_EMBED_MODEL"); m != "" {
			embedCfg.Model = m
		}
		embedBackendCfg := backend.DefaultConfig()
		embedBackendCfg.Type = backend.BackendOllama
		embedBackendCfg.BaseURL = embedURL
		embedBackendCfg.DefaultModel = embedCfg.Model
		embedBackend, embErr := backend.New(embedBackendCfg)
		if embErr != nil {
			log.Printf("Warning: embedding backend unavailable (%v) — semantic memory disabled", embErr)
		} else {
			embedSvc = memory.NewEmbeddingService(embedBackend, embedCfg)
			log.Printf("Memory embedding service initialized (url=%s model=%s)", embedURL, embedCfg.Model)
		}
	}

	// ROUTING ENGINE (P1-1/P1-2/P1-3)
	//
	// One engine, shared by the chat path and the /routing/* endpoints, so
	// the tier a request gets and the state the settings page reports are
	// the same state. Before this, RouteQueryV2, the HealthMonitor and the
	// circuit breaker had no production caller at all, and DailyBudgetCents
	// lived in a map that only the GET handler read.
	//
	// Daily budget precedence: RIGRUN_DAILY_BUDGET_CENTS, then
	// ~/.rigrun/config.toml [routing] daily_budget_cents. Settings ->
	// Routing overrides both at runtime via PUT /api/v1/routing/config.
	dailyBudgetCents := 0.0
	sessionBudgetCents := 0.0
	ollamaProbeURL := os.Getenv("RIGRUN_OLLAMA_URL")
	if fileCfg, cfgErr := config.Load(); cfgErr == nil && fileCfg != nil {
		// Load already folded RIGRUN_DAILY_BUDGET_CENTS and
		// RIGRUN_SESSION_BUDGET_CENTS in on top of the file values via
		// ApplyEnvOverrides.
		dailyBudgetCents = fileCfg.Routing.DailyBudgetCents
		sessionBudgetCents = fileCfg.Routing.SessionBudgetCents
		if ollamaProbeURL == "" {
			ollamaProbeURL = fileCfg.Local.OllamaURL
		}
	} else if cfgErr != nil {
		log.Printf("Routing budget: config unreadable (%v) — starting unlimited; set it in Settings → Routing", cfgErr)
	}
	healthMonitor := router.NewHealthMonitor(ollamaProbeURL, !offlineMode, 30*time.Second)
	budgetTracker := router.NewBudgetTracker(dailyBudgetCents, filepath.Join(dataDir, "routing_budget.json"))
	// P1-33: set after construction because the session cap is deliberately
	// not persisted -- routing_budget.json holds the daily total only.
	budgetTracker.SetSessionLimitCents(sessionBudgetCents)
	routingEngine, engineErr := router.NewEngine(healthMonitor, budgetTracker, router.EngineConfig{
		SliderPosition: 0.5,
		EnabledTiers:   []router.Tier{router.TierCache, router.TierLocal},
	})
	if engineErr != nil {
		// Refuse to run a server that would report routing state it does not
		// have. Unreachable with non-nil arguments; it is here so a future
		// edit passing nil fails at startup rather than silently reverting to
		// the pre-V2 router.
		log.Fatalf("FATAL: routing engine could not be built: %v", engineErr)
	}
	if dailyBudgetCents > 0 {
		log.Printf("Routing: V2 engine active — daily cloud budget %.2f cents (spent today: %.2f)",
			dailyBudgetCents, budgetTracker.SpentTodayCents())
	} else {
		log.Printf("Routing: V2 engine active — daily cloud budget UNLIMITED (set RIGRUN_DAILY_BUDGET_CENTS, or Settings → Routing → Budget Limits)")
	}
	if sessionBudgetCents > 0 {
		log.Printf("Routing: session cloud budget %.2f cents (resets on restart)", sessionBudgetCents)
	}

	// Start the monitor in every posture; cloudProbeAllowed gates the OpenRouter
	// probe on Air-gapped posture, configured cloud key, and enabled cloud tier.
	healthCtx, healthCancel := context.WithCancel(context.Background())
	defer healthCancel()
	healthMonitor.Start(healthCtx)
	defer healthMonitor.Stop()

	// CONVERSATION INDEXER (P1-12)
	//
	// memory.NewBackgroundIndexer had zero callers anywhere in this repo, so
	// semantic memory only ever held facts extracted from turns taken while
	// the process was up: not one of the conversations already on disk was
	// searchable. ServerConfig.BackgroundIndexer existed and was assigned to a
	// Server field nothing read -- the receiving half was wired and the
	// producing half was never built.
	//
	// The source is the CHAT store (~/.rigrun/chat), which is where this
	// server writes conversations, not the legacy storage.ConversationStore the
	// dead constructor took. Soft-deleted conversations are excluded and, if
	// they were indexed before being deleted, purged on the next pass.
	//
	// Refusing loudly rather than proceeding quietly: when the indexer cannot
	// be built, past conversations are simply absent from semantic search, and
	// an absence is indistinguishable from an empty history unless somebody
	// says so.
	var convIndexer *memory.ConversationIndexer
	if vectorStore != nil {
		idxCfg := memory.IndexerConfigFromEnv(dataDir)
		var idxErr error
		convIndexer, idxErr = memory.NewConversationIndexer(
			memory.NewChatStoreSource(chatStore), embedSvc, vectorStore, idxCfg)
		if idxErr != nil {
			log.Printf("Warning: conversation indexer unavailable (%v) -- PAST conversations will not be semantically searchable; only new turns will be", idxErr)
			convIndexer = nil
		} else {
			log.Printf("Conversation indexer initialized (source=chat-store interval=%s batch=%d); set %s=off to disable",
				idxCfg.Interval, idxCfg.BatchSize, memory.EnvIndexEnabled)
		}
	}

	// VOICE INPUT (FINISH.md P3-73 / P3-479).
	//
	// THE WIRE THAT WAS NOT THERE. `server.WhisperConfig` was declared, read by
	// handleTranscribeAudio, reported by /health and consumed by
	// NewServerWithConfig -- and assigned nowhere outside two test files. The
	// ServerConfig literal below had 42 fields and this was not one of them, so
	// every shipped build omitted `whisper` from /health, rendered no
	// microphone, and answered POST /v1/audio/transcribe with 503 "not
	// configured". ADR 0002 recorded the opposite and reached its disposition
	// on the strength of a switch that did not exist.
	//
	// OFF is still the default, and that is now a decision rather than an
	// accident: config.Default() sets Whisper.Enabled = false, so a deployment
	// that says nothing gets no voice surface -- which is what the ADR believed
	// was already true.
	//
	// The OpenAI key is deliberately the SAME cloud key resolved above rather
	// than a second one: a user who has configured cloud access once should not
	// have to configure it again to dictate, and two places to put one secret
	// is two places to leak it. The egress gates in handleTranscribeAudio
	// (P0-82) are what keep that safe -- classification and paranoid/offline
	// mode both block the upload before the key is ever used.
	var whisperCfg *server.WhisperConfig
	if fileCfg, cfgErr := config.Load(); cfgErr == nil && fileCfg != nil {
		whisperCfg = server.WhisperConfigFromFile(fileCfg.Whisper, apiKey)
	} else if cfgErr != nil {
		log.Printf("Warning: voice configuration unreadable (%v) — voice input is off for this run", cfgErr)
	}

	// Build server with all dependencies via ServerConfig
	cfg := server.ServerConfig{
		RoutingEngine:        routingEngine,
		VectorStore:          vectorStore,
		EmbeddingService:     embedSvc,
		BackgroundIndexer:    convIndexer,
		Backend:              b,
		CloudClient:          cloudClient,
		ConversationStore:    convStore,
		ChatService:          chatService,
		TemplateStore:        templateStore,
		ShareStore:           shareStore,
		TemplateStoreV1:      templateStoreV1,
		SkillsStore:          skillsStore,
		FileStore:            fileStore,
		FileStoragePath:      fileStoragePath,
		SessionStore:         sessionStore,
		JWTService:           jwtSvc,
		RevocationSet:        revocationSet,
		APIKeyStore:          apiKeyStore,
		StreamRegistry:       streamRegistry,
		StreamMetrics:        streamMetrics,
		ProjectStore:         projectStore,
		ProjectDocStore:      projectDocStore,
		ResearchSessionStore: researchStore,
		ToolSettingsStore:    toolSettingsStore,
		SandboxManager:       sandboxMgr,
		SandboxPool:          sandboxPool,
		ClassifierSlot:       classifierSlot,
		VisionBackend:        visionBackend,
		VisionModel:          visionModelName,
		SglangBackend:        sglangBackend,
		// P0-174: /health reports whether the model-server search is still
		// running, found something, or found nothing.
		ChatBackendStatus: chatStatus,
		// P3-73. The field that made the difference between a feature that
		// exists and a feature that runs.
		WhisperConfig: whisperCfg,
	}
	bootGate.Phase("building-routes", "wiring the API and its middleware")
	srv := server.NewServerWithConfig(*port, cfg)

	// The Server now owns the socket that has been answering since BOOT_BOUND.
	// Set before Start, which is where the hand-off happens (P0-161).
	srv.AdoptBootGate(bootGate)

	// IL5 SC-7: engage paranoid (block-all-cloud) mode when offline/paranoid
	// is set. Combined with never constructing the cloud client above, this
	// makes RIGRUN_OFFLINE an enforced air-gap, not just documentation:
	// routeRequest forces every request to TierLocal regardless of the
	// requested model or any classification.
	if offlineMode {
		// PinParanoidMode when the ENVIRONMENT declared it: engage the flag,
		// engage the process-wide offline guard, and refuse any later request
		// that tries to turn it off. An operator who starts the server with
		// RIGRUN_OFFLINE=1 has not delegated that decision to a PUT body.
		//
		// A posture restored from the config file is the user's own setting,
		// so it is engaged without the pin and they can turn it off again --
		// SetParanoidMode then writes the change back to the same file.
		if offlinePinnedByEnv {
			srv.PinParanoidMode()
			log.Println("SC-7: paranoid/offline mode ENGAGED and PINNED by environment — " +
				"cloud routing + external fetch blocked, requests forced local")
		} else if srv.LoadPersistedParanoidMode() {
			log.Println("SC-7: paranoid/offline mode ENGAGED from saved settings — " +
				"cloud routing + external fetch blocked, requests forced local")
		} else {
			// The config said the posture was on moments ago and says
			// otherwise now, so somebody rewrote the file during startup. The
			// cloud client was already skipped on the strength of the first
			// read, which leaves this process without cloud routing and
			// without the posture that explains why. Say so; the operator can
			// restart to get a coherent one.
			log.Println("SC-7: WARNING — routing.paranoid_mode changed during startup. " +
				"The cloud client was not built, but air-gapped mode is OFF. Restart to resolve.")
		}
	}

	// Optionally disable auth for development
	if *noAuth {
		// The non-loopback refusal used to live here, keyed on this flag. It now
		// lives in Server.Start and keys on the resolved auth mode, because
		// DefaultAuthConfig used to be Enabled:false -- so omitting -no-auth
		// reached the same unauthenticated path with this guard switched off,
		// making the unflagged invocation more dangerous than the explicitly
		// insecure one. The default is Enabled:true now, and the guard keys on
		// the resolved auth mode rather than on this flag.
		srv.WithAuth(server.NoAuthConfig())
		log.Println("WARNING: Authentication disabled (development mode)")
	}

	// Register extracted service routes on the server mux.
	// These services own their own handlers and route registration,
	// reducing the Server struct's field count and setupRoutes() size.
	if connectorStore != nil {
		connectors.NewService(connectorStore).RegisterRoutes(srv.Mux())
	}
	if memoryProfileStore != nil {
		memoryprofile.NewService(memoryProfileStore).RegisterRoutes(srv.Mux())
	}
	if skillsStore != nil {
		skillsapi.NewService(skillsStore, nil).RegisterRoutes(srv.Mux())
	}
	if folderStore != nil {
		// Chat-backed, not the legacy store: the /v1 conversation endpoints
		// write the chat store now, so a folders service reading
		// internal/storage would see an empty list and never warn that a
		// folder still has conversations in it.
		folders.NewService(folderStore, chat.NewFolderLister(chatService)).RegisterRoutes(srv.Mux())
	}
	if projectStore != nil {
		projects.NewService(projectStore, projectDocStore, server.Version).RegisterRoutes(srv.Mux())
	}

	// Initialize Elite model pool with GPU-aware VRAM config.
	//
	// P0-163: the decision lives in pool_gate.go, which explains at length why
	// the condition that used to be here (`gpuInfo.VramGB > 0`) enabled Elite
	// mode with a 4096 MB budget on a machine holding a 16 GB card. The short
	// version: a fabricated 4 satisfies `> 0`, and the else branch below it was
	// unreachable because the CPU fallback could not return zero.
	poolCfg := modelpool.DefaultConfig()
	poolVRAM := resolveElitePoolVRAM(detect.DetectGPUCached)
	applyElitePoolVRAM(&poolCfg, poolVRAM)
	poolCfg.PrimaryModel = b.GetDefaultModel()
	// Same pure function the classifier build uses, over the same boot-time
	// model list. NOT re-run on adoption, and that is a KNOWN GAP rather than a
	// decision: the Elite pool's classifier model is still frozen at boot for
	// exactly the reason P0-182 fixed one layer up. It is recorded here because
	// a gap nobody wrote down is one nobody finds.
	if classifierModel := findClassifierModel(models); classifierModel != "" {
		poolCfg.ClassifierModel = classifierModel
	}
	elitePool := modelpool.New(b, poolCfg)
	if !poolVRAM.Known {
		// The retry, not a longer timeout. Startup detection loses a race with
		// model loading; asking again once the machine is quiet wins it. A
		// failed detection is no longer cached for five minutes either
		// (detect.gpuUnknownCacheDuration), so each attempt is a real probe.
		go retryElitePoolVRAM(context.Background(), elitePool, detect.DetectGPUCached)
	}

	// Phase 3-4 extracted services
	elite.NewService(elitePool, feedbackStore, datasetBuilder, trainer, evaluator).RegisterRoutes(srv.Mux())
	if imagegenSvc != nil {
		// P0-307: the registry makes POST /v1/imagegen/generate cancellable
		// through the DELETE /v1/streams/{id} that already exists, and puts
		// it under the same per-user cap as chat.
		imagegenapi.NewService(imagegenSvc).
			WithStreamRegistry(streamRegistry).
			RegisterRoutes(srv.Mux())
	} else {
		// FINISH.md P0-442. Without this `else` the namespace is simply absent
		// and Go's default mux answers `404 page not found` -- eleven bytes of
		// text/plain, which is also exactly what a MISSPELLED route returns.
		// "Image generation is not configured here" and "that URL does not
		// exist" became the same answer, so no client could tell them apart
		// and no renderer could offer a control for either.
		httputil.RegisterUnavailable(srv.Mux(), "Image generation",
			"Chat, documents and code all work normally; image generation needs a diffusion "+
				"backend on this machine or one RigRun can reach.",
			"/v1/imagegen/", "/api/v1/imagegen/")
	}
	sandboxapi.NewService(sandboxMgr, sandboxPool).RegisterRoutes(srv.Mux())
	if fileStore != nil {
		fileapi.NewService(fileStore, fileStoragePath).RegisterRoutes(srv.Mux())
	} else {
		// The same condition, one namespace over, and it had the same answer.
		// P0-442 is a CLASS: `cmd/serve` registers namespaces behind `if`
		// statements, and every one of them has answered a bare 404 for its
		// whole life when its condition was false.
		httputil.RegisterUnavailable(srv.Mux(), "File storage",
			"Chat works normally; attachments and uploads need a storage location RigRun can write to.",
			"/v1/files/", "/api/v1/files/")
	}
	routingapi.NewService(
		routingapi.StatsProviderFunc(func() routingapi.RoutingStats {
			s := srv.Stats().GetStats()
			return routingapi.RoutingStats{
				TotalRequests:  s.TotalRequests,
				CacheHits:      s.CacheHits,
				LocalRequests:  s.LocalRequests,
				CloudRequests:  s.CloudRequests,
				TotalCostCents: s.TotalCostCents,
			}
		}),
		srv.GetParanoidMode,
		srv.SetParanoidMode,
	).WithEngine(routingEngine).WithCloudConfigured(srv.CloudConfigured).RegisterRoutes(srv.Mux())
	log.Printf("Extracted services registered on server mux")

	// Register authapi service (handles login, register, refresh, MFA, etc.)
	if jwtSvc != nil {
		refreshStore := auth.NewRefreshTokenStore()

		// Wire password reset dependencies (persistable user store, reset tokens, notifier)
		persistableUserStorePath := filepath.Join(dataDir, "auth", "users.json")
		persistableUserStore, pusErr := auth.NewPersistableUserStore(persistableUserStorePath)
		if pusErr != nil {
			log.Printf("Warning: persistable user store unavailable: %v", pusErr)
		} else {
			log.Printf("Persistable user store initialized at %s", persistableUserStorePath)
		}
		resetTokenStore := auth.NewResetTokenStore()
		var notifier auth.Notifier = &auth.LogNotifier{}

		authapi.NewService(
			jwtSvc, userStore, revocationSet, refreshStore,
			apiKeyStore,
			sessionStore,
			nil, // oauthService (optional)
			nil, // mfaService (optional)
			persistableUserStore,
			resetTokenStore,
			notifier,
		).RegisterRoutes(srv.Mux())
		log.Printf("Auth service registered (password reset + API keys enabled)")

		// Seed admin user from environment variables (no hardcoded defaults)
		demoUser := os.Getenv("RIGRUN_DEMO_USER")
		demoPass := os.Getenv("RIGRUN_DEMO_PASS")
		if demoUser != "" && demoPass != "" {
			// P3-187: CreateUserWithID, not CreateUser. UserStore is in memory
			// and is repopulated on every boot, so a uuid.New() here handed
			// this account a different identity each start -- and conversations
			// are keyed to the owner by UserID. On docker-compose.production.yml
			// that is the ONLY account there is, so every container recreate
			// orphaned the entire history: the files were intact and decrypting,
			// but GET /api/v1/conversations returned an empty list because the
			// caller was, as far as the store was concerned, someone else.
			// See auth.SeededUserID.
			if _, err := userStore.CreateUserWithID(auth.SeededUserID(demoUser), demoUser, demoPass, "admin"); err != nil {
				log.Printf("Warning: could not seed demo user: %v", err)
			} else {
				log.Printf("Demo user seeded: %s", demoUser)
			}
		} else {
			log.Printf("No RIGRUN_DEMO_USER/RIGRUN_DEMO_PASS set; skipping user seed")
		}

		// Provision the account the desktop app on this machine signs in as.
		//
		// The secret is durable and lives in a file only this user can read; the
		// account itself is registered on every boot, because the store login
		// consults is in memory and starts empty. Fatal on failure rather than
		// continuing: carrying on would leave the server authenticated with no
		// credential able to reach it, which presents to the user as the app
		// being broken and invites turning authentication back off.
		if !*noAuth {
			bootGate.Phase("provisioning-credential",
				"issuing this machine's local-owner credential so the app can sign itself in")
			rigrunHome := dataDir
			if err := os.MkdirAll(rigrunHome, 0700); err != nil {
				log.Fatalf("FATAL: could not create %s: %v", rigrunHome, err)
			}
			cred, credErr := localowner.Ensure(rigrunHome)
			if credErr != nil {
				log.Fatalf("FATAL: could not provision the local credential: %v", credErr)
			}
			if _, err := userStore.CreateUserWithID(cred.UserID, cred.Username, cred.Password, "admin"); err != nil {
				log.Fatalf("FATAL: could not register the %s account: %v", cred.Username, err)
			}
			log.Printf("Local owner ready; the desktop app signs in automatically using %s", localowner.Path(rigrunHome))

			// Hand pre-authentication history to the account that now represents
			// this person. Without it, switching authentication on presents as
			// "the update deleted my chats".
			if chatStore != nil {
				if n, err := chatStore.AdoptLegacyConversations(cred.UserID); err != nil {
					log.Printf("Warning: could not adopt pre-authentication conversations: %v", err)
				} else if n > 0 {
					log.Printf("Adopted %d conversation(s) saved before authentication was enabled", n)
				}
			}

			// P0-113: and the share links written alongside them. A share whose
			// owner is a pre-authentication placeholder is still LIVE -- the
			// public route serves it to anyone holding the URL -- while the
			// owner's own list and revoke endpoint no longer recognise it. Left
			// unadopted, enforcing ownership turns those links into credentials
			// nobody can withdraw.
			if shareStore != nil {
				if n, err := shareStore.AdoptLegacyShares(cred.UserID); err != nil {
					log.Printf("Warning: could not adopt pre-authentication share links: %v", err)
				} else if n > 0 {
					log.Printf("Adopted %d share link(s) created before authentication was enabled", n)
				}
			}

			// P3-124: and the templates. Same ownership model, same filter, and
			// until now no adoption pass -- so switching authentication on took
			// a user's saved templates out of their own list and answered 404
			// for each one by id, silently, because ownedTemplate reports a
			// template you do not own as NOT FOUND rather than forbidden.
			// Nothing was deleted; it simply became unreachable with no error
			// to search for.
			if templateStoreV1 != nil {
				if n, err := templateStoreV1.AdoptLegacyTemplates(cred.UserID); err != nil {
					log.Printf("Warning: could not adopt pre-authentication templates: %v", err)
				} else if n > 0 {
					log.Printf("Adopted %d template(s) saved before authentication was enabled", n)
				}
			}
		}
	}

	// Initialize incident manager with kill switch (IR-4, IR-6)
	incidentMgr, err := security.NewIncidentManager()
	if err != nil {
		log.Printf("Warning: incident manager unavailable: %v", err)
	} else {
		if sessionStore != nil {
			incidentMgr.WithSessionTerminator(sessionStore)
			log.Println("Incident manager initialized with session termination (IR-4)")
		} else {
			log.Println("Incident manager initialized (no session terminator)")
		}
	}

	// (Audit logger + AU-9 HMAC chain are initialized at the top of main,
	// before any subsystem can capture an unprotected global instance.)

	// Start server in background goroutine
	serverErr := make(chan error, 1)
	go func() {
		if err := srv.Start(); err != nil && err != http.ErrServerClosed {
			serverErr <- err
		}
		close(serverErr)
	}()

	// Wait for shutdown signal or server error
	sigChan := make(chan os.Signal, 1)
	signal.Notify(sigChan, syscall.SIGINT, syscall.SIGTERM)

	// Kill switch shutdown channel (IR-4)
	var killSwitchChan <-chan struct{}
	if incidentMgr != nil {
		killSwitchChan = incidentMgr.ShutdownChan()
	} else {
		neverFires := make(chan struct{})
		killSwitchChan = neverFires
	}

	var parentGone <-chan struct{}
	if envutil.Flag("RIGRUN_STOP_ON_STDIN_EOF") {
		parentGone = watchParentPipe(os.Stdin)
	}

	var shutdownReason string
	select {
	case sig := <-sigChan:
		shutdownReason = "signal:" + sig.String()
		log.Printf("Received signal %v, initiating graceful shutdown...", sig)
	case <-parentGone:
		shutdownReason = "parent_closed_stdin"
		log.Println("Parent closed stdin pipe, initiating graceful shutdown...")
	case err := <-serverErr:
		if err != nil {
			log.Fatalf("Server error: %v", err)
		}
		return
	case <-killSwitchChan:
		shutdownReason = "kill_switch"
		log.Println("CRITICAL: Kill switch activated — initiating emergency shutdown (IR-4)")
	}

	// Graceful shutdown with 15-second timeout
	shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer shutdownCancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		log.Printf("Shutdown error: %v", err)
		os.Exit(1)
	}
	// AU-2 (FINISH.md P0-220): the shutdown record.
	//
	// SERVER_STARTUP has been in the audit log since P0-30; the matching
	// shutdown was a log.Printf to stdout, so the audit log showed a process
	// that started and never stopped -- and an assessor reading it cannot tell
	// a clean stop from a kill. Written BEFORE the final stdout line and after
	// srv.Shutdown returns, so the record means "the server stopped serving".
	//
	// auditid.LogSystemEvent, matching SERVER_STARTUP exactly: nobody caused
	// this but the process, and the user column says so rather than being
	// blank. AuditLogger.LogShutdown would have written "SHUTDOWN" with no
	// identity, which is a second vocabulary for one event.
	if err := auditid.LogSystemEvent("", "SERVER_SHUTDOWN", map[string]string{
		"reason": shutdownReason,
	}); err != nil {
		log.Printf("AUDIT ERROR: the shutdown could not be recorded: %v", err)
	}

	log.Println("Server shutdown complete")
}

// findClassifierModel picks the best available model for query classification.
// Prefers the smallest model (1B-3B) to minimize latency. Returns "" if none found.
func findClassifierModel(models []llm.ModelInfo) string {
	if len(models) == 0 {
		return ""
	}

	// First pass: look for known small classifier-friendly models
	preferredPrefixes := []string{
		"gemma4:e2b", "gemma4:e4b",
		"gemma4:e2b", "gemma4:e2b", "gemma4:e4b",
		"phi-3:mini", "gemma:2b", "gemma2:2b",
	}
	for _, prefix := range preferredPrefixes {
		for _, m := range models {
			if m.Name == prefix || strings.HasPrefix(m.Name, prefix) {
				return m.Name
			}
		}
	}

	// Second pass: find the smallest model by file size (likely 1B-3B)
	var smallest llm.ModelInfo
	for _, m := range models {
		if orchestrator.IsEmbeddingModel(m.Name) {
			continue
		}
		if smallest.Name == "" || m.Size < smallest.Size {
			smallest = m
		}
	}

	// Only use if it's reasonably small (< 5GB = ~3B parameter model)
	const maxClassifierSize = 5 * 1024 * 1024 * 1024 // 5GB
	if smallest.Size > 0 && smallest.Size < maxClassifierSize {
		return smallest.Name
	}

	// Fallback: use the smallest model anyway — better than no classifier.
	// The LLM classifier has a 300ms timeout, so even a large model will
	// fall back to keywords if it can't respond fast enough.
	if smallest.Name != "" {
		return smallest.Name
	}

	return ""
}

// startChatBackendResolution asks the one bounded question that has to be
// answered before the backend is built, and puts everything else in the
// background.
//
// Returns whether the CONFIGURED address answered, which is the only case in
// which startup already knows what models exist.
//
// search is injected for the same reason adoptChatBackend takes it: a test of
// "this returns without waiting" must not sweep the machine it is running on.
//
// The 2-second probe is deliberately kept synchronous and is not a compromise:
// it asks ONE address, so its cost does not grow with how many model servers
// are on the network, and it decides which concrete backend type gets built --
// a decision that cannot be revisited afterwards, because the concrete type is
// what internal/server asserts on.
// P0-182 changes the SHAPE of the return, not the timing: the caller is handed
// a starter to call rather than having the goroutine launched from inside here.
// The reason is a race, not a preference — the boot-time classifier decision
// and the first adoption both write the same slot, and the starter lets the
// caller order them. `startSearch` is nil when the configured address answered
// and there is nothing to search for.
func startChatBackendResolution(b backend.FullBackend, cfg backend.Config, status *server.ChatBackendStatus,
	search func() (baseURL, model, source string)) (configuredAnswered bool, startSearch func(onAdopt func([]llm.ModelInfo))) {
	if answersModels(cfg.BaseURL) {
		log.Printf("CHAT_BACKEND_RESOLVED | %s answered — no search needed", cfg.BaseURL)
		status.Ready(cfg.BaseURL, cfg.DefaultModel)
		return true, nil
	}
	log.Printf("CHAT_BACKEND_UNREACHABLE | %s did not answer — searching in the background; "+
		"the server does NOT wait for this", cfg.BaseURL)
	status.Searching("no model server answered yet; looking for one")

	// THE go KEYWORD IS STILL THE FIX. Everything else in P0-174 exists to make
	// this line safe to write; it is now written one call frame further out.
	return false, func(onAdopt func([]llm.ModelInfo)) {
		go adoptChatBackend(b, status, search, onAdopt)
	}
}

// buildLLMClassifier picks a classifier model out of `models` and builds the
// classifier, or returns nil when there is nothing to build one from.
//
// P0-182: ONE definition, called twice — once at boot and once if the
// background sweep later adopts a model server. Before this it was a block
// inline in main() that ran exactly once, which is why a model server that
// appeared thirty seconds after launch left the router on keywords until the
// next restart.
//
// nil is a real, correct answer and the caller must treat it as one: it means
// no model suitable for classification is being served, and the router uses
// router.KeywordFallback. It is not an error and it is not hidden.
func buildLLMClassifier(b backend.FullBackend, models []llm.ModelInfo, timeout time.Duration) *router.LLMClassifier {
	// Dedicated classifier backend (separate llama-server on a different port).
	// Independent of which chat backend is in use, so it is tried first and its
	// answer does not depend on `models` at all.
	if classifierURL := os.Getenv("RIGRUN_CLASSIFIER_URL"); classifierURL != "" {
		classifierBackend, classifierErr := backend.New(backend.Config{
			Type:         backend.BackendLlamaCpp,
			BaseURL:      classifierURL,
			DefaultModel: "gemma4:e2b",
			Timeout:      timeout,
		})
		if classifierErr != nil {
			log.Printf("Warning: classifier backend failed: %v (using keyword fallback)", classifierErr)
			return nil
		}
		// Auto-detect classifier model name from the dedicated server
		clsCtx, clsCancel := context.WithTimeout(context.Background(), 5*time.Second)
		clsModels, clsListErr := classifierBackend.ListModels(clsCtx)
		clsCancel()
		clsModelName := "gemma4:e2b"
		if clsListErr == nil && len(clsModels) > 0 {
			clsModelName = clsModels[0].Name
		}

		classifierConfig := router.DefaultClassifierConfig()
		classifierConfig.Model = clsModelName
		c := router.NewLLMClassifier(classifierBackend, classifierConfig)
		log.Printf("LLM classifier initialized with dedicated backend: %s (%s)", classifierURL, clsModelName)
		go c.Warmup(context.Background())
		return c
	}

	classifierModel := findClassifierModel(models)
	defaultChatModel := b.GetDefaultModel()
	if classifierModel == "" || classifierModel == defaultChatModel {
		log.Printf("LLM classifier: using keyword fallback (classifier=%s same as chat model or not found)", classifierModel)
		return nil
	}

	// Same-server classifier (model available on the chat backend).
	classifierConfig := router.DefaultClassifierConfig()
	classifierConfig.Model = classifierModel
	c := router.NewLLMClassifier(b, classifierConfig)
	log.Printf("LLM classifier initialized with model: %s", classifierModel)

	// Warm up the classifier in the background (loads model into VRAM)
	go c.Warmup(context.Background())
	return c
}

// adoptChatBackend finds a model server and points chat at it, off the startup
// path.
//
// search is injected so this can be tested without a model server; production
// passes searchForChatBackend.
//
// P0-174. This is everything resolveChatBackend used to do synchronously,
// minus the one bounded probe that had to stay (see the call site). It runs in
// its own goroutine, so nothing here can delay /health reaching 200, and it
// reports what it is doing through status so /health can tell a client the
// difference between STILL LOOKING and LOOKED AND FOUND NOTHING.
//
// Order matters and is deliberate:
//
//  1. A role from the saved build stack. The user already told the app about
//     these and they are usually the best models on the network, often on
//     another machine entirely, which no amount of localhost scanning finds.
//  2. Anything discoverable on this machine, for a fresh install with Ollama or
//     LM Studio already running.
//
// (The configured address was step 0 and has already been asked.)
//
// IT KEEPS LOOKING. A user who launches RigRun and THEN starts Ollama is the
// normal fresh-install order, and before this the only way to be noticed was to
// restart the server. Retrying is cheap precisely because it is cheap to fail:
// the sweep is LOCAL-ONLY (DiscoverModels is passed no hosts), four ports, and
// a closed port refuses instantly. The loop ends the moment something is
// adopted.
//
// Every substitution is logged, because a silent swap is its own bug: a user
// debugging which model answered deserves to know it was not the one they set.
// onAdopt is called once, with the model list the adopted server advertises,
// immediately after chat is retargeted at it (P0-182). It may be nil. It runs
// on this goroutine and must not block for long: nothing else is waiting on it,
// but the sweep goroutine is the only thing that will ever report an adoption.
func adoptChatBackend(b backend.FullBackend, status *server.ChatBackendStatus,
	search func() (baseURL, model, source string), onAdopt func([]llm.ModelInfo)) {
	// The compile-time checks in internal/backend/chat_retarget.go prove both
	// concrete backends implement this, and backend.New returns nothing else.
	// If that ever stops being true the search must not run silently into a
	// dead end, so it says so and stops.
	target, ok := b.(backend.ChatRetargeter)
	if !ok {
		log.Printf("CHAT_BACKEND_NOT_RETARGETABLE | %T cannot be pointed at a different server; "+
			"the background search would have nowhere to put its answer, so it is not running", b)
		status.None("this backend cannot be retargeted at runtime")
		return
	}

	for attempt := 0; ; attempt++ {
		if attempt > 0 {
			time.Sleep(chatBackendRetryInterval)
			status.Searching("still looking for a model server")
		}

		baseURL, model, source := search()
		if baseURL == "" {
			if attempt == 0 {
				// Logged once, not once per sweep: this loop runs for the life
				// of the process and a line every 30 seconds would bury the log
				// of a server that is otherwise working fine.
				log.Printf("CHAT_BACKEND_NONE | no model server answered anywhere — chat cannot reply yet. " +
					"Still looking; start one and it will be picked up without a restart")
			}
			status.None("no model server answered; still checking every " + chatBackendRetryInterval.String())
			continue
		}

		target.RetargetChat(baseURL, model)
		log.Printf("CHAT_BACKEND_RESOLVED | %s: using %s at %s", source, model, baseURL)
		status.Adopted(baseURL, model, source)
		// The same listing that was already being logged, now also HANDED to
		// the adoption hook rather than thrown away — P0-182. The list is what
		// a classifier is chosen from, and it is the only place a caller can
		// learn what the adopted server serves without asking the network a
		// second time.
		adopted := logAvailableModels(b)
		if onAdopt != nil {
			onAdopt(adopted)
		}
		return
	}
}

// chatBackendRetryInterval is how often the background search asks again after
// finding nothing.
//
// Thirty seconds. The sweep it guards is four local ports against a machine
// with nothing listening, which is four instant refusals, so the cost of being
// wrong in the impatient direction is negligible; the cost of being wrong in
// the patient direction is a user who started Ollama and is staring at a chat
// box that will not answer for another minute.
// A var, not a const, for one reason: the retry is a REQUIREMENT ("a model
// server that appears later must still be adopted") and a requirement that
// takes 30 seconds to observe does not get tested.
var chatBackendRetryInterval = 30 * time.Second

// searchForChatBackend asks the saved build stack, then this machine, and
// returns the first model server that PROVED it serves something.
//
// Empty baseURL means nothing answered anywhere.
func searchForChatBackend() (baseURL, model, source string) {
	// The build stack, which the user configured by hand or by detection.
	if home, err := os.UserHomeDir(); err == nil {
		path := filepath.Join(home, ".rigrun", "orchestrator", "stack.json")
		if blob, err := os.ReadFile(path); err == nil {
			var saved struct {
				Roles map[string]struct {
					BaseURL string `json:"base_url"`
					Model   string `json:"model"`
				} `json:"roles"`
			}
			if json.Unmarshal(blob, &saved) == nil {
				// Coder first: it is the largest model in a detected stack.
				for _, role := range []string{"coder", "verifier", "breaker", "tester"} {
					r, ok := saved.Roles[role]
					if !ok || !answersModels(r.BaseURL) {
						continue
					}
					return strings.TrimSuffix(r.BaseURL, "/v1"), r.Model, "the build stack's " + role
				}
			}
		}
	}

	// Anything running on this machine.
	//
	// P0-135: this asks discovery now, which makes every advertised model
	// complete a chat round-trip before it is offered. The old 8s budget
	// belonged to a scan that only LISTED models; it cannot outlast an endpoint
	// that takes ~16s to return its 502, and giving up early turns a BROKEN
	// server into an ABSENT one. Closed ports still refuse instantly, so nothing
	// is paid on a machine with no model server — the budget is spent only when
	// something is listening and is being asked to prove itself.
	//
	// P0-174 did NOT shorten this, and that is the point: it costs a user
	// nothing now, because nobody is waiting for it.
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	if found := orchestrator.DiscoverModels(ctx, nil); len(found) > 0 && len(found[0].Models) > 0 {
		return found[0].BaseURL, found[0].Models[0], "found on this machine"
	}
	return "", "", ""
}

// logAvailableModels lists what the backend is serving, and picks a default that
// exists.
//
// Lifted verbatim out of the startup sequence by P0-174 so it can run at the
// two moments it is actually useful -- when the configured server answered, and
// when a search adopted one -- instead of unconditionally on the startup path
// against an address that may well be dead.
func logAvailableModels(b backend.FullBackend) []llm.ModelInfo {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	models, err := b.ListModels(ctx)
	if err != nil {
		log.Printf("Warning: could not list models: %v", err)
		return nil
	}
	if len(models) == 0 {
		log.Println("Warning: no models installed")
		return nil
	}
	defaultModel := b.GetDefaultModel()
	found := false
	for _, m := range models {
		if m.Name == defaultModel {
			found = true
			break
		}
	}
	if !found {
		chosen := ""
		for _, m := range models {
			if !orchestrator.IsEmbeddingModel(m.Name) {
				chosen = m.Name
				break
			}
		}
		if chosen != "" {
			b.SetModel(chosen)
			log.Printf("Default model %q not installed, using %q", defaultModel, chosen)
		} else {
			log.Printf("Default model %q not installed, and no chat model found among %d installed model(s)", defaultModel, len(models))
		}
	} else {
		log.Printf("Using default model: %s", defaultModel)
	}
	log.Printf("Available models: %d", len(models))
	for _, m := range models {
		log.Printf("  - %s (%.1f GB)", m.Name, float64(m.Size)/(1024*1024*1024))
	}
	return models
}

// answersModels reports whether an OpenAI-compatible server is listening.
func answersModels(base string) bool {
	base = strings.TrimSpace(base)
	if base == "" {
		return false
	}
	c := &http.Client{Timeout: 2 * time.Second}
	resp, err := c.Get(strings.TrimSuffix(base, "/") + "/v1/models")
	if err != nil {
		return false
	}
	defer func() { _ = resp.Body.Close() }()
	return resp.StatusCode == http.StatusOK
}
