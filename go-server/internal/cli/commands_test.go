// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
package cli

import (
	"testing"
)

func TestHandleAudit_Unknown(t *testing.T) {
	t.Parallel()

	if HandleAudit(Args{Subcommand: "nonexistent", Raw: []string{"nonexistent"}}) == nil {
		t.Error("should error")
	}
}
func TestHandleAudit_Status(t *testing.T) {
	t.Parallel()

	_ = HandleAudit(Args{Subcommand: "status", JSON: true, Raw: []string{"status", "--json"}})
}
func TestHandleBackup_Unknown(t *testing.T) {
	t.Parallel()

	if HandleBackup(Args{Subcommand: "nonexistent", Raw: []string{"nonexistent"}}) == nil {
		t.Error("should error")
	}
}
func TestHandleBackup_Status(t *testing.T) {
	t.Parallel()

	_ = HandleBackup(Args{Subcommand: "status", JSON: true, Raw: []string{"status", "--json"}})
}
func TestHandleAgreements_Unknown(t *testing.T) {
	t.Parallel()

	if HandleAgreements(Args{Subcommand: "nonexistent", Raw: []string{"nonexistent"}}) == nil {
		t.Error("should error")
	}
}
func TestHandleRules_Unknown(t *testing.T) {
	t.Parallel()

	if HandleRules(Args{Subcommand: "nonexistent", Raw: []string{"nonexistent"}}) == nil {
		t.Error("should error")
	}
}
func TestHandleBoundary_Unknown(t *testing.T) {
	t.Parallel()

	if HandleBoundary(Args{Subcommand: "nonexistent", Raw: []string{"nonexistent"}}) == nil {
		t.Error("should error")
	}
}
func TestHandleBoundary_Status(t *testing.T) {
	t.Parallel()

	_ = HandleBoundary(Args{Subcommand: "status", JSON: true, Raw: []string{"status", "--json"}})
}
func TestHandleCache_Unknown(t *testing.T) {
	t.Parallel()

	if HandleCache(Args{Subcommand: "nonexistent", Raw: []string{"nonexistent"}}) == nil {
		t.Error("should error")
	}
}
func TestHandleCache_Status(t *testing.T) {
	t.Parallel()

	_ = HandleCache(Args{Subcommand: "status", JSON: true, Raw: []string{"status", "--json"}})
}
func TestHandleClassify_Unknown(t *testing.T) {
	t.Parallel()

	if HandleClassify(Args{Subcommand: "nonexistent", Raw: []string{"nonexistent"}}) == nil {
		t.Error("should error")
	}
}
func TestHandleClassify_Status(t *testing.T) {
	t.Parallel()

	_ = HandleClassify(Args{Subcommand: "status", JSON: true, Raw: []string{"status", "--json"}})
}
func TestHandleConfigMgmt_Unknown(t *testing.T) {
	t.Parallel()

	if HandleConfigMgmt(Args{Subcommand: "nonexistent", Raw: []string{"nonexistent"}}) == nil {
		t.Error("should error")
	}
}
func TestHandleConmon_Unknown(t *testing.T) {
	t.Parallel()

	if HandleConmon(Args{Subcommand: "nonexistent", Raw: []string{"nonexistent"}}) == nil {
		t.Error("should error")
	}
}
func TestHandleCrypto_Unknown(t *testing.T) {
	t.Parallel()

	if HandleCrypto(Args{Subcommand: "nonexistent", Raw: []string{"nonexistent"}}) == nil {
		t.Error("should error")
	}
}
func TestHandleCrypto_Status(t *testing.T) {
	t.Parallel()

	_ = HandleCrypto(Args{Subcommand: "status", JSON: true, Raw: []string{"status", "--json"}})
}
func TestHandleDoctor_Default(t *testing.T) {
	t.Parallel()

	// --no-probe because `doctor` now sweeps for inference endpoints, and a
	// real sweep spends up to 45s per model on whatever this machine happens to
	// be serving. This test asserts nothing about discovery -- the ledger, the
	// feature gates and the flag wiring are covered hermetically in
	// doctor_inference_test.go -- so it opts out rather than making the suite
	// wait on someone's Ollama.
	_ = HandleDoctor(Args{
		JSON:    true,
		Raw:     []string{"--json", "--no-probe"},
		Options: map[string]string{"no-probe": "true"},
	})
}
func TestHandleEncrypt_Unknown(t *testing.T) {
	t.Parallel()

	if HandleEncrypt(Args{Subcommand: "nonexistent", Raw: []string{"nonexistent"}}) == nil {
		t.Error("should error")
	}
}
func TestHandleEncrypt_Status(t *testing.T) {
	t.Parallel()

	_ = HandleEncrypt(Args{Subcommand: "status", JSON: true, Raw: []string{"status", "--json"}})
}
func TestHandleIncident_Unknown(t *testing.T) {
	t.Parallel()

	if HandleIncident(Args{Subcommand: "nonexistent", Raw: []string{"nonexistent"}}) == nil {
		t.Error("should error")
	}
}
func TestHandleIncident_Status(t *testing.T) {
	t.Parallel()

	_ = HandleIncident(Args{Subcommand: "status", JSON: true, Raw: []string{"status", "--json"}})
}
func TestHandleLockout_Unknown(t *testing.T) {
	t.Parallel()

	if HandleLockout(Args{Subcommand: "nonexistent", Raw: []string{"nonexistent"}}) == nil {
		t.Error("should error")
	}
}
func TestHandleLockout_Status(t *testing.T) {
	t.Parallel()

	_ = HandleLockout(Args{Subcommand: "status", JSON: true, Raw: []string{"status", "--json"}})
}
func TestHandleMaintenance_Unknown(t *testing.T) {
	t.Parallel()

	if HandleMaintenance(Args{Subcommand: "nonexistent", Raw: []string{"nonexistent"}}) == nil {
		t.Error("should error")
	}
}
func TestHandleMaintenance_Status(t *testing.T) {
	t.Parallel()

	_ = HandleMaintenance(Args{Subcommand: "status", JSON: true, Raw: []string{"status", "--json"}})
}
func TestHandleRBAC_Unknown(t *testing.T) {
	t.Parallel()

	if HandleRBAC(Args{Subcommand: "nonexistent", Raw: []string{"nonexistent"}}) == nil {
		t.Error("should error")
	}
}
func TestHandleRBAC_Status(t *testing.T) {
	t.Parallel()

	_ = HandleRBAC(Args{Subcommand: "status", JSON: true, Raw: []string{"status", "--json"}})
}
func TestHandleData_Unknown(t *testing.T) {
	t.Parallel()

	if HandleData(Args{Subcommand: "nonexistent", Raw: []string{"nonexistent"}}) == nil {
		t.Error("should error")
	}
}
func TestHandleData_Status(t *testing.T) {
	t.Parallel()

	_ = HandleData(Args{Subcommand: "status", JSON: true, Raw: []string{"status", "--json"}})
}
func TestHandleSecTest_Unknown(t *testing.T) {
	t.Parallel()

	if HandleSecTest(Args{Subcommand: "nonexistent", Raw: []string{"nonexistent"}}) == nil {
		t.Error("should error")
	}
}
func TestHandleSecTest_Status(t *testing.T) {
	t.Parallel()

	_ = HandleSecTest(Args{Subcommand: "status", JSON: true, Raw: []string{"status", "--json"}})
}
func TestHandleStatus_JSON(t *testing.T) {
	t.Parallel()

	_ = HandleStatus(Args{JSON: true, Raw: []string{"--json"}})
}
func TestHandleTraining_Unknown(t *testing.T) {
	t.Parallel()

	if HandleTraining(Args{Subcommand: "nonexistent", Raw: []string{"nonexistent"}}) == nil {
		t.Error("should error")
	}
}
func TestHandleTraining_Status(t *testing.T) {
	t.Parallel()

	_ = HandleTraining(Args{Subcommand: "status", JSON: true, Raw: []string{"status", "--json"}})
}
func TestHandleTransport_Unknown(t *testing.T) {
	t.Parallel()

	if HandleTransport(Args{Subcommand: "nonexistent", Raw: []string{"nonexistent"}}) == nil {
		t.Error("should error")
	}
}
func TestHandleTransport_Status(t *testing.T) {
	t.Parallel()

	_ = HandleTransport(Args{Subcommand: "status", JSON: true, Raw: []string{"status", "--json"}})
}
func TestHandleVerify_Unknown(t *testing.T) {
	t.Parallel()

	_ = HandleVerify(Args{Subcommand: "nonexistent", Raw: []string{"nonexistent"}})
}
func TestHandleVerify_Status(t *testing.T) {
	t.Parallel()

	_ = HandleVerify(Args{Subcommand: "status", JSON: true, Raw: []string{"status", "--json"}})
}
func TestHandleVuln_Unknown(t *testing.T) {
	t.Parallel()

	if HandleVuln(Args{Subcommand: "nonexistent", Raw: []string{"nonexistent"}}) == nil {
		t.Error("should error")
	}
}
func TestHandleVuln_Status(t *testing.T) {
	t.Parallel()

	_ = HandleVuln(Args{Subcommand: "status", JSON: true, Raw: []string{"status", "--json"}})
}
func TestCommandConstants(t *testing.T) {
	t.Parallel()

	seen := make(map[Command]bool)
	cmds := []Command{CmdTUI, CmdAsk, CmdChat, CmdStatus, CmdConfig, CmdSetup, CmdSession, CmdAudit, CmdVerify, CmdDoctor, CmdConsent, CmdAuth, CmdVersion}
	for _, c := range cmds {
		if seen[c] {
			t.Errorf("dup cmd %d", c)
		}
		seen[c] = true
	}
}
func TestDeploymentModeConstants(t *testing.T) {
	t.Parallel()

	if DeploymentCloud != 0 {
		t.Error("wrong")
	}
	if DeploymentLocal != 1 {
		t.Error("wrong")
	}
	if DeploymentHybrid != 2 {
		t.Error("wrong")
	}
}
