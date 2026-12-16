// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

import (
	"errors"
	"fmt"
)

// EXPORT CLASSIFICATION POLICY
//
// P0-86 / P0-102. The policy that decides whether marked content may leave the
// product existed only in the renderer: apps/desktop/src/lib/classification-guard.ts
// blocked SECRET, required a passphrase for CUI, and hid the context-menu item.
// The server had no opinion at all -- export_handler.go contained the word
// "classification" exactly once, in an audit field -- so `curl` got a SECRET
// transcript with HTTP 200 while the app it shipped with refused.
//
// A control that lives in the process being controlled is not a control. This
// file is the server's copy, and it is the authoritative one: the client's
// guard is now a courtesy that saves a round trip, not the thing standing
// between classified content and the disk.
//
// Two properties are deliberate:
//
//   - The table is EXHAUSTIVE and keyed by exact value. There is no ordinal
//     comparison ("rank >= SECRET"), because a rank lookup needs a default for
//     an unrecognised key and every default is either a fabricated permission
//     or a fabricated restriction. An unknown marking is an error.
//
//   - There is NO entry for "". An absent marking is not UNCLASSIFIED. It means
//     the value was lost between the store and here, and the one outcome worse
//     than refusing to write the file is writing it under a marking nobody
//     chose. Same reasoning as ErrMissingClassification in export.go, which is
//     the error this returns for that case.

// ExportDisposition is what the policy says about a marking.
type ExportDisposition int

const (
	// ExportPermitted: the file may be written as-is.
	ExportPermitted ExportDisposition = iota
	// ExportNeedsEncryption: the file may be written only as an encrypted
	// archive. Handling caveats travel with the bytes, and for CUI that means
	// the bytes are not readable at rest.
	ExportNeedsEncryption
	// ExportForbidden: no export, in any format, encrypted or not.
	ExportForbidden
)

// exportDispositions is the whole policy. Keys are the stored (lowercase) form,
// which is what chat.Conversation.Classification holds and what
// ValidClassifications accepts.
//
// NOTE (P3-158, Wave 36): Go carries "confidential", which TypeScript's enum
// does not. That divergence is filed and is NOT resolved here -- this table
// matches Go's own enum exactly, so a value the rest of the server accepts
// always has a disposition, and a value it does not accept is rejected before
// it ever reaches this map.
//
// The other half of that divergence is gone: "fouo" is now a member of
// ValidClassifications (P0-99), so it needs an entry here, and it gets CUI's.
// FOUO is CUI Basic under a legacy name -- security.ParseClassification says so
// in Go's own words, citing 32 CFR Part 2002 -- so an export carrying it is
// readable-at-rest exactly as far as a CUI one is. Note the entry is written
// out rather than aliased to the "cui" lookup: a caveat that happens to share
// CUI's handling today is not the same statement as a caveat defined as CUI,
// and if the two ever part company this table should be edited, not reasoned
// around.
var exportDispositions = map[string]ExportDisposition{
	"unclassified": ExportPermitted,
	"cui":          ExportNeedsEncryption,
	"fouo":         ExportNeedsEncryption,
	"confidential": ExportNeedsEncryption,
	"secret":       ExportForbidden,
	"top_secret":   ExportForbidden,
}

// ErrExportForbidden is returned when the marking permits no export at all.
var ErrExportForbidden = errors.New("export is not permitted for this classification")

// ErrExportNeedsEncryption is returned when the marking permits export only as
// an encrypted archive and the caller asked for a plaintext one.
var ErrExportNeedsEncryption = errors.New("export of this classification requires encryption")

// ExportDispositionFor returns the policy for a stored classification value.
//
// An empty or unrecognised value returns ErrMissingClassification rather than a
// disposition, so a caller cannot accidentally treat "I don't know" as
// ExportPermitted (the zero value -- which is exactly why this returns an error
// alongside it rather than a bare disposition).
func ExportDispositionFor(classification string) (ExportDisposition, error) {
	if classification == "" {
		return ExportForbidden, ErrMissingClassification
	}
	d, ok := exportDispositions[classification]
	if !ok {
		return ExportForbidden, fmt.Errorf("%w: unrecognized classification %q", ErrMissingClassification, classification)
	}
	return d, nil
}

// CheckExportAllowed returns nil when a conversation with this marking may be
// exported in the requested shape, and the reason it may not otherwise.
//
// encrypted describes the file that is about to be written. On the routes where
// the SERVER renders the file this is a fact -- the handler is about to call
// ExportEncrypted or not. On POST /v1/conversations/{id}/export/record it is
// the client's description of a file only the client can see, which is the
// honest limit of that endpoint: the ExportForbidden levels are refused with no
// reference to it and cannot be talked around, while the encryption
// requirement for CUI rests on the renderer's own report. That is strictly
// more than the nothing that was there before, and the marking itself is still
// read from this server's store, never from the request.
func CheckExportAllowed(classification string, encrypted bool) error {
	d, err := ExportDispositionFor(classification)
	if err != nil {
		return err
	}
	switch d {
	case ExportForbidden:
		banner, bErr := ClassificationBanner(classification)
		if bErr != nil {
			// Unreachable: a value with a disposition is a value with a banner.
			banner = classification
		}
		return fmt.Errorf("%w: %s content cannot be exported", ErrExportForbidden, banner)
	case ExportNeedsEncryption:
		if !encrypted {
			banner, bErr := ClassificationBanner(classification)
			if bErr != nil {
				banner = classification
			}
			return fmt.Errorf("%w: %s content must be exported as an encrypted archive", ErrExportNeedsEncryption, banner)
		}
	}
	return nil
}
