// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package fileapi

import (
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"

	"github.com/thornveil-ai/rigrun/internal/config"
	"github.com/thornveil-ai/rigrun/internal/files"
	"github.com/thornveil-ai/rigrun/internal/httputil"
)

// UPLOAD ADMISSION POLICY (P1-10, P1-11)
//
// Two controls that were built and never connected: a ClamAV client with tests
// and no callers, and FileMetadataStore.GetStorageUsed with no callers. This
// file is the single place that decides, for both, what an upload must satisfy
// before it becomes a stored file.
//
// It follows internal/server/codegen_policy.go, which does the same job for
// code execution: environment variable first, then configuration file, and an
// unparseable setting is an error rather than a silent return to the default.

const (
	// virusScanEnv overrides files.virus_scan.
	//
	// It exists for the same reason RIGRUN_SANDBOX_HOST_EXECUTION does: an
	// operator running the binary from a service unit or a container should be
	// able to set a security posture without editing a file in a home
	// directory that may not exist yet.
	virusScanEnv = "RIGRUN_FILES_VIRUS_SCAN"

	// clamavAddressEnv overrides files.clamav_address.
	clamavAddressEnv = "RIGRUN_FILES_CLAMAV_ADDRESS"

	// storageQuotaEnv overrides files.storage_quota_bytes.
	storageQuotaEnv = "RIGRUN_FILES_STORAGE_QUOTA_BYTES"
)

// PROBLEM TYPES
//
// Three distinct URNs because a client should be able to tell the three apart
// without reading prose: "your file is malicious", "this server cannot check
// whether your file is malicious", and "you are out of room" call for three
// different things on the other end.
const (
	// ProblemTypeInfected is returned when the scanner found malware.
	ProblemTypeInfected = "urn:rigrun:error:file:infected"

	// ProblemTypeScannerUnavailable is returned when scanning is required and
	// no verdict could be obtained. The upload was NOT stored.
	ProblemTypeScannerUnavailable = "urn:rigrun:error:file:scanner_unavailable"

	// ProblemTypeQuotaExceeded is returned when the upload would put the user
	// over their storage quota.
	ProblemTypeQuotaExceeded = "urn:rigrun:error:file:quota_exceeded"
)

// UploadPolicy is everything an upload must satisfy, resolved once at startup.
type UploadPolicy struct {
	// Scan is the virus scanning posture.
	Scan files.ScanPolicy

	// Scanner is consulted when Scan is files.ScanRequired. Nil under
	// files.ScanOff, and nil is then correct rather than a missing dependency:
	// no scan is attempted at all.
	Scanner files.VirusScanner

	// QuotaBytes is the per-user cap in bytes, or files.StorageQuotaUnlimited.
	// Always resolved, never zero.
	QuotaBytes int64

	// ScanSource and QuotaSource record where each setting came from, so the
	// startup line tells an operator which lever actually moved.
	ScanSource  string
	QuotaSource string
}

// Describe is the one-line startup summary.
func (p UploadPolicy) Describe() string {
	quota := "unlimited"
	if p.QuotaBytes != files.StorageQuotaUnlimited {
		quota = fmt.Sprintf("%d bytes", p.QuotaBytes)
	}
	return fmt.Sprintf("virus_scan=%s (%s) storage_quota=%s (%s)",
		p.Scan, p.ScanSource, quota, p.QuotaSource)
}

// ResolveUploadPolicy reads the configured policy and says where it came from.
//
// It never guesses. An unparseable setting is an error rather than a quiet
// return to the default, because every default here is the more permissive
// option and an operator who typed "requird" asked for more checking, not
// less. Callers must treat the error as a refusal to accept uploads, not as a
// reason to accept them unchecked.
func ResolveUploadPolicy() (UploadPolicy, error) {
	var p UploadPolicy

	// A configuration file that cannot be read is fatal here for the same
	// reason it is fatal in resolveHostExecutionPolicy: carrying on with
	// defaults would run a security posture nobody chose. Checked before the
	// individual settings so a broken file is reported once, as its own
	// failure, rather than looking like three unset settings.
	cfg, cfgErr := config.Load()
	if cfgErr != nil {
		return UploadPolicy{}, fmt.Errorf(
			"cannot read configuration to determine the file upload policy: %w (fix ~/.rigrun/config.toml, or set %s, %s and %s)",
			cfgErr, virusScanEnv, clamavAddressEnv, storageQuotaEnv)
	}

	scanRaw, scanSource := settingFrom(virusScanEnv, "files.virus_scan", cfg.Files.VirusScan)
	addrRaw, addrSource := settingFrom(clamavAddressEnv, "files.clamav_address", cfg.Files.ClamAVAddress)

	configuredQuota := ""
	if cfg.Files.StorageQuotaBytes != 0 {
		configuredQuota = strconv.FormatInt(cfg.Files.StorageQuotaBytes, 10)
	}
	quotaRaw, quotaSource := settingFrom(storageQuotaEnv, "files.storage_quota_bytes", configuredQuota)

	// Scan policy.
	if scanRaw == "" {
		p.Scan, p.ScanSource = files.DefaultScanPolicy, "default"
	} else {
		policy, err := files.ParseScanPolicy(scanRaw)
		if err != nil {
			return UploadPolicy{}, fmt.Errorf("%s=%q: %w", scanSource, scanRaw, err)
		}
		p.Scan, p.ScanSource = policy, scanSource
	}

	// Scanner, only when scanning is required.
	if p.Scan == files.ScanRequired {
		addr, err := files.ParseScannerAddress(addrRaw)
		if err != nil {
			return UploadPolicy{}, fmt.Errorf("%s: %w", addrSource, err)
		}
		p.Scanner = files.NewScannerForAddress(addr)
	}

	// Quota.
	var configured int64
	if quotaRaw == "" {
		p.QuotaSource = "default"
	} else {
		n, err := strconv.ParseInt(strings.TrimSpace(quotaRaw), 10, 64)
		if err != nil {
			return UploadPolicy{}, fmt.Errorf("%s=%q: not a byte count: %w", quotaSource, quotaRaw, err)
		}
		configured, p.QuotaSource = n, quotaSource
	}
	quota, err := files.ResolveStorageQuota(configured)
	if err != nil {
		return UploadPolicy{}, fmt.Errorf("%s: %w", quotaSource, err)
	}
	p.QuotaBytes = quota

	return p, nil
}

// settingFrom returns the raw value and the name of whatever supplied it. The
// environment wins over the configuration file, matching every other RIGRUN_*
// override in this codebase.
func settingFrom(env, configKey, configValue string) (string, string) {
	if raw := strings.TrimSpace(os.Getenv(env)); raw != "" {
		return raw, env
	}
	return strings.TrimSpace(configValue), configKey
}

// REFUSALS

// writeScannerUnavailable answers 503 for an upload that could not be scanned.
//
// The status is deliberately 5xx: nothing is wrong with the request, the
// server is not currently able to admit any upload, and a client that retries
// later is doing the right thing. The detail names the two settings that would
// change the answer, so the operator does not have to go looking.
func writeScannerUnavailable(w http.ResponseWriter, err error) {
	remedy := fmt.Sprintf(
		"start clamd (and point %s / files.clamav_address at it), or set %s / files.virus_scan = \"off\" in ~/.rigrun/config.toml to accept uploads without scanning",
		clamavAddressEnv, virusScanEnv)

	httputil.WriteProblem(w, &httputil.ProblemDetails{
		Type:   ProblemTypeScannerUnavailable,
		Title:  "Upload Not Scanned",
		Status: http.StatusServiceUnavailable,
		Detail: fmt.Sprintf(
			"This upload was refused because it could not be scanned for malware, and this server is configured to require a scan. It was not stored. (%v). %s",
			err, remedy),
	})
}

// writeInfected answers 422 for an upload the scanner rejected.
//
// 422 rather than 400: the request is well-formed and the server understood it
// perfectly. It is the content that is unacceptable, which is exactly the
// distinction 422 exists to draw, and it lets a client tell "malware" apart
// from the 400s this handler already returns for a bad extension or MIME type.
func writeInfected(w http.ResponseWriter, filename string) {
	httputil.WriteProblem(w, &httputil.ProblemDetails{
		Type:   ProblemTypeInfected,
		Title:  "Malware Detected",
		Status: http.StatusUnprocessableEntity,
		Detail: fmt.Sprintf(
			"The uploaded file %q was identified as malicious by the virus scanner and has been discarded.",
			sanitizeForError(filename)),
	})
}

// writeQuotaProblem answers a quota refusal, or a 503 if the quota could not
// be evaluated at all.
//
// The second case must not be silent. "We could not work out how much you are
// using" is not "you are within your limit", and answering 201 there would
// make the quota disappear the moment the metadata store had a bad day.
func writeQuotaProblem(w http.ResponseWriter, err error) {
	var exceeded *files.QuotaExceeded
	if errors.As(err, &exceeded) {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   ProblemTypeQuotaExceeded,
			Title:  "Storage Quota Exceeded",
			Status: http.StatusInsufficientStorage,
			Detail: fmt.Sprintf(
				"This upload of %d bytes would put you over your storage quota. You are using %d of %d bytes, leaving %d free. Delete files you no longer need, or ask an operator to raise files.storage_quota_bytes.",
				exceeded.Requested, exceeded.Used, exceeded.Quota, exceeded.Remaining()),
		})
		return
	}

	httputil.WriteProblem(w, &httputil.ProblemDetails{
		Type:   ProblemTypeQuotaExceeded,
		Title:  "Storage Quota Not Evaluated",
		Status: http.StatusServiceUnavailable,
		Detail: fmt.Sprintf(
			"This upload was refused because your storage usage could not be determined, so the quota could not be checked. It was not stored. (%v)",
			err),
	})
}

// writePolicyUnresolved answers 503 when the upload policy itself is broken.
//
// Reaching this means the operator's settings did not parse. Accepting uploads
// under a policy that failed to load is the one outcome that is never correct:
// this whole file exists to stop an upload path from running unconfigured.
func writePolicyUnresolved(w http.ResponseWriter, err error) {
	httputil.WriteProblem(w, &httputil.ProblemDetails{
		Type:   ProblemTypeScannerUnavailable,
		Title:  "Upload Policy Unavailable",
		Status: http.StatusServiceUnavailable,
		Detail: fmt.Sprintf("Uploads are refused because the file upload policy could not be resolved: %v", err),
	})
}

// LogPolicy prints the resolved policy once at startup.
//
// Loud on purpose when scanning is off. An operator who never reads a config
// file should still learn from their own logs that nothing is being scanned.
func LogPolicy(p UploadPolicy) {
	log.Printf("FILE_UPLOAD_POLICY | %s", p.Describe())
	if p.Scan == files.ScanOff {
		log.Printf("FILE_UPLOAD_POLICY | WARNING: uploads are NOT scanned for malware. "+
			"Set %s=required (or files.virus_scan = \"required\" in ~/.rigrun/config.toml) with clamd running to enable scanning.",
			virusScanEnv)
	}
}
