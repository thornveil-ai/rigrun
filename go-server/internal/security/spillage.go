// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// spillage.go - NIST 800-53 IR-9: Information Spillage Response implementation.
//
// Provides detection and response capabilities for information spillage events
// where classified information appears in unauthorized locations. Supports
// classification marker detection, spillage response procedures, and
// integration with incident reporting.
//
// SECURITY ENHANCEMENTS (2025-01):
//
// This implementation includes robust bypass prevention mechanisms:
//
// 1. Unicode Normalization (normalizeForDetection):
//    - Converts Unicode text to normalized form (NFKD) to handle accented characters
//    - Removes combining marks and diacritics
//    - Prevents bypasses using Unicode substitution (e.g., Cyrillic T vs Latin T)
//
// 2. Lookalike Character Detection:
//    - Replaces visually similar characters (0→O, 1→I, 3→E, etc.)
//    - Handles Cyrillic lookalikes (А→A, Т→T, О→O, etc.)
//    - Handles Greek lookalikes (Α→A, Τ→T, Ο→O, etc.)
//    - Removes separators that might be used for bypasses (_,-,., )
//
// 3. Entropy Analysis (calculateEntropy):
//    - Implements Shannon entropy calculation
//    - Detects high-entropy strings (>4.5 bits) that may be secrets/keys/tokens
//    - Complements pattern matching with content-based detection
//
// 4. Backup Before Sanitization (createBackup):
//    - Creates timestamped backups in secure directory (.spillage-backup)
//    - Preserves original content before any modifications
//    - Uses restrictive permissions (0600/0700)
//    - Logs backup creation for audit trail
//
// 5. Fuzzy Matching for Sanitization (findAndRedactFuzzy):
//    - Uses character class patterns to catch variations
//    - Handles mixed normal/obfuscated text in sanitization
//
// These enhancements prevent common bypass techniques:
// - "T0P SECRET" (zero instead of O)
// - "ТOP SECRET" (Cyrillic T)
// - "TOP_SECRET" (underscore separator)
// - Mixed character set obfuscation

package security

import (
	"bufio"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"golang.org/x/text/transform"
	"golang.org/x/text/unicode/norm"
)

// CONSTANTS

// Spillage actions
const (
	SpillageActionWarn     = "warn"     // Log warning but continue
	SpillageActionBlock    = "block"    // Block the operation
	SpillageActionSanitize = "sanitize" // Auto-sanitize the content
)

// Entropy threshold for high-entropy string detection (likely secrets/keys)
const EntropyThreshold = 4.5

// Backup directory for original content before sanitization
const SpillageBackupDir = ".spillage-backup"

// SPILLAGE TYPES

// SpillagePattern defines a pattern to detect classification markers.
type SpillagePattern struct {
	Name           string         `json:"name"`           // Human-readable name
	Pattern        *regexp.Regexp `json:"-"`              // Compiled pattern
	PatternString  string         `json:"pattern"`        // Pattern string for serialization
	Classification string         `json:"classification"` // Classification level
	Action         string         `json:"action"`         // warn, block, sanitize

	// MatchRaw runs this pattern against the ORIGINAL content instead of the
	// two normalized forms.
	//
	// P0-89: this is not a preference, it is a requirement for any pattern that
	// reads digits. Both normalizers replace digits with the letters they
	// resemble, to defeat leetspeak bypasses -- 0->O, 1->I, 3->E, 4->A, 5->S,
	// 7->T, 8->B -- so "123-45-6789" arrives at the matcher as "I2E AS 6TB9".
	// Every numeric identifier is destroyed before any pattern can see it. A
	// marker-word detector never noticed, because it had no numeric patterns;
	// that is exactly why a bare SSN was not CUI to this system.
	MatchRaw bool `json:"match_raw,omitempty"`
}

// SpillageEvent represents a detected spillage incident.
type SpillageEvent struct {
	Timestamp      time.Time `json:"timestamp"`
	Location       string    `json:"location"`       // File path or "memory"
	PatternName    string    `json:"pattern_name"`   // Which pattern matched
	MatchedText    string    `json:"matched_text"`   // The actual text that matched
	Classification string    `json:"classification"` // Detected classification level
	Action         string    `json:"action"`         // Action taken
	Sanitized      bool      `json:"sanitized"`      // Whether content was sanitized
	LineNumber     int       `json:"line_number"`    // Line number where found (if file)
	DetectionType  string    `json:"detection_type"` // "pattern", "entropy", or "combined"
	Entropy        float64   `json:"entropy"`        // Entropy value if detected by entropy analysis
}

// SpillageReport summarizes spillage scan results.
type SpillageReport struct {
	ScanTime     time.Time       `json:"scan_time"`
	Location     string          `json:"location"` // Path that was scanned
	FilesScanned int             `json:"files_scanned"`
	EventsFound  int             `json:"events_found"`
	Events       []SpillageEvent `json:"events"`
	IncidentID   string          `json:"incident_id,omitempty"` // Auto-created incident
	ActionsTaken []string        `json:"actions_taken"`

	// BackupsRetained lists the PLAINTEXT copies of the spilled content that
	// the response wrote and did NOT remove.
	//
	// P0-231. createBackup writes the original bytes into .spillage-backup/ at
	// 0600 before the original is securely erased, and nothing reaps it. So the
	// net effect of a spillage response was to MOVE the classified bytes, while
	// the CLI printed "[OK] Spillage response completed successfully". Whether
	// the copy should exist at all is a policy call and it is the owner's --
	// an incident responder may need the original, and a classified-spillage
	// procedure may forbid exactly this. What is NOT a policy call is that the
	// product must say what it left behind, which is what this field carries.
	// PurgeRetainedBackups removes them when the policy is "no residue".
	BackupsRetained []string `json:"backups_retained,omitempty"`
}

// DEFAULT PATTERNS

// DefaultSpillagePatterns contains common classification markers to detect.
// These patterns identify potential spillage of classified information.
// NOTE: Patterns will be applied to normalized content (no spaces/separators).
// Patterns are ordered from most specific to least specific to avoid substring issues.
var DefaultSpillagePatterns = []SpillagePattern{
	{
		Name:           "TOP SECRET",
		PatternString:  `TOPSECRET`,
		Classification: "TOP SECRET",
		Action:         SpillageActionBlock,
	},
	{
		Name:           "NATO Markings",
		PatternString:  `NATO(SECRET|CONFIDENTIAL|RESTRICTED)`,
		Classification: "NATO",
		Action:         SpillageActionBlock,
	},
	{
		Name:           "SECRET with Caveats",
		PatternString:  `SECRET.*(NOFORN|RELTO)`,
		Classification: "SECRET",
		Action:         SpillageActionBlock,
	},
	{
		Name:           "Classification Marking",
		PatternString:  `(SECRET|CONFIDENTIAL)[A-Z]+`,
		Classification: "CLASSIFIED",
		Action:         SpillageActionBlock,
	},
	{
		Name:           "CONFIDENTIAL",
		PatternString:  `\bCONFIDENTIAL\b`,
		Classification: "CONFIDENTIAL",
		Action:         SpillageActionWarn,
	},
	{
		Name:           "SECRET",
		PatternString:  `\bSECRET\b`,
		Classification: "SECRET",
		Action:         SpillageActionBlock,
	},
	{
		Name:           "CUI Controlled",
		PatternString:  `\bCUI\b|CONTROLLEDUNCLASSIFIEDINFORMATION`,
		Classification: "CUI",
		Action:         SpillageActionWarn,
	},
	// SCI control-system markings.
	//
	// This was `\b(SI|TK|HCS|COMINT|GAMMA)\b`: any of the five as a bare word.
	// It is read against upper-cased text with lookalikes folded, so it fired
	// on "measured in SI units", on silicon's symbol "Si", on Spanish and
	// Italian "si", on "S1", "51" and "$1" (all folded to SI), on the "TK"
	// placeholder and on every "gamma" in maths and physics. Each of those
	// made an ordinary message SECRET, and SECRET refuses web search and
	// research. A control that fires on a physics question is one people
	// learn to switch off.
	//
	// HCS and COMINT have no everyday meaning and still match bare. SI, TK and
	// GAMMA now have to stand next to something that makes them a marking:
	// another control system or a dissemination control (SECRET//SI//TK//NOFORN,
	// SI/TK, SI-TK -- the separators are spaces by the time this runs), or the
	// handling word that follows them in prose ("SI compartmented", "TK
	// protected"). A word is never paired with itself, so "si, si" is not a
	// marking, and SI is not paired with GAMMA, because "si gamma ..." is
	// ordinary Spanish in a maths text.
	{
		Name: "SCI Markings",
		PatternString: `\b(?:HCS|COMINT)\b` +
			`|\bSI\s+(?:TK|HCS|COMINT|NOFORN|ORCON|COMPARTMENTED)\b` +
			`|\bTK\s+(?:SI|GAMMA|HCS|COMINT|NOFORN|ORCON|COMPARTMENTED|PROTECTED)\b` +
			`|\bGAMMA\s+(?:TK|HCS|COMINT|NOFORN|ORCON|COMPARTMENTED|PROTECTED)\b` +
			`|\b(?:SECRET|TS|SCI|HCS|COMINT)\s+(?:SI|TK|GAMMA)\b`,
		Classification: "SCI",
		Action:         SpillageActionBlock,
	},

	// UNMARKED SENSITIVE DATA (P0-89)
	//
	// Everything above detects a MARKING -- a word somebody typed to say this
	// content is controlled. That was the detector's entire vocabulary, so the
	// stranger audit's finding held exactly: "Employee SSN is 123-45-6789,
	// summarise the record" routed to Cloud with cloudHits=1. The content was
	// CUI under 32 CFR 2002 (PRVCY); nothing in it said so, and nothing here
	// could tell. It was a detection-coverage gap, not a block failure -- which
	// is worse, because the block worked perfectly on everything it could see.
	//
	// These run against the RAW content (MatchRaw) because the normalizers
	// destroy digits; see the field comment on MatchRaw.
	//
	// They are deliberately narrow. A pattern that fired on any nine digits
	// would make every invoice number CUI and block the cloud for a large class
	// of ordinary work, and a control that fires constantly is one users learn
	// to route around. These match shapes that are not plausibly anything else:
	// a dash- or space-separated SSN in the SSA's own allocation rules, and a
	// card number carrying a major issuer prefix that also passes Luhn.
	{
		Name: "US Social Security Number",
		// Excludes the group ranges SSA never issues (area 000/666/900-999,
		// group 00, serial 0000), which is what separates a real SSN from a
		// phone number or a part code that happens to be split 3-2-4.
		PatternString:  SSNPattern,
		Classification: "CUI",
		Action:         SpillageActionWarn,
		MatchRaw:       true,
	},
	{
		Name:           "Payment Card Number",
		PatternString:  PaymentCardPattern,
		Classification: "CUI",
		Action:         SpillageActionWarn,
		MatchRaw:       true,
	},
}

// UNMARKED-IDENTIFIER PATTERNS (P0-89)
//
// Exported so the shape being called CUI is inspectable rather than buried in a
// literal: what counts as personal data is a policy question, and a policy that
// cannot be read is one nobody can argue with.
const (
	// SSNPattern matches a dash- or space-separated nine-digit group.
	//
	// The area/group/serial values the SSA never issues are excluded in
	// piiMatchIsReal rather than here: Go's regexp is RE2 and has no
	// lookahead, and expressing the rule as alternations would produce a
	// pattern nobody could check by reading. A rule you cannot read is a
	// rule you cannot audit.
	SSNPattern = `\b\d{3}[- ]\d{2}[- ]\d{4}\b`

	// PaymentCardPattern matches Visa, Mastercard, Amex and Discover prefixes.
	// Confirmed by Luhn in piiMatchIsReal before it is treated as a detection.
	PaymentCardPattern = `\b(?:4\d{12}(?:\d{3})?|5[1-5]\d{14}|3[47]\d{13}|6(?:011|5\d{2})\d{12})\b`
)

// luhnValid reports whether a digit string passes the Luhn checksum.
//
// It keeps the payment-card pattern honest: the issuer prefixes alone match
// plenty of ordinary long numbers, and calling one of those CUI would block the
// cloud for a user who typed a part number.
func luhnValid(digits string) bool {
	if len(digits) < 12 {
		return false
	}
	sum, double := 0, false
	for i := len(digits) - 1; i >= 0; i-- {
		c := digits[i]
		if c < '0' || c > '9' {
			return false
		}
		d := int(c - '0')
		if double {
			if d *= 2; d > 9 {
				d -= 9
			}
		}
		sum += d
		double = !double
	}
	return sum%10 == 0
}

// piiMatchIsReal applies the per-pattern confirmation a regex cannot do.
// Patterns with no extra rule are accepted as they are.
func piiMatchIsReal(patternName, match string) bool {
	switch patternName {
	case "US Social Security Number":
		return ssnAllocatable(match)
	case "Payment Card Number":
		return luhnValid(match)
	default:
		return true
	}
}

// ssnAllocatable reports whether a 3-2-4 digit group is a number the Social
// Security Administration can actually have issued.
//
// This is the false-positive gate. "555-01-2024" is a plausible product code
// and a plausible SSN; "000-00-0000" and "911-55-1234" are neither. Area 000,
// 666 and 900-999 are never allocated, and group 00 and serial 0000 are never
// used within a valid area -- so rejecting them costs no real detections and
// stops the pattern from making arbitrary 3-2-4 numbers CUI.
func ssnAllocatable(match string) bool {
	digits := make([]byte, 0, 9)
	for i := 0; i < len(match); i++ {
		if c := match[i]; c >= '0' && c <= '9' {
			digits = append(digits, c)
		}
	}
	if len(digits) != 9 {
		return false
	}
	area := string(digits[0:3])
	group := string(digits[3:5])
	serial := string(digits[5:9])

	if area == "000" || area == "666" || area[0] == '9' {
		return false
	}
	if group == "00" || serial == "0000" {
		return false
	}
	return true
}

// SPILLAGE MANAGER

// SpillageManager handles spillage detection and response per NIST 800-53 IR-9.
type SpillageManager struct {
	patterns        []SpillagePattern
	sanitizer       *DataSanitizer
	incidentManager *IncidentManager
	mu              sync.RWMutex
	enabled         bool
	defaultAction   string // Default action when spillage is detected
}

// ERROR HANDLING: Errors must not be silently ignored

// NewSpillageManager creates a new spillage manager with default patterns.
func NewSpillageManager() *SpillageManager {
	patterns := make([]SpillagePattern, 0, len(DefaultSpillagePatterns))

	// Compile default patterns
	for _, p := range DefaultSpillagePatterns {
		compiled, err := regexp.Compile(p.PatternString)
		if err != nil {
			// Log pattern compilation errors - do not silently skip
			fmt.Fprintf(os.Stderr, "SPILLAGE WARNING: invalid spillage pattern %q (%s): %v\n", p.PatternString, p.Name, err)
			continue
		}
		patterns = append(patterns, SpillagePattern{
			Name:           p.Name,
			Pattern:        compiled,
			PatternString:  p.PatternString,
			Classification: p.Classification,
			Action:         p.Action,
			MatchRaw:       p.MatchRaw,
		})
	}

	return &SpillageManager{
		patterns:      patterns,
		sanitizer:     NewDataSanitizer(),
		enabled:       true,
		defaultAction: SpillageActionWarn,
	}
}

// SetIncidentManager sets the incident manager for auto-reporting.
func (s *SpillageManager) SetIncidentManager(m *IncidentManager) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.incidentManager = m
}

// SetEnabled enables or disables spillage detection.
func (s *SpillageManager) SetEnabled(enabled bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.enabled = enabled
}

// SetDefaultAction sets the default action for spillage events.
func (s *SpillageManager) SetDefaultAction(action string) error {
	if action != SpillageActionWarn && action != SpillageActionBlock && action != SpillageActionSanitize {
		return fmt.Errorf("invalid action '%s', must be warn, block, or sanitize", action)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.defaultAction = action
	return nil
}

// AddPattern adds a custom spillage detection pattern.
func (s *SpillageManager) AddPattern(pattern SpillagePattern) error {
	compiled, err := regexp.Compile(pattern.PatternString)
	if err != nil {
		return fmt.Errorf("invalid pattern: %w", err)
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	pattern.Pattern = compiled
	s.patterns = append(s.patterns, pattern)
	return nil
}

// DETECTION

// Detect scans content for classification markers and returns any spillage events.
// Uses Unicode normalization and lookalike detection to prevent bypass attempts.
func (s *SpillageManager) Detect(content string) []SpillageEvent {
	s.mu.RLock()
	defer s.mu.RUnlock()

	if !s.enabled || content == "" {
		return nil
	}

	var events []SpillageEvent
	now := time.Now()

	// Normalize content to detect bypass attempts using Unicode substitution.
	// Two forms: separator-stripped (catches "S.E.C.R.E.T" style bypasses) and
	// space-preserved (allows \b word boundary patterns to work correctly).
	//
	// Masked first: this package's own redaction markers are not spillage.
	scannable := maskRedactionMarkers(content)
	normalizedContent := normalizeForDetection(scannable)
	uppercaseContent := normalizeForDetectionPreserveSpaces(scannable)

	// Track already-matched pattern names to avoid duplicate detections
	matchedPatterns := make(map[string]bool)

	// Pattern-based detection: dual-pass matching.
	// Pass 1: normalized (separator-stripped) content catches bypass attempts.
	// Pass 2: uppercase content with spaces preserved catches \b word-boundary patterns.
	//
	// Pass 3 (P0-89): the ORIGINAL content, for the identifier patterns. It is
	// a separate pass and not a third entry in the loop above because the two
	// sets are mutually exclusive: a marker pattern read against raw content
	// would miss every bypass the normalizers exist to defeat, and an
	// identifier pattern read against normalized content sees digits that have
	// been turned into letters. MatchRaw decides which pass a pattern belongs
	// to, so neither can silently end up in the wrong one.
	contentForms := []struct {
		text string
		raw  bool
	}{
		{normalizedContent, false},
		{uppercaseContent, false},
		{scannable, true},
	}
	for _, contentForm := range contentForms {
		for _, pattern := range s.patterns {
			if pattern.MatchRaw != contentForm.raw {
				continue
			}
			if matchedPatterns[pattern.Name] {
				continue // Already detected by a previous pass
			}

			matches := pattern.Pattern.FindAllStringIndex(contentForm.text, -1)
			if len(matches) > 0 {
				match := contentForm.text[matches[0][0]:matches[0][1]]
				// A pattern may carry a confirmation a regex cannot express --
				// Luhn for a card number, the SSA allocation rules for an SSN.
				// Without it the shapes are loose enough to make ordinary
				// numbers CUI, and a control that fires on everything is one
				// users learn to route around.
				if !piiMatchIsReal(pattern.Name, match) {
					continue
				}
				matchedPatterns[pattern.Name] = true
				event := SpillageEvent{
					Timestamp:      now,
					Location:       "memory",
					PatternName:    pattern.Name,
					MatchedText:    truncateMatch(match, 50),
					Classification: pattern.Classification,
					Action:         pattern.Action,
					Sanitized:      false,
					DetectionType:  "pattern",
				}
				events = append(events, event)
			}
		}
	}

	// Entropy-based detection for potential secrets/keys
	highEntropyStrings := detectHighEntropyStrings(content, 16)
	for _, str := range highEntropyStrings {
		entropy := calculateEntropy(str)
		event := SpillageEvent{
			Timestamp:      now,
			Location:       "memory",
			PatternName:    "High Entropy String",
			MatchedText:    truncateMatch(str, 50),
			Classification: "POTENTIAL SECRET",
			Action:         SpillageActionWarn,
			Sanitized:      false,
			DetectionType:  "entropy",
			Entropy:        entropy,
		}
		events = append(events, event)
	}

	// Log detection if events found
	if len(events) > 0 {
		AuditLogEvent("", "SPILLAGE_DETECTED", map[string]string{
			"location": "memory",
			"count":    fmt.Sprintf("%d", len(events)),
		})
	}

	return events
}

// DetectInFile scans a file for classification markers.
// Uses Unicode normalization and entropy detection to prevent bypasses.
func (s *SpillageManager) DetectInFile(path string) ([]SpillageEvent, error) {
	s.mu.RLock()
	enabled := s.enabled
	patterns := s.patterns
	s.mu.RUnlock()

	if !enabled {
		return nil, nil
	}

	file, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("failed to open file: %w", err)
	}
	defer file.Close()

	var events []SpillageEvent
	now := time.Now()
	lineNum := 0

	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		lineNum++
		line := scanner.Text()
		scannableLine := maskRedactionMarkers(line)

		// THE FILE SCANNER WAS BLIND TO EVERY WORD-BOUNDARY PATTERN.
		//
		// Found by 45A while building the IR-9 round trip for P0-221: a file
		// containing "classification: SECRET" scanned clean. Detect() (the
		// in-memory path, used by the chat guard) matches against THREE forms --
		// separator-stripped, uppercase-with-spaces-preserved, and raw -- and its
		// own comment says the second exists so `\b` word-boundary patterns can
		// work at all. DetectInFile only ever had the first and the third. So
		// "classification: SECRET" reached the matcher as "CLASSIFICATIONSECRET"
		// and `\bSECRET\b` could not fire.
		//
		// Four of the eight shipped patterns are `\b`-anchored: SECRET,
		// CONFIDENTIAL, CUI and the SCI markings (SI|TK|HCS|COMINT|GAMMA). None
		// of them could ever be detected in a FILE. `rigrun data scan --spillage`
		// reported "[OK] No classification markers detected" over a file marked
		// SECRET, which is the worst answer a spillage scanner can give.
		//
		// Same three forms as Detect, and the same per-pattern deduplication, so
		// a marker that matches in two forms is one finding rather than two.
		forms := [...]struct {
			text string
			raw  bool
		}{
			{normalizeForDetection(scannableLine), false},
			{normalizeForDetectionPreserveSpaces(scannableLine), false},
			{scannableLine, true},
		}

		// Pattern-based detection
		matchedPatterns := make(map[string]bool, len(patterns))
		for _, form := range forms {
			for _, pattern := range patterns {
				// P0-89: identifier patterns read the raw line. The normalizer
				// replaces digits with lookalike letters, so an SSN reaches a
				// normalized pattern as "I2E AS 6TB9".
				if pattern.MatchRaw != form.raw {
					continue
				}
				if matchedPatterns[pattern.Name] {
					continue // already reported for this line by an earlier form
				}
				matches := pattern.Pattern.FindAllString(form.text, -1)
				for _, match := range matches {
					if !piiMatchIsReal(pattern.Name, match) {
						continue
					}
					matchedPatterns[pattern.Name] = true
					event := SpillageEvent{
						Timestamp:      now,
						Location:       path,
						PatternName:    pattern.Name,
						MatchedText:    truncateMatch(match, 50),
						Classification: pattern.Classification,
						Action:         pattern.Action,
						Sanitized:      false,
						LineNumber:     lineNum,
						DetectionType:  "pattern",
					}
					events = append(events, event)
				}
			}
		}

		// Entropy-based detection on original line
		highEntropyStrings := detectHighEntropyStrings(line, 16)
		for _, str := range highEntropyStrings {
			entropy := calculateEntropy(str)
			event := SpillageEvent{
				Timestamp:      now,
				Location:       path,
				PatternName:    "High Entropy String",
				MatchedText:    truncateMatch(str, 50),
				Classification: "POTENTIAL SECRET",
				Action:         SpillageActionWarn,
				Sanitized:      false,
				LineNumber:     lineNum,
				DetectionType:  "entropy",
				Entropy:        entropy,
			}
			events = append(events, event)
		}
	}

	if err := scanner.Err(); err != nil {
		return events, fmt.Errorf("error reading file: %w", err)
	}

	// Log detection if events found
	if len(events) > 0 {
		AuditLogEvent("", "SPILLAGE_DETECTED", map[string]string{
			"location": path,
			"count":    fmt.Sprintf("%d", len(events)),
		})
	}

	return events, nil
}

// ScanDirectory recursively scans a directory for spillage.
func (s *SpillageManager) ScanDirectory(path string) (*SpillageReport, error) {
	s.mu.RLock()
	enabled := s.enabled
	s.mu.RUnlock()

	if !enabled {
		return nil, nil
	}

	report := &SpillageReport{
		ScanTime: time.Now(),
		Location: path,
		Events:   make([]SpillageEvent, 0),
	}

	err := filepath.Walk(path, func(filePath string, info os.FileInfo, err error) error {
		if err != nil {
			return nil // Skip files we can't access
		}

		// Skip directories and binary files
		if info.IsDir() {
			return nil
		}

		// Only scan text-like files
		if !isTextFile(filePath) {
			return nil
		}

		report.FilesScanned++

		events, err := s.DetectInFile(filePath)
		if err != nil {
			return nil // Continue scanning despite errors
		}

		report.Events = append(report.Events, events...)
		return nil
	})

	if err != nil {
		return report, err
	}

	report.EventsFound = len(report.Events)

	// Auto-create incident if spillage found
	if report.EventsFound > 0 {
		report.IncidentID = s.createSpillageIncident(report)
	}

	return report, nil
}

// RESPONSE

// Sanitize removes classified content from a string and records the action.
// Note: For memory content, no backup is created. Use SanitizeFile for file-based content with backup.
//
// FINISH.md P0-263. The audit record lives HERE, in the exported entry point,
// and not in sanitizeContent below, because sanitizing a string in memory is an
// action in its own right and its callers are real. What must not happen is
// SanitizeFile inheriting it -- see sanitizeContent.
func (s *SpillageManager) Sanitize(content string) string {
	result := s.sanitizeContent(content)

	// Log sanitization
	if result != content {
		AuditLogEvent("", "SPILLAGE_SANITIZED", map[string]string{
			"location": "memory",
		})
	}

	return result
}

// sanitizeContent is Sanitize without the audit record.
//
// FINISH.md P0-263. `SanitizeFile` calls this, and 47B found why it must: it
// used to call `Sanitize`, so ONE sanitized file wrote TWO SPILLAGE_SANITIZED
// records -- {location:"memory"} from the inner call and {location:<path>,
// backup, secure_erased} from the outer one. The audit log is HMAC-chained and
// is the artefact an assessor counts, so a duplicate is not cosmetic.
//
// THE HALF 47B's ROW DID NOT REACH IS WORSE THAN THE DUPLICATE. Three
// operations sit between those two emits and every one of them can fail: the
// backup, the DoD 5220.22-M secure erase, and the write-back. Each returns an
// error and leaves the file UNSANITIZED -- and the inner record had already
// been written, asserting a sanitization that did not happen. That is P0-84's
// defect ("an audit record asserting an action the code did not take is worse
// than no record at all") inside the compliance surface's own log. With the
// emit moved out, a file sanitize records exactly one thing, after the bytes
// are on disk, or it records nothing.
//
// The duplication was SPECIFIC to this event and not a property of the sink:
// AuditLogEvent is a single passthrough to one global logger, so no other
// event count anywhere was inflated.
func (s *SpillageManager) sanitizeContent(content string) string {
	s.mu.RLock()
	enabled := s.enabled
	patterns := s.patterns
	s.mu.RUnlock()

	if !enabled || content == "" {
		return content
	}

	result := content
	scannable := maskRedactionMarkers(content)
	normalizedContent := normalizeForDetection(scannable)
	// THE REDACTOR HAD THE SAME BLIND SPOT AS THE FILE SCANNER.
	//
	// The gate below used to test only the separator-stripped form, so a
	// `\b`-anchored pattern never matched and findAndRedactFuzzy was never
	// reached for it: Sanitize("this is SECRET") returned "this is SECRET"
	// unchanged. SECRET, CONFIDENTIAL, CUI and the SCI markings are all
	// `\b`-anchored, so the four commonest markings were detected in memory by
	// Detect (which reads three forms) and then not redacted by Sanitize (which
	// read one). Same two forms as Detect's non-raw passes.
	spacedContent := normalizeForDetectionPreserveSpaces(scannable)

	// Detect patterns on normalized content
	for _, pattern := range patterns {
		// P0-89: an identifier pattern already describes the literal text, so
		// it redacts itself. Routing it through findAndRedactFuzzy would hit
		// that function's default branch, which builds a pattern from the
		// CLASSIFICATION word -- it would hunt for the string "CUI" and leave
		// the social security number in place.
		if pattern.MatchRaw {
			result = applyOutsideRedactions(result, func(seg string) string {
				return pattern.Pattern.ReplaceAllStringFunc(seg, func(match string) string {
					if !piiMatchIsReal(pattern.Name, match) {
						return match
					}
					return "[REDACTED-" + pattern.Classification + "]"
				})
			})
			continue
		}
		if pattern.Pattern.MatchString(normalizedContent) || pattern.Pattern.MatchString(spacedContent) {
			// Use fuzzy matching to redact in original content, leaving any
			// marker already written by an earlier pass alone.
			name, class := pattern.Name, pattern.Classification
			result = applyOutsideRedactions(result, func(seg string) string {
				return findAndRedactFuzzy(seg, name, class)
			})
		}
	}

	// Redact high-entropy strings (potential secrets)
	highEntropyStrings := detectHighEntropyStrings(result, 16)
	for _, str := range highEntropyStrings {
		result = strings.ReplaceAll(result, str, "[REDACTED-POTENTIAL-SECRET]")
	}

	return result
}

// THE REDACTION MARKER WAS ITSELF DETECTED AS SPILLAGE.
//
// Found by 45A while making the IR-9 response verify its own work (P0-221).
// findAndRedactFuzzy writes "[REDACTED-SECRET]", and every normalizer turns the
// brackets and the hyphen into separators, so the marker reaches a detector as
// "REDACTED SECRET" and `\bSECRET\b` fires on it. Consequences, all real:
//
//   - a sanitized file scans dirty forever, so `rigrun data scan --spillage`
//     reports spillage on the file the product just cleaned;
//   - the IR-9 response could never confirm it had worked;
//   - Sanitize was not idempotent -- a second pass produced
//     "[REDACTED-[REDACTED-SECRET]]".
//
// The markers this package writes are therefore masked out before any matching
// decision, and redaction is applied only to the spans BETWEEN them.
//
// THE TRADE-OFF, STATED. Someone who writes "[REDACTED-SECRET]" by hand hides
// that marking from the scanner. The regex is bounded to the shape this package
// emits -- uppercase letters, digits, spaces, hyphens, underscores, at most 40
// characters -- so it cannot swallow a paragraph, and the identifier patterns
// (SSN, card number) still read the raw text outside the marker. Against that:
// without the mask, EVERY file the product sanitizes is permanently flagged,
// which is a false positive on the exact files an operator most needs to trust.
var redactionTokenRE = regexp.MustCompile(`\[REDACTED(?:-[A-Z0-9][A-Z0-9 _\-]{0,39})?\]`)

// maskRedactionMarkers replaces this package's own redaction markers with a
// neutral placeholder, so a detector does not read them as the thing they
// replaced.
func maskRedactionMarkers(s string) string {
	return redactionTokenRE.ReplaceAllString(s, "[REDACTED]")
}

// applyOutsideRedactions applies fn to every span of s that is not already a
// redaction marker, leaving the markers untouched. This is what makes Sanitize
// idempotent.
func applyOutsideRedactions(s string, fn func(string) string) string {
	spans := redactionTokenRE.FindAllStringIndex(s, -1)
	if len(spans) == 0 {
		return fn(s)
	}

	var b strings.Builder
	last := 0
	for _, span := range spans {
		b.WriteString(fn(s[last:span[0]]))
		b.WriteString(s[span[0]:span[1]])
		last = span[1]
	}
	b.WriteString(fn(s[last:]))
	return b.String()
}

// findAndRedactFuzzy finds text matching a pattern name and redacts it, handling variations.
func findAndRedactFuzzy(content, patternName, classification string) string {
	// Create a regex that matches common variations
	var pattern *regexp.Regexp

	switch patternName {
	case "TOP SECRET":
		// Match TOP SECRET with various separators and substitutions
		pattern = regexp.MustCompile(`(?i)T[O0][P7][\s_\-\.]*S[E3]CR[E3]T`)
	case "SECRET":
		pattern = regexp.MustCompile(`(?i)S[E3]CR[E3]T`)
	case "CONFIDENTIAL":
		pattern = regexp.MustCompile(`(?i)C[O0]NF[I1]D[E3]NT[I1][A4]L`)
	case "CUI Controlled":
		pattern = regexp.MustCompile(`(?i)CU[I1]|C[O0]NTR[O0]LL[E3]D[\s_\-\.]*UNCL[A4]SS[I1]F[I1][E3]D[\s_\-\.]*[I1]NF[O0]RM[A4]T[I1][O0]N`)
	case "NATO Markings":
		pattern = regexp.MustCompile(`(?i)N[A4]T[O0][\s_\-\.]*(S[E3]CR[E3]T|C[O0]NF[I1]D[E3]NT[I1][A4]L|R[E3]STR[I1]CT[E3]D)`)
	case "SCI Markings":
		pattern = regexp.MustCompile(`(?i)(S[I1]|TK|HCS|C[O0]M[I1]NT|G[A4]MM[A4])`)
	default:
		// Generic pattern - match the classification
		pattern = regexp.MustCompile(`(?i)` + regexp.QuoteMeta(classification))
	}

	if pattern != nil {
		return pattern.ReplaceAllString(content, "[REDACTED-"+classification+"]")
	}

	return content
}

// SanitizeFile sanitizes a file in place, creating a backup first.
// The backup is stored in a secure location before any modifications are made.
//
// It returns the path of the plaintext backup it RETAINED, or "" when it wrote
// none (the file was already clean). P0-231: the backup used to be a local
// variable that only appeared in error strings, so a successful response --
// the common case -- reported nothing about the copy it had just made of the
// classified content. The caller is responsible for telling the user.
func (s *SpillageManager) SanitizeFile(path string) (string, error) {
	// Read file
	data, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("failed to read file: %w", err)
	}

	// Sanitize content
	original := string(data)
	// P0-263: sanitizeContent, not Sanitize -- the audit record for a FILE
	// sanitize is written at the end of this function, after the bytes are on
	// disk, and only then.
	sanitized := s.sanitizeContent(original)

	// If no changes, nothing to do
	if sanitized == original {
		return "", nil
	}

	// Create backup before modifying original
	backupPath, err := s.createBackup(path, data)
	if err != nil {
		return "", fmt.Errorf("failed to create backup: %w", err)
	}

	// FINISH.md P0-221. THE ERASURE STEP, WHICH WAS MISSING.
	//
	// This used to be os.WriteFile straight over the original, which truncates
	// and rewrites: the classified bytes stay in whatever blocks the file
	// previously occupied and are recoverable off the device. IR-9 calls for the
	// spilled data to be erased, not merely replaced, and this tree already had
	// the primitive for it -- DataSanitizer.SecureDeleteFile, a DoD 5220.22-M
	// three-pass in-place overwrite followed by removal. SpillageManager.
	// SecureDelete is the wrapper over it, and it had no callers anywhere, so no
	// path in this product erased a spilled file. This is that path.
	//
	// Order matters: back up, overwrite-and-remove the original, then write the
	// sanitized content fresh. If the overwrite succeeds and the write does not,
	// the file is gone and the content is in the backup, so the error names the
	// backup rather than reporting a sanitize that did not happen.
	//
	// NO FALLBACK. A manager with no sanitizer cannot erase, and a sanitize that
	// silently degrades to a plain overwrite is the false claim this row exists
	// to remove -- it refuses and says why.
	if err := s.SecureDelete(path); err != nil {
		AuditLogEvent("", "SPILLAGE_SECURE_DELETE_FAILED", map[string]string{
			"location": path,
			"backup":   backupPath,
			"error":    err.Error(),
		})
		return backupPath, fmt.Errorf("refusing to sanitize %s: the spilled content could not be securely erased, "+
			"and overwriting it in place would leave the classified bytes recoverable on the device "+
			"(a copy is at %s): %w", path, backupPath, err)
	}

	// Write sanitized content
	if err := os.WriteFile(path, []byte(sanitized), 0600); err != nil {
		return backupPath, fmt.Errorf("the spilled file %s was securely erased but the sanitized content could not "+
			"be written back; the original content is at %s: %w", path, backupPath, err)
	}

	// Log the file sanitization with backup location
	AuditLogEvent("", "SPILLAGE_SANITIZED", map[string]string{
		"location":      path,
		"backup":        backupPath,
		"secure_erased": "true",
	})

	return backupPath, nil
}

// createBackup creates a secure backup of file content before sanitization.
// Returns the path to the backup file.
func (s *SpillageManager) createBackup(originalPath string, content []byte) (string, error) {
	// Create backup directory if it doesn't exist
	backupDir := filepath.Join(filepath.Dir(originalPath), SpillageBackupDir)
	if err := os.MkdirAll(backupDir, 0700); err != nil {
		return "", fmt.Errorf("failed to create backup directory: %w", err)
	}

	// Generate backup filename with timestamp
	timestamp := time.Now().Format("20060102-150405")
	baseFilename := filepath.Base(originalPath)
	backupFilename := fmt.Sprintf("%s.%s.backup", baseFilename, timestamp)
	backupPath := filepath.Join(backupDir, backupFilename)

	// Write backup with restricted permissions
	if err := os.WriteFile(backupPath, content, 0600); err != nil {
		return "", fmt.Errorf("failed to write backup file: %w", err)
	}

	// Log backup creation
	AuditLogEvent("", "SPILLAGE_BACKUP_CREATED", map[string]string{
		"original": originalPath,
		"backup":   backupPath,
	})

	return backupPath, nil
}

// SecureDelete securely deletes a file (overwrite + delete).
func (s *SpillageManager) SecureDelete(path string) error {
	if s.sanitizer == nil {
		return fmt.Errorf("sanitizer not initialized")
	}
	return s.sanitizer.SecureDeleteFile(path)
}

// PurgeRetainedBackups securely erases the plaintext copies that a spillage
// response left in .spillage-backup/ directories under root.
//
// P0-231. The response's backup is the one file guaranteed to hold the spilled
// classified content, and before this existed nothing in the product could
// remove it -- so "keep the forensic copy" was not a decision, it was the only
// reachable behaviour. This makes the other half of the policy reachable, so
// the choice is the owner's rather than the code's.
//
// Files are erased with the same DoD 5220.22-M three-pass overwrite used on the
// original, NOT os.Remove -- removing a plaintext classified copy by unlinking
// it leaves the bytes on the device, which is the defect SanitizeFile exists to
// avoid. It returns the number of files erased and joins every failure; a
// partial purge is reported as a failure, because a caller that reads "purged"
// over a surviving copy is back to the false claim this row is about.
func (s *SpillageManager) PurgeRetainedBackups(root string) (int, error) {
	if s.sanitizer == nil {
		return 0, fmt.Errorf("cannot purge spillage backups: sanitizer not initialized, so the " +
			"plaintext copies cannot be securely erased and unlinking them would leave the " +
			"classified bytes recoverable on the device")
	}

	info, err := os.Stat(root)
	if err != nil {
		return 0, fmt.Errorf("cannot purge spillage backups under %s: %w", root, err)
	}
	if !info.IsDir() {
		root = filepath.Dir(root)
	}

	var erased int
	var failures []error
	var backupDirs []string

	walkErr := filepath.Walk(root, func(path string, fi os.FileInfo, err error) error {
		if err != nil {
			failures = append(failures, err)
			return nil //nolint:nilerr // collected, not swallowed: reported below
		}
		if fi.IsDir() {
			if filepath.Base(path) == SpillageBackupDir {
				backupDirs = append(backupDirs, path)
			}
			return nil
		}
		if filepath.Base(filepath.Dir(path)) != SpillageBackupDir {
			return nil
		}
		if delErr := s.sanitizer.SecureDeleteFile(path); delErr != nil {
			failures = append(failures, fmt.Errorf("%s: %w", path, delErr))
			return nil
		}
		erased++
		AuditLogEvent("", "SPILLAGE_BACKUP_PURGED", map[string]string{
			"backup": path,
			"method": "DoD 5220.22-M three-pass overwrite",
		})
		return nil
	})
	if walkErr != nil {
		failures = append(failures, walkErr)
	}

	// Remove the now-empty directories. os.Remove is correct here: a directory
	// entry holds no content.
	for _, d := range backupDirs {
		if rmErr := os.Remove(d); rmErr != nil && !os.IsNotExist(rmErr) {
			failures = append(failures, fmt.Errorf("%s: %w", d, rmErr))
		}
	}

	if len(failures) > 0 {
		return erased, fmt.Errorf("purged %d spillage backup(s) under %s but %d could not be erased "+
			"and still hold classified plaintext: %w", erased, root, len(failures), errors.Join(failures...))
	}
	return erased, nil
}

// SpillageResponse executes the complete IR-9 spillage response procedure.
// This is the main entry point for responding to a detected spillage event.
func (s *SpillageManager) SpillageResponse(report *SpillageReport) error {
	if report == nil || len(report.Events) == 0 {
		return nil
	}

	// Step 1: Log spillage event with full details
	AuditLogEvent("", "SPILLAGE_RESPONSE_INITIATED", map[string]string{
		"location":    report.Location,
		"event_count": fmt.Sprintf("%d", report.EventsFound),
	})
	report.ActionsTaken = append(report.ActionsTaken, "Spillage response initiated")

	// Step 2: Auto-create incident report if not already done
	if report.IncidentID == "" {
		report.IncidentID = s.createSpillageIncident(report)
	}
	report.ActionsTaken = append(report.ActionsTaken, "Incident created: "+report.IncidentID)

	// Step 3: Sanitize affected data based on action type.
	//
	// FINISH.md P0-221. A FAILED ERASURE USED TO BE INVISIBLE HERE: the error
	// went to the audit log, the loop continued, ActionsTaken gained nothing,
	// and SpillageResponse returned nil -- so the CLI printed "spillage response
	// completed successfully" for a file whose classified content was still on
	// disk. The failures are now collected and returned.
	//
	// Each location is sanitized once even when several markers matched in it;
	// the second pass would find nothing and the erase would run again for no
	// reason.
	var sanitizeErrs []error
	done := make(map[string]bool)
	for _, event := range report.Events {
		if event.Location == "memory" || event.Action != SpillageActionSanitize {
			continue
		}
		if done[event.Location] {
			continue
		}
		done[event.Location] = true

		backupPath, err := s.SanitizeFile(event.Location)
		if backupPath != "" {
			// P0-231: record the plaintext copy WHETHER OR NOT the sanitize
			// succeeded. A failed erase leaves two copies, not one, and that is
			// exactly the case a responder must be told about.
			report.BackupsRetained = append(report.BackupsRetained, backupPath)
			AuditLogEvent("", "SPILLAGE_BACKUP_RETAINED", map[string]string{
				"original": event.Location,
				"backup":   backupPath,
				"note":     "plaintext copy of spilled content; nothing reaps it automatically",
			})
		}
		if err != nil {
			AuditLogEvent("", "SPILLAGE_SANITIZE_ERROR", map[string]string{
				"location": event.Location,
				"error":    err.Error(),
			})
			report.ActionsTaken = append(report.ActionsTaken, "FAILED to sanitize: "+event.Location+": "+err.Error())
			sanitizeErrs = append(sanitizeErrs, fmt.Errorf("%s: %w", event.Location, err))
			continue
		}

		// VERIFY, DO NOT ASSERT. SanitizeFile returns nil when the redactor
		// changed nothing, which is indistinguishable from "the file was already
		// clean" -- and the redactor could not touch four of the eight shipped
		// markings until this session. A response that reports "Sanitized" for a
		// file that still carries the marker is the false claim this row exists
		// to remove, so the file is re-scanned and the answer comes from the
		// scan rather than from the absence of an error.
		residual, scanErr := s.DetectInFile(event.Location)
		if scanErr != nil {
			report.ActionsTaken = append(report.ActionsTaken,
				"UNVERIFIED: "+event.Location+": could not re-scan after sanitizing: "+scanErr.Error())
			sanitizeErrs = append(sanitizeErrs,
				fmt.Errorf("%s: sanitized but could not be re-scanned to confirm: %w", event.Location, scanErr))
			continue
		}
		if len(residual) > 0 {
			report.ActionsTaken = append(report.ActionsTaken,
				fmt.Sprintf("FAILED to sanitize: %s: %d marker(s) still present after sanitizing",
					event.Location, len(residual)))
			sanitizeErrs = append(sanitizeErrs,
				fmt.Errorf("%s: %d marker(s) still present after sanitizing", event.Location, len(residual)))
			continue
		}

		report.ActionsTaken = append(report.ActionsTaken, "Sanitized: "+event.Location)
	}

	// Step 4: Clear relevant caches and session data
	if s.sanitizer != nil {
		if err := s.sanitizer.SanitizeCache(); err != nil {
			AuditLogEvent("", "SPILLAGE_CACHE_CLEAR_ERROR", map[string]string{
				"error": err.Error(),
			})
		} else {
			report.ActionsTaken = append(report.ActionsTaken, "Cache cleared")
		}
	}

	// Step 4b: STATE THE RESIDUE (P0-231).
	//
	// The response moved the classified bytes rather than removing them: each
	// original was securely erased in place, and a plaintext copy of it was
	// written to .spillage-backup/ beside it first. Nothing reaps that copy.
	// Whether to keep it is the owner's policy call; saying nothing about it is
	// not a policy, it is a false "[OK]". This line goes into ActionsTaken so
	// every surface that renders the response -- CLI, JSON, audit -- carries it.
	if len(report.BackupsRetained) > 0 {
		report.ActionsTaken = append(report.ActionsTaken, fmt.Sprintf(
			"RESIDUE: %d plaintext copy(ies) of the spilled content were RETAINED in %s/ at 0600 "+
				"and are still classified at the original level; nothing removes them automatically "+
				"(purge with: rigrun data sanitize --purge-spillage-backups --confirm)",
			len(report.BackupsRetained), SpillageBackupDir))
	}

	// Step 5: Generate spillage report for security team
	// (the report itself is returned - caller can export it)
	if len(sanitizeErrs) > 0 {
		report.ActionsTaken = append(report.ActionsTaken,
			fmt.Sprintf("Spillage response INCOMPLETE: %d location(s) still hold spilled content", len(sanitizeErrs)))
		return fmt.Errorf("spillage response could not erase %d location(s): %w",
			len(sanitizeErrs), errors.Join(sanitizeErrs...))
	}

	report.ActionsTaken = append(report.ActionsTaken, "Spillage response completed")

	return nil
}

// HELPER FUNCTIONS

// normalizeForDetection normalizes text to ASCII and replaces lookalike characters
// to prevent bypass attempts using Unicode substitution or character replacement.
func normalizeForDetection(s string) string {
	// First normalize Unicode to decomposed form (NFKD) and strip accents
	t := transform.Chain(norm.NFKD)
	normalized, _, err := transform.String(t, s)
	if err != nil {
		normalized = s // Fallback to original on error
	}

	// Remove combining marks (accents, diacritics) and zero-width/invisible characters
	var result strings.Builder
	for _, r := range normalized {
		// Skip combining marks (Unicode category Mn: 0x0300-0x036F)
		if r >= 0x300 && r <= 0x36f {
			continue
		}
		// Skip zero-width and invisible Unicode characters used in bypass attacks
		switch r {
		case 0x200B, // Zero-width space
			0x200C, // Zero-width non-joiner
			0x200D, // Zero-width joiner
			0x200E, // Left-to-right mark
			0x200F, // Right-to-left mark
			0x00AD, // Soft hyphen
			0xFEFF, // BOM / zero-width no-break space
			0x2060, // Word joiner
			0x2061, // Function application
			0x2062, // Invisible times
			0x2063, // Invisible separator
			0x2064, // Invisible plus
			0x180E, // Mongolian vowel separator
			0x206A, // Inhibit symmetric swapping
			0x206B, // Activate symmetric swapping
			0x206C, // Inhibit Arabic form shaping
			0x206D, // Activate Arabic form shaping
			0x206E, // National digit shapes
			0x206F, // Nominal digit shapes
			0xFFF9, // Interlinear annotation anchor
			0xFFFA, // Interlinear annotation separator
			0xFFFB: // Interlinear annotation terminator
			continue
		}
		// Skip tag characters (U+E0001-U+E007F)
		if r >= 0xE0001 && r <= 0xE007F {
			continue
		}
		result.WriteRune(r)
	}
	normalized = result.String()

	// Convert to uppercase for case-insensitive matching
	normalized = strings.ToUpper(normalized)

	// Replace common lookalike characters
	// Numbers that look like letters
	replacer := strings.NewReplacer(
		// Numbers to letters
		"0", "O",
		"1", "I",
		"3", "E",
		"4", "A",
		"5", "S",
		"7", "T",
		"8", "B",
		// Special characters to letters
		"@", "A",
		"$", "S",
		"!", "I",
		"#", "H",
		// Cyrillic lookalikes (commonly used for bypasses)
		"А", "A", // Cyrillic A
		"В", "B", // Cyrillic Ve
		"С", "C", // Cyrillic Es
		"Е", "E", // Cyrillic Ye
		"К", "K", // Cyrillic Ka
		"М", "M", // Cyrillic Em
		"Н", "H", // Cyrillic En
		"О", "O", // Cyrillic O
		"Р", "P", // Cyrillic Er
		"Т", "T", // Cyrillic Te
		"Х", "X", // Cyrillic Ha
		"Ү", "Y", // Cyrillic U
		// Greek lookalikes
		"Α", "A", // Greek Alpha
		"Β", "B", // Greek Beta
		"Ε", "E", // Greek Epsilon
		"Ι", "I", // Greek Iota
		"Κ", "K", // Greek Kappa
		"Μ", "M", // Greek Mu
		"Ν", "N", // Greek Nu
		"Ο", "O", // Greek Omicron
		"Ρ", "P", // Greek Rho
		"Σ", "S", // Greek Sigma
		"Τ", "T", // Greek Tau
		"Υ", "Y", // Greek Upsilon
		"Χ", "X", // Greek Chi
		// Remove common separators and punctuation used for bypasses
		"_", "",
		"-", "",
		".", "",
		" ", "",
		"|", "",
		"(", "",
		")", "",
		"[", "",
		"]", "",
		"{", "",
		"}", "",
		"<", "",
		">", "",
		"?", "",
		"~", "",
		"+", "",
		"=", "",
		":", "",
		";", "",
		",", "",
		"/", "",
		"\\", "",
		"'", "",
		"\"", "",
	)

	return replacer.Replace(normalized)
}

// normalizeForDetectionPreserveSpaces normalizes content for pattern matching
// while preserving word boundaries (spaces). This allows \b word boundary
// assertions to work correctly for patterns like \bSECRET\b.
// Used as the second pass in dual-pass spillage detection.
func normalizeForDetectionPreserveSpaces(s string) string {
	// NFKD normalize
	t := transform.Chain(norm.NFKD)
	normalized, _, err := transform.String(t, s)
	if err != nil {
		normalized = s
	}

	// Remove combining marks and zero-width characters (same as main normalizer)
	var result strings.Builder
	for _, r := range normalized {
		if r >= 0x300 && r <= 0x36f {
			continue
		}
		switch r {
		case 0x200B, 0x200C, 0x200D, 0x200E, 0x200F, 0x00AD, 0xFEFF,
			0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0x180E,
			0x206A, 0x206B, 0x206C, 0x206D, 0x206E, 0x206F,
			0xFFF9, 0xFFFA, 0xFFFB:
			continue
		}
		if r >= 0xE0001 && r <= 0xE007F {
			continue
		}
		result.WriteRune(r)
	}
	normalized = result.String()

	// Convert to uppercase
	normalized = strings.ToUpper(normalized)

	// Replace common lookalike characters (same as normalizeForDetection)
	// but convert separators to SPACES instead of stripping them — this preserves
	// word boundaries so \b patterns work (Go \b treats _ as word char, so _ must become space)
	replacer := strings.NewReplacer(
		"0", "O", "1", "I", "3", "E", "4", "A", "5", "S", "7", "T", "8", "B",
		"@", "A", "$", "S", "!", "I", "#", "H",
		// Separators → spaces (enables \b word boundary matching)
		"_", " ", "-", " ", ".", " ",
		"|", " ", "(", " ", ")", " ", "[", " ", "]", " ", "{", " ", "}", " ",
		"<", " ", ">", " ", "?", " ", "~", " ", "+", " ", "=", " ",
		":", " ", ";", " ", ",", " ", "/", " ", "\\", " ", "'", " ", "\"", " ",
		// Cyrillic lookalikes
		"А", "A", "В", "B", "С", "C", "Е", "E", "К", "K", "М", "M",
		"Н", "H", "О", "O", "Р", "P", "Т", "T", "Х", "X", "Ү", "Y",
		// Greek lookalikes
		"Α", "A", "Β", "B", "Ε", "E", "Ι", "I", "Κ", "K", "Μ", "M",
		"Ν", "N", "Ο", "O", "Ρ", "P", "Σ", "S", "Τ", "T", "Υ", "Y", "Χ", "X",
	)

	return replacer.Replace(normalized)
}

// calculateEntropy calculates the Shannon entropy of a string.
// High entropy (> 4.5) typically indicates random data like keys, tokens, or encrypted content.
func calculateEntropy(s string) float64 {
	if len(s) == 0 {
		return 0.0
	}

	freq := make(map[rune]int)
	for _, r := range s {
		freq[r]++
	}

	var entropy float64
	length := float64(len(s))
	for _, count := range freq {
		p := float64(count) / length
		entropy -= p * math.Log2(p)
	}

	return entropy
}

// detectHighEntropyStrings finds potential secrets/keys based on entropy analysis.
// Returns substrings with entropy above threshold.
func detectHighEntropyStrings(content string, minLength int) []string {
	if minLength < 16 {
		minLength = 16 // Minimum length for meaningful entropy analysis
	}

	var highEntropyStrings []string
	seen := make(map[string]bool) // Avoid duplicates

	// Split on whitespace and common separators
	words := strings.FieldsFunc(content, func(r rune) bool {
		return r == ' ' || r == '\t' || r == '\n' || r == '\r' || r == ',' || r == ';'
	})

	for _, word := range words {
		// Remove common punctuation from ends
		word = strings.Trim(word, "\"'`()[]{},.!?;:")

		// Skip short strings
		if len(word) < minLength {
			continue
		}

		// Skip if already seen
		if seen[word] {
			continue
		}

		entropy := calculateEntropy(word)
		if entropy > EntropyThreshold {
			highEntropyStrings = append(highEntropyStrings, word)
			seen[word] = true
		}
	}

	return highEntropyStrings
}

// createSpillageIncident creates an incident report for detected spillage.
func (s *SpillageManager) createSpillageIncident(report *SpillageReport) string {
	s.mu.RLock()
	incidentManager := s.incidentManager
	s.mu.RUnlock()

	if incidentManager == nil {
		incidentManager = GlobalIncidentManager()
	}

	if incidentManager == nil {
		return ""
	}

	// Determine severity based on highest classification found
	severity := SeverityMedium
	for _, event := range report.Events {
		switch event.Classification {
		case "TOP SECRET", "SCI":
			severity = SeverityCritical
		case "SECRET", "NATO":
			if severity != SeverityCritical {
				severity = SeverityHigh
			}
		case "CONFIDENTIAL", "CUI":
			if severity == SeverityMedium {
				severity = SeverityMedium
			}
		}
	}

	// Build description
	description := fmt.Sprintf(
		"Information spillage detected during scan of %s. Found %d classification markers. Classifications detected: %s",
		report.Location,
		report.EventsFound,
		summarizeClassifications(report.Events),
	)

	incident, err := incidentManager.Report(severity, CategorySpillage, description)
	if err != nil {
		return ""
	}

	return incident.ID
}

// truncateMatch truncates a match string for logging.
func truncateMatch(s string, maxLen int) string {
	if len(s) <= maxLen {
		return s
	}
	return s[:maxLen-3] + "..."
}

// isTextFile checks if a file is likely a text file based on extension.
func isTextFile(path string) bool {
	ext := strings.ToLower(filepath.Ext(path))
	textExtensions := map[string]bool{
		".txt": true, ".md": true, ".log": true, ".json": true,
		".yaml": true, ".yml": true, ".xml": true, ".html": true,
		".css": true, ".js": true, ".ts": true, ".go": true,
		".py": true, ".rs": true, ".c": true, ".h": true,
		".cpp": true, ".hpp": true, ".java": true, ".sh": true,
		".bat": true, ".ps1": true, ".toml": true, ".ini": true,
		".cfg": true, ".conf": true, ".env": true, ".sql": true,
	}
	return textExtensions[ext]
}

// summarizeClassifications returns a comma-separated list of unique classifications.
func summarizeClassifications(events []SpillageEvent) string {
	seen := make(map[string]bool)
	var classifications []string

	for _, e := range events {
		if !seen[e.Classification] {
			seen[e.Classification] = true
			classifications = append(classifications, e.Classification)
		}
	}

	return strings.Join(classifications, ", ")
}

// GLOBAL INSTANCE

var (
	globalSpillageManager     *SpillageManager
	globalSpillageManagerOnce sync.Once
)

// GlobalSpillageManager returns the global spillage manager instance.
func GlobalSpillageManager() *SpillageManager {
	globalSpillageManagerOnce.Do(func() {
		globalSpillageManager = NewSpillageManager()
	})
	return globalSpillageManager
}
