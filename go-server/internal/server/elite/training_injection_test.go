// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package elite

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestAllTrainingStartRoutesRejectPythonInjectionPayloads(t *testing.T) {
	t.Parallel()

	routes := []string{
		"/api/v1/elite/training/start",
		"/api/v1/elite/training/simpo",
		"/api/v1/elite/training/grpo",
		"/api/v1/elite/training/sapo",
	}

	bodies := []struct {
		name  string
		body  string
		field string
	}{
		{
			name:  "output_model injection",
			body:  `{"output_model":"x\"\nimport os; os.system('id')#"}`,
			field: "output_model",
		},
		{
			name:  "base_model injection",
			body:  `{"base_model":"gemma4:31b\"\nimport subprocess#"}`,
			field: "base_model",
		},
		{
			name:  "quantize injection",
			body:  `{"quantize":"q6_k\"\nexec('1')#"}`,
			field: "quantize",
		},
	}

	for _, route := range routes {
		for _, tc := range bodies {
			t.Run(route+"_"+tc.name, func(t *testing.T) {
				mux := newTrainerMux(t)
				req := httptest.NewRequest(http.MethodPost, route, strings.NewReader(tc.body))
				req.Header.Set("Content-Type", "application/json")
				rec := httptest.NewRecorder()
				mux.ServeHTTP(rec, req)

				if rec.Code != http.StatusBadRequest {
					t.Fatalf("POST %s (%s) = %d, want 400 (%s)", route, tc.name, rec.Code, rec.Body.String())
				}
				if !strings.Contains(rec.Body.String(), tc.field) {
					t.Fatalf("POST %s (%s) 400 body did not identify field %q: %s", route, tc.name, tc.field, rec.Body.String())
				}
			})
		}
	}
}

func TestAllTrainingStartRoutesAcceptValidIdentifiers(t *testing.T) {
	t.Parallel()

	routes := []string{
		"/api/v1/elite/training/start",
		"/api/v1/elite/training/simpo",
		"/api/v1/elite/training/grpo",
		"/api/v1/elite/training/sapo",
	}

	const validBody = `{"output_model":"rigrun-custom-v1","base_model":"gemma4:26b","quantize":"q6_k"}`
	for _, route := range routes {
		t.Run(route, func(t *testing.T) {
			mux := newTrainerMux(t)
			req := httptest.NewRequest(http.MethodPost, route, strings.NewReader(validBody))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)

			if rec.Code != http.StatusAccepted {
				t.Fatalf("POST %s with valid identifiers = %d, want 202 (%s)", route, rec.Code, rec.Body.String())
			}
		})
	}
}
