// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package auth

import (
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

// FINISH.md P0-1160 -- the vocabulary has to STAY one vocabulary.
//
// GrantableScopes is a hand-written list of what other packages do, and a
// hand-written list of what some other package does is exactly the shape this
// repository has filed a dozen times. So it is not trusted: these tests READ
// the other packages' source and fail when the declaration stops describing
// them.
//
// WAVES.md calls this the P3-361 model -- a cross-module text match, pinned by
// a test that reads the other module and fails when the assumption expires.

// repoGoRoot walks up from this package to go-server/ and returns it.
func repoGoRoot(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd() // .../go-server/internal/auth
	if err != nil {
		t.Fatalf("cannot resolve working directory: %v", err)
	}
	root := filepath.Dir(filepath.Dir(dir)) // .../go-server
	if _, err := os.Stat(filepath.Join(root, "go.mod")); err != nil {
		t.Fatalf("expected go.mod at %s (walked up from %s): %v", root, dir, err)
	}
	return root
}

// goSources returns every non-test .go file under go-server/.
func goSources(t *testing.T, root string) []string {
	t.Helper()
	var out []string
	err := filepath.Walk(root, func(p string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.IsDir() {
			if info.Name() == "vendor" || info.Name() == "node_modules" {
				return filepath.SkipDir
			}
			return nil
		}
		if strings.HasSuffix(p, ".go") && !strings.HasSuffix(p, "_test.go") {
			out = append(out, p)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walking %s: %v", root, err)
	}
	if len(out) == 0 {
		// The instrument could not look, which is not the same as looking and
		// finding nothing. P0-88's lesson; WAVES.md's exit-2 rule in test form.
		t.Fatalf("found no Go source under %s; this test cannot check anything and must not pass", root)
	}
	return out
}

var gateScopeRE = regexp.MustCompile(`Require(?:Scope|ScopeOrAdmin)\("([^"]+)"\)`)

// stripGoComments removes // and /* */ comments so a scope NAMED IN PROSE is
// not read as a scope a route gates on.
//
// The first run of this test reported chat:read as a gated scope. It is not:
// the string appears inside the doc comment on authorizeRequestedScopes, which
// explains the very defect this file exists for. WAVES.md -- a newly un-blinded
// gate's first output is a claim about the GATE. It was, and this is the
// correction, made before any finding from it was filed.
//
// String literals are left alone deliberately: a scope inside a string IS the
// thing being looked for. This does not parse Go. It only has to be right about
// comments, which is why it is line-oriented.
func stripGoComments(src string) string {
	var b strings.Builder
	inBlock := false
	for _, line := range strings.Split(src, "\n") {
		for {
			if inBlock {
				i := strings.Index(line, "*/")
				if i < 0 {
					line = ""
					break
				}
				line = line[i+2:]
				inBlock = false
				continue
			}
			lineIdx := strings.Index(line, "//")
			blockIdx := strings.Index(line, "/*")
			if lineIdx >= 0 && (blockIdx < 0 || lineIdx < blockIdx) {
				line = line[:lineIdx]
				break
			}
			if blockIdx >= 0 {
				rest := line[blockIdx+2:]
				line = line[:blockIdx]
				if j := strings.Index(rest, "*/"); j >= 0 {
					line += rest[j+2:]
					continue
				}
				inBlock = true
				break
			}
			break
		}
		b.WriteString(line)
		b.WriteString("\n")
	}
	return b.String()
}

// gatedScopes returns every scope a RequireScope / RequireScopeOrAdmin call
// consults, mapped to the files that consult it.
func gatedScopes(t *testing.T, root string) map[string][]string {
	t.Helper()
	found := map[string][]string{}
	for _, f := range goSources(t, root) {
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatalf("reading %s: %v", f, err)
		}
		for _, m := range gateScopeRE.FindAllStringSubmatch(stripGoComments(string(b)), -1) {
			rel, _ := filepath.Rel(root, f)
			found[m[1]] = append(found[m[1]], filepath.ToSlash(rel))
		}
	}
	return found
}

// Every scope a route gate consults must be a member.
//
// This is the direction that matters for correctness: a gate naming a scope the
// vocabulary does not know is a capability no create path can hand out, so the
// route is closed to every credential. That is how the desktop came to offer
// files:read against a gate spelled files.
func TestEveryRouteGateScopeIsGrantable(t *testing.T) {
	root := repoGoRoot(t)
	found := gatedScopes(t, root)
	if len(found) == 0 {
		t.Fatal("no RequireScope/RequireScopeOrAdmin call was found anywhere in go-server. " +
			"The pattern this test is anchored on has changed shape; until it is taught the " +
			"new one it is blind, and a blind test that passes is worse than no test.")
	}

	var missing []string
	for scope, sites := range found {
		if !IsGrantableScope(scope) {
			missing = append(missing, scope+" (gated at "+strings.Join(sites, ", ")+")")
		}
	}
	sort.Strings(missing)
	if len(missing) > 0 {
		t.Errorf("route gates consult scope(s) that GrantableScopes does not list:\n  %s\n"+
			"No key can ever be minted with one of these, so the gate is closed to every "+
			"credential. Add it to internal/auth/scopes.go, or change the gate.",
			strings.Join(missing, "\n  "))
	}
}

// The reverse direction, as a REPORT rather than a failure.
//
// read, write and manage_users are members that no gate consults: they are
// minted into Perms by a login path, which is the other half of the membership
// rule in scopes.go. Printing them keeps the fact visible without turning a
// deliberate decision into a red build.
func TestReportScopesNoGateConsults(t *testing.T) {
	root := repoGoRoot(t)
	gated := gatedScopes(t, root)
	var ungated []string
	for s := range GrantableScopes {
		if _, ok := gated[s]; !ok {
			ungated = append(ungated, s)
		}
	}
	sort.Strings(ungated)
	t.Logf("grantable but consulted by no route gate: %v (each must be MINTED by a login path; see scopes.go)", ungated)
}

// admin must be grantable, and admin:* must not be -- for as long as nothing
// mints it.
//
// authapi.adminScopes guards both spellings against delegation because
// auth_middleware.go accepts both on an existing key. Accepting a spelling is
// not the same as being able to hand it out: listing admin:* here would make it
// grantable for the first time. If some login path ever starts minting it, this
// test says so instead of letting the vocabulary widen quietly.
func TestAdminSpellingsMintedAreGrantable(t *testing.T) {
	if !IsGrantableScope("admin") {
		t.Error(`"admin" must be grantable: handleLogin mints it for an administrator, ` +
			`so refusing it on create would refuse an administrator a scope they hold`)
	}

	root := repoGoRoot(t)
	minted := false
	for _, f := range goSources(t, root) {
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatalf("reading %s: %v", f, err)
		}
		for _, line := range strings.Split(stripGoComments(string(b)), "\n") {
			// A mint looks like the value inside a []string{...} perms list,
			// not inside a comparison or a guard map.
			if strings.Contains(line, `"admin:*"`) && strings.Contains(line, "[]string{") {
				minted = true
			}
		}
	}
	if minted && !IsGrantableScope("admin:*") {
		t.Error(`something now MINTS "admin:*" into a perms list, but GrantableScopes still ` +
			`excludes it on the grounds that nothing does. Decide: either stop minting it, ` +
			`or add it to scopes.go and accept that it becomes delegable.`)
	}
	if !minted && IsGrantableScope("admin:*") {
		t.Error(`GrantableScopes lists "admin:*", which nothing mints. Listing it makes it ` +
			`grantable for the first time; remove it.`)
	}
}
