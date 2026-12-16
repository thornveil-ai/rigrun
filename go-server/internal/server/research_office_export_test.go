// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/research"
)

func TestResearchOffice_MissingConverterIsATypedLimit(t *testing.T) {
	t.Setenv("PATH", t.TempDir())

	globalPDFStore.storeReport("resp_b16", &research.Report{
		Title:   "T",
		Content: "## A\n\nBody.",
	})

	for _, method := range []string{http.MethodGet, http.MethodHead} {
		t.Run(method, func(t *testing.T) {
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(method, "/research/docx/resp_b16", nil)
			req.SetPathValue("id", "resp_b16")

			(&Server{}).handleResearchOffice(rec, req, "docx")

			if rec.Code != http.StatusNotImplemented {
				t.Fatalf("%s status = %d, want 501; body: %s", method, rec.Code, rec.Body.String())
			}
			body := rec.Body.String()
			if strings.Contains(body, "PATH") || strings.Contains(body, "exec") {
				t.Errorf("%s body leaked raw lookup error: %s", method, body)
			}
			var prob map[string]any
			if err := json.Unmarshal(rec.Body.Bytes(), &prob); err != nil {
				t.Fatalf("unmarshal problem JSON: %v (body: %s)", err, body)
			}
			if prob["type"] != httputil.CapabilityUnavailableType {
				t.Errorf("type = %v, want %q", prob["type"], httputil.CapabilityUnavailableType)
			}
		})
	}
}
