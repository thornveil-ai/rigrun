// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// sanitize_cmd.go - CLI commands for NIST 800-53 IR-9 spillage and data sanitization.
//
// CLI: Comprehensive help and examples for all commands
//
// Provides data sanitization and spillage response capabilities for
// DoD IL5 compliance. Supports secure deletion, cache clearing, and
// spillage scanning.
//
// Command: sanitize [subcommand]
// Short:   Data sanitization and spillage response (IL5 IR-9)
// Aliases: wipe, clean
//
// Subcommands:
//   status (default)    Show sanitization status
//   cache               Securely wipe response cache
//   audit               Securely wipe audit logs
//   sessions            Securely wipe session data
//   all                 Securely wipe all data
//   file <path>         Securely wipe specific file
//   spillage-scan       Scan for potential data spillage
//
// Examples:
//   rigrun sanitize                         Show status (default)
//   rigrun sanitize status                  Show sanitization status
//   rigrun sanitize status --json           Status in JSON format
//   rigrun sanitize cache --confirm         Wipe cache (requires confirm)
//   rigrun sanitize audit --confirm         Wipe audit logs
//   rigrun sanitize sessions --confirm      Wipe sessions
//   rigrun sanitize all --confirm           Wipe all data
//   rigrun sanitize file /path/to/file --confirm  Wipe specific file
//   rigrun sanitize spillage-scan           Scan for spillage
//
// Secure Deletion (DoD 5220.22-M):
//   - 3-pass overwrite with random data
//   - Verification of overwrite success
//   - All sanitization operations logged
//   - Spillage scanning for sensitive patterns
//
// Flags:
//   --confirm           Required for destructive operations
//   --json              Output in JSON format
//
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package cli

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/charmbracelet/lipgloss"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// SANITIZE COMMAND STYLES

var (
	// Sanitize title style
	sanitizeTitleStyle = lipgloss.NewStyle().
				Bold(true).
				Foreground(lipgloss.Color("39")). // Cyan
				MarginBottom(1)

	// Sanitize warning style
	sanitizeWarningStyle = lipgloss.NewStyle().
				Foreground(lipgloss.Color("220")). // Yellow
				Bold(true)

	// Sanitize error style
	sanitizeErrorStyle = lipgloss.NewStyle().
				Foreground(lipgloss.Color("196")). // Red
				Bold(true)

	// Sanitize success style
	sanitizeSuccessStyle = lipgloss.NewStyle().
				Foreground(lipgloss.Color("82")). // Green
				Bold(true)

	// Sanitize label style
	sanitizeLabelStyle = lipgloss.NewStyle().
				Foreground(lipgloss.Color("245")). // Light gray
				Width(16)

	// Sanitize value style
	sanitizeValueStyle = lipgloss.NewStyle().
				Foreground(lipgloss.Color("255")) // White

	// Sanitize separator style
	sanitizeSeparatorStyle = lipgloss.NewStyle().
				Foreground(lipgloss.Color("240"))

	// Spillage detection styles
	spillageCriticalStyle = lipgloss.NewStyle().
				Foreground(lipgloss.Color("196")).
				Bold(true).
				Background(lipgloss.Color("52"))

	spillageHighStyle = lipgloss.NewStyle().
				Foreground(lipgloss.Color("208")).
				Bold(true)

	spillageWarningStyle = lipgloss.NewStyle().
				Foreground(lipgloss.Color("220"))
)

// SANITIZE ARGUMENTS

// SanitizeArgs holds parsed sanitize command arguments.
type SanitizeArgs struct {
	Subcommand       string
	Path             string
	Confirm          bool
	JSON             bool
	Cache            bool
	Session          bool
	All              bool
	SpillageResponse bool
	Recursive        bool
	Respond          bool

	// PurgeSpillageBackups removes the plaintext copies a spillage response
	// retained. P0-231: the response writes the spilled content into
	// .spillage-backup/ before erasing the original and nothing reaps it, so
	// until this flag existed the product could only ever MOVE the classified
	// bytes. Keeping the copy is a defensible forensics policy; having no way
	// to act on the other policy is not.
	PurgeSpillageBackups bool
}

// parseSanitizeArgs parses sanitize command specific arguments.
func parseSanitizeArgs(args *Args) SanitizeArgs {
	sanitizeArgs := SanitizeArgs{}

	if len(args.Raw) > 0 {
		sanitizeArgs.Subcommand = args.Raw[0]
	}

	remaining := args.Raw[1:]
	for i := 0; i < len(remaining); i++ {
		arg := remaining[i]

		switch arg {
		case "--cache":
			sanitizeArgs.Cache = true
		case "--session":
			sanitizeArgs.Session = true
		case "--all":
			sanitizeArgs.All = true
		case "--spillage-response":
			sanitizeArgs.SpillageResponse = true
		case "--purge-spillage-backups":
			sanitizeArgs.PurgeSpillageBackups = true
		case "--respond":
			sanitizeArgs.Respond = true
		case "--confirm", "-y":
			sanitizeArgs.Confirm = true
		case "--json":
			sanitizeArgs.JSON = true
		case "--recursive", "-r":
			sanitizeArgs.Recursive = true
		case "--secure":
			// Next arg should be the path
			if i+1 < len(remaining) {
				i++
				sanitizeArgs.Path = remaining[i]
			}
		default:
			// Non-flag argument is treated as path
			if !strings.HasPrefix(arg, "-") && sanitizeArgs.Path == "" {
				sanitizeArgs.Path = arg
			}
		}
	}

	// Inherit global JSON flag
	if args.JSON {
		sanitizeArgs.JSON = true
	}

	return sanitizeArgs
}

// HANDLE DATA COMMAND

// HandleData handles the "data" command with sanitize and wipe subcommands.
// Subcommands:
//   - data sanitize --cache: Sanitize cache
//   - data sanitize --session: Sanitize current session
//   - data sanitize --all: Sanitize everything
//   - data sanitize --spillage-response: Full IR-9 spillage response
//   - data wipe --secure <path>: Securely delete file/directory
//   - data scan --spillage [path]: Scan for spillage
//   - data scan <path> --respond --confirm: scan, then run the IR-9 response
//     over the files it found (secure erase + redact). Refuses without --confirm.
func HandleData(args Args) error {
	sanitizeArgs := parseSanitizeArgs(&args)

	switch sanitizeArgs.Subcommand {
	case "sanitize":
		return handleDataSanitize(sanitizeArgs)
	case "wipe":
		return handleDataWipe(sanitizeArgs)
	case "scan":
		return handleDataScan(sanitizeArgs)
	default:
		return fmt.Errorf("unknown data subcommand: %s\n\nUsage:\n"+
			"  rigrun data sanitize --cache             Sanitize cache\n"+
			"  rigrun data sanitize --session          Sanitize current session\n"+
			"  rigrun data sanitize --all              Sanitize everything\n"+
			"  rigrun data sanitize --spillage-response Full IR-9 spillage response\n"+
			"  rigrun data sanitize --purge-spillage-backups [path] --confirm\n"+
			"                                          Securely erase the plaintext copies an\n"+
			"                                          IR-9 spillage response retained\n"+
			"  rigrun data wipe --secure <path>        Securely delete file/directory\n"+
			"  rigrun data scan --spillage [path]      Scan for spillage\n"+
			"  rigrun data scan <path> --respond --confirm\n"+
			"                                          Scan, then run the IR-9 response:\n"+
			"                                          secure-erase and redact each spilled file",
			sanitizeArgs.Subcommand)
	}
}

// DATA SANITIZE

// handleDataSanitize handles the sanitize subcommand.
func handleDataSanitize(sanitizeArgs SanitizeArgs) error {
	sanitizer := security.GlobalSanitizer()
	if sanitizer == nil {
		return fmt.Errorf("sanitizer not available")
	}

	// Handle spillage response (most severe)
	if sanitizeArgs.SpillageResponse {
		return handleSpillageResponse(sanitizeArgs)
	}

	// P0-231: reap the plaintext copies a previous response retained.
	if sanitizeArgs.PurgeSpillageBackups {
		return handlePurgeSpillageBackups(sanitizeArgs)
	}

	// Handle sanitize --all
	if sanitizeArgs.All {
		if !sanitizeArgs.Confirm {
			fmt.Println()
			fmt.Println(sanitizeWarningStyle.Render("WARNING: Full Data Sanitization"))
			fmt.Println(strings.Repeat("-", 40))
			fmt.Println()
			// Generated from security.wipeManifest, not written here.
			//
			// This block used to read "All cache data / All session data / All
			// saved conversations" while the code deleted none of the encrypted
			// chat store -- so the consent step described a different control
			// from the one that ran (P0-53). Printing the same table the wipe
			// iterates is the only way the two cannot drift apart again.
			fmt.Print(security.WipeCoverageSummary())
			fmt.Println()
			fmt.Println(sanitizeErrorStyle.Render("This action cannot be undone."))
			fmt.Println()
			fmt.Println("To proceed, run:")
			fmt.Println("  rigrun data sanitize --all --confirm")
			fmt.Println()
			return nil
		}

		fmt.Println()
		fmt.Println(sanitizeTitleStyle.Render("Full Data Sanitization"))
		fmt.Println(sanitizeSeparatorStyle.Render(strings.Repeat("=", 40)))
		fmt.Println()

		if err := sanitizer.SanitizeAll(); err != nil {
			fmt.Printf("  %s %s\n", sanitizeErrorStyle.Render("[ERROR]"), err.Error())
			return err
		}

		fmt.Printf("  %s All data sanitized\n", sanitizeSuccessStyle.Render("[OK]"))
		fmt.Println()
		return nil
	}

	// Handle individual sanitize options
	if sanitizeArgs.Cache {
		fmt.Println()
		fmt.Println(sanitizeTitleStyle.Render("Cache Sanitization"))
		fmt.Println()

		if err := sanitizer.SanitizeCache(); err != nil {
			fmt.Printf("  %s %s\n", sanitizeErrorStyle.Render("[ERROR]"), err.Error())
			return err
		}

		fmt.Printf("  %s Cache sanitized\n", sanitizeSuccessStyle.Render("[OK]"))
		fmt.Println()
		return nil
	}

	if sanitizeArgs.Session {
		fmt.Println()
		fmt.Println(sanitizeTitleStyle.Render("Session Sanitization"))
		fmt.Println()

		if err := sanitizer.SanitizeSession(); err != nil {
			fmt.Printf("  %s %s\n", sanitizeErrorStyle.Render("[ERROR]"), err.Error())
			return err
		}

		fmt.Printf("  %s Session data sanitized\n", sanitizeSuccessStyle.Render("[OK]"))
		fmt.Println()
		return nil
	}

	// No specific option - show help
	return fmt.Errorf("no sanitize option specified\n\nUsage:\n" +
		"  rigrun data sanitize --cache             Sanitize cache\n" +
		"  rigrun data sanitize --session          Sanitize current session\n" +
		"  rigrun data sanitize --all              Sanitize everything\n" +
		"  rigrun data sanitize --spillage-response Full IR-9 spillage response")
}

// handleSpillageResponse executes the full IR-9 spillage response procedure.
func handleSpillageResponse(sanitizeArgs SanitizeArgs) error {
	if !sanitizeArgs.Confirm {
		fmt.Println()
		fmt.Println(spillageCriticalStyle.Render(" IR-9 SPILLAGE RESPONSE "))
		fmt.Println()
		fmt.Println(sanitizeWarningStyle.Render("WARNING: This is a NIST 800-53 IR-9 Spillage Response"))
		fmt.Println(strings.Repeat("-", 50))
		fmt.Println()
		fmt.Println("This procedure will securely delete every store below, clear")
		fmt.Println("temporary files, and log all actions to the audit trail.")
		fmt.Println()
		// Same table as the ordinary wipe, for the same reason: the previous
		// wording promised "all saved conversations" while the encrypted chat
		// store -- where spilled text is most likely to be -- was untouched.
		fmt.Print(security.WipeCoverageSummary())
		fmt.Println()
		fmt.Println(sanitizeErrorStyle.Render("This action cannot be undone."))
		fmt.Println()
		fmt.Println("Execute only if spillage has been detected.")
		fmt.Println()
		fmt.Println("To proceed, run:")
		fmt.Println("  rigrun data sanitize --spillage-response --confirm")
		fmt.Println()
		return nil
	}

	sanitizer := security.GlobalSanitizer()
	if sanitizer == nil {
		return fmt.Errorf("sanitizer not available")
	}

	fmt.Println()
	fmt.Println(spillageCriticalStyle.Render(" IR-9 SPILLAGE RESPONSE INITIATED "))
	fmt.Println()
	fmt.Printf("  Started: %s\n", time.Now().Format(time.RFC1123))
	fmt.Println()

	// Execute spillage response
	if err := sanitizer.SpillageResponse(); err != nil {
		fmt.Printf("  %s Spillage response completed with errors: %s\n",
			sanitizeWarningStyle.Render("[WARN]"), err.Error())
	} else {
		fmt.Printf("  %s Spillage response completed successfully\n",
			sanitizeSuccessStyle.Render("[OK]"))
	}

	fmt.Println()
	fmt.Printf("  Completed: %s\n", time.Now().Format(time.RFC1123))
	fmt.Println()
	fmt.Println("Next steps:")
	fmt.Println("  1. Document the spillage incident")
	fmt.Println("  2. Report to your security officer")
	fmt.Println("  3. File an incident report: rigrun incident report --category spillage ...")
	fmt.Println()

	return nil
}

// DATA WIPE

// handleDataWipe securely deletes a file or directory.
func handleDataWipe(sanitizeArgs SanitizeArgs) error {
	if sanitizeArgs.Path == "" {
		return fmt.Errorf("path required\nUsage: rigrun data wipe --secure <path>")
	}

	// Validate path to prevent path traversal attacks
	validatedPath, err := ValidatePathSecure(sanitizeArgs.Path)
	if err != nil {
		return fmt.Errorf("invalid path: %w", err)
	}

	// Check if path exists (using validated path)
	info, err := os.Stat(validatedPath)
	if err != nil {
		return fmt.Errorf("path not found: %s", validatedPath)
	}

	// Update sanitizeArgs.Path to use validated path
	sanitizeArgs.Path = validatedPath

	sanitizer := security.GlobalSanitizer()
	if sanitizer == nil {
		return fmt.Errorf("sanitizer not available")
	}

	// Get absolute path for display
	absPath, _ := filepath.Abs(sanitizeArgs.Path)

	// Confirmation
	if !sanitizeArgs.Confirm {
		fmt.Println()
		fmt.Println(sanitizeWarningStyle.Render("WARNING: Secure Deletion"))
		fmt.Println(strings.Repeat("-", 40))
		fmt.Println()
		fmt.Printf("  Path: %s\n", absPath)

		if info.IsDir() {
			fmt.Printf("  Type: Directory\n")
		} else {
			fmt.Printf("  Type: File\n")
			fmt.Printf("  Size: %s\n", formatBytes(info.Size()))
		}

		fmt.Println()
		fmt.Println("This will perform DoD 5220.22-M secure deletion:")
		fmt.Println("  - 3-pass overwrite (zeros, ones, random)")
		fmt.Println("  - File removal")
		fmt.Println()
		fmt.Println(sanitizeErrorStyle.Render("This action cannot be undone."))
		fmt.Println()
		fmt.Println("To proceed, run:")
		fmt.Printf("  rigrun data wipe --secure \"%s\" --confirm\n", sanitizeArgs.Path)
		fmt.Println()
		return nil
	}

	fmt.Println()
	fmt.Println(sanitizeTitleStyle.Render("Secure Deletion"))
	fmt.Println()

	var deleteErr error
	if info.IsDir() {
		deleteErr = sanitizer.SecureDeleteDirectory(sanitizeArgs.Path)
	} else {
		deleteErr = sanitizer.SecureDeleteFile(sanitizeArgs.Path)
	}

	if deleteErr != nil {
		fmt.Printf("  %s %s\n", sanitizeErrorStyle.Render("[ERROR]"), deleteErr.Error())
		return deleteErr
	}

	fmt.Printf("  %s Securely deleted: %s\n", sanitizeSuccessStyle.Render("[OK]"), absPath)
	fmt.Println()

	if sanitizeArgs.JSON {
		output := map[string]interface{}{
			"success": true,
			"path":    absPath,
			"action":  "secure_delete",
		}
		data, _ := json.MarshalIndent(output, "", "  ")
		fmt.Println(string(data))
	}

	return nil
}

// DATA SCAN (SPILLAGE)

// handleDataScan scans for spillage in files.
func handleDataScan(sanitizeArgs SanitizeArgs) error {
	spillageManager := security.GlobalSpillageManager()
	if spillageManager == nil {
		return fmt.Errorf("spillage manager not available")
	}

	// Default to current directory if no path specified
	scanPath := sanitizeArgs.Path
	if scanPath == "" {
		scanPath = "."
	}

	// Validate path to prevent path traversal attacks
	validatedPath, err := ValidateOutputPath(scanPath)
	if err != nil {
		return fmt.Errorf("invalid scan path: %w", err)
	}

	// Use validated path from here on
	absPath := validatedPath
	scanPath = validatedPath

	// Check if path exists
	info, err := os.Stat(scanPath)
	if err != nil {
		return fmt.Errorf("path not found: %s", scanPath)
	}

	fmt.Println()
	fmt.Println(sanitizeTitleStyle.Render("Spillage Scan"))
	fmt.Println(sanitizeSeparatorStyle.Render(strings.Repeat("=", 60)))
	fmt.Println()
	fmt.Printf("  Scanning: %s\n", absPath)
	fmt.Printf("  Started:  %s\n", time.Now().Format("15:04:05"))
	fmt.Println()

	var report *security.SpillageReport

	if info.IsDir() {
		report, err = spillageManager.ScanDirectory(scanPath)
	} else {
		events, scanErr := spillageManager.DetectInFile(scanPath)
		if scanErr != nil {
			return scanErr
		}
		report = &security.SpillageReport{
			ScanTime:     time.Now(),
			Location:     absPath,
			FilesScanned: 1,
			EventsFound:  len(events),
			Events:       events,
		}
	}

	if err != nil {
		return err
	}

	// A scan that finds classified markers is a FAILING scan (P0-50). Recorded
	// before the --json fork so both modes carry the same verdict and the
	// process exits non-zero; this command printed "SPILLAGE DETECTED" in red
	// and exited 0.
	if report.EventsFound > 0 {
		RecordFailure("IR-9 spillage scan",
			fmt.Sprintf("%d classification markers found under %s", report.EventsFound, absPath))
	}

	// FINISH.md P0-221. THE RESPONSE, WHICH HAD NO ENTRY POINT.
	//
	// SpillageManager.SpillageResponse, SpillageManager.SanitizeFile and
	// SpillageManager.SecureDelete formed a three-deep chain with no caller at
	// any level, so `rigrun data scan --spillage` could tell you a file held
	// SECRET markers and nothing in the product could act on it. (The
	// similarly-named `data sanitize --spillage-response` calls
	// DataSanitizer.SpillageResponse -- a DIFFERENT method that clears RigRun's
	// own stores and never touches the scanned file. Two spillage responses,
	// one reachable, neither doing what the other does.)
	//
	// WHY THE EVENT ACTION IS PROMOTED HERE. SpillageResponse only sanitizes
	// events whose Action is "sanitize", and not one shipped pattern uses it --
	// every default is warn or block -- so wiring the call alone would have been
	// a join to a branch that never runs. Pattern Action governs what happens at
	// DETECTION time. `--respond --confirm` is an operator standing in front of
	// a confirmed spillage asking for the IR-9 erasure, which is a different
	// decision, and it is made here where it is visible rather than by editing
	// the pattern table.
	if sanitizeArgs.Respond {
		if err := respondToSpillage(spillageManager, report, sanitizeArgs.Confirm); err != nil {
			RecordFailure("IR-9 spillage response", err.Error())
			return err
		}
	}

	// Output results
	if sanitizeArgs.JSON {
		data, _ := json.MarshalIndent(report, "", "  ")
		fmt.Println(string(data))
		return nil
	}

	fmt.Printf("  Files scanned: %d\n", report.FilesScanned)
	fmt.Printf("  Completed:     %s\n", time.Now().Format("15:04:05"))
	fmt.Println()

	if report.EventsFound == 0 {
		fmt.Printf("  %s No classification markers detected\n", sanitizeSuccessStyle.Render("[OK]"))
		fmt.Println()
		return nil
	}

	// Display detected spillage
	fmt.Println(spillageCriticalStyle.Render(fmt.Sprintf(" SPILLAGE DETECTED: %d MARKERS FOUND ", report.EventsFound)))
	fmt.Println()

	for _, event := range report.Events {
		var style lipgloss.Style
		switch event.Classification {
		case "TOP SECRET", "SCI":
			style = spillageCriticalStyle
		case "SECRET", "NATO":
			style = spillageHighStyle
		default:
			style = spillageWarningStyle
		}

		fmt.Printf("  %s [%s]\n", style.Render(event.Classification), event.PatternName)
		if event.Location != "memory" {
			fmt.Printf("    File: %s (line %d)\n", event.Location, event.LineNumber)
		}
		fmt.Printf("    Match: %s\n", event.MatchedText)
		fmt.Println()
	}

	// Recommendations
	fmt.Println(sanitizeSeparatorStyle.Render(strings.Repeat("-", 60)))
	fmt.Println()
	fmt.Println(sanitizeWarningStyle.Render("Recommended Actions:"))
	fmt.Println("  1. Do not transmit this data over untrusted networks")
	fmt.Println("  2. Report to your security officer")
	fmt.Println("  3. Consider running: rigrun data sanitize --spillage-response")
	fmt.Println("  4. File an incident: rigrun incident report --category spillage ...")
	fmt.Println()

	// Auto-create incident if spillage detected
	if report.IncidentID != "" {
		fmt.Printf("  %s Auto-created incident: %s\n", sanitizeSuccessStyle.Render("[OK]"), report.IncidentID)
		fmt.Println()
	}

	return nil
}

// respondToSpillage executes the IR-9 response over the files a scan found.
//
// It refuses without --confirm rather than doing something smaller: the
// response securely erases the spilled file in place (DoD 5220.22-M three-pass)
// before writing the redacted content back, and there is no safe half of that.
func respondToSpillage(m *security.SpillageManager, report *security.SpillageReport, confirmed bool) error {
	fileEvents := 0
	for i := range report.Events {
		if report.Events[i].Location != "memory" {
			fileEvents++
		}
	}

	if fileEvents == 0 {
		return fmt.Errorf("--respond found nothing to act on: every marker in this report is in memory, "+
			"not in a file (%d markers)", report.EventsFound)
	}

	if !confirmed {
		return fmt.Errorf("--respond securely erases and rewrites %d file location(s) under %s and cannot "+
			"be undone; re-run with --confirm to execute it", fileEvents, report.Location)
	}

	for i := range report.Events {
		if report.Events[i].Location != "memory" {
			report.Events[i].Action = security.SpillageActionSanitize
		}
	}

	responseErr := m.SpillageResponse(report)

	// P0-231: render the actions honestly. Every line used to be prefixed
	// "[OK]", including the ones that say "FAILED to sanitize" and the new
	// RESIDUE line -- so the one surface a responder reads asserted success
	// over its own record of failure.
	fmt.Println()
	fmt.Println(sanitizeTitleStyle.Render("IR-9 Spillage Response"))
	for _, action := range report.ActionsTaken {
		switch {
		// FAIL-OPEN-EXEMPT: these literals are an INPUT being matched, not
		// output. The verdict itself is recorded by the FailBadge call in the
		// body, and SpillageResponse's error is returned below, so a response
		// that could not erase a location fails the process twice over.
		case strings.HasPrefix(action, "FAILED"), strings.HasPrefix(action, "UNVERIFIED"),
			strings.HasPrefix(action, "Spillage response INCOMPLETE"):
			// The ledger, not a bare print: a response that reports a location
			// it could not erase must fail the process, not just colour a line.
			fmt.Printf("  %s %s\n", FailBadge(sanitizeErrorStyle.Render, "[FAIL]"), action)
		case strings.HasPrefix(action, "RESIDUE"):
			fmt.Printf("  %s %s\n", sanitizeWarningStyle.Render("[RESIDUE]"), action)
		default:
			fmt.Printf("  %s %s\n", sanitizeSuccessStyle.Render("[OK]"), action)
		}
	}

	// Name every retained copy, not just the count. A responder has to be able
	// to find them, and the audit record has to be able to name them.
	if len(report.BackupsRetained) > 0 {
		fmt.Println()
		fmt.Println(sanitizeWarningStyle.Render("  Plaintext copies retained (handle as classified):"))
		for _, b := range report.BackupsRetained {
			fmt.Printf("    %s\n", b)
		}
		fmt.Println()
		fmt.Println("  To erase them (DoD 5220.22-M three-pass, cannot be undone):")
		fmt.Printf("    rigrun data sanitize --purge-spillage-backups %s --confirm\n", report.Location)
	}
	fmt.Println()

	if responseErr != nil {
		return fmt.Errorf("IR-9 spillage response failed: %w", responseErr)
	}

	return nil
}

// handlePurgeSpillageBackups securely erases the plaintext copies a spillage
// response retained under .spillage-backup/.
//
// P0-231. The response securely erases the spilled original and writes a
// plaintext copy of it next door first; nothing reaps that copy. Whether to
// keep it is a policy call -- forensics against residue -- and it is the
// owner's. This is the half that did not exist, so the policy can now be
// chosen instead of being whatever the code happened to do.
func handlePurgeSpillageBackups(sanitizeArgs SanitizeArgs) error {
	path := sanitizeArgs.Path
	if path == "" {
		var err error
		path, err = os.Getwd()
		if err != nil {
			return fmt.Errorf("no path given and the working directory could not be read: %w", err)
		}
	}

	validatedPath, err := ValidatePathSecure(path)
	if err != nil {
		return fmt.Errorf("invalid path: %w", err)
	}

	manager := security.GlobalSpillageManager()
	if manager == nil {
		return fmt.Errorf("spillage manager not available")
	}

	if !sanitizeArgs.Confirm {
		fmt.Println()
		fmt.Println(spillageCriticalStyle.Render(" PURGE SPILLAGE BACKUPS "))
		fmt.Println()
		fmt.Printf("This securely erases every file under %s/ below:\n", security.SpillageBackupDir)
		fmt.Printf("  %s\n", validatedPath)
		fmt.Println()
		fmt.Println("Those files are the PLAINTEXT originals of content a spillage response")
		fmt.Println("redacted. They are still classified at the original level. Erasing them")
		fmt.Println("also destroys the only copy an incident responder could examine.")
		fmt.Println()
		fmt.Println(sanitizeErrorStyle.Render("This action cannot be undone."))
		fmt.Println()
		fmt.Println("To proceed, run:")
		fmt.Printf("  rigrun data sanitize --purge-spillage-backups %s --confirm\n", validatedPath)
		fmt.Println()
		return nil
	}

	erased, err := manager.PurgeRetainedBackups(validatedPath)
	if err != nil {
		fmt.Printf("  %s %v\n", FailBadge(sanitizeErrorStyle.Render, "[FAIL]"), err)
		return err
	}

	fmt.Println()
	if erased == 0 {
		fmt.Printf("  %s No retained spillage backups found under %s\n",
			sanitizeSuccessStyle.Render("[OK]"), validatedPath)
	} else {
		fmt.Printf("  %s Securely erased %d retained spillage backup(s) under %s\n",
			sanitizeSuccessStyle.Render("[OK]"), erased, validatedPath)
	}
	fmt.Println()

	return nil
}
