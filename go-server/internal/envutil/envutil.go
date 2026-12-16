// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package envutil holds tiny env-var helpers shared across packages so
// operational flags are parsed identically everywhere. Previously cmd/serve
// and internal/server each spelled the same truthy check inline, which is how
// RIGRUN_MEMORY_DISABLE=true once silently failed open against a "== 1" test.
package envutil

import (
	"fmt"
	"log"
	"os"
	"strings"
	"sync"
)

// Flag reports whether the named env var is set to a truthy value —
// 1/true/yes/on, case-insensitive, surrounding whitespace ignored. Any
// unrecognized (or empty) value is false.
func Flag(name string) bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(name))) {
	case "1", "true", "yes", "on":
		return true
	}
	return false
}

// Bool reads a three-state boolean: unset, an explicit value, or a value that
// is not a boolean at all.
//
// FINISH.md P0-195. Flag above collapses all three into false, which is right
// for an opt-in — "not asked for" and "asked for with a typo" both mean the
// feature stays off, and off is the safe end. It is exactly wrong for an
// OVERRIDE of a setting whose configured value may be true, and internal/config
// had five of those written as
//
//	if v := os.Getenv("RIGRUN_AUDIT_ENABLED"); v != "" {
//		cfg.Security.AuditEnabled = v == "1" || strings.ToLower(v) == "true"
//	}
//
// so RIGRUN_AUDIT_ENABLED=yes turned audit logging OFF on a config whose
// default has it ON — as did =on, =enabled, and =ture. Every one of those
// words is truthy to Flag, which is what cmd/serve parses the very same
// RIGRUN_OFFLINE with, so one process answered one env var two different ways.
//
// The three returns exist so a caller can tell "leave the configured value
// alone" from "the operator asked for false". A caller that ignores `set`
// reintroduces the defect.
//
//	set == false, err == nil  -> unset or empty; the caller keeps its value
//	err != nil                -> set to something that is not a boolean; the
//	                             caller must NOT read that as false
//	otherwise                 -> v is what the operator asked for
func Bool(name string) (v bool, set bool, err error) {
	raw := strings.TrimSpace(os.Getenv(name))
	if raw == "" {
		return false, false, nil
	}
	switch strings.ToLower(raw) {
	case "1", "true", "t", "yes", "y", "on", "enable", "enabled":
		return true, true, nil
	case "0", "false", "f", "no", "n", "off", "disable", "disabled":
		return false, true, nil
	}
	return false, false, fmt.Errorf(
		"%s is set to %q, which is not a boolean; use one of 1/true/yes/on or 0/false/no/off",
		name, raw)
}

// ---------------------------------------------------------------------------
// FINISH.md P0-201 — the two shapes a caller in a REQUEST PATH needs.
//
// Bool above is the right primitive and the wrong signature for a hot path: it
// returns an error, and the four header-auth sites and the speculative kill
// switch are inline `if os.Getenv(...) == "..."` expressions with nowhere to
// put one. That is how they ended up as raw string comparisons:
//
//	RIGRUN_DISABLE_SPECULATIVE == "1"     so =true disabled nothing
//	RIGRUN_DEV_MODE            == "true"  so =1 enabled nothing
//	RIGRUN_ALLOW_HEADER_AUTH   == "true"  same
//
// All three fail CLOSED, which is why they were not urgent. What they cost an
// operator is the ability to tell a REFUSED value from an IGNORED one: set
// RIGRUN_DEV_MODE=1, see nothing happen, and there is no way to learn whether
// the process disagreed with the value or never looked.
//
// So both helpers below route through Bool and REFUSE LOUDLY — one log line
// per distinct name=value, naming the variable, the value, and what was done
// instead. Widening the string comparison would have been the wrong fix: it
// just moves the surprise to the next unrecognised word.
//
// THE TWO SHAPES ARE NOT THE SAME, AND THE DIFFERENCE IS THE WHOLE POINT.
//
// A sibling agent found five toggles where a truthy word INVERTED the control:
// RIGRUN_OFFLINE=yes turned the air gap OFF, because the parser returned false
// for unrecognised input on a field whose name begins with "disable". Falling
// back to false is fail-CLOSED for a permission (`allow`, `dev_mode`: false
// means the privilege is withheld) and fail-OPEN for a restriction (`disable`,
// `no`: false means the thing the operator tried to switch off keeps running).
// One helper each, so the direction is chosen at the call site by which name
// you type rather than by remembering.
// ---------------------------------------------------------------------------

// loudOnce keys are name+"="+raw, so a corrected value logs again and a hot
// path does not emit a line per request.
var loudOnce sync.Map

func refuse(name, applied string, err error) {
	raw := strings.TrimSpace(os.Getenv(name))
	if _, seen := loudOnce.LoadOrStore(name+"="+raw, struct{}{}); seen {
		return
	}
	log.Printf("CONFIG_REFUSED | %v; %s", err, applied)
}

// OptIn reads a PERMISSION-shaped toggle: default off, and setting it is how
// you turn it on. Use it for RIGRUN_DEV_MODE, RIGRUN_ALLOW_HEADER_AUTH and
// anything else whose false value withholds a capability.
//
// Unset or empty -> false, silently; that is the documented default and not an
// event. A value that is not a boolean -> false, and a CONFIG_REFUSED line, so
// "the process refused my value" is distinguishable from "the process never
// read it".
func OptIn(name string) bool {
	v, set, err := Bool(name)
	if err != nil {
		refuse(name, fmt.Sprintf("%s stays OFF (it is a permission; an unreadable value must not grant one)", name), err)
		return false
	}
	return set && v
}

// Restriction reads a RESTRICTION-shaped toggle: default off, but its TRUE
// value withholds something rather than granting it — RIGRUN_DISABLE_*,
// RIGRUN_NO_*, a kill switch.
//
// The asymmetry with OptIn is deliberate and is the P0-201 finding: on an
// unparseable value this APPLIES the restriction. An operator who typed
// RIGRUN_DISABLE_SPECULATIVE=ture was trying to switch something off, and the
// safe reading of a value nobody can parse is the one that does less, not the
// one that quietly keeps the feature running.
func Restriction(name string) bool {
	v, set, err := Bool(name)
	if err != nil {
		refuse(name, fmt.Sprintf("%s is APPLIED (it is a restriction; an unreadable value must not silently leave one off)", name), err)
		return true
	}
	return set && v
}
