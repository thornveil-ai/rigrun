// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import "reflect"

// A list field is always a list.
//
// Go marshals a nil slice as `null`, not `[]`. Every consumer of this package's
// JSON then has to defend every array access, and the first one that forgets
// crashes — which is exactly what happened: a task whose breaker findings were
// all refuted produced `{"attacks": null}`, and `attacks.length` took the build
// panel down in the middle of a run. The bug and the feature that triggered it
// shipped together, so the refutation gate working correctly for the first time
// is what broke the viewer.
//
// The alternative fixes are worse. Adding `omitempty` to nine fields makes them
// vanish instead, which is the same problem wearing a different hat. Guarding
// every access on the client is necessary anyway — a viewer a server can crash
// is the wrong shape — but it is a second line, not a contract.
//
// So the contract is stated once and enforced by reflection, which keeps being
// true as fields are added. A hand-maintained list of "the slices that matter"
// is precisely the artefact that goes stale.

// EnsureLists replaces every nil slice reachable from v with an empty one.
//
// v must be a pointer. Walks structs, slices, maps and pointers; ignores
// unexported fields, which reflection may not set. Channels, funcs and
// interfaces are left alone: nothing here serialises them, and an interface may
// legitimately be nil.
func EnsureLists(v any) {
	if v == nil {
		return
	}
	ensureLists(reflect.ValueOf(v), 0)
}

// ensureLists is the recursive half. The depth cap is a cycle guard: these are
// plain data structures today, and a self-referential one should degrade into a
// missed normalisation rather than a stack overflow in a server.
func ensureLists(v reflect.Value, depth int) {
	if depth > 12 || !v.IsValid() {
		return
	}
	switch v.Kind() {
	case reflect.Pointer:
		if !v.IsNil() {
			ensureLists(v.Elem(), depth+1)
		}
	case reflect.Struct:
		for i := 0; i < v.NumField(); i++ {
			f := v.Field(i)
			if !f.CanSet() {
				// Unexported. It is also not marshalled, so it cannot be the
				// source of a null in the JSON.
				continue
			}
			ensureLists(f, depth+1)
		}
	case reflect.Slice:
		if v.IsNil() {
			if v.CanSet() {
				v.Set(reflect.MakeSlice(v.Type(), 0, 0))
			}
			return
		}
		for i := 0; i < v.Len(); i++ {
			ensureLists(v.Index(i), depth+1)
		}
	case reflect.Map:
		// A nil map also marshals as null, and the same reasoning applies.
		if v.IsNil() {
			if v.CanSet() {
				v.Set(reflect.MakeMap(v.Type()))
			}
			return
		}
		// Map VALUES are not addressable, so they cannot be normalised in
		// place. Nothing in this package nests a list inside a map value; if
		// that changes, this is the line that needs to grow.
	}
}
