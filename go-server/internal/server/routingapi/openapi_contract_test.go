// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package routingapi

import (
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

// P1-39. openapi.yaml documented GET /v1/routing/config returning
// prefer_local / max_cost_cents / complexity_thresholds /
// classification_routing. No handler has ever returned any of those fields,
// and GET+PUT /api/v1/routing/config -- which do exist and which the Routing
// panel calls -- were absent from the spec entirely.
//
// That is not a documentation nit, because
// rigrun-desktop/packages/shared/src/generated/api-types.ts is GENERATED from
// this file. A wrong spec is a wrong TypeScript type shipped to the desktop,
// so the spec is code and gets a test like code.
//
// The assertion is made against the Go structs by reflection rather than
// against a second hand-written list of field names. A hardcoded list is just
// a third copy of the contract that can drift from the other two; reflecting
// the struct means adding a field to RoutingConfigResponse and forgetting the
// spec fails here, which is exactly the failure mode being closed.

func loadOpenAPISpec(t *testing.T) map[string]any {
	t.Helper()

	// internal/server/routingapi -> go-server
	path := filepath.Join("..", "..", "..", "openapi.yaml")
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("reading %s: %v", path, err)
	}

	var spec map[string]any
	if err := yaml.Unmarshal(data, &spec); err != nil {
		t.Fatalf("openapi.yaml does not parse: %v", err)
	}
	return spec
}

// jsonFieldNames returns the wire names of a struct's fields, which is the
// only thing the spec can legitimately be compared against.
func jsonFieldNames(t *testing.T, v any) []string {
	t.Helper()

	rt := reflect.TypeOf(v)
	var names []string
	for i := 0; i < rt.NumField(); i++ {
		tag := rt.Field(i).Tag.Get("json")
		if tag == "" || tag == "-" {
			t.Fatalf("%s.%s has no json tag; the wire contract is not derivable", rt.Name(), rt.Field(i).Name)
		}
		names = append(names, strings.Split(tag, ",")[0])
	}
	sort.Strings(names)
	return names
}

func schemaProperties(t *testing.T, spec map[string]any, name string) map[string]any {
	t.Helper()

	comps, ok := spec["components"].(map[string]any)
	if !ok {
		t.Fatal("openapi.yaml has no components section")
	}
	schemas, ok := comps["schemas"].(map[string]any)
	if !ok {
		t.Fatal("openapi.yaml has no components.schemas section")
	}
	schema, ok := schemas[name].(map[string]any)
	if !ok {
		t.Fatalf("components.schemas.%s is missing from openapi.yaml", name)
	}
	props, ok := schema["properties"].(map[string]any)
	if !ok {
		t.Fatalf("components.schemas.%s has no properties", name)
	}
	return props
}

func sortedKeys(m map[string]any) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// TestRoutingConfigPathsAreDocumented: the routes the server registers for
// routing config are the routes the spec describes -- no more, no less.
//
// The method set is checked, not just the path, because the missing half of
// P1-39 was a PUT: /api/v1/routing/config accepts updates, the desktop sends
// them, and the spec said the endpoint did not exist at all.
func TestRoutingConfigPathsAreDocumented(t *testing.T) {
	t.Parallel()

	spec := loadOpenAPISpec(t)
	paths, ok := spec["paths"].(map[string]any)
	if !ok {
		t.Fatal("openapi.yaml has no paths section")
	}

	// Read off RegisterRoutes: GET /v1/routing/config,
	// GET /api/v1/routing/config, PUT /api/v1/routing/config.
	want := map[string][]string{
		"/v1/routing/config":     {"get"},
		"/api/v1/routing/config": {"get", "put"},
	}

	for path, methods := range want {
		item, ok := paths[path].(map[string]any)
		if !ok {
			t.Errorf("%s is registered by RegisterRoutes but absent from openapi.yaml", path)
			continue
		}
		for _, m := range methods {
			if _, ok := item[m]; !ok {
				t.Errorf("%s %s is registered by RegisterRoutes but absent from openapi.yaml", strings.ToUpper(m), path)
			}
		}
		// And nothing the server does not serve.
		for k := range item {
			switch k {
			case "parameters", "summary", "description":
				continue
			}
			found := false
			for _, m := range methods {
				if k == m {
					found = true
				}
			}
			if !found {
				t.Errorf("openapi.yaml documents %s %s, which RegisterRoutes does not register", strings.ToUpper(k), path)
			}
		}
	}
}

// TestRoutingConfigResponseSchemaMatchesTheHandler is the assertion that fails
// against the shape the spec used to carry.
//
// prefer_local, max_cost_cents, complexity_thresholds and
// classification_routing are not in RoutingConfigResponse and never were, so
// this comparison rejects them by construction rather than by naming them.
func TestRoutingConfigResponseSchemaMatchesTheHandler(t *testing.T) {
	t.Parallel()

	spec := loadOpenAPISpec(t)
	got := sortedKeys(schemaProperties(t, spec, "RoutingConfig"))
	want := jsonFieldNames(t, RoutingConfigResponse{})

	if !reflect.DeepEqual(got, want) {
		t.Errorf("components.schemas.RoutingConfig does not describe RoutingConfigResponse.\n  spec:    %v\n  handler: %v", got, want)
	}
}

// TestRoutingConfigUpdateSchemaMatchesTheHandler covers the request body.
//
// This one has teeth beyond documentation: the handler decodes with
// DisallowUnknownFields, so a key the spec advertises and the struct does not
// implement is a 400 for any client that believes the spec.
func TestRoutingConfigUpdateSchemaMatchesTheHandler(t *testing.T) {
	t.Parallel()

	spec := loadOpenAPISpec(t)
	got := sortedKeys(schemaProperties(t, spec, "RoutingConfigUpdate"))
	want := jsonFieldNames(t, RoutingConfigUpdateRequest{})

	if !reflect.DeepEqual(got, want) {
		t.Errorf("components.schemas.RoutingConfigUpdate does not describe RoutingConfigUpdateRequest.\n  spec:    %v\n  handler: %v\nThe handler decodes with DisallowUnknownFields, so a key documented here and not implemented there is a 400 for anyone who trusts the spec.", got, want)
	}
}

// TestRoutingConfigUpdateResultSchemaMatchesTheHandler covers the PUT response.
func TestRoutingConfigUpdateResultSchemaMatchesTheHandler(t *testing.T) {
	t.Parallel()

	spec := loadOpenAPISpec(t)
	got := sortedKeys(schemaProperties(t, spec, "RoutingConfigUpdateResult"))
	want := jsonFieldNames(t, RoutingConfigUpdateResponse{})

	if !reflect.DeepEqual(got, want) {
		t.Errorf("components.schemas.RoutingConfigUpdateResult does not describe RoutingConfigUpdateResponse.\n  spec:    %v\n  handler: %v", got, want)
	}
}

// TestRoutingConfigTierEnumMatchesValidation: the tier names the spec offers
// are the tier names the handler accepts. A spec enum wider than
// validTierNames is a documented value that 400s.
func TestRoutingConfigTierEnumMatchesValidation(t *testing.T) {
	t.Parallel()

	spec := loadOpenAPISpec(t)

	var want []string
	for name := range validTierNames {
		want = append(want, name)
	}
	sort.Strings(want)

	for _, schemaName := range []string{"RoutingConfig", "RoutingConfigUpdate"} {
		props := schemaProperties(t, spec, schemaName)
		tiers, ok := props["enabled_tiers"].(map[string]any)
		if !ok {
			t.Errorf("%s.enabled_tiers is missing", schemaName)
			continue
		}
		items, ok := tiers["items"].(map[string]any)
		if !ok {
			t.Errorf("%s.enabled_tiers has no items schema", schemaName)
			continue
		}
		rawEnum, ok := items["enum"].([]any)
		if !ok {
			t.Errorf("%s.enabled_tiers.items has no enum; every tier name would be undocumented", schemaName)
			continue
		}
		var got []string
		for _, v := range rawEnum {
			s, ok := v.(string)
			if !ok {
				t.Errorf("%s.enabled_tiers.items.enum contains a non-string %v", schemaName, v)
				continue
			}
			got = append(got, s)
		}
		sort.Strings(got)

		if !reflect.DeepEqual(got, want) {
			t.Errorf("%s.enabled_tiers enum does not match validTierNames.\n  spec:    %v\n  handler: %v", schemaName, got, want)
		}
	}
}
