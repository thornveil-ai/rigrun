// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// mfa_cmd.go - CLI commands for MFA enrollment and management (IA-2(1)).
//
// Implements NIST 800-53 IA-2(1) (Multi-factor Authentication for Network Access)
// for DoD IL5 compliance.
//
// Command: rigrun auth mfa [subcommand]
//
// Subcommands:
//   enroll   Generate TOTP key, display secret/URI, verify, generate backup codes, persist
//   verify   Verify a TOTP code (for testing)
//   status   Show MFA enrollment status
//   disable  Disable MFA (requires current TOTP code)

package cli

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"

	"golang.org/x/term"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// HANDLE MFA

// HandleMFA handles the `rigrun auth mfa` subcommands.
func HandleMFA(args []string, authManager *security.AuthManager) error {
	subcommand := "status"
	if len(args) > 0 {
		subcommand = args[0]
		args = args[1:]
	}

	// Check for --json flag
	jsonOutput := false
	for _, arg := range args {
		if arg == "--json" {
			jsonOutput = true
		}
	}

	switch subcommand {
	case "enroll":
		return handleMFAEnroll(authManager, jsonOutput)
	case "verify":
		return handleMFAVerify(args, authManager, jsonOutput)
	case "status":
		return handleMFAStatus(authManager, jsonOutput)
	case "disable":
		return handleMFADisable(authManager, jsonOutput)
	default:
		return fmt.Errorf("unknown MFA subcommand: %s\n\n"+
			"Usage:\n"+
			"  rigrun auth mfa enroll    Enroll in MFA (generate TOTP key + backup codes)\n"+
			"  rigrun auth mfa verify    Verify a TOTP code\n"+
			"  rigrun auth mfa status    Show MFA enrollment status\n"+
			"  rigrun auth mfa disable   Disable MFA (requires current TOTP code)\n",
			subcommand)
	}
}

// MFA ENROLL

// handleMFAEnroll generates a TOTP key, displays it, verifies user can generate codes,
// generates backup codes, and persists everything.
func handleMFAEnroll(authManager *security.AuthManager, jsonOutput bool) error {
	// Get or create MFA store
	store := authManager.GetMFAStore()
	if store == nil {
		var err error
		store, err = security.DefaultMFAStore()
		if err != nil {
			return fmt.Errorf("failed to initialize MFA store: %w", err)
		}
	}

	// Check if already enrolled
	if store.IsEnrolled() {
		if jsonOutput {
			data, _ := json.MarshalIndent(map[string]interface{}{
				"enrolled": true,
				"message":  "MFA is already enrolled. Disable first to re-enroll.",
			}, "", "  ")
			fmt.Println(string(data))
			return nil
		}
		fmt.Println()
		fmt.Println(authYellowStyle.Render("[WARN] MFA is already enrolled."))
		fmt.Println("  To re-enroll, first disable MFA with: rigrun auth mfa disable")
		fmt.Println()
		return nil
	}

	enrollment := security.NewMFAEnrollment(store)

	// Step 1: Generate TOTP key
	accountName := "user@rigrun"
	keyInfo, err := enrollment.GenerateTOTPKey(accountName)
	if err != nil {
		return fmt.Errorf("failed to generate TOTP key: %w", err)
	}

	if jsonOutput {
		// In JSON mode, output key info and wait for verification
		data, _ := json.MarshalIndent(map[string]interface{}{
			"step":      "totp_generated",
			"secret":    keyInfo.Secret,
			"uri":       keyInfo.URI,
			"algorithm": keyInfo.Algorithm,
			"digits":    keyInfo.Digits,
			"period":    keyInfo.Period,
			"message":   "Add this secret to your authenticator app, then run 'rigrun auth mfa verify <code>' to complete enrollment.",
		}, "", "  ")
		fmt.Println(string(data))
	} else {
		fmt.Println()
		fmt.Println(authTitleStyle.Render("MFA Enrollment (IA-2(1))"))
		fmt.Println(authDimStyle.Render(strings.Repeat("=", 60)))
		fmt.Println()
		fmt.Println(authSectionStyle.Render("Step 1: Add TOTP Secret to Authenticator App"))
		fmt.Println()
		fmt.Printf("  %s%s\n", authLabelStyle.Render("Secret:"), authValueStyle.Render(keyInfo.Secret))
		fmt.Printf("  %s%s\n", authLabelStyle.Render("URI:"), authDimStyle.Render(keyInfo.URI))
		fmt.Printf("  %s%s\n", authLabelStyle.Render("Algorithm:"), authValueStyle.Render(keyInfo.Algorithm))
		fmt.Printf("  %s%s\n", authLabelStyle.Render("Digits:"), authValueStyle.Render(fmt.Sprintf("%d", keyInfo.Digits)))
		fmt.Printf("  %s%s\n", authLabelStyle.Render("Period:"), authValueStyle.Render(fmt.Sprintf("%d seconds", keyInfo.Period)))
		fmt.Println()
		fmt.Println("  Add the secret above to your authenticator app (Google Authenticator,")
		fmt.Println("  Authy, 1Password, etc.), then enter the generated code below.")
		fmt.Println()
	}

	// Step 2: Verify user can produce a valid code
	fmt.Print("  Enter verification code: ")
	codeBytes, err := term.ReadPassword(int(os.Stdin.Fd()))
	if err != nil {
		// Fallback to standard input for non-terminal environments
		var code string
		_, err = fmt.Scanln(&code)
		if err != nil {
			return fmt.Errorf("failed to read verification code: %w", err)
		}
		codeBytes = []byte(code)
	}
	fmt.Println()

	verifyCode := strings.TrimSpace(string(codeBytes))
	if !security.ValidateTOTP(verifyCode, keyInfo.Secret) {
		if jsonOutput {
			data, _ := json.MarshalIndent(map[string]interface{}{
				"enrolled": false,
				"error":    "verification code is invalid",
			}, "", "  ")
			fmt.Println(string(data))
			return nil
		}
		fmt.Println()
		fmt.Println(authErrorStyle.Render("  [ERROR] Verification code is invalid. Enrollment aborted."))
		fmt.Println("  Please try again with: rigrun auth mfa enroll")
		fmt.Println()
		return nil
	}

	// Step 3: Generate backup codes
	backupCodes, backupHashes, err := enrollment.GenerateBackupCodes(10)
	if err != nil {
		return fmt.Errorf("failed to generate backup codes: %w", err)
	}

	// Step 4: Complete enrollment (persist to store)
	if err := enrollment.CompleteEnrollment(keyInfo.Secret, backupHashes); err != nil {
		return fmt.Errorf("failed to complete enrollment: %w", err)
	}

	if jsonOutput {
		data, _ := json.MarshalIndent(map[string]interface{}{
			"enrolled":     true,
			"backup_codes": backupCodes,
			"message":      "MFA enrollment complete. Save your backup codes securely.",
		}, "", "  ")
		fmt.Println(string(data))
		return nil
	}

	// Display backup codes
	fmt.Println(authSuccessStyle.Render("  [OK] TOTP verification successful!"))
	fmt.Println()
	fmt.Println(authSectionStyle.Render("Step 2: Save Your Backup Codes"))
	fmt.Println()
	fmt.Println(authYellowStyle.Render("  IMPORTANT: Save these backup codes in a secure location."))
	fmt.Println(authYellowStyle.Render("  Each code can only be used ONCE. They will NOT be shown again."))
	fmt.Println()

	for i, code := range backupCodes {
		fmt.Printf("    %2d. %s\n", i+1, authValueStyle.Render(code))
	}

	fmt.Println()
	fmt.Println(authSuccessStyle.Render("  MFA enrollment complete!"))
	fmt.Println("  MFA will be required for all future authentication sessions.")
	fmt.Println()

	return nil
}

// MFA VERIFY

// handleMFAVerify verifies a TOTP code for testing purposes.
func handleMFAVerify(args []string, authManager *security.AuthManager, jsonOutput bool) error {
	store := authManager.GetMFAStore()
	if store == nil {
		var err error
		store, err = security.DefaultMFAStore()
		if err != nil {
			return fmt.Errorf("failed to initialize MFA store: %w", err)
		}
	}

	if !store.IsEnrolled() {
		if jsonOutput {
			data, _ := json.MarshalIndent(map[string]interface{}{
				"verified": false,
				"error":    "MFA not enrolled",
			}, "", "  ")
			fmt.Println(string(data))
			return nil
		}
		fmt.Println()
		fmt.Println(authYellowStyle.Render("[WARN] MFA is not enrolled. Run 'rigrun auth mfa enroll' first."))
		fmt.Println()
		return nil
	}

	// Get code from args or prompt
	var code string
	for _, arg := range args {
		if arg != "--json" && !strings.HasPrefix(arg, "-") {
			code = arg
			break
		}
	}

	if code == "" {
		fmt.Print("Enter TOTP code: ")
		codeBytes, err := term.ReadPassword(int(os.Stdin.Fd()))
		if err != nil {
			var readCode string
			_, err = fmt.Scanln(&readCode)
			if err != nil {
				return fmt.Errorf("failed to read code: %w", err)
			}
			codeBytes = []byte(readCode)
		}
		fmt.Println()
		code = strings.TrimSpace(string(codeBytes))
	}

	// Load store and validate
	data, err := store.Load()
	if err != nil {
		return fmt.Errorf("failed to load MFA store: %w", err)
	}

	// Try TOTP first
	valid := security.ValidateTOTP(code, data.TOTPSecret)

	// Try backup code if TOTP fails
	if !valid {
		var updatedHashes []string
		valid, updatedHashes = security.ValidateBackupCode(code, data.BackupCodeHashes)
		if valid {
			// Update the store with remaining backup codes
			data.BackupCodeHashes = updatedHashes
			if saveErr := store.Save(data); saveErr != nil {
				fmt.Fprintf(os.Stderr, "WARNING: Failed to update backup codes: %v\n", saveErr)
			}
		}
	}

	if jsonOutput {
		data, _ := json.MarshalIndent(map[string]interface{}{
			"verified": valid,
		}, "", "  ")
		fmt.Println(string(data))
		return nil
	}

	fmt.Println()
	if valid {
		fmt.Println(authSuccessStyle.Render("[OK] MFA code verified successfully."))
	} else {
		fmt.Println(authErrorStyle.Render("[ERROR] Invalid MFA code."))
	}
	fmt.Println()

	return nil
}

// MFA STATUS

// handleMFAStatus shows the current MFA enrollment status.
func handleMFAStatus(authManager *security.AuthManager, jsonOutput bool) error {
	store := authManager.GetMFAStore()
	if store == nil {
		var err error
		store, err = security.DefaultMFAStore()
		if err != nil {
			// Can't access store, show basic status
			if jsonOutput {
				data, _ := json.MarshalIndent(map[string]interface{}{
					"enrolled":     false,
					"mfa_required": authManager.RequiresMFA(),
					"error":        err.Error(),
				}, "", "  ")
				fmt.Println(string(data))
				return nil
			}
			fmt.Println()
			fmt.Println(authErrorStyle.Render("[ERROR] Could not access MFA store: " + err.Error()))
			fmt.Println()
			return nil
		}
	}

	enrolled := store.IsEnrolled()
	required := authManager.RequiresMFA()

	var storeData *security.MFAStoreData
	if enrolled {
		storeData, _ = store.Load()
	}

	if jsonOutput {
		result := map[string]interface{}{
			"enrolled":     enrolled,
			"mfa_required": required,
			"fips_mode":    security.IsFIPSMode(),
		}
		if storeData != nil {
			result["enrolled_at"] = storeData.EnrolledAt
			result["last_used"] = storeData.LastUsed
			result["backup_codes_remaining"] = len(storeData.BackupCodeHashes)
		}
		data, _ := json.MarshalIndent(result, "", "  ")
		fmt.Println(string(data))
		return nil
	}

	fmt.Println()
	fmt.Println(authTitleStyle.Render("MFA Status (IA-2(1))"))
	fmt.Println(authDimStyle.Render(strings.Repeat("=", 50)))
	fmt.Println()

	// Enrollment status
	fmt.Println(authSectionStyle.Render("Enrollment"))
	if enrolled {
		fmt.Printf("  %s%s\n", authLabelStyle.Render("Status:"), authGreenStyle.Render("ENROLLED"))
		if storeData != nil {
			fmt.Printf("  %s%s\n", authLabelStyle.Render("Enrolled At:"),
				authValueStyle.Render(storeData.EnrolledAt.Format("2006-01-02 15:04:05")))
			if !storeData.LastUsed.IsZero() {
				fmt.Printf("  %s%s\n", authLabelStyle.Render("Last Used:"),
					authValueStyle.Render(storeData.LastUsed.Format("2006-01-02 15:04:05")))
			}
			fmt.Printf("  %s%s\n", authLabelStyle.Render("Backup Codes:"),
				authValueStyle.Render(fmt.Sprintf("%d remaining", len(storeData.BackupCodeHashes))))
		}
	} else {
		fmt.Printf("  %s%s\n", authLabelStyle.Render("Status:"), authRedStyle.Render("NOT ENROLLED"))
		fmt.Println()
		fmt.Println(authDimStyle.Render("  Run 'rigrun auth mfa enroll' to set up MFA."))
	}
	fmt.Println()

	// Enforcement status
	fmt.Println(authSectionStyle.Render("Enforcement"))
	if required {
		fmt.Printf("  %s%s\n", authLabelStyle.Render("MFA Required:"), authGreenStyle.Render("YES"))
	} else {
		fmt.Printf("  %s%s\n", authLabelStyle.Render("MFA Required:"), authDimStyle.Render("NO"))
	}
	fmt.Printf("  %s%s\n", authLabelStyle.Render("FIPS Mode:"),
		authValueStyle.Render(fmt.Sprintf("%v", security.IsFIPSMode())))
	fmt.Println()

	// Compliance warning
	if required && !enrolled {
		fmt.Println(authYellowStyle.Render("  WARNING: MFA is required but not enrolled."))
		fmt.Println(authYellowStyle.Render("  Run 'rigrun auth mfa enroll' to comply with IA-2(1)."))
		fmt.Println()
	}

	return nil
}

// MFA DISABLE

// handleMFADisable disables MFA after verifying current TOTP code.
func handleMFADisable(authManager *security.AuthManager, jsonOutput bool) error {
	store := authManager.GetMFAStore()
	if store == nil {
		var err error
		store, err = security.DefaultMFAStore()
		if err != nil {
			return fmt.Errorf("failed to initialize MFA store: %w", err)
		}
	}

	if !store.IsEnrolled() {
		if jsonOutput {
			data, _ := json.MarshalIndent(map[string]interface{}{
				"disabled": false,
				"message":  "MFA is not enrolled",
			}, "", "  ")
			fmt.Println(string(data))
			return nil
		}
		fmt.Println()
		fmt.Println(authDimStyle.Render("MFA is not enrolled. Nothing to disable."))
		fmt.Println()
		return nil
	}

	// Require current TOTP code to disable
	storeData, err := store.Load()
	if err != nil {
		return fmt.Errorf("failed to load MFA store: %w", err)
	}

	fmt.Print("Enter current TOTP code to disable MFA: ")
	codeBytes, readErr := term.ReadPassword(int(os.Stdin.Fd()))
	if readErr != nil {
		var code string
		_, readErr = fmt.Scanln(&code)
		if readErr != nil {
			return fmt.Errorf("failed to read code: %w", readErr)
		}
		codeBytes = []byte(code)
	}
	fmt.Println()

	code := strings.TrimSpace(string(codeBytes))
	if !security.ValidateTOTP(code, storeData.TOTPSecret) {
		if jsonOutput {
			data, _ := json.MarshalIndent(map[string]interface{}{
				"disabled": false,
				"error":    "invalid TOTP code",
			}, "", "  ")
			fmt.Println(string(data))
			return nil
		}
		fmt.Println()
		fmt.Println(authErrorStyle.Render("[ERROR] Invalid TOTP code. MFA disable aborted."))
		fmt.Println()
		return nil
	}

	// Delete the MFA store
	if err := store.Delete(); err != nil {
		return fmt.Errorf("failed to delete MFA store: %w", err)
	}

	if jsonOutput {
		data, _ := json.MarshalIndent(map[string]interface{}{
			"disabled": true,
			"message":  "MFA has been disabled",
		}, "", "  ")
		fmt.Println(string(data))
		return nil
	}

	fmt.Println()
	fmt.Println(authSuccessStyle.Render("[OK] MFA has been disabled."))
	if authManager.RequiresMFA() {
		fmt.Println(authYellowStyle.Render("[WARN] MFA is required by policy. Re-enroll with: rigrun auth mfa enroll"))
	}
	fmt.Println()

	return nil
}
