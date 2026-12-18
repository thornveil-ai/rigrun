package updater

// FINISH.md P0-2724 / P0-2980.
//
// THE ROUND TRIP THAT ROW ASKED FOR. The Go self-updater matches a release
// asset by NAME. The names that actually exist on a release are the ones
// `.github/workflows/release.yml` writes. Every previous check of this
// compared one hand-written constant against another hand-written constant --
// `cmd/installer/installer.go` did exactly that in a comment, and was wrong
// about BOTH of the two names it compared, because a third name is the one
// that ships.
//
// So this test does not assert a string. It PARSES the workflow, expands the
// same shell template the workflow expands, and asks whether the name the
// updater looks for is in the set the workflow will have produced. Rename the
// artefact in the workflow and this fails on that commit, rather than on the
// first release nobody can install.
//
// WHAT THIS CANNOT SEE, stated rather than left to be assumed: it reads the
// workflow at HEAD, not a real GitHub release, so it proves the two halves of
// THIS repository agree and nothing more. It cannot prove the upload step ran.
// It says nothing about the ELECTRON updater's assets (`latest.yml` and the
// installer), which electron-builder produces in a different job -- those are
// P0-2723's seven preconditions and need a published release to check.

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"
)

const releaseWorkflowRelPath = "../../../.github/workflows/release.yml"

func readReleaseWorkflow(t *testing.T) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Clean(releaseWorkflowRelPath))
	if err != nil {
		// COULD NOT CHECK, not "passes". The workflow is tracked; its absence
		// is a finding of its own, so this is fatal rather than skipped.
		t.Fatalf("COULD NOT CHECK: release.yml unreadable at %s: %v\n"+
			"This test derives asset names from the workflow deliberately. "+
			"If the workflow moved, move this path with it -- do not delete the test.",
			releaseWorkflowRelPath, err)
	}
	return string(raw)
}

// serverAssetNamesFromWorkflow expands the cross-compile loop in release.yml
// into the literal asset basenames the `server` job writes into `dist/`.
func serverAssetNamesFromWorkflow(t *testing.T) []string {
	t.Helper()
	text := readReleaseWorkflow(t)

	loop := regexp.MustCompile(`for platform in ([^;]+); do`).FindStringSubmatch(text)
	if loop == nil {
		t.Fatalf("COULD NOT CHECK: no `for platform in ...; do` loop in %s", releaseWorkflowRelPath)
	}
	platforms := strings.Fields(loop[1])
	if len(platforms) == 0 {
		t.Fatalf("COULD NOT CHECK: the platform loop in %s expanded to nothing", releaseWorkflowRelPath)
	}

	out := regexp.MustCompile(`OUT="dist/([^"]+)"`).FindStringSubmatch(text)
	if out == nil {
		t.Fatalf("COULD NOT CHECK: no OUT=\"dist/...\" assignment in %s", releaseWorkflowRelPath)
	}
	tmpl := out[1]

	names := make([]string, 0, len(platforms))
	for _, p := range platforms {
		goos, goarch, ok := strings.Cut(p, "/")
		if !ok {
			t.Fatalf("COULD NOT CHECK: platform %q in %s is not GOOS/GOARCH", p, releaseWorkflowRelPath)
		}
		ext := ""
		if goos == "windows" {
			ext = ".exe"
		}
		names = append(names, strings.NewReplacer(
			"${GOOS}", goos,
			"${GOARCH}", goarch,
			"${EXT}", ext,
		).Replace(tmpl))
	}
	return names
}

// checksumFileNameFromWorkflow reads the checksum list name the publish job
// creates, rather than trusting the constant sitting beside it in Go.
func checksumFileNameFromWorkflow(t *testing.T) string {
	t.Helper()
	m := regexp.MustCompile(`(?m)^\s*:\s*>\s*(\S+\.txt)\s*$`).FindStringSubmatch(readReleaseWorkflow(t))
	if m == nil {
		t.Fatalf("COULD NOT CHECK: no `: > <name>.txt` checksum-list creation in %s", releaseWorkflowRelPath)
	}
	return m[1]
}

func TestPlatformAssetNameIsAnAssetTheReleaseWorkflowProduces(t *testing.T) {
	produced := serverAssetNamesFromWorkflow(t)
	want := platformAssetName()
	for _, name := range produced {
		if name == want {
			return
		}
	}
	t.Fatalf("the updater looks for %q on %s/%s and release.yml publishes none of:\n  %s\n"+
		"CheckForUpdate therefore leaves DownloadURL empty and DownloadUpdate returns "+
		"no-matching-asset on every release this workflow will ever cut.",
		want, runtime.GOOS, runtime.GOARCH, strings.Join(produced, "\n  "))
}

// Every platform the workflow builds must be reachable by an updater running
// ON that platform, not only by one running on this test host. Without this a
// Windows-only run certifies a matcher that is broken for Linux users.
func TestEveryPublishedServerAssetIsReachableByTheUpdater(t *testing.T) {
	produced := serverAssetNamesFromWorkflow(t)
	set := make(map[string]bool, len(produced))
	for _, n := range produced {
		set[n] = true
	}
	var missing []string
	for _, pair := range [][2]string{
		{"linux", "amd64"}, {"linux", "arm64"},
		{"darwin", "amd64"}, {"darwin", "arm64"},
		{"windows", "amd64"}, {"windows", "arm64"},
	} {
		n := platformAssetNameFor(pair[0], pair[1])
		if !set[n] {
			missing = append(missing, fmt.Sprintf("%s/%s -> %q", pair[0], pair[1], n))
		}
	}
	if len(missing) > 0 {
		t.Fatalf("the updater asks for names release.yml does not publish:\n  %s\npublished: %s",
			strings.Join(missing, "\n  "), strings.Join(produced, ", "))
	}
}

func TestChecksumAssetNameMatchesTheReleaseWorkflow(t *testing.T) {
	want := checksumFileNameFromWorkflow(t)
	if checksumAssetName != want {
		t.Fatalf("the updater looks for checksum list %q; release.yml publishes %q, "+
			"so ChecksumURL is always empty and a downloaded update can never be verified",
			checksumAssetName, want)
	}
}
