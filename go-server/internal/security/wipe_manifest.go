// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// wipe_manifest.go - the written-down answer to "what does a data wipe remove?"
//
// THE EVENT THIS EXISTS FOR (P0-53). The IR-9 / MP-6 data-wipe control removed
// conversations/, cache.json and two session files. That was less than half of
// what the data directory holds, and the half it missed included chat/ -- the
// ENCRYPTED CHAT STORE the desktop actually writes every conversation into.
// On this machine that directory held 1,555 entries. Running
// "rigrun data sanitize --all --confirm" deleted an empty legacy directory,
// printed "All data sanitized", and left every conversation on disk.
//
// The fix is not "add chat/ to the list". That is what the list already was --
// a hand-maintained set of paths that fell behind the stores as they were
// added, silently, because a wipe that finds nothing looks exactly like a wipe
// that worked. The fix is that there is now ONE table naming every entry the
// data directory can contain, each marked wiped or kept WITH THE REASON, and
// TestWipeManifestNamesEveryDataDirEntry fails when a new store appears that
// this table does not mention. A new store cannot be added without someone
// typing out whether a wipe removes it.
//
// The two failure modes are not symmetric, and the table is shaped by that:
//
//   - Leaving user content behind is a control that lies. Everything that
//     holds what the user said, wrote, uploaded or had indexed is wiped,
//     INCLUDING backups/ -- which BackupTypeFull fills by walking the whole
//     data directory, so a wipe that spared it would leave a complete copy of
//     everything it had just deleted sitting next to the hole.
//
//   - Removing something the user did not expect to lose is worse. Credentials,
//     the audit trail and security-control state are KEPT, each for a stated
//     reason, and the control says so rather than quietly doing it.
//
// Entries this table does not name are NOT touched. Deleting unknown files out
// of a directory this program does not exclusively own is a different and worse
// behaviour than missing one, and the structural test is what keeps the unknown
// set empty.

package security

import (
	"fmt"
	"path/filepath"
	"sort"
	"strings"
)

// WipeCoverage is one entry directly under the RigRun data directory
// (RIGRUN_DATA_DIR, else ~/.rigrun) and the wipe's decision about it.
type WipeCoverage struct {
	// Name is the path relative to the data directory, slash-separated.
	Name string

	// IsDir is true when the entry is a directory, which is removed
	// recursively rather than overwritten in place.
	IsDir bool

	// Wiped is the decision. True means SanitizeAll securely deletes it.
	Wiped bool

	// Writer names the source that creates the entry, so an entry that stops
	// matching a real writer can be found. TestEveryWipedNameIsOneSomething
	// ActuallyWrites checks this is not fiction.
	Writer string

	// Reason states why it is wiped, or why it is kept. A kept entry without a
	// defensible reason is a coverage gap wearing a label.
	Reason string
}

// wipeManifest is the table. Order is display order: content first, then the
// exclusions, because the exclusions are the part a reader must not miss.
var wipeManifest = []WipeCoverage{
	// USER CONTENT -- WIPED
	{
		Name: "chat", IsDir: true, Wiped: true,
		Writer: "internal/chat/store.go",
		Reason: "the encrypted chat store; the primary record of every conversation the desktop app has held. This is the entry P0-53 was about: the wipe did not touch it.",
	},
	{
		Name: "conversations", IsDir: true, Wiped: true,
		Writer: "internal/storage/conversations.go",
		Reason: "the older conversation store, still written by the HTTP conversation API.",
	},
	{
		Name: "conversation_index_state.json", Wiped: true,
		Writer: "internal/memory/indexer.go",
		Reason: "records which chat entries have been embedded, keyed by conversation id; a per-conversation list is still a list of conversations.",
	},
	{
		Name: "memory", IsDir: true, Wiped: true,
		Writer: "cmd/serve/main.go (memory.NewVectorStore)",
		Reason: "the vector store. Embeddings are derived from conversation text and the chunks are stored alongside them, so this is conversation content in another shape.",
	},
	{
		Name: "memory_profiles", IsDir: true, Wiped: true,
		Writer: "internal/storage/memory_profile.go",
		Reason: "what the assistant has been told to remember about the user.",
	},
	{
		Name: "cache.json", Wiped: true,
		Writer: "internal/cache/storage.go",
		Reason: "the response cache holds prompts and completions verbatim.",
	},
	{
		Name: "semantic_cache.json", Wiped: true,
		Writer: "internal/cli/cache_cmd.go",
		Reason: "the semantic cache's sibling file, same content.",
	},
	{
		Name: "feedback.db", Wiped: true,
		Writer: "internal/feedback/store.go",
		Reason: "message ratings and free-text feedback, each row quoting the message it is about.",
	},
	{
		Name: "feedback.db-wal", Wiped: true,
		Writer: "internal/feedback/store.go (PRAGMA journal_mode=WAL)",
		Reason: "SQLite's write-ahead log. Named separately because deleting only feedback.db leaves committed rows recoverable from the WAL -- on this machine the WAL was twenty times the size of the database.",
	},
	{
		Name: "feedback.db-shm", Wiped: true,
		Writer: "internal/feedback/store.go (PRAGMA journal_mode=WAL)",
		Reason: "SQLite's shared-memory index for the WAL above.",
	},
	{
		Name: "vram-footprints.json", Wiped: true,
		Writer: "internal/detect/footprint_store.go",
		Reason: "which models this person loaded, on what hardware, and when. Each " +
			"record is keyed by blob digest and carries a timestamp, so the file is a " +
			"usage trail even though no conversation text is in it -- it answers 'did " +
			"they run a 70B' and 'were they using this machine last Tuesday'. WIPED " +
			"rather than kept because the cost of losing it is only re-measurement, " +
			"and P0-237 designed it to heal itself on the machines that care: the " +
			"backend records a footprint after any load it already performs. A cache " +
			"that rebuilds for free is not a reason to leave a record behind.",
	},
	{
		Name: "projects", IsDir: true, Wiped: true,
		Writer: "internal/storage/projects.go",
		Reason: "user-created projects and their instructions.",
	},
	{
		Name: "project_docs", IsDir: true, Wiped: true,
		Writer: "cmd/serve/main.go (storage.NewProjectDocumentStore)",
		Reason: "documents the user attached to a project.",
	},
	{
		Name: "folders", IsDir: true, Wiped: true,
		Writer: "internal/storage/folders.go",
		Reason: "conversation folders; the names are user-authored and the membership lists which conversations exist.",
	},
	{
		Name: "research", IsDir: true, Wiped: true,
		Writer: "internal/storage/research.go",
		Reason: "saved research reports, including the queries that produced them.",
	},
	{
		Name: "shares", IsDir: true, Wiped: true,
		Writer: "internal/storage/shares.go",
		Reason: "shared conversation snapshots -- a second copy of the conversation body.",
	},
	{
		Name: "skills", IsDir: true, Wiped: true,
		Writer: "internal/storage/skills.go",
		Reason: "user-authored skills: prompts and instructions the user wrote, stored verbatim.",
	},
	{
		Name: "templates", IsDir: true, Wiped: true,
		Writer: "internal/storage/templates.go",
		Reason: "user-authored templates. Kept separate from prompt-templates/ below; both are wiped, because the migration between them means content can be in either.",
	},
	{
		Name: "prompt-templates", IsDir: true, Wiped: true,
		Writer: "internal/chat/template.go",
		Reason: "user-authored prompt templates. A separate directory from templates/ since the migration in template.go; a wipe naming only one of the two would miss the live one.",
	},
	{
		Name: "files", IsDir: true, Wiped: true,
		Writer: "cmd/serve/main.go (fileStoragePath)",
		Reason: "the bytes of every file the user uploaded.",
	},
	{
		Name: "file_metadata", IsDir: true, Wiped: true,
		Writer: "cmd/serve/main.go (files.NewFileMetadataStore)",
		Reason: "filenames, sizes and owners for those uploads.",
	},
	{
		Name: "pdfs", IsDir: true, Wiped: true,
		Writer: "internal/server/pdf_handlers.go",
		Reason: "rendered research PDFs, which contain the report text.",
	},
	{
		Name: "codebase", IsDir: true, Wiped: true,
		Writer: "internal/index/shared.go",
		Reason: "the code index. It holds extracted source from whatever repositories the user pointed it at, which is their content and not RigRun's.",
	},
	{
		Name: "training", IsDir: true, Wiped: true,
		Writer: "internal/training/trainer.go",
		Reason: "fine-tuning corpora built from the user's own traffic.",
	},
	{
		Name: "costs", IsDir: true, Wiped: true,
		Writer: "internal/metrics/cost_storage.go",
		Reason: "per-session cost records: one entry per conversation, with model and token counts. Not message text, but an itemised history of when the user worked and on what.",
	},
	{
		Name: "builds", IsDir: true, Wiped: true,
		Writer: "internal/orchestrator/store.go, internal/server/orchestrator_runs.go",
		Reason: "agentic build runs and their workspaces, which contain the user's source files. NOT covered when RIGRUN_BUILD_DIR points the workspace outside the data directory -- see WipeCoverageSummary.",
	},
	{
		Name: "connectors", IsDir: true, Wiped: true,
		Writer: "internal/storage/connectors.go",
		Reason: "user-defined connectors. Wiped despite holding endpoint configuration because the definitions are user-authored and name external systems the user works with.",
	},
	{
		Name: "tool_settings", IsDir: true, Wiped: true,
		Writer: "internal/storage/tool_settings.go",
		Reason: "per-user tool approval mode choices (ask, sandboxed, all). Wiped so sanitizing user data resets standing tool approval permissions back to the ask default.",
	},
	{
		Name: "sessions.json", Wiped: true,
		Writer: "cmd/serve/main.go (sessionStorePath)",
		Reason: "the session store: who was signed in, from where, and when.",
	},
	{
		Name: "session.json", Wiped: true,
		Writer: "internal/security/sanitize.go (SanitizeSession)",
		Reason: "current-session scratch state: the conversation and model the last session was working in.",
	},
	{
		Name: "current_session.json", Wiped: true,
		Writer: "internal/security/sanitize.go (SanitizeSession)",
		Reason: "the second name the same scratch state has been written under; both are wiped so a rename between versions cannot leave one behind.",
	},
	{
		Name: "tmp", IsDir: true, Wiped: true,
		Writer: "internal/server/audio_handlers.go (handleTranscribeAudio)",
		Reason: "in-flight scratch for uploads being processed: today the uploaded RECORDING and the transcript whisper.cpp writes beside it (P0-82). Each request removes its own subdirectory, so this should be empty -- but \"should be empty\" is exactly the state a crash, a kill or a failed removal leaves content in, and that content is audio of the user speaking plus a plain-text transcript of it.",
	},
	{
		Name: "backups", IsDir: true, Wiped: true,
		Writer: "internal/security/backup.go (BackupDirName)",
		Reason: "BackupTypeFull walks the ENTIRE data directory, so an archive here can contain a complete copy of every store above. Sparing it would leave the wipe's own output intact next to the hole it made; this is the single entry most able to make the control a lie.",
	},

	// KEPT -- and the reason it is kept
	{
		Name: "whisper", IsDir: true, Wiped: false,
		Writer: "internal/server/whisper_engine.go",
		Reason: "KEPT. The local transcription engine binary (whisper-cli/whisper/main) " +
			"and, under models/, its model weights. Wave 53 gave voice a settings panel " +
			"that discovers an engine on PATH or in this directory, which is what put an " +
			"entry here that the manifest did not name. " +
			"NOT USER CONTENT: nothing the user said, wrote, uploaded or had indexed is " +
			"stored here. Recorded audio and its transcript are transient and live " +
			"under tmp/audio, which this manifest already names -- the upload is written " +
			"to a per-request scratch directory and removed when the request ends. " +
			"KEPT rather than wiped on the vram-footprints.json test: that file is a " +
			"usage trail and was wiped because it rebuilds for free, and a cache that " +
			"heals itself is not a reason to leave a record behind. This does not heal " +
			"for free. It is a third-party binary and multi-hundred-megabyte weights the " +
			"user fetched once, and wiping them turns a spillage clean-up into a silent " +
			"re-download on a machine that may be offline -- while erasing nothing " +
			"anyone said. " +
			"THE ONE THING IT DOES REVEAL is that this person enabled voice at all. That " +
			"is a weaker signal than the transcripts it does not hold, and someone who " +
			"wants the engine gone can delete the directory or turn voice off in " +
			"Settings, which is a control the product now has.",
	},
	{
		Name: "audit.log", Wiped: false,
		Writer: "internal/security/audit/event.go",
		Reason: "KEPT. AU-9: audit records are protected from unauthorised deletion, and the wipe itself is an audited event -- destroying the log as part of the wipe erases the record that the wipe happened. Its rotations (audit_<timestamp>.log) are kept for the same reason. Deleting the audit trail is a separate, separately-confirmed command: rigrun sanitize audit.",
	},
	{
		Name: "audit_chain.json", Wiped: false,
		Writer: "internal/security/auditprotect.go",
		Reason: "KEPT. The hash chain that makes the audit log tamper-evident; useless without the log and vice versa.",
	},
	{
		Name: "audit_witness.txt", Wiped: false,
		Writer: "internal/security/auditprotect.go",
		Reason: "KEPT. The witness file for the chain above.",
	},
	{
		Name: "audit", IsDir: true, Wiped: false,
		Writer: "LEGACY -- nothing writes this any more. Was internal/cli/consent.go (writeAuditLog), removed by P0-320.",
		Reason: "KEPT. Consent-acknowledgement logs (consent_YYYY-MM-DD.log) written by RigRun before P0-320, when consent events went to a second, unsigned, unchained sink beside audit.log. They are compliance evidence rather than user content, and an install upgraded across that change still holds them, so the wipe leaves them where the rest of the audit trail is left. New consent events go to audit.log through the one logger.",
	},
	{
		Name: ".audit_hmac_key", Wiped: false,
		Writer: "internal/security/audit_hmac_key.go (HMACKeyFileName)",
		Reason: "KEPT. The key that signs the audit log; removing it invalidates verification of the records that are being kept.",
	},
	{
		Name: ".audit_retired_keys.json", Wiped: false,
		Writer: "internal/security/audit_key_ring.go (RetiredAuditKeysFileName)",
		Reason: "KEPT. Retired audit-signing keys, needed to verify older records.",
	},
	{
		Name: "master.key", Wiped: false,
		Writer: "internal/security/encrypt.go",
		Reason: "KEPT. A data wipe is not an account wipe. Every store this key protected is removed, so keeping it exposes nothing; removing it would strand any backup or export the user made deliberately.",
	},
	{
		Name: "master.key.salt", Wiped: false,
		Writer: "internal/security/encrypt.go (InitializeWithPassword)",
		Reason: "KEPT. The salt half of the key above; keeping one and deleting the other would leave a key that cannot be derived, which is a worse outcome than keeping both.",
	},
	{
		Name: "mfa.key", Wiped: false,
		Writer: "internal/security/mfa_store.go",
		Reason: "KEPT. Wiping enrolled MFA secrets would lock the user out of their own machine as a side effect of deleting their chat history.",
	},
	{
		Name: ".rbac_hmac_key", Wiped: false,
		Writer: "internal/security/rbac.go",
		Reason: "KEPT. Signs the role assignments; deleting it degrades access control.",
	},
	{
		Name: ".baseline_key", Wiped: false,
		Writer: "internal/security/integrity.go (BaselineKeyFile)",
		Reason: "KEPT. Signs the integrity baseline (SI-7).",
	},
	{
		Name: "session_hmac.key", Wiped: false,
		Writer: "internal/auth session store",
		Reason: "KEPT. Credential material, same reason as master.key.",
	},
	{
		Name: "auth", IsDir: true, Wiped: false,
		Writer: "cmd/serve/main.go (auth/users.json, auth/apikeys.json)",
		Reason: "KEPT. Accounts, API-key records and their sealing keys. Deleting these is 'delete my account', which is a different control with a different confirmation.",
	},
	{
		Name: "local-credential.json", Wiped: false,
		Writer: "internal/server/localowner",
		Reason: "KEPT. The local-owner credential the desktop app signs in with; removing it makes the app unable to start.",
	},
	{
		Name: "checksums.json", Wiped: false,
		Writer: "internal/security/integrity.go (DefaultChecksumFile)",
		Reason: "KEPT. The SI-7 integrity baseline. Clearing it makes the next integrity check pass vacuously.",
	},
	{
		Name: "lockout_state.json", Wiped: false,
		Writer: "internal/security/lockout.go (LockoutStateFile)",
		Reason: "KEPT. AC-7 failed-logon counters. A wipe that resets them is an authenticated brute-force reset.",
	},
	{
		Name: "lockout_state.json.key", Wiped: false,
		Writer: "internal/security/lockout.go",
		Reason: "KEPT. Signs the lockout counters above; without it the counters no longer verify and AC-7 fails open.",
	},
	{
		Name: "login_history.json", Wiped: false,
		Writer: "internal/security/previous_logon.go (LoginHistoryFile)",
		Reason: "KEPT. AC-9 previous-logon notification data; it is the evidence a user uses to notice an intrusion.",
	},
	{
		Name: "login_history.json.key", Wiped: false,
		Writer: "internal/security/previous_logon.go",
		Reason: "KEPT. Signs the login history above; deleting it would make the AC-9 record unverifiable while leaving the record itself.",
	},
	{
		Name: "incidents.json", Wiped: false,
		Writer: "internal/security/incident.go",
		Reason: "KEPT. IR-6 incident records, including the spillage incident a spillage response just created. Verified not to quote spilled text: createSpillageIncident in spillage.go composes a description from the scan LOCATION and the classification labels only, never the matched string.",
	},
	{
		Name: "training.json", Wiped: false,
		Writer: "internal/security/training.go",
		Reason: "KEPT. AT-2 security-training completion records; compliance evidence, not user content. Distinct from the training/ directory above, which is wiped.",
	},
	{
		Name: "rules.json", Wiped: false,
		Writer: "internal/security/rulesofbehavior.go (RulesFileName)",
		Reason: "KEPT. PL-4 rules-of-behaviour acknowledgements.",
	},
	{
		Name: "consent.log", Wiped: false,
		Writer: "internal/cli/consent.go",
		Reason: "KEPT. Consent acknowledgements; compliance evidence.",
	},
	{
		Name: "config.toml", Wiped: false,
		Writer: "internal/config/cascade.go",
		Reason: "KEPT. Configuration is input, not data, and has its own documented cascade. A user who wipes their conversations does not expect their model endpoints to be gone too.",
	},
	{
		Name: "orchestrator", IsDir: true, Wiped: false,
		Writer: "internal/server/orchestrator_stack_store.go",
		Reason: "KEPT. stack.json is endpoint configuration and may hold an API key -- configuration and credential, on the same reasoning as config.toml and auth/. The build RUNS it produced are under builds/, which is wiped.",
	},
	{
		Name: "routing_budget.json", Wiped: false,
		Writer: "cmd/serve/main.go (router.NewBudgetTracker)",
		Reason: "KEPT. The daily spend counter is enforcement state, not content: it holds cents per day and no text. Deleting it resets the guard that stops runaway cloud spend.",
	},
	{
		Name: "tls", IsDir: true, Wiped: false,
		Writer: "internal/server/tls.go",
		Reason: "KEPT. Server certificate and key; regenerating them changes the identity clients have pinned.",
	},
	{
		Name: "bin", IsDir: true, Wiped: false,
		Writer: "cmd/installer/installer.go",
		Reason: "KEPT. Installed binaries. Wiping them uninstalls the program.",
	},
	{
		Name: "logs", IsDir: true, Wiped: false,
		Writer: "cmd/installer/main.go",
		Reason: "KEPT. Created by the installer for operational logs; nothing writes conversation content into it.",
	},
	{
		Name: "sessions", IsDir: true, Wiped: false,
		Writer: "cmd/installer/main.go",
		Reason: "KEPT. Created by the installer and never written to -- the live session store is sessions.json, which is wiped. Named here so the empty directory left behind is not read as a miss.",
	},
	{
		Name: "benchmarks", IsDir: true, Wiped: false,
		Writer: "cmd/installer/installer.go",
		Reason: "KEPT. Benchmark output about the machine, not about the user.",
	},
}

// WipeManifest returns the coverage table. The slice is a copy; the caller
// cannot edit the control's own definition of itself.
func WipeManifest() []WipeCoverage {
	out := make([]WipeCoverage, len(wipeManifest))
	copy(out, wipeManifest)
	return out
}

// WipedEntries returns only the entries SanitizeAll deletes.
func WipedEntries() []WipeCoverage {
	var out []WipeCoverage
	for _, e := range wipeManifest {
		if e.Wiped {
			out = append(out, e)
		}
	}
	return out
}

// KeptEntries returns only the entries SanitizeAll deliberately leaves.
func KeptEntries() []WipeCoverage {
	var out []WipeCoverage
	for _, e := range wipeManifest {
		if !e.Wiped {
			out = append(out, e)
		}
	}
	return out
}

// wipeManifestNames returns the sorted display names on one side of the table.
func wipeManifestNames(wiped bool) []string {
	var out []string
	for _, e := range wipeManifest {
		if e.Wiped == wiped {
			name := e.Name
			if e.IsDir {
				name += "/"
			}
			out = append(out, name)
		}
	}
	sort.Strings(out)
	return out
}

// WipeCoverageSummary renders what the wipe covers and what it does not, for
// the confirmation prompt.
//
// The confirmation used to read "All cache data / All session data / All saved
// conversations" while the code deleted none of the chat store. A prompt that
// describes a wipe the code does not perform is the consent step of the control
// being wrong, not just its wording, so it is generated from the same table the
// wipe iterates and cannot drift from it.
func WipeCoverageSummary() string {
	var b strings.Builder

	b.WriteString("REMOVED (securely deleted, DoD 5220.22-M 3-pass):\n")
	for _, n := range wipeManifestNames(true) {
		b.WriteString("  - " + n + "\n")
	}

	b.WriteString("\nNOT REMOVED (kept on purpose):\n")
	for _, n := range wipeManifestNames(false) {
		b.WriteString("  - " + n + "\n")
	}

	b.WriteString("\nThe audit trail, your credentials, your configuration and the\n")
	b.WriteString("security-control state above are kept. Run `rigrun sanitize audit`\n")
	b.WriteString("to remove the audit log separately.\n")
	b.WriteString("\nNot covered: anything outside the data directory. Build workspaces\n")
	b.WriteString("move out of it when RIGRUN_BUILD_DIR is set, and files you exported\n")
	b.WriteString("or copied elsewhere were never in it.\n")

	// Said out loud because the real machine this was developed on has exactly
	// such a directory -- chat-backup-preauth-2026-08-22, a hand-made copy of
	// the chat store sitting next to it. The wipe does not remove it, and it
	// should not: deleting files this program never created is the failure that
	// is worse than missing one. But a user who is not told will assume a wipe
	// covered it.
	b.WriteString("\nAlso not covered: anything under the data directory that RigRun did\n")
	b.WriteString("not create. Copies you made by hand -- a backup folder next to the\n")
	b.WriteString("chat store, for instance -- are left exactly where they are.\n")

	return b.String()
}

// WipeCoverageReason returns the recorded decision for one entry, so a caller
// can explain a single line of the table rather than printing all of it.
func WipeCoverageReason(name string) (WipeCoverage, error) {
	want := filepath.ToSlash(name)
	for _, e := range wipeManifest {
		if e.Name == want {
			return e, nil
		}
	}
	return WipeCoverage{}, fmt.Errorf("%q is not named in the wipe manifest; entries it does not name are not touched by a wipe", name)
}
