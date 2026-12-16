// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// consent.go - Consent command implementation for rigrun IL5 compliance (AC-8).
//
// CLI: Comprehensive help and examples for all commands
//
// This implements the "rigrun consent" command for DoD System Use Notification
// compliance per NIST 800-53 AC-8 and IL5 requirements.
//
// Command: consent [subcommand]
// Short:   System use notification consent management (IL5 AC-8)
// Aliases: (none)
//
// Subcommands:
//   show (default)      Show current consent status
//   ack                 Acknowledge system use notification
//   reset               Reset consent (requires re-acknowledgment)
//   history             Show consent history
//
// Examples:
//   rigrun consent                 Show consent status
//   rigrun consent show            Show current consent status
//   rigrun consent show --json     Status in JSON format
//   rigrun consent ack             Acknowledge system use notification
//   rigrun consent reset           Reset consent status
//   rigrun consent history         View consent acknowledgment history
//
// IL5 AC-8 Requirements:
//   - System use notification banner displayed before access
//   - User acknowledgment required and logged
//   - Consent timestamp and user ID recorded for audit
//
// Flags:
//   --json              Output in JSON format
//
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package cli

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/charmbracelet/lipgloss"

	"github.com/thornveil-ai/rigrun/internal/config"
	"github.com/thornveil-ai/rigrun/internal/security"
)

// DOD CONSENT BANNER TEXT (AC-8 System Use Notification)

// ConsentBannerVersion is the version of the consent banner text.
// Increment this when the banner text changes to require re-acknowledgment.
const ConsentBannerVersion = "1.0.0"

// DoDConsentBanner is the standard DoD System Use Notification text.
// This text is required by NIST 800-53 AC-8 and DoD IL5 requirements.
const DoDConsentBanner = `
================================================================================
                    U.S. GOVERNMENT INFORMATION SYSTEM
================================================================================

You are accessing a U.S. Government (USG) Information System (IS) that is
provided for USG-authorized use only.

By using this IS (which includes any device attached to this IS), you consent
to the following conditions:

- The USG routinely intercepts and monitors communications on this IS for
  purposes including, but not limited to, penetration testing, COMSEC
  monitoring, network operations and defense, personnel misconduct (PM),
  law enforcement (LE), and counterintelligence (CI) investigations.

- At any time, the USG may inspect and seize data stored on this IS.

- Communications using, or data stored on, this IS are not private, are
  subject to routine monitoring, interception, and search, and may be
  disclosed or used for any USG-authorized purpose.

- This IS includes security measures (e.g., authentication and access
  controls) to protect USG interests--not for your personal benefit or
  privacy.

- Notwithstanding the above, using this IS does not constitute consent to
  PM, LE, or CI investigative searching or monitoring of the content of
  privileged communications, or work product, related to personal
  representation or services by attorneys, psychotherapists, or clergy,
  and their assistants. Such communications and work product are private
  and confidential. See User Agreement for details.

================================================================================
                         CONSENT ACKNOWLEDGMENT REQUIRED
================================================================================

By continuing to use this system, you acknowledge that you have read,
understand, and agree to abide by the terms and conditions stated above.

`

// CONSENT STYLES

var (
	// Banner title style
	consentTitleStyle = lipgloss.NewStyle().
				Bold(true).
				Foreground(lipgloss.Color("196")). // Red for attention
				Background(lipgloss.Color("226")). // Yellow background
				Padding(0, 2)

	// Banner text style
	consentBannerStyle = lipgloss.NewStyle().
				Foreground(lipgloss.Color("255")). // White
				Border(lipgloss.DoubleBorder()).
				BorderForeground(lipgloss.Color("196")). // Red border
				Padding(1, 2)

	// Status styles
	consentStatusOKStyle = lipgloss.NewStyle().
				Foreground(lipgloss.Color("82")). // Green
				Bold(true)

	consentStatusWarnStyle = lipgloss.NewStyle().
				Foreground(lipgloss.Color("220")). // Yellow
				Bold(true)

	consentStatusErrorStyle = lipgloss.NewStyle().
				Foreground(lipgloss.Color("196")). // Red
				Bold(true)

	// Label style
	consentLabelStyle = lipgloss.NewStyle().
				Foreground(lipgloss.Color("245")). // Light gray
				Width(16)

	// Value style
	consentValueStyle = lipgloss.NewStyle().
				Foreground(lipgloss.Color("255")) // White

	// Section separator
	consentSeparatorStyle = lipgloss.NewStyle().
				Foreground(lipgloss.Color("240"))
)

// CONSENT STATUS STRUCTURE

// ConsentStatus represents the current consent state for JSON output.
type ConsentStatus struct {
	Accepted       bool      `json:"accepted"`
	AcceptedAt     time.Time `json:"accepted_at"`
	AcceptedBy     string    `json:"accepted_by,omitempty"`
	BannerVersion  string    `json:"banner_version"`
	CurrentVersion string    `json:"current_version"`
	Required       bool      `json:"required"`
	Valid          bool      `json:"valid"`
	Message        string    `json:"message,omitempty"`
}

// HANDLE CONSENT COMMAND

// HandleConsent handles the "consent" command with various subcommands.
// Subcommands:
//   - consent show: Display the DoD consent banner text
//   - consent status: Show if user has acknowledged consent
//   - consent accept: Record user consent acceptance
//   - consent reset: Reset consent (for testing/re-acknowledgment)
//   - consent require: Re-enable mandatory consent (default behavior)
//   - consent not-required: Disable consent requirement (non-compliant)
func HandleConsent(args Args) error {
	// Check --json flag from global flags or raw args
	jsonOutput := args.JSON
	if !jsonOutput {
		for _, arg := range args.Raw {
			if arg == "--json" {
				jsonOutput = true
				break
			}
		}
	}

	switch args.Subcommand {
	case "", "show":
		return handleConsentShow(jsonOutput)
	case "status":
		return handleConsentStatus(jsonOutput)
	case "accept":
		return handleConsentAccept(jsonOutput)
	case "reset":
		return handleConsentReset(jsonOutput)
	case "require":
		return handleConsentRequire(jsonOutput)
	case "not-required":
		return handleConsentNotRequired(jsonOutput)
	default:
		// FAIL-OPEN-EXEMPT: usage text listing what each subcommand does. It is
		// already an error return, so the exit status is non-zero regardless.
		return fmt.Errorf("unknown consent subcommand: %s\n\nValid subcommands:\n"+
			"  show         - Display the DoD consent banner\n"+
			"  status       - Show current consent status\n"+
			"  accept       - Accept and record consent\n"+
			"  reset        - Reset consent for re-acknowledgment\n"+
			"  require      - Re-enable mandatory consent (default)\n"+
			"  not-required - Disable consent requirement (non-compliant)", args.Subcommand)
	}
}

// SUBCOMMAND HANDLERS

// handleConsentShow displays the DoD consent banner text.
func handleConsentShow(jsonOutput bool) error {
	if jsonOutput {
		output := map[string]interface{}{
			"banner_version": ConsentBannerVersion,
			"banner_text":    strings.TrimSpace(DoDConsentBanner),
			"compliance": map[string]string{
				"control":     "AC-8",
				"description": "System Use Notification",
				"framework":   "NIST 800-53",
				"impact":      "IL5",
			},
		}
		return consentOutputJSON(output)
	}

	// Display formatted banner
	fmt.Println()
	fmt.Println(consentTitleStyle.Render(" DoD SYSTEM USE NOTIFICATION (AC-8) "))
	fmt.Println()
	fmt.Print(DoDConsentBanner)
	fmt.Println()
	fmt.Printf("Banner Version: %s\n", ConsentBannerVersion)
	fmt.Println()

	return nil
}

// handleConsentStatus shows the current consent status.
func handleConsentStatus(jsonOutput bool) error {
	cfg, err := config.Load()
	if err != nil {
		cfg = config.Default()
	}

	status := buildConsentStatus(cfg)

	if jsonOutput {
		return consentOutputJSON(status)
	}

	// Display formatted status
	fmt.Println()
	fmt.Println(consentTitleStyle.Render(" CONSENT STATUS "))
	fmt.Println()

	separator := strings.Repeat("-", 50)
	fmt.Println(consentSeparatorStyle.Render(separator))
	fmt.Println()

	// Accepted status
	acceptedStr := consentStatusErrorStyle.Render("NO")
	if status.Accepted {
		acceptedStr = consentStatusOKStyle.Render("YES")
	}
	fmt.Printf("  %s%s\n", consentLabelStyle.Render("Accepted:"), acceptedStr)

	// Accepted time
	if status.Accepted && !status.AcceptedAt.IsZero() {
		fmt.Printf("  %s%s\n",
			consentLabelStyle.Render("Accepted At:"),
			consentValueStyle.Render(status.AcceptedAt.Format(time.RFC3339)))
	}

	// Accepted by
	if status.Accepted && status.AcceptedBy != "" {
		fmt.Printf("  %s%s\n",
			consentLabelStyle.Render("Accepted By:"),
			consentValueStyle.Render(status.AcceptedBy))
	}

	// Banner version
	fmt.Printf("  %s%s\n",
		consentLabelStyle.Render("Banner Version:"),
		consentValueStyle.Render(status.BannerVersion))

	// Current version
	fmt.Printf("  %s%s\n",
		consentLabelStyle.Render("Current:"),
		consentValueStyle.Render(status.CurrentVersion))

	// Required status
	requiredStr := consentStatusWarnStyle.Render("No (non-DoD mode)")
	if status.Required {
		requiredStr = consentStatusOKStyle.Render("Yes (required by IL5 AC-8)")
	}
	fmt.Printf("  %s%s\n",
		consentLabelStyle.Render("Required:"),
		requiredStr)

	// Validity
	fmt.Println()
	if status.Valid {
		fmt.Printf("  %s\n", consentStatusOKStyle.Render("[OK] Consent is valid and current"))
	} else {
		fmt.Printf("  %s\n", consentStatusErrorStyle.Render("[!] "+status.Message))
		if status.Required {
			fmt.Println()
			fmt.Println("  Run 'rigrun consent accept' to acknowledge the consent banner.")
		}
	}

	fmt.Println()
	fmt.Println(consentSeparatorStyle.Render(separator))
	fmt.Println()

	// Audit log entry for AU-12 compliance.
	//
	// P0-320: a READ. Refusing to show the operator the current posture
	// because the audit log is unwell would hide the thing they came to see,
	// so this reports and continues -- but it does REPORT, which is the whole
	// of the row.
	reportConsentAuditFailure(logConsentEvent("status_check", status.Accepted, ""))

	return nil
}

// handleConsentAccept records user consent acceptance.
func handleConsentAccept(jsonOutput bool) error {
	// Get current user
	currentUser, err := user.Current()
	username := "unknown"
	if err == nil {
		username = currentUser.Username
	}

	// Load config
	cfg, err := config.Load()
	if err != nil {
		cfg = config.Default()
	}

	// Record consent
	now := time.Now()
	cfg.Consent.Accepted = true
	cfg.Consent.AcceptedAt = now
	cfg.Consent.AcceptedBy = username
	cfg.Consent.BannerVersion = ConsentBannerVersion

	// Sign consent state for integrity protection (AU-9)
	signConsent(&cfg.Consent)

	// Save config
	if err := config.Save(cfg); err != nil {
		if jsonOutput {
			return consentOutputJSON(map[string]interface{}{
				"success": false,
				"error":   err.Error(),
			})
		}
		return fmt.Errorf("failed to save consent: %w", err)
	}

	// Audit log entry for AU-12 compliance.
	//
	// P0-320: THE ROW. The acceptance is not recorded until its AU-12 entry
	// is, so this fails the command rather than printing "[OK] Consent
	// Accepted" over a missing record. The config write above has already
	// happened -- it is signed and verifiable and `consent status` will report
	// it -- and the error says exactly that, so nobody re-runs the command
	// believing nothing was persisted.
	if auditErr := logConsentEvent("accept", true, username); auditErr != nil {
		if jsonOutput {
			return consentOutputJSON(map[string]interface{}{
				"success": false,
				"error":   auditErr.Error(),
				"note":    "the consent state WAS written and signed; only its audit record failed",
			})
		}
		return fmt.Errorf("consent was written and signed, but its audit record was not: %w", auditErr)
	}

	if jsonOutput {
		return consentOutputJSON(map[string]interface{}{
			"success":        true,
			"accepted":       true,
			"accepted_at":    now.Format(time.RFC3339),
			"accepted_by":    username,
			"banner_version": ConsentBannerVersion,
			"message":        "Consent recorded successfully",
		})
	}

	fmt.Println()
	fmt.Println(consentStatusOKStyle.Render("[OK] Consent Accepted"))
	fmt.Println()
	fmt.Printf("  Timestamp: %s\n", now.Format(time.RFC3339))
	fmt.Printf("  User:      %s\n", username)
	fmt.Printf("  Version:   %s\n", ConsentBannerVersion)
	fmt.Println()
	fmt.Println("  Your consent has been recorded to satisfy the IL5 AC-8 consent requirement.")
	fmt.Println("  This event has been logged for audit purposes (AU-12).")
	fmt.Println()

	return nil
}

// handleConsentReset resets the consent status.
func handleConsentReset(jsonOutput bool) error {
	// Get current user for audit
	currentUser, err := user.Current()
	username := "unknown"
	if err == nil {
		username = currentUser.Username
	}

	// Load config
	cfg, err := config.Load()
	if err != nil {
		cfg = config.Default()
	}

	// Clear consent
	cfg.Consent.Accepted = false
	cfg.Consent.AcceptedAt = time.Time{}
	cfg.Consent.AcceptedBy = ""
	cfg.Consent.BannerVersion = ""

	// Sign consent state for integrity protection (AU-9)
	signConsent(&cfg.Consent)

	// Save config
	if err := config.Save(cfg); err != nil {
		if jsonOutput {
			return consentOutputJSON(map[string]interface{}{
				"success": false,
				"error":   err.Error(),
			})
		}
		return fmt.Errorf("failed to reset consent: %w", err)
	}

	// P0-320: a state change. Same rule as accept -- the record is the control.
	if auditErr := logConsentEvent("reset", false, username); auditErr != nil {
		if jsonOutput {
			return consentOutputJSON(map[string]interface{}{
				"success": false,
				"error":   auditErr.Error(),
				"note":    "the consent state WAS reset; only its audit record failed",
			})
		}
		return fmt.Errorf("consent was reset, but its audit record was not written: %w", auditErr)
	}

	if jsonOutput {
		return consentOutputJSON(map[string]interface{}{
			"success": true,
			"message": "Consent has been reset",
		})
	}

	fmt.Println()
	fmt.Println(consentStatusWarnStyle.Render("[OK] Consent Reset"))
	fmt.Println()
	fmt.Println("  Consent status has been cleared.")
	fmt.Println("  Run 'rigrun consent accept' to re-acknowledge.")
	fmt.Println()
	fmt.Println("  This event has been logged for audit purposes (AU-12).")
	fmt.Println()

	return nil
}

// handleConsentRequire enables mandatory consent on startup.
func handleConsentRequire(jsonOutput bool) error {
	cfg, err := config.Load()
	if err != nil {
		cfg = config.Default()
	}

	// Enable consent requirement
	cfg.Consent.Required = true

	// Sign consent state for integrity protection (AU-9)
	signConsent(&cfg.Consent)

	// Save config
	if err := config.Save(cfg); err != nil {
		if jsonOutput {
			return consentOutputJSON(map[string]interface{}{
				"success": false,
				"error":   err.Error(),
			})
		}
		return fmt.Errorf("failed to enable consent requirement: %w", err)
	}

	// P0-320: a state change to a COMPLIANCE control; its record is the point.
	if auditErr := logConsentEvent("require_enabled", true, ""); auditErr != nil {
		if jsonOutput {
			return consentOutputJSON(map[string]interface{}{
				"success": false,
				"error":   auditErr.Error(),
				"note":    "the requirement WAS enabled; only its audit record failed",
			})
		}
		return fmt.Errorf("the consent requirement was enabled, but its audit record was not written: %w", auditErr)
	}

	if jsonOutput {
		return consentOutputJSON(map[string]interface{}{
			"success":  true,
			"required": true,
			"message":  "Consent requirement enabled for IL5 compliance",
		})
	}

	fmt.Println()
	fmt.Println(consentStatusOKStyle.Render("[OK] Consent Requirement Enabled"))
	fmt.Println()
	fmt.Println("  DoD consent banner is now required on startup.")
	fmt.Println("  This setting is required for IL5 compliance (AC-8).")
	fmt.Println()
	fmt.Println("  Users must acknowledge the banner before using rigrun.")
	fmt.Println()

	return nil
}

// handleConsentNotRequired disables the consent requirement.
// WARNING: This makes the system non-compliant with IL5 AC-8 requirements.
// SECURITY: Requires admin role (RBAC) to disable consent per AC-5/AC-6.
// FAIL-OPEN-EXEMPT: every NON-COMPLIANT string in this function describes the
// RESULT of an action the operator explicitly asked for, having proved admin
// role, and which the command then performed successfully. Exiting non-zero
// would report that `rigrun consent not-required` failed when it did exactly
// what it was told. The system's AC-8 posture is reported by `rigrun consent
// status`, which is a check and does carry a verdict; this is a state change,
// and the warning it prints is the right instrument for it.
func handleConsentNotRequired(jsonOutput bool) error {
	// SECURITY: RBAC authorization check - only admins can disable consent
	// This implements AC-5 (Separation of Duties) and AC-6 (Least Privilege)
	// by preventing unauthorized users from bypassing the AC-8 consent banner.
	currentUser, err := user.Current()
	if err != nil {
		if jsonOutput {
			return consentOutputJSON(map[string]interface{}{
				"success": false,
				"error":   "Failed to identify current user for authorization check",
			})
		}
		return fmt.Errorf("authorization failed: cannot identify current user: %w", err)
	}

	// Import the RBAC manager from security package
	// This requires adding: "github.com/thornveil-ai/rigrun/internal/security"
	rbacManager := security.GlobalRBACManager()
	if rbacManager == nil {
		// If RBAC is not initialized, deny the operation for security
		if jsonOutput {
			return consentOutputJSON(map[string]interface{}{
				"success": false,
				"error":   "RBAC system not initialized - consent bypass denied",
			})
		}
		return fmt.Errorf("authorization failed: RBAC system not initialized")
	}

	// Check if user has admin role
	userRole := rbacManager.GetUserRole(currentUser.Username)
	if userRole != security.RBACRoleAdmin {
		// Log the unauthorized attempt.
		//
		// P0-320: this path already refuses, and its return value is spoken
		// for by the permission denial -- which is the answer the caller needs.
		// The audit failure still cannot be swallowed, so it is reported.
		reportConsentAuditFailure(logConsentEvent("require_disabled_denied", false, currentUser.Username))

		if jsonOutput {
			return consentOutputJSON(map[string]interface{}{
				"success": false,
				"error":   "Permission denied: only administrators can disable consent requirement",
				"control": "AC-5/AC-6",
			})
		}
		return fmt.Errorf("authorization failed: only administrators can disable consent requirement (AC-5/AC-6)")
	}

	// User is authorized, proceed with disabling consent
	cfg, err := config.Load()
	if err != nil {
		cfg = config.Default()
	}

	// Disable consent requirement
	cfg.Consent.Required = false

	// Sign consent state for integrity protection (AU-9)
	signConsent(&cfg.Consent)

	// Save config
	if err := config.Save(cfg); err != nil {
		if jsonOutput {
			return consentOutputJSON(map[string]interface{}{
				"success": false,
				"error":   err.Error(),
			})
		}
		return fmt.Errorf("failed to disable consent requirement: %w", err)
	}

	// Audit log with administrator identity.
	//
	// P0-320: this is the single most audit-relevant action in the file -- an
	// administrator turning OFF an IL5 control -- so an unrecorded one is
	// reported as a failure, not as a warning banner.
	if auditErr := logConsentEvent("require_disabled", false, currentUser.Username); auditErr != nil {
		if jsonOutput {
			return consentOutputJSON(map[string]interface{}{
				"success": false,
				"error":   auditErr.Error(),
				"note":    "the requirement WAS disabled; only its audit record failed",
			})
		}
		return fmt.Errorf("the consent requirement was disabled, but that was not recorded: %w", auditErr)
	}

	if jsonOutput {
		return consentOutputJSON(map[string]interface{}{
			"success":       true,
			"required":      false,
			"warning":       "System is now NON-COMPLIANT with IL5 AC-8 requirements",
			"message":       "Consent requirement disabled - NOT RECOMMENDED for DoD systems",
			"disabled_by":   currentUser.Username,
			"authorization": "admin role verified (AC-5/AC-6)",
		})
	}

	fmt.Println()
	fmt.Println(consentStatusErrorStyle.Render("[WARNING] Consent Requirement Disabled - NON-COMPLIANT"))
	fmt.Println()
	fmt.Println("  DoD consent banner is no longer required on startup.")
	fmt.Println()
	fmt.Println(consentStatusErrorStyle.Render("  *** WARNING: SYSTEM IS NOW NON-COMPLIANT WITH IL5 ***"))
	fmt.Println()
	fmt.Println("  IL5 deployments REQUIRE consent acknowledgment per NIST 800-53 AC-8.")
	fmt.Println("  Only disable consent for non-DoD/non-government use cases.")
	fmt.Println()
	fmt.Printf("  Disabled by: %s (admin role verified)\n", currentUser.Username)
	fmt.Println("  This action has been logged for audit purposes (AU-12).")
	fmt.Println()
	fmt.Println("  To re-enable compliance: rigrun consent require")
	fmt.Println()

	return nil
}

// HELPER FUNCTIONS

// buildConsentStatus builds a ConsentStatus from the config.
func buildConsentStatus(cfg *config.Config) ConsentStatus {
	status := ConsentStatus{
		Accepted:       cfg.Consent.Accepted,
		AcceptedAt:     cfg.Consent.AcceptedAt,
		AcceptedBy:     cfg.Consent.AcceptedBy,
		BannerVersion:  cfg.Consent.BannerVersion,
		CurrentVersion: ConsentBannerVersion,
		Required:       cfg.Consent.Required,
	}

	// Verify HMAC integrity (AU-9) — require a valid signature whenever a
	// signature is present, any acceptance state is claimed, or an IL5/DoD
	// deployment disables Required.
	if consentRequiresHMAC(cfg) && !verifyConsentHMAC(&cfg.Consent) {
		status.Valid = false
		status.Message = "Consent state integrity check failed (possible tampering)"
		status.Accepted = false
		return status
	}

	// Determine validity
	if !cfg.Consent.Required {
		// Not required, always valid
		status.Valid = true
		status.Message = "Consent not required (non-DoD mode)"
	} else if !cfg.Consent.Accepted {
		// Required but not accepted
		status.Valid = false
		status.Message = "Consent not yet accepted"
	} else if cfg.Consent.BannerVersion != ConsentBannerVersion {
		// Accepted but version mismatch
		status.Valid = false
		status.Message = fmt.Sprintf("Banner version changed (was %s, now %s) - re-acknowledgment required",
			cfg.Consent.BannerVersion, ConsentBannerVersion)
	} else {
		// All good
		status.Valid = true
		status.Message = "Consent is valid and current"
	}

	return status
}

// consentOutputJSON outputs data as formatted JSON.
func consentOutputJSON(data interface{}) error {
	output, err := json.MarshalIndent(data, "", "  ")
	if err != nil {
		return fmt.Errorf("failed to encode JSON: %w", err)
	}
	fmt.Println(string(output))
	return nil
}

// logConsentEvent records a consent event in the product's ONE audit log, and
// returns the error when it cannot.
//
// ---------------------------------------------------------------------------
// FINISH.md P0-320 — A SECOND AUDIT SINK THAT SWALLOWED EVERY ERROR
// ---------------------------------------------------------------------------
//
// This used to call writeAuditLog, an os.OpenFile append in this file that
// wrote ~/.rigrun/audit/consent_YYYY-MM-DD.log -- a file SEPARATE from the
// product's HMAC-chained ~/.rigrun/audit.log. It returned bare on five
// different failures: no home directory, MkdirAll, Marshal, OpenFile, and it
// ignored both Write results. Nothing above it could learn that the AU-12
// record had not been written.
//
// That made handleConsentAccept -- whose own doc comment says it "Fails
// LOUDLY", because "the desktop must not tell a user their acknowledgment was
// recorded when it was not" -- able to return 200 with the record missing.
// AND the records it did write could never be verified: outside the chain,
// unsigned, unrotated, invisible to `rigrun audit show`, and invisible to
// TestEveryAuditRecordWrittenTodayIsInTheChain, which asserts over audit.log
// and therefore could not see a writer aimed at a different file. That is
// exactly the class P0-29 closed for banner.go's writeAuditLog and P3-381
// closed for logSessionEvent, arriving a third time through a file neither
// sweep looked at.
//
// So: one sink, and it reports its own failure.
//
// The stdout line stays, for the same reason it stays in logSessionEvent: it
// is the only record if the audit logger is deliberately disabled, and an
// operator at a terminal should see the acceptance either way.
//
// Three outcomes, deliberately distinguished:
//
//	logger UNHEALTHY -> error. Init failed; an AU-12 obligation exists and
//	                    cannot be met, and the caller must not report success.
//	logger DISABLED  -> nil. Audit logging is off by configuration, which is a
//	                    decision already taken; there is no obligation to fail.
//	write FAILS      -> error, wrapped, naming the event.
//
// ---------------------------------------------------------------------------
func logConsentEvent(event string, accepted bool, username string) error {
	// Get current user if not provided
	if username == "" {
		if u, err := user.Current(); err == nil {
			username = u.Username
		} else {
			username = "unknown"
		}
	}

	log.Printf("CONSENT | action=%s accepted=%t user=%s banner_version=%s control=AC-8 audit_control=AU-12",
		event, accepted, username, ConsentBannerVersion)

	if !security.GlobalAuditLoggerHealthy() {
		return fmt.Errorf("consent: the audit log is unavailable, so the AU-12 record for %q cannot be written: %w",
			event, security.GlobalAuditLoggerError())
	}

	logger := security.GlobalAuditLogger()
	if logger == nil {
		return fmt.Errorf("consent: no audit logger, so the AU-12 record for %q cannot be written", event)
	}
	if !logger.IsEnabled() {
		// Audit logging is switched off by configuration. That is a decision
		// this function does not get to overrule, and failing here would make
		// consent unacceptable on a deployment that never asked for an audit
		// trail. NO FALLBACK is being taken: nothing is written anywhere else.
		return nil
	}

	if err := logger.LogEvent("", "CONSENT_"+strings.ToUpper(event), map[string]string{
		"user":           username,
		"accepted":       strconv.FormatBool(accepted),
		"banner_version": ConsentBannerVersion,
		"control":        "AC-8",
		"audit_control":  "AU-12",
	}); err != nil {
		return fmt.Errorf("consent: failed to write the AU-12 record for %q: %w", event, err)
	}
	return nil
}

// reportConsentAuditFailure is for the consent paths that are NOT the
// acceptance: a read, or a state change whose own error return is already
// spoken for. They must still not swallow the failure.
//
// P0-320. Every caller either returns this error or passes it here; there is no
// third option, which is what the `_ =` this replaces amounted to.
func reportConsentAuditFailure(err error) {
	if err == nil {
		return
	}
	fmt.Fprintf(os.Stderr, "AUDIT ERROR: %v\n", err)
}

// HMAC INTEGRITY PROTECTION (AU-9)

// consentHMACData builds the canonical data string for HMAC computation
// from consent configuration fields.
func consentHMACData(c *config.ConsentConfig) []byte {
	data := fmt.Sprintf("required=%t\naccepted=%t\naccepted_at=%s\naccepted_by=%s\nbanner_version=%s",
		c.Required,
		c.Accepted,
		c.AcceptedAt.Format(time.RFC3339Nano),
		c.AcceptedBy,
		c.BannerVersion,
	)
	return []byte(data)
}

// signConsent computes and sets the HMAC-SHA256 signature on a consent config.
func signConsent(c *config.ConsentConfig) {
	key := loadOrCreateConsentHMACKey()
	if len(key) == 0 {
		return
	}
	mac := hmac.New(sha256.New, key)
	mac.Write(consentHMACData(c))
	c.HMACSignature = hex.EncodeToString(mac.Sum(nil))
}

// verifyConsentHMAC verifies the HMAC-SHA256 signature on a consent config.
// Returns true if the signature is valid, false if tampered or missing.
func verifyConsentHMAC(c *config.ConsentConfig) bool {
	if c.HMACSignature == "" {
		// No signature present — treat as unsigned (legacy data).
		return false
	}
	key := loadOrCreateConsentHMACKey()
	if len(key) == 0 {
		return false
	}
	mac := hmac.New(sha256.New, key)
	mac.Write(consentHMACData(c))
	expected := mac.Sum(nil)

	got, err := hex.DecodeString(c.HMACSignature)
	if err != nil {
		return false
	}
	return hmac.Equal(expected, got)
}

var consentKeyMu sync.Mutex

// consentRequiresHMAC reports whether cfg's consent state must carry a valid
// AU-9 HMAC signature.
func consentRequiresHMAC(cfg *config.Config) bool {
	if cfg == nil {
		return false
	}
	c := &cfg.Consent
	if c.HMACSignature != "" {
		return true
	}
	if c.Accepted || c.AcceptedBy != "" || !c.AcceptedAt.IsZero() || c.BannerVersion != "" {
		return true
	}
	if !c.Required && (strings.EqualFold(cfg.DeploymentProfile, "il5") || strings.EqualFold(os.Getenv("RIGRUN_CONSENT_BANNER"), "dod")) {
		return true
	}
	return false
}

// loadOrCreateConsentHMACKey loads or generates the 32-byte HMAC key used
// to protect consent state integrity (AU-9 compliance).
func loadOrCreateConsentHMACKey() []byte {
	consentKeyMu.Lock()
	defer consentKeyMu.Unlock()

	homeDir, err := os.UserHomeDir()
	if err != nil {
		return nil
	}

	keyPath := filepath.Join(homeDir, ".rigrun", "auth", "consent.key")

	// Try to load existing key
	data, err := os.ReadFile(keyPath)
	if err == nil && len(data) == 32 {
		return data
	}

	// Generate new 32-byte key
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return nil
	}

	// Persist key with secure permissions
	dir := filepath.Dir(keyPath)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil
	}
	if err := os.WriteFile(keyPath, key, 0600); err != nil {
		return nil
	}

	return key
}

// CONSENT CHECK FOR STARTUP

// CheckConsentRequired checks if consent is required and valid.
// Returns true if the application can proceed, false if consent is needed.
// This function should be called during application startup for IL5 compliance.
func CheckConsentRequired() (bool, string) {
	cfg, err := config.Load()
	if err != nil {
		cfg = config.Default()
	}

	// Verify HMAC integrity (AU-9)
	if consentRequiresHMAC(cfg) && !verifyConsentHMAC(&cfg.Consent) {
		return false, "Consent state integrity check failed (possible tampering). Run 'rigrun consent accept'."
	}

	// If consent is not required, always allow
	if !cfg.Consent.Required {
		return true, ""
	}

	// Check if consent was accepted
	if !cfg.Consent.Accepted {
		return false, "Consent required but not accepted. Run 'rigrun consent accept'."
	}

	// Check banner version
	if cfg.Consent.BannerVersion != ConsentBannerVersion {
		return false, fmt.Sprintf("Consent banner updated (v%s). Re-acknowledgment required. Run 'rigrun consent accept'.",
			ConsentBannerVersion)
	}

	return true, ""
}

// PromptForConsent displays the consent banner and prompts for acceptance.
// Returns true if the user accepts, false otherwise.
// This is used for interactive consent during TUI startup.
func PromptForConsent() bool {
	fmt.Print(DoDConsentBanner)
	fmt.Println()
	fmt.Print("Do you accept these terms? [y/N]: ")

	var response string
	fmt.Scanln(&response)

	response = strings.ToLower(strings.TrimSpace(response))
	if response == "y" || response == "yes" {
		// Record acceptance
		handleConsentAccept(false)
		return true
	}

	return false
}

// RecordConsentAcceptance records consent acceptance from the TUI.
// This is a convenience wrapper for TUI consent flow.
// Returns an error if recording fails.
func RecordConsentAcceptance() error {
	return handleConsentAccept(false)
}

// ---------------------------------------------------------------------------
// FINISH.md P0-234 — THE SHIPPED PATH WRITES THE RECORD.
//
// WHAT THE ROW SAID, AND WHAT IS ACTUALLY LEFT OF IT
// --------------------------------------------------
// The row opens: "Decide first whether a U.S. Government consent banner
// belongs in a public AGPL desktop build at all." That question was ALREADY
// DECIDED, by P0-73, and the answer was no. `rigrun-desktop/src/app/
// onboarding.tsx` gates the banner on `HAS_DOD_CONSENT_BANNER`, which is
// `process.env.NEXT_PUBLIC_RIGRUN_CONSENT_BANNER === 'dod'`, inlined by Next at
// BUILD time. The public AGPL build does not set it, so the shipped general
// release cannot render an AC-8 banner however the backend answers. Verified by
// reading the component, not inferred: the JSX block is `{HAS_DOD_CONSENT_BANNER
// && (...)}` and the CTA text switches on the same constant.
//
// So the row's headline is stale. What SURVIVES it is narrower and still real:
// a build that DOES declare `dod` shows the notification and records nothing,
// because there was no consent route anywhere in `internal/server`. AC-8 wants
// the notice AND its retention; that build had the notice only. This is the
// retention half, written by the process the desktop actually talks to.
//
// WHY THIS LIVES IN internal/cli AND NOT internal/server
// -----------------------------------------------------
// The HMAC key (AU-9), the signing function, the audit writer (AU-12) and the
// banner version are all here already. Re-implementing any of them next to the
// HTTP handler would produce a SECOND consent record format, and two records
// that disagree is worse than one record in an awkward package. `internal/cli`
// does not import `internal/server` (checked: `go list -deps` shows no such
// edge), so the server importing this is not a cycle. Moving the whole consent
// substrate to a neutral package is the right end state and is NOT done here —
// it would touch a file three other lanes may be in.
// ---------------------------------------------------------------------------

// RecordConsentAcceptanceBy records an AC-8 acceptance attributed to username,
// and writes the AU-12 audit entry. It prints nothing.
//
// This is handleConsentAccept's body without the terminal output and with the
// acceptor passed in rather than read from the OS. The distinction matters: a
// server records the AUTHENTICATED user who clicked, not whatever account the
// service happens to run as. Recording the service account would produce an
// acceptance record naming somebody who never saw the banner.
//
// It returns an error rather than degrading. A consent flow that cannot write
// its record must not report success — the record IS the control.
func RecordConsentAcceptanceBy(username string) (ConsentStatus, error) {
	username = strings.TrimSpace(username)
	if username == "" {
		return ConsentStatus{}, fmt.Errorf("consent: no user to attribute the acceptance to")
	}

	cfg, err := config.Load()
	if err != nil {
		cfg = config.Default()
	}

	now := time.Now()
	cfg.Consent.Accepted = true
	cfg.Consent.AcceptedAt = now
	cfg.Consent.AcceptedBy = username
	cfg.Consent.BannerVersion = ConsentBannerVersion

	// AU-9 integrity, same signature the CLI writes and `consent status` reads.
	signConsent(&cfg.Consent)

	if err := config.Save(cfg); err != nil {
		return ConsentStatus{}, fmt.Errorf("consent: failed to persist acceptance: %w", err)
	}

	// P0-320: the server's POST /v1/system/consent lands here, and its handler
	// is documented to fail LOUDLY precisely so the desktop cannot tell a user
	// their acknowledgment was recorded when it was not. Swallowing the audit
	// error here is what made that documentation false.
	if auditErr := logConsentEvent("accept", true, username); auditErr != nil {
		return ConsentStatus{}, fmt.Errorf("consent: acceptance was persisted and signed, but its AU-12 record was not written: %w", auditErr)
	}

	return buildConsentStatus(cfg), nil
}

// ConsentStatusNow reports the current AC-8 posture, including the AU-9
// integrity verdict. Prints nothing.
func ConsentStatusNow() ConsentStatus {
	cfg, err := config.Load()
	if err != nil {
		cfg = config.Default()
	}
	return buildConsentStatus(cfg)
}
