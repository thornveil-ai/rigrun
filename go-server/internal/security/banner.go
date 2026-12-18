// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package security implements security-related functionality including
// the DoD consent banner required for IL5 compliance.
package security

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"github.com/charmbracelet/lipgloss"
	"golang.org/x/term"
)

// DoDConsentBanner is the exact DoD IS consent banner text.
// This is legally required for government systems and MUST NOT be modified.
const DoDConsentBanner = `
╔═══════════════════════════════════════════════════════════════════════════════════════════════╗
║                         U.S. GOVERNMENT INFORMATION SYSTEM                                    ║
╠═══════════════════════════════════════════════════════════════════════════════════════════════╣
║  You are accessing a U.S. Government information system, which includes:                      ║
║  (1) this computer, (2) this computer network, (3) all computers connected to this network,   ║
║  and (4) all devices and storage media attached to this network or to a computer on this      ║
║  network. This information system is provided for U.S. Government-authorized use only.        ║
║                                                                                               ║
║  Unauthorized or improper use of this system may result in disciplinary action, as well as    ║
║  civil and criminal penalties.                                                                ║
║                                                                                               ║
║  By using this information system, you understand and consent to the following:               ║
║  • You have no reasonable expectation of privacy regarding any communications or data         ║
║    transiting or stored on this information system.                                           ║
║  • At any time, the government may monitor, intercept, search and seize any communication     ║
║    or data transiting or stored on this information system.                                   ║
║  • Any communications or data transiting or stored on this information system may be          ║
║    disclosed or used for any U.S. Government-authorized purpose.                              ║
╚═══════════════════════════════════════════════════════════════════════════════════════════════╝
`

// CompactDoDBanner is a shorter version for terminals less than 100 columns wide.
// This maintains the legally required text in a narrower format.
const CompactDoDBanner = `
╔════════════════════════════════════════════════════════════════╗
║           U.S. GOVERNMENT INFORMATION SYSTEM                   ║
╠════════════════════════════════════════════════════════════════╣
║  You are accessing a U.S. Government information system,       ║
║  which includes: (1) this computer, (2) this computer          ║
║  network, (3) all computers connected to this network,         ║
║  and (4) all devices and storage media attached to this        ║
║  network or to a computer on this network. This information    ║
║  system is provided for U.S. Government-authorized use only.   ║
║                                                                ║
║  Unauthorized or improper use of this system may result in     ║
║  disciplinary action, as well as civil and criminal penalties. ║
║                                                                ║
║  By using this information system, you understand and consent  ║
║  to the following:                                             ║
║  • You have no reasonable expectation of privacy regarding     ║
║    any communications or data transiting or stored on this     ║
║    information system.                                         ║
║  • At any time, the government may monitor, intercept, search  ║
║    and seize any communication or data transiting or stored    ║
║    on this information system.                                 ║
║  • Any communications or data transiting or stored on this     ║
║    information system may be disclosed or used for any U.S.    ║
║    Government-authorized purpose.                              ║
╚════════════════════════════════════════════════════════════════╝
`

// AmberGold is the standard amber/gold color for DoD consent banners (#FFB000)
const AmberGold = "#FFB000"

// BannerConfig holds configuration for the consent banner display.
type BannerConfig struct {
	Enabled      bool   // Whether the banner is enabled
	RequireAck   bool   // Require explicit acknowledgment
	AuditLog     bool   // Log acknowledgments to audit file
	CustomBanner string // Optional custom banner text (use with caution)
}

// DefaultBannerConfig returns the default configuration for DoD compliance.
func DefaultBannerConfig() BannerConfig {
	return BannerConfig{
		Enabled:      true,
		RequireAck:   true,
		AuditLog:     true,
		CustomBanner: "",
	}
}

// bannerStyle creates the lipgloss style for the banner in amber/gold.
func bannerStyle() lipgloss.Style {
	return lipgloss.NewStyle().
		Foreground(lipgloss.Color(AmberGold)).
		Bold(true)
}

// promptStyle creates the style for the acknowledgment prompt.
func promptStyle() lipgloss.Style {
	return lipgloss.NewStyle().
		Foreground(lipgloss.Color(AmberGold)).
		Italic(true)
}

// RenderBanner returns the DoD consent banner with proper amber/gold styling.
func RenderBanner() string {
	style := bannerStyle()
	return style.Render(DoDConsentBanner)
}

// RenderCompactBanner returns the compact DoD consent banner with proper styling.
func RenderCompactBanner() string {
	style := bannerStyle()
	return style.Render(CompactDoDBanner)
}

// getTerminalWidth returns the current terminal width, defaulting to 80 if unavailable.
func getTerminalWidth() int {
	width, _, err := term.GetSize(int(os.Stdout.Fd()))
	if err != nil || width <= 0 {
		return 80 // Default width
	}
	return width
}

// formatTimestamp returns the current time formatted for audit logging.
func formatTimestamp() string {
	return time.Now().Format("2006-01-02 15:04:05")
}

// ShowBanner displays the DoD consent banner in amber/gold color and waits
// for user acknowledgment by pressing Enter.
// Returns an error if the user doesn't acknowledge or if there's an I/O error.
func ShowBanner() error {
	width := getTerminalWidth()

	var banner string
	if width < 100 {
		banner = RenderCompactBanner()
	} else {
		banner = RenderBanner()
	}

	fmt.Println(banner)

	prompt := promptStyle().Render("\nPress Enter to acknowledge and continue...")
	fmt.Println(prompt)

	reader := bufio.NewReader(os.Stdin)
	_, err := reader.ReadString('\n')
	if err != nil {
		return fmt.Errorf("failed to read acknowledgment: %w", err)
	}

	return nil
}

// ShowBannerWithAck displays the banner and prompts for explicit acknowledgment.
// Returns (true, nil) if acknowledged, (false, nil) if cancelled, or (false, error) on error.
func ShowBannerWithAck() (bool, error) {
	width := getTerminalWidth()

	var banner string
	if width < 100 {
		banner = RenderCompactBanner()
	} else {
		banner = RenderBanner()
	}

	fmt.Println(banner)

	prompt := promptStyle().Render("\nPress Enter to acknowledge and continue, or Ctrl+C to exit")
	fmt.Println(prompt)

	reader := bufio.NewReader(os.Stdin)
	_, err := reader.ReadString('\n')
	if err != nil {
		// M-29: Use errors.Is for EOF check instead of string comparison.
		if errors.Is(err, io.EOF) || strings.Contains(err.Error(), "interrupt") {
			return false, nil
		}
		return false, fmt.Errorf("failed to read acknowledgment: %w", err)
	}

	return true, nil
}

// LogBannerAcknowledgment records that the operator accepted the DoD consent
// banner.
//
// P0-29: this used to build a three-column string and append it to
// ~/.rigrun/audit.log through writeAuditLog, an os.OpenFile in this file. That
// made banner.go a THIRD writer to the audit log, alongside
// security.AuditLogger and the audit.Logger that has now been deleted -- and
// the least well-behaved of the three. Its records were three columns where
// every other record is nine or ten, so nothing could parse them; its fields
// were unescaped, so a session ID containing a pipe forged a column; it took
// no file lock, so its line could interleave with a real one; it ignored
// rotation; and, being outside both loggers, its records could never be in the
// HMAC chain.
//
// Nothing in production called it -- the real log holds zero BANNER_ACK
// records -- which is precisely why it survived. Routing it through the one
// logger costs nothing today and closes the path before the first caller
// arrives.
func LogBannerAcknowledgment(sessionID string) error {
	return GlobalAuditLogger().LogBannerAck(sessionID)
}

// LogBannerSkipped records that the banner was not shown, and why.
// This should always be called when the banner is skipped.
//
// The reason travels as metadata rather than being formatted into the event
// name, so it lands in the record's own column, escaped, and greppable as
// `"reason":"..."` -- see the record format in audit.go.
func LogBannerSkipped(reason string) error {
	return AuditLogEvent("", "BANNER_SKIPPED", map[string]string{"reason": reason})
}

// skipBannerFlagSet tracks whether --skip-banner was used (set by CLI parsing)
var skipBannerFlagSet bool

// SetSkipBannerFlag sets the skip banner flag state (called by CLI parsing).
func SetSkipBannerFlag(skip bool) {
	skipBannerFlagSet = skip
}

// IsBannerRequired checks if the banner should be displayed.
// Returns false if --skip-banner was used (but logs it for compliance).
func IsBannerRequired() bool {
	// Check for --skip-banner flag
	if skipBannerFlagSet {
		// Log that banner was skipped for audit trail
		_ = LogBannerSkipped("CLI flag")
		return false
	}

	// Check for CI environment
	if isCIEnvironment() {
		// Log that banner was skipped in CI
		_ = LogBannerSkipped("CI environment")
		return false
	}

	// Check if stdin is a terminal
	if !term.IsTerminal(int(os.Stdin.Fd())) {
		_ = LogBannerSkipped("non-interactive environment")
		return false
	}

	return true
}

// isCIEnvironment checks if running in a CI/automated environment.
func isCIEnvironment() bool {
	ciEnvVars := []string{
		"CI",
		"CONTINUOUS_INTEGRATION",
		"GITHUB_ACTIONS",
		"GITLAB_CI",
		"JENKINS_URL",
		"TRAVIS",
		"CIRCLECI",
		"BUILDKITE",
		"TF_BUILD", // Azure DevOps
		"TEAMCITY_VERSION",
	}

	for _, envVar := range ciEnvVars {
		if os.Getenv(envVar) != "" {
			return true
		}
	}

	return false
}

// CheckBannerCompliance verifies the banner configuration is compliant.
// Returns (isCompliant, issues) where issues is a list of compliance problems.
func CheckBannerCompliance() (bool, []string) {
	var issues []string

	// Ask the audit logger whether IT can write, rather than opening the log
	// here.
	//
	// The old form did os.OpenFile(logPath, O_APPEND|O_CREATE, 0600) as a
	// "probe" and closed it. On a fresh install that CREATES ~/.rigrun/audit.log
	// -- outside NewAuditLogger, so without the directory hardening and without
	// the owner-only DACL the logger applies on creation -- from a function
	// whose entire job is to report on compliance. A compliance check that
	// leaves the system less compliant than it found it is not a check.
	if !GlobalAuditLoggerHealthy() {
		issues = append(issues, fmt.Sprintf("Audit log unavailable: %v", GlobalAuditLoggerError()))
	}

	// Verify banner text contains required elements
	requiredPhrases := []string{
		"U.S. Government",
		"information system",
		"authorized use only",
		"Unauthorized or improper use",
		"disciplinary action",
		"civil and criminal penalties",
		"no reasonable expectation of privacy",
		"may monitor, intercept, search and seize",
		"disclosed or used",
	}

	for _, phrase := range requiredPhrases {
		if !strings.Contains(DoDConsentBanner, phrase) {
			issues = append(issues, fmt.Sprintf("Banner missing required phrase: %q", phrase))
		}
	}

	// Check terminal is available for interactive acknowledgment
	if !term.IsTerminal(int(os.Stdin.Fd())) && !isCIEnvironment() {
		issues = append(issues, "Non-interactive environment detected; banner acknowledgment may not work")
	}

	return len(issues) == 0, issues
}

// HandleConsentBanner is the main entry point for consent banner handling.
// Call this at application startup before any other operations.
// Returns nil if consent was acknowledged or properly skipped with logging.
func HandleConsentBanner(config BannerConfig, sessionID string) error {
	if !config.Enabled {
		if config.AuditLog {
			_ = LogBannerSkipped("banner disabled in config")
		}
		return nil
	}

	if !IsBannerRequired() {
		// Already logged by IsBannerRequired
		return nil
	}

	var acknowledged bool
	var err error

	if config.RequireAck {
		acknowledged, err = ShowBannerWithAck()
	} else {
		err = ShowBanner()
		acknowledged = err == nil
	}

	if err != nil {
		return fmt.Errorf("banner display error: %w", err)
	}

	if !acknowledged {
		return fmt.Errorf("banner acknowledgment required")
	}

	if config.AuditLog && sessionID != "" {
		if logErr := LogBannerAcknowledgment(sessionID); logErr != nil {
			// Log error but don't fail - audit logging failure shouldn't block operation
			fmt.Fprintf(os.Stderr, "Warning: Failed to log banner acknowledgment: %v\n", logErr)
		}
	}

	return nil
}

// GetBannerText returns the appropriate banner text based on terminal width.
// If customBanner is provided in config, it returns that instead.
func GetBannerText(config BannerConfig) string {
	if config.CustomBanner != "" {
		return config.CustomBanner
	}

	width := getTerminalWidth()
	if width < 100 {
		return CompactDoDBanner
	}
	return DoDConsentBanner
}
