// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

import (
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"
)

// VALIDATION CONSTANTS

const (
	// MaxTitleLength is the maximum length for a conversation title.
	MaxTitleLength = 200

	// MaxContentLength is the maximum length for message text content (100KB).
	MaxContentLength = 100 * 1024

	// MaxTags is the maximum number of tags on a conversation.
	MaxTags = 20

	// MaxTagLength is the maximum length for a single tag.
	MaxTagLength = 50
)

// VALIDATION ERRORS

// ValidationError represents an input validation failure.
type ValidationError struct {
	Field   string `json:"field"`
	Message string `json:"message"`
}

func (e *ValidationError) Error() string {
	return fmt.Sprintf("validation error: %s: %s", e.Field, e.Message)
}

// VALIDATORS

// ValidateTitle checks that a title is between 1 and MaxTitleLength characters.
func ValidateTitle(title string) error {
	n := utf8.RuneCountInString(title)
	if n == 0 {
		return &ValidationError{Field: "title", Message: "title is required"}
	}
	if n > MaxTitleLength {
		return &ValidationError{Field: "title", Message: fmt.Sprintf("title must be at most %d characters", MaxTitleLength)}
	}
	return nil
}

// ValidateModel checks that a model name is non-empty.
func ValidateModel(model string) error {
	if model == "" {
		return &ValidationError{Field: "model", Message: "model is required"}
	}
	return nil
}

// ValidateClassification checks that the classification is a valid enum value.
func ValidateClassification(classification string) error {
	if !ValidClassifications[classification] {
		return &ValidationError{Field: "classification", Message: "classification must be one of: " + validClassificationList()}
	}
	return nil
}

// ValidateRole checks that a message role is valid.
func ValidateRole(role MessageRole) error {
	if !ValidRoles[role] {
		return &ValidationError{Field: "role", Message: fmt.Sprintf("role must be one of: user, assistant, system, tool")}
	}
	return nil
}

// ValidateContentText checks that message text content does not exceed MaxContentLength.
func ValidateContentText(text string) error {
	if len(text) > MaxContentLength {
		return &ValidationError{Field: "content.text", Message: fmt.Sprintf("content text must be at most %d bytes", MaxContentLength)}
	}
	return nil
}

// ValidateTags checks that the tags list has at most MaxTags entries, each at most MaxTagLength.
func ValidateTags(tags []string) error {
	if len(tags) > MaxTags {
		return &ValidationError{Field: "tags", Message: fmt.Sprintf("at most %d tags allowed", MaxTags)}
	}
	for i, tag := range tags {
		n := utf8.RuneCountInString(tag)
		if n == 0 {
			return &ValidationError{Field: "tags", Message: fmt.Sprintf("tag at index %d is empty", i)}
		}
		if n > MaxTagLength {
			return &ValidationError{Field: "tags", Message: fmt.Sprintf("tag at index %d exceeds %d characters", i, MaxTagLength)}
		}
	}
	return nil
}

// ValidateCreateConversation validates a CreateConversationRequest.
func ValidateCreateConversation(req CreateConversationRequest) error {
	if err := ValidateTitle(req.Title); err != nil {
		return err
	}
	if err := ValidateModel(req.Model); err != nil {
		return err
	}
	// P3-192: this used to re-implement CreateConversation's create-time
	// default -- `if classification == "" { classification = "unclassified" }`
	// -- so the product had TWO copies of the same security default and a fix
	// to either one would have left the other in place. Both now go through
	// ResolveCreateClassification, which is the single source; this function
	// only needs the error, not the resolved value.
	if _, _, err := ResolveCreateClassification(req.Classification); err != nil {
		return err
	}
	return nil
}

// ValidateAddMessage validates an AddMessageRequest.
func ValidateAddMessage(req AddMessageRequest) error {
	if err := ValidateRole(req.Role); err != nil {
		return err
	}
	if req.Content.Type == "text" {
		if err := ValidateContentText(req.Content.Text); err != nil {
			return err
		}
	}
	if err := ValidateMessageTier(req.Tier); err != nil {
		return err
	}
	if err := ValidateMessageModel(req.Model); err != nil {
		return err
	}
	return nil
}

// PROVENANCE VALIDATION (P0-104)

// MaxModelNameLength bounds the model name stored with a message. Model names
// are identifiers, not prose; anything longer is a caller putting something
// else in the field.
const MaxModelNameLength = 200

// ValidMessageTiers is the set of routing tiers that may be recorded against a
// message. It is the string form of router.Tier.
//
// Declared here rather than imported because internal/chat sits below
// internal/router and must not depend on it. That makes this the FOURTH
// hand-maintained copy of a tier list in the product (router.Tier.String,
// routingapi.validTierNames, the desktop's tier union, this) -- so the drift is
// pinned instead of trusted: TestMessageTiersMatchRouterTiers in
// internal/server, which can see both packages, fails if router grows a tier
// this map does not have.
//
// Exact match, no normalisation, no default-accept arm: a tier value the server
// does not emit must not end up written into someone's conversation history and
// rendered back to them as fact.
var ValidMessageTiers = map[string]bool{
	"Cache":  true,
	"Local":  true,
	"Auto":   true,
	"Cloud":  true,
	"Haiku":  true,
	"Sonnet": true,
	"Opus":   true,
	"GPT-4o": true,
}

// ValidateMessageTier accepts an absent tier and rejects an unrecognised one.
//
// Absent is legitimate: a turn that failed before it was routed has no tier and
// says so by omitting the field. Empty-string is NOT the same thing and is
// rejected -- it is the shape a caller sends when it means "I don't know", and
// storing it would put a message on screen with a blank tier badge that reads
// as measured rather than missing.
func ValidateMessageTier(tier *string) error {
	if tier == nil {
		return nil
	}
	if !ValidMessageTiers[*tier] {
		return &ValidationError{Field: "tier", Message: "tier must be one of: " + validMessageTierList()}
	}
	return nil
}

// ValidateMessageModel bounds the model name. A nil model is "not reported"; an
// empty one is a caller claiming a model named "" and is rejected.
func ValidateMessageModel(model *string) error {
	if model == nil {
		return nil
	}
	if strings.TrimSpace(*model) == "" {
		return &ValidationError{Field: "model", Message: "model must not be empty when present; omit the field instead"}
	}
	if utf8.RuneCountInString(*model) > MaxModelNameLength {
		return &ValidationError{Field: "model", Message: fmt.Sprintf("model must be at most %d characters", MaxModelNameLength)}
	}
	return nil
}

// validMessageTierList renders ValidMessageTiers for an error message, in the
// order router.Tier declares them.
func validMessageTierList() string {
	ordered := []string{"Cache", "Local", "Auto", "Cloud", "Haiku", "Sonnet", "Opus", "GPT-4o"}
	names := make([]string, 0, len(ValidMessageTiers))
	for _, tier := range ordered {
		if ValidMessageTiers[tier] {
			names = append(names, tier)
		}
	}
	for tier := range ValidMessageTiers {
		if !slices.Contains(names, tier) {
			names = append(names, tier)
		}
	}
	return strings.Join(names, ", ")
}

// validClassificationList renders ValidClassifications for an error message, in
// ascending sensitivity order.
//
// FINISH.md P0-99. The message used to be a hand-typed literal, so adding
// "fouo" to the enum would have left the server rejecting a value while listing
// a set that did not include it -- a caller told to send one of five things
// after sending the sixth thing the server actually accepts. Derived from the
// map so the two cannot disagree.
func validClassificationList() string {
	ordered := []string{"unclassified", "fouo", "cui", "confidential", "secret", "top_secret"}
	names := make([]string, 0, len(ValidClassifications))
	for _, c := range ordered {
		if ValidClassifications[c] {
			names = append(names, c)
		}
	}
	// Anything added to the map but missing from the order above still gets
	// listed, unordered, rather than silently omitted.
	for c := range ValidClassifications {
		if !slices.Contains(names, c) {
			names = append(names, c)
		}
	}
	return strings.Join(names, ", ")
}
