// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/auditid"
	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/storage"
)

// REQUEST / RESPONSE TYPES

// CreateShareRequest represents the request to create a share link.
// Accepts both backend field names (expires_in, permissions) and frontend
// field names (expiry, permission) for maximum compatibility.
type CreateShareRequest struct {
	Password    string `json:"password,omitempty"`
	ExpiresIn   string `json:"expires_in,omitempty"`  // e.g. "24h", "7d", "30d"
	Expiry      string `json:"expiry,omitempty"`      // frontend sends this instead of expires_in
	Permissions string `json:"permissions,omitempty"` // "view_only" (default)
	Permission  string `json:"permission,omitempty"`  // frontend sends singular form
}

// ShareLinkResponse represents a share link in API responses.
// Field names match what the frontend ShareLink type expects.
type ShareLinkResponse struct {
	ID             string     `json:"id"`
	ConversationID string     `json:"conversation_id"`
	URL            string     `json:"url"`
	HasPassword    bool       `json:"has_password"`
	ExpiresAt      *time.Time `json:"expires_at,omitempty"`
	Permission     string     `json:"permission"`
	CreatedAt      time.Time  `json:"created_at"`
	ViewCount      int        `json:"view_count"`

	// LocalOnly reports that URL points at a loopback address, so it can only
	// be opened on this computer.
	//
	// P3-123: the dialog auto-copies this URL to the clipboard and says nothing
	// about where it reaches. On a desktop install it is
	// http://127.0.0.1:8899/share/<id>, which is not a link that can be sent to
	// anybody -- pasted into a message it resolves, on the recipient's machine,
	// to the recipient's machine. The server is the only party that knows which
	// host the link was built from, so it says so here rather than leaving the
	// dialog to guess from a string.
	LocalOnly bool `json:"local_only"`
}

// ShareStatusResponse represents the share status for a conversation.
// Matches the frontend ShareStatus interface: { is_shared, share_links }.
type ShareStatusResponse struct {
	IsShared   bool                `json:"is_shared"`
	ShareLinks []ShareLinkResponse `json:"share_links"`

	// LocalOnly is the same answer as ShareLinkResponse.LocalOnly, carried here
	// so the dialog can say where a link will reach BEFORE one exists. Without
	// it the honest sentence could only appear after the URL had already been
	// generated and auto-copied to the clipboard, which is after the moment the
	// user needed it.
	LocalOnly bool `json:"local_only"`
}

// PublicShareResponse represents a shared conversation for public access.
//
// P0-108: this used to be the raw store rows -- *chat.Conversation and every
// *chat.Message in the tree. See chat.SharedView for what that handed a
// recipient and why the payload is an allow-list now. The separate Messages
// list is gone with it: there is only one thread a recipient can be looking at,
// so there is no second, differently-shaped list to keep in step with it.
type PublicShareResponse struct {
	Conversation chat.SharedConversation `json:"conversation"`
	SharedAt     time.Time               `json:"shared_at"`
	Permissions  string                  `json:"permissions"`
}

// HELPERS

// getShareStore safely returns the share store or writes an error.
func (s *Server) getShareStore(w http.ResponseWriter, r *http.Request) *storage.ShareStore {
	s.mu.RLock()
	store := s.shareStore
	s.mu.RUnlock()

	if store == nil {
		s.writeProblem(w, &ProblemDetails{
			Type:     "about:blank",
			Title:    "Service Unavailable",
			Status:   http.StatusServiceUnavailable,
			Detail:   "Share storage not configured",
			Instance: r.URL.Path,
		})
		return nil
	}
	return store
}

func shareToResponse(share *storage.Share, baseURL string) ShareLinkResponse {
	// Map backend "view_only" to frontend "view" permission string
	permission := share.Permissions
	if permission == "view_only" {
		permission = "view"
	}

	return ShareLinkResponse{
		ID:             share.ID,
		ConversationID: share.ConversationID,
		URL:            baseURL + "/share/" + share.ID,
		HasPassword:    share.PasswordHash != "",
		ExpiresAt:      share.ExpiresAt,
		Permission:     permission,
		CreatedAt:      share.CreatedAt,
		ViewCount:      share.AccessCount,
		LocalOnly:      isLoopbackURL(baseURL),
	}
}

// isLoopbackURL reports whether a base URL points back at the machine serving
// it.
//
// The hostname is matched as well as the address because "localhost" is not
// parseable as an IP and is by far the most common way to reach a loopback
// server. An unparseable or unrecognised host is reported as NOT local-only:
// the claim being made downstream is "this link cannot leave your computer",
// and guessing that wrongly is the direction that gets something shared by
// accident.
func isLoopbackURL(baseURL string) bool {
	u, err := url.Parse(baseURL)
	if err != nil {
		return false
	}
	host := u.Hostname()
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// getBaseURL extracts the base URL from the request for generating share URLs.
func getBaseURL(r *http.Request) string {
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	if fwd := r.Header.Get("X-Forwarded-Proto"); fwd != "" {
		scheme = fwd
	}
	return scheme + "://" + r.Host
}

// parseExpiresIn parses a duration string like "1h", "24h", "7d", "30d", or "never".
func parseExpiresIn(s string) (*time.Time, error) {
	if s == "" || s == "never" {
		return nil, nil
	}

	var d time.Duration

	if strings.HasSuffix(s, "d") {
		days := strings.TrimSuffix(s, "d")
		var n int
		for _, c := range days {
			if c < '0' || c > '9' {
				return nil, &storage.ShareError{Message: "invalid expires_in format: use e.g. '24h', '7d', '30d'"}
			}
			n = n*10 + int(c-'0')
			// Prevent integer overflow: cap at 365 days (1 year).
			if n > 365 {
				return nil, &storage.ShareError{Message: "expires_in days must not exceed 365"}
			}
		}
		d = time.Duration(n) * 24 * time.Hour
	} else {
		var err error
		d, err = time.ParseDuration(s)
		if err != nil {
			return nil, &storage.ShareError{Message: "invalid expires_in format: use e.g. '24h', '7d', '30d'"}
		}
	}

	if d <= 0 {
		return nil, &storage.ShareError{Message: "expires_in must be positive"}
	}

	t := time.Now().Add(d)
	return &t, nil
}

// isClassificationBlocked reports whether a marking forbids publishing a share link.
//
// FINISH.md P0-124. This was a DENYLIST — it named the markings that block and
// returned false for everything else, so `isClassificationBlocked("")` was false
// and an UNMARKED conversation was publicly shareable. 33B surfaced it: its
// export gate refuses an unmarked conversation with 403 classification_unknown
// and never backfills a marking, which left share as the only egress path in the
// product still treating "unknown" as "safe".
//
// It is an ALLOWLIST now, keyed by exact value with no default-permit arm, so a
// marking nobody recognises — empty, misspelt, a level added to the enum later,
// or one of the FOUO/CONFIDENTIAL values the two enums disagree about (P3-158) —
// blocks rather than publishes. Adding a shareable level is a deliberate edit
// here; forgetting to add a blocking one is no longer a hole.
//
// Mirrors chat.CheckExportAllowed's construction deliberately: one exhaustive
// table, exact match, nothing implicit.
func isClassificationBlocked(classification string) bool {
	switch strings.ToLower(strings.TrimSpace(classification)) {
	case "unclassified":
		return false
	}
	return true
}

// POST /v1/conversations/{id}/share - Create share link

func (s *Server) handleCreateShare(w http.ResponseWriter, r *http.Request) {
	convID := r.PathValue("id")
	if convID == "" {
		s.writeProblem(w, ProblemValidationInvalidParameter("id", "conversation ID is required"))
		return
	}

	shareStore := s.getShareStore(w, r)
	if shareStore == nil {
		return
	}

	// Use chat service to verify conversation exists (conversations live in ~/.rigrun/chat/)
	chatSvc := s.getChatService(w, r)
	if chatSvc == nil {
		return
	}

	userID := getUserID(r)

	// Load conversation via chat store (bypassing user-scoping since we do the
	// classification check ourselves, and the user might not match when using
	// dev/anonymous auth). Use the store directly for flexibility.
	chatStore := chatSvc.Store()
	conv, _, err := chatStore.LoadConversation(convID)
	if err != nil {
		if errors.Is(err, chat.ErrConversationNotFound) {
			s.writeProblem(w, ProblemResourceNotFound("Conversation", convID))
			return
		}
		s.writeProblem(w, ProblemServerInternal(err))
		return
	}

	// Ownership check: verify the requesting user owns the conversation.
	if userID != "" && userID != "anonymous" && conv.UserID != "" && conv.UserID != userID {
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:authorization:forbidden",
			Title:    "Forbidden",
			Status:   http.StatusForbidden,
			Detail:   "You can only share conversations that you own.",
			Instance: r.URL.Path,
		})
		return
	}

	// Classification guard: reject sharing of classified conversations.
	// Check the conversation's Classification field (chat.Conversation uses this).
	if isClassificationBlocked(conv.Classification) {
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:authorization:classification_block",
			Title:    "Classification Block",
			Status:   http.StatusForbidden,
			Detail:   "Conversations with classification level CUI or above cannot be shared.",
			Instance: r.URL.Path,
		})

		auditid.LogEvent(r.Context(), "", "conversation.share.blocked", map[string]string{
			"conversation_id": convID,
			"reason":          "classification_block",
			"classification":  conv.Classification,
		})
		return
	}

	// Also check tags for backward compatibility with legacy conversations
	for _, tag := range conv.Tags {
		if isClassificationBlocked(tag) {
			s.writeProblem(w, &ProblemDetails{
				Type:     "urn:rigrun:error:authorization:classification_block",
				Title:    "Classification Block",
				Status:   http.StatusForbidden,
				Detail:   "Conversations with classification level CUI or above cannot be shared.",
				Instance: r.URL.Path,
			})

			auditid.LogEvent(r.Context(), "", "conversation.share.blocked", map[string]string{
				"conversation_id": convID,
				"reason":          "classification_block",
				"tag":             tag,
			})
			return
		}
	}

	var req CreateShareRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		// Allow empty body (no password, no expiry)
		req = CreateShareRequest{}
	}

	// Normalize frontend field names to backend field names:
	// Frontend sends "expiry" (e.g. "7d"), backend expects "expires_in"
	expiresInValue := req.ExpiresIn
	if expiresInValue == "" && req.Expiry != "" {
		expiresInValue = req.Expiry
	}

	// Frontend sends "permission" (singular), backend expects "permissions" (plural)
	permissionsValue := req.Permissions
	if permissionsValue == "" && req.Permission != "" {
		permissionsValue = req.Permission
	}

	// Parse expiry
	expiresAt, err := parseExpiresIn(expiresInValue)
	if err != nil {
		s.writeProblem(w, &ProblemDetails{
			Type:     "about:blank",
			Title:    "Bad Request",
			Status:   http.StatusBadRequest,
			Detail:   err.Error(),
			Instance: r.URL.Path,
		})
		return
	}

	// Map frontend "view" to backend "view_only"
	permissions := permissionsValue
	if permissions == "" || permissions == "view" {
		permissions = "view_only"
	}

	share := &storage.Share{
		ConversationID: convID,
		UserID:         userID,
		ExpiresAt:      expiresAt,
		Permissions:    permissions,
	}

	if err := shareStore.Create(share, req.Password); err != nil {
		s.writeProblem(w, ProblemServerInternal(err))
		return
	}

	// Audit log
	auditid.LogEvent(r.Context(), "", "conversation.share", map[string]string{
		"conversation_id": convID,
		"share_id":        share.ID,
		"has_password":    boolStr(req.Password != ""),
		"has_expiry":      boolStr(expiresAt != nil),
	})

	baseURL := getBaseURL(r)
	s.writeJSON(w, http.StatusCreated, shareToResponse(share, baseURL))
}

// DELETE /v1/conversations/{id}/share/{shareId} - Revoke share

func (s *Server) handleDeleteShare(w http.ResponseWriter, r *http.Request) {
	shareID := r.PathValue("shareId")
	if shareID == "" {
		s.writeProblem(w, ProblemValidationInvalidParameter("shareId", "share ID is required"))
		return
	}

	shareStore := s.getShareStore(w, r)
	if shareStore == nil {
		return
	}

	// Ownership check: verify the share belongs to the requesting user.
	share, err := shareStore.Get(shareID)
	if err != nil {
		if errors.Is(err, storage.ErrShareNotFound) {
			s.writeProblem(w, ProblemResourceNotFound("Share", shareID))
			return
		}
		s.writeProblem(w, ProblemServerInternal(err))
		return
	}

	// P0-113: AC. The clause here used to begin `userID != "anonymous" &&`,
	// which 31C hit while writing ownership gates for templates and share
	// status and deliberately refused to copy. It is gone rather than
	// generalised: an ownership check with an identity carved out of it is not
	// an ownership check, and the carve-out was never needed for the case that
	// motivated it -- handleCreateShare stamps the caller onto the share, so
	// owner and caller match on their own in every configuration.
	//
	// What "anonymous" is worth noting for is that at HEAD it was ALREADY dead.
	// The desktop no longer passes -no-auth (32D), so a request arrives as the
	// local owner's UUID; and even under -no-auth, UnauthenticatedMiddleware
	// sets Subject "dev", not "anonymous". Nothing in a running server reached
	// the exemption. It fired only for handlers invoked directly from a test,
	// which is the worst place for an authorization branch to be live.
	//
	// The rule matches handleGetShareStatus exactly, including the allowance for
	// a share with NO recorded owner, and the two must stay identical: if status
	// shows a link that delete refuses, the dialog grows a revoke button that
	// 404s, and an unrevokable link is precisely what that allowance exists to
	// prevent. Legacy owners ("anonymous", "dev", "") are claimed at startup by
	// ShareStore.AdoptLegacyShares, so this allowance covers only what that pass
	// could not read.
	userID := getUserID(r)
	if share.UserID != "" && share.UserID != userID {
		// Return 404 to avoid leaking share existence to other users.
		s.writeProblem(w, ProblemResourceNotFound("Share", shareID))
		return
	}

	if err := shareStore.Delete(shareID); err != nil {
		if errors.Is(err, storage.ErrShareNotFound) {
			s.writeProblem(w, ProblemResourceNotFound("Share", shareID))
			return
		}
		s.writeProblem(w, ProblemServerInternal(err))
		return
	}

	// Audit log
	auditid.LogEvent(r.Context(), "", "conversation.share.revoke", map[string]string{
		"share_id": shareID,
	})

	w.WriteHeader(http.StatusNoContent)
}

// GET /v1/conversations/{id}/share - Get share status

func (s *Server) handleGetShareStatus(w http.ResponseWriter, r *http.Request) {
	convID := r.PathValue("id")
	if convID == "" {
		s.writeProblem(w, ProblemValidationInvalidParameter("id", "conversation ID is required"))
		return
	}

	shareStore := s.getShareStore(w, r)
	if shareStore == nil {
		return
	}

	// Get all active (non-expired) shares for this conversation
	shares, err := shareStore.ListByConversationID(convID)
	if err != nil {
		s.writeProblem(w, ProblemServerInternal(err))
		return
	}

	baseURL := getBaseURL(r)

	// P0-103: AC-3. This route used to return every share on the conversation
	// id it was handed, to whoever asked. shareToResponse embeds the full share
	// URL, and for a share link the URL IS the credential -- so an unscoped
	// status route did not merely leak that a share exists, it handed over the
	// means to read the conversation. Its sibling handleDeleteShare returns 404
	// rather than 403 specifically to avoid confirming a share's existence,
	// which this route then undid three functions away.
	//
	// Filtering rather than 404-ing is deliberate: the caller is asking about a
	// CONVERSATION, and the honest answer for one whose shares are not theirs is
	// "you have no shares on it" -- which is also what the dialog needs to
	// render.
	//
	// There is no "anonymous" exemption. handleDeleteShare has one, and copying
	// it would leave this route inert in exactly the configuration the desktop
	// ships in: a local install has no login, so every request resolves to
	// "anonymous" and the check would never run. It is not needed either --
	// handleCreateShare stamps the same "anonymous" onto the share, so locally
	// the owner and the caller match on their own.
	//
	// A share with NO recorded owner is still shown. That case is legacy data
	// from before Share.UserID existed, and hiding it would strand a live
	// credential its owner can no longer see in order to revoke it. An
	// unrevokable share link is a worse outcome than a visible one.
	userID := getUserID(r)

	// Build response matching frontend's ShareStatus interface:
	// { is_shared: boolean, share_links: ShareLink[] }
	shareLinks := make([]ShareLinkResponse, 0, len(shares))
	for _, share := range shares {
		if share.UserID != "" && share.UserID != userID {
			continue
		}
		shareLinks = append(shareLinks, shareToResponse(share, baseURL))
	}

	s.writeJSON(w, http.StatusOK, ShareStatusResponse{
		IsShared:   len(shareLinks) > 0,
		ShareLinks: shareLinks,
		LocalOnly:  isLoopbackURL(baseURL),
	})
}

// GET /share/{shareId} - Public viewer (no auth required)

func (s *Server) handlePublicShareView(w http.ResponseWriter, r *http.Request) {
	shareID := r.PathValue("shareId")
	if shareID == "" {
		s.writeProblem(w, ProblemValidationInvalidParameter("shareId", "share ID is required"))
		return
	}

	// P3-123 / P0-108: a browser following this link gets the viewer page; a
	// program asking for JSON gets JSON from the same URL. The shell is served
	// BEFORE the store is touched, so it is byte-identical for a real id, a
	// revoked one and one that never existed -- and so that a page load does not
	// count as a view. See share_viewer.go.
	if wantsHTML(r) {
		serveShareViewer(w)
		return
	}

	shareStore := s.getShareStore(w, r)
	if shareStore == nil {
		return
	}

	share, err := shareStore.Get(shareID)
	if err != nil {
		if errors.Is(err, storage.ErrShareNotFound) {
			s.writeProblem(w, ProblemResourceNotFound("Share", shareID))
			return
		}
		s.writeProblem(w, ProblemServerInternal(err))
		return
	}

	// Check expiry
	if shareStore.IsExpired(share) {
		s.writeProblem(w, &ProblemDetails{
			Type:     "about:blank",
			Title:    "Gone",
			Status:   http.StatusGone,
			Detail:   "This share link has expired.",
			Instance: r.URL.Path,
		})
		return
	}

	// Check password (header only — never accept passwords in URL query strings
	// as they leak into server logs, browser history, and Referer headers).
	//
	// P0-108: the header is unchanged; what changed is that something can now
	// supply it. The value compared here is the password the user TYPED. It used
	// to be SHA-256(SHA-256(conversationId) + password), computed in
	// share-utils.ts before transmission -- so the stored bcrypt hash was of a
	// value that was never displayed, could not be typed, and could not be
	// derived by a recipient who does not know the conversation id. Verified
	// live: the typed password returned 401 and only the hex digest returned
	// 200. The pre-hash bought nothing that bcrypt-over-loopback did not already
	// provide (the salt was a public identifier), and it cost the feature.
	if share.PasswordHash != "" {
		password := r.Header.Get("X-Share-Password")

		if !shareStore.VerifyPassword(share, password) {
			s.writeProblem(w, &ProblemDetails{
				Type:     "about:blank",
				Title:    "Unauthorized",
				Status:   http.StatusUnauthorized,
				Detail:   "This share is password-protected. Open the link in a browser and enter the password when prompted, or send it in the X-Share-Password header.",
				Instance: r.URL.Path,
			})
			return
		}
	}

	// Load conversation via chat store (public access, no user scoping)
	chatSvc := s.getChatService(w, r)
	if chatSvc == nil {
		return
	}

	// ONE document for "the conversation behind this link is not there".
	//
	// Two facts reach it -- the file is gone, and the file is soft-deleted --
	// and they must be indistinguishable from outside, or the 404 tells a
	// stranger which of the two happened.
	gone := func() {
		s.writeProblem(w, &ProblemDetails{
			Type:     "about:blank",
			Title:    "Not Found",
			Status:   http.StatusNotFound,
			Detail:   "The shared conversation no longer exists.",
			Instance: r.URL.Path,
		})
	}

	chatStore := chatSvc.Store()
	conv, messages, err := chatStore.LoadConversation(share.ConversationID)
	if err != nil {
		if errors.Is(err, chat.ErrConversationNotFound) {
			gone()
			return
		}
		s.writeProblem(w, ProblemServerInternal(err))
		return
	}

	// A DELETED CONVERSATION IS NOT SHARED. Found while measuring [[P3-222]].
	//
	// Every delete route in this product reaches chat.Service.DeleteConversation,
	// which sets DeletedAt and rewrites the file -- and this public path calls
	// chatStore.LoadConversation DIRECTLY, deliberately, to bypass user scoping.
	// LoadConversation decodes the file and checks nothing, so `DeletedAt`
	// appeared ZERO times in this file: the conversation vanished from the
	// owner's list and a stranger holding the link kept reading it, indefinitely
	// and with no surface anywhere that would show the owner it was still up.
	//
	// The answer is the branch directly above, which already exists and already
	// says the right sentence. Whether a PURGE should also revoke the share
	// record is [[P3-222]]'s question (2) and is still the owner's; this is the
	// narrower fact that does not need a decision -- a user who deleted a
	// conversation did not mean "keep serving it to anyone with the URL".
	if conv != nil && conv.DeletedAt != nil {
		gone()
		return
	}

	// Enforce classification allowlist at view time as well as creation time so
	// conversations upgraded to CUI/SECRET (or unmarked on disk) after link
	// creation are never served publicly (RR-03). Return gone() (404) so an
	// unauthenticated caller receives no classification oracle.
	blocked := conv == nil || isClassificationBlocked(conv.Classification)
	if !blocked {
		for _, tag := range conv.Tags {
			if isClassificationBlocked(tag) {
				blocked = true
				break
			}
		}
	}
	if blocked {
		cls := ""
		if conv != nil {
			cls = conv.Classification
		}
		auditid.LogEvent(r.Context(), "", "conversation.share.blocked", map[string]string{
			"share_id":        share.ID,
			"conversation_id": share.ConversationID,
			"reason":          "classification_block",
			"classification":  cls,
		})
		gone()
		return
	}

	// Increment access count
	shareStore.IncrementAccess(share.ID)

	// Audit log
	auditid.LogEvent(r.Context(), "", "conversation.share.access", map[string]string{
		"share_id":        share.ID,
		"conversation_id": share.ConversationID,
	})

	s.writeJSON(w, http.StatusOK, PublicShareResponse{
		Conversation: chat.SharedView(conv, messages),
		SharedAt:     share.CreatedAt,
		Permissions:  share.Permissions,
	})
}

// HELPERS

func boolStr(b bool) string {
	if b {
		return "true"
	}
	return "false"
}
