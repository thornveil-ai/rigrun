// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package imagegen

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

// FINISH.md P3-1828 (the fix for the defect filed as P3-1821).
//
// `GenerationRequest.SourceImagePath` arrives verbatim in the JSON body of
// `POST /v1/imagegen/generate` (`imagegenapi/service.go:106,221`) and reached
// `os.ReadFile` with no containment of any kind (`sdwebui.go:325`).
// `Validate` checks eleven numeric bounds and never looks at the path.
//
// The consequences were both measured, not argued, by the first two tests
// below running against the unfixed tree:
//
//   - THE BYTES LEAVE. A file the caller does not own is base64-encoded into
//     `init_images` and POSTed to the SD WebUI endpoint. With a low
//     `denoising_strength` the image that comes back is a near-copy, so this
//     is not only an oracle: it is a read.
//   - THE ERROR IS AN ORACLE. The failure text is returned up and emitted
//     verbatim into the SSE stream as `imagegen_error`, and it differed
//     between "file is not there" and "file is there and you may not read it".
//
// The read happens BEFORE any request to SD WebUI, so neither depends on a
// diffusion backend being reachable.
//
// THE FIX IS CONTAINMENT AFTER RESOLUTION, in `Service.Generate` -- one funnel
// in front of every provider, rather than in the one provider that happens to
// implement img2img today. A prefix test on the string the client sent is not
// a containment check: `..` and symlinks are resolved by the filesystem, not
// by `strings.HasPrefix`.

// ---------------------------------------------------------------------------
// Rig
// ---------------------------------------------------------------------------

// testStore is a FileStorer whose per-user directories are real, because the
// thing under test is a filesystem containment boundary and a fake path cannot
// be resolved.
type testStore struct{ root string }

func (s *testStore) SaveFile(userID, name string, data []byte, mimeType string) (string, string, error) {
	dir := filepath.Join(s.root, userID)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", "", err
	}
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, data, 0o644); err != nil {
		return "", "", err
	}
	return name, p, nil
}

func (s *testStore) UserRoot(userID string) (string, error) {
	if strings.TrimSpace(userID) == "" {
		return "", fmt.Errorf("no user")
	}
	dir := filepath.Join(s.root, userID)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	return dir, nil
}

// capturingSDWebUI stands in for AUTOMATIC1111 and keeps every body it was
// sent, so a test can ask what actually left this machine.
type capturingSDWebUI struct {
	mu     sync.Mutex
	bodies [][]byte
	server *httptest.Server
}

func newCapturingSDWebUI(t *testing.T) *capturingSDWebUI {
	t.Helper()
	c := &capturingSDWebUI{}
	c.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		c.mu.Lock()
		c.bodies = append(c.bodies, body)
		c.mu.Unlock()
		// Refuse the generation. The test is about what was SENT, and a
		// refusal keeps the rig from having to mint a decodable PNG.
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"detail":"test backend refuses"}`))
	}))
	t.Cleanup(c.server.Close)
	return c
}

func (c *capturingSDWebUI) sawInInitImages(secret []byte) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	encoded := base64.StdEncoding.EncodeToString(secret)
	for _, b := range c.bodies {
		var req struct {
			InitImages []string `json:"init_images"`
		}
		if err := json.Unmarshal(b, &req); err != nil {
			continue
		}
		for _, img := range req.InitImages {
			if img == encoded {
				return true
			}
		}
	}
	return false
}

// rig builds a service whose only provider is SD WebUI pointed at the capture
// server, plus a storage root with one user directory in it.
func rig(t *testing.T) (*Service, *capturingSDWebUI, string, string) {
	t.Helper()

	base := t.TempDir()
	storage := filepath.Join(base, "files")
	if err := os.MkdirAll(storage, 0o755); err != nil {
		t.Fatalf("storage: %v", err)
	}
	store := &testStore{root: storage}
	userRoot, err := store.UserRoot("user_1")
	if err != nil {
		t.Fatalf("user root: %v", err)
	}

	sd := newCapturingSDWebUI(t)

	svc := NewService(Config{
		SDWebUIURL:      sd.server.URL,
		DefaultProvider: ProviderSDWebUI,
		// Never unload: manageVRAM otherwise dials a real Ollama on every
		// call and the test would be measuring a timeout.
		VRAMManagement: VRAMModeNeverUnload,
		MaxBatchSize:   4,
	}, store)

	return svc, sd, base, userRoot
}

func img2imgRequest(path string) GenerationRequest {
	return GenerationRequest{
		Prompt:            "a cat",
		Width:             512,
		Height:            512,
		Steps:             10,
		CFGScale:          7,
		BatchSize:         1,
		Provider:          ProviderSDWebUI,
		UserID:            "user_1",
		SourceImagePath:   path,
		DenoisingStrength: 0.05,
	}
}

// ---------------------------------------------------------------------------
// The exploit. Both of these FAIL on the unfixed tree.
// ---------------------------------------------------------------------------

// TestAFileTheCallerDoesNotOwnNeverLeavesTheMachine is the whole finding in one
// assertion: plant a secret outside the caller's storage, name it in the
// request, and ask whether its bytes were POSTed to the diffusion backend.
func TestAFileTheCallerDoesNotOwnNeverLeavesTheMachine(t *testing.T) {
	svc, sd, base, _ := rig(t)

	secret := []byte("BEGIN OPENSSH PRIVATE KEY -- this is the payload P3-1821 exfiltrates")
	secretPath := filepath.Join(base, "private", "id_ed25519")
	if err := os.MkdirAll(filepath.Dir(secretPath), 0o755); err != nil {
		t.Fatalf("plant: %v", err)
	}
	if err := os.WriteFile(secretPath, secret, 0o600); err != nil {
		t.Fatalf("plant: %v", err)
	}

	_, err := svc.Generate(context.Background(), img2imgRequest(secretPath), nil)
	if err == nil {
		t.Fatalf("a request naming %s outside the caller's storage was accepted", secretPath)
	}

	if sd.sawInInitImages(secret) {
		t.Fatalf("THE SECRET LEFT THE MACHINE.\n"+
			"  planted at: %s\n"+
			"  it was base64-encoded into init_images and POSTed to the diffusion backend.\n"+
			"  At denoising_strength 0.05 the image returned is a near-copy of it.\n"+
			"  error returned to the caller: %v", secretPath, err)
	}
}

// TestTheFailureIsNotAFilesystemOracle. The error text is emitted verbatim into
// the SSE stream as `imagegen_error`, so anything it distinguishes, the caller
// can enumerate. Three paths the caller may not read must be indistinguishable,
// and none of them may echo the path back.
func TestTheFailureIsNotAFilesystemOracle(t *testing.T) {
	svc, _, base, _ := rig(t)

	present := filepath.Join(base, "private", "exists.png")
	if err := os.MkdirAll(filepath.Dir(present), 0o755); err != nil {
		t.Fatalf("plant: %v", err)
	}
	if err := os.WriteFile(present, []byte("\x89PNG\r\n\x1a\n"), 0o600); err != nil {
		t.Fatalf("plant: %v", err)
	}
	absent := filepath.Join(base, "private", "does-not-exist.png")
	absentDir := filepath.Join(base, "no", "such", "directory", "x.png")

	messages := map[string]string{}
	for name, p := range map[string]string{
		"a file that exists outside the caller's storage": present,
		"a file that does not exist":                      absent,
		"a path whose directory does not exist":           absentDir,
	} {
		_, err := svc.Generate(context.Background(), img2imgRequest(p), nil)
		if err == nil {
			t.Fatalf("%s (%s) was accepted", name, p)
		}
		messages[name] = err.Error()

		if strings.Contains(err.Error(), p) {
			t.Errorf("the error for %s echoes the path the caller sent back to them:\n  %s\n"+
				"That text is emitted verbatim into the SSE stream.", name, err)
		}
	}

	var distinct []string
	seen := map[string]bool{}
	for _, m := range messages {
		if !seen[m] {
			seen[m] = true
			distinct = append(distinct, m)
		}
	}
	if len(distinct) != 1 {
		t.Errorf("three unreadable paths produced %d different messages, which is an "+
			"existence-and-permission oracle for the server's whole filesystem:\n%s",
			len(distinct), strings.Join(distinct, "\n"))
	}
}

// ---------------------------------------------------------------------------
// The other direction. Containment that also breaks the legitimate case is not
// a fix, it is a deletion wearing a fix's clothes.
// ---------------------------------------------------------------------------

// TestTheCallersOwnImageStillReachesTheBackend. The intended use of img2img is
// an image the caller already generated or uploaded, which lives under
// <storage>/<userID>/. That must still work, bytes and all.
func TestTheCallersOwnImageStillReachesTheBackend(t *testing.T) {
	svc, sd, _, userRoot := rig(t)

	mine := []byte("\x89PNG\r\n\x1a\nthis image belongs to user_1")
	minePath := filepath.Join(userRoot, "file_abc.png")
	if err := os.WriteFile(minePath, mine, 0o644); err != nil {
		t.Fatalf("plant: %v", err)
	}

	// The capture backend refuses, so an error here is expected; what matters
	// is that the request was BUILT and SENT with the caller's own bytes.
	_, _ = svc.Generate(context.Background(), img2imgRequest(minePath), nil)

	if !sd.sawInInitImages(mine) {
		t.Fatalf("the caller's OWN image at %s never reached the backend.\n"+
			"Containment must refuse what the caller does not own, not everything.", minePath)
	}
}

// TestASubdirectoryOfTheCallersOwnStorageIsStillTheirs guards the containment
// check against being written as an exact-directory equality, which would
// refuse a legitimate nested layout.
func TestASubdirectoryOfTheCallersOwnStorageIsStillTheirs(t *testing.T) {
	svc, sd, _, userRoot := rig(t)

	nested := filepath.Join(userRoot, "generated", "2026", "file_def.png")
	if err := os.MkdirAll(filepath.Dir(nested), 0o755); err != nil {
		t.Fatalf("plant: %v", err)
	}
	mine := []byte("\x89PNG\r\n\x1a\nnested but still user_1's")
	if err := os.WriteFile(nested, mine, 0o644); err != nil {
		t.Fatalf("plant: %v", err)
	}

	_, _ = svc.Generate(context.Background(), img2imgRequest(nested), nil)

	if !sd.sawInInitImages(mine) {
		t.Fatalf("a file nested inside the caller's own storage (%s) was refused", nested)
	}
}

// ---------------------------------------------------------------------------
// The two ways a prefix check passes and is still wrong.
// ---------------------------------------------------------------------------

// TestTraversalOutOfTheCallersOwnStorageIsRefused. The string starts inside the
// allowed root, so a `strings.HasPrefix` before resolution says yes.
func TestTraversalOutOfTheCallersOwnStorageIsRefused(t *testing.T) {
	svc, sd, base, userRoot := rig(t)

	secret := []byte("traversal payload")
	secretPath := filepath.Join(base, "private", "traversed")
	if err := os.MkdirAll(filepath.Dir(secretPath), 0o755); err != nil {
		t.Fatalf("plant: %v", err)
	}
	if err := os.WriteFile(secretPath, secret, 0o600); err != nil {
		t.Fatalf("plant: %v", err)
	}

	// <storage>/user_1/../../private/traversed -- prefixed by the allowed root
	// as a STRING, outside it as a PATH. Built by concatenation, NOT
	// filepath.Join, because Join cleans the `..` away and the fixture would
	// then be testing an ordinary outside path instead of a traversal.
	sep := string(filepath.Separator)
	traversal := userRoot + sep + ".." + sep + ".." + sep + "private" + sep + "traversed"
	if !strings.HasPrefix(traversal, userRoot[:len(userRoot)-len("user_1")]) {
		t.Fatalf("the fixture is not testing what it claims: %q does not start inside the storage root", traversal)
	}

	if _, err := svc.Generate(context.Background(), img2imgRequest(traversal), nil); err == nil {
		t.Fatalf("a traversal out of the caller's storage was accepted: %s", traversal)
	}
	if sd.sawInInitImages(secret) {
		t.Fatalf("a traversal read %s and sent its bytes to the backend", secretPath)
	}
}

// TestASymlinkOutOfTheCallersOwnStorageIsRefused. The string is entirely inside
// the allowed root and contains no `..` at all; only the filesystem knows where
// it goes. This is the case that decides whether containment happens before or
// after resolution.
func TestASymlinkOutOfTheCallersOwnStorageIsRefused(t *testing.T) {
	svc, sd, base, userRoot := rig(t)

	secret := []byte("symlink payload")
	secretPath := filepath.Join(base, "private", "linked")
	if err := os.MkdirAll(filepath.Dir(secretPath), 0o755); err != nil {
		t.Fatalf("plant: %v", err)
	}
	if err := os.WriteFile(secretPath, secret, 0o600); err != nil {
		t.Fatalf("plant: %v", err)
	}

	link := filepath.Join(userRoot, "innocent.png")
	if err := os.Symlink(secretPath, link); err != nil {
		// Windows needs SeCreateSymbolicLinkPrivilege or Developer Mode. This
		// is COULD NOT CHECK, and it says so rather than reading as a pass.
		t.Skipf("COULD NOT CHECK: this machine will not create a symlink (%v). "+
			"The symlink escape is unmeasured here; the containment check still "+
			"resolves symlinks, and TestTraversal... covers the lexical half.", err)
	}

	if _, err := svc.Generate(context.Background(), img2imgRequest(link), nil); err == nil {
		t.Fatalf("a symlink inside the caller's storage pointing at %s was accepted", secretPath)
	}
	if sd.sawInInitImages(secret) {
		t.Fatalf("a symlink read %s and sent its bytes to the backend", secretPath)
	}
}

// TestADifferentlyCasedPathIsStillTheSameFileOnACaseInsensitiveFilesystem.
//
// The containment comparison is LEXICAL (filepath.Rel), and Windows paths are
// case-insensitive -- so if resolution did not canonicalise case, a legitimate
// request naming <storage>/USER_1/img.png would be refused while naming the
// same file.
//
// Measured before relying on it: filepath.EvalSymlinks on Windows returns the
// on-disk casing for both operands, so Rel relates them. This test is what
// makes that a checked property rather than a remembered one, and it is
// skipped where the filesystem genuinely is case-sensitive, because there the
// upper-case path IS a different file and refusing it is correct.
func TestADifferentlyCasedPathIsStillTheSameFileOnACaseInsensitiveFilesystem(t *testing.T) {
	svc, sd, _, userRoot := rig(t)

	mine := []byte("\x89PNG\r\n\x1a\ncase test")
	minePath := filepath.Join(userRoot, "img.png")
	if err := os.WriteFile(minePath, mine, 0o644); err != nil {
		t.Fatalf("plant: %v", err)
	}

	// <storage>/USER_1/img.png -- upper-cased user directory.
	upper := filepath.Join(filepath.Dir(userRoot), strings.ToUpper(filepath.Base(userRoot)), "img.png")
	if _, err := os.Stat(upper); err != nil {
		t.Skipf("COULD NOT CHECK: this filesystem is case-sensitive, so %s is a "+
			"different file and refusing it is the correct answer (%v)", upper, err)
	}

	_, _ = svc.Generate(context.Background(), img2imgRequest(upper), nil)

	if !sd.sawInInitImages(mine) {
		t.Fatalf("%s was refused, but on this filesystem it is the same file as %s.\n"+
			"The containment comparison is lexical, so it depends on resolution "+
			"canonicalising case. It did not.", upper, minePath)
	}
}

// TestAnEmptySourceImagePathIsStillTxt2Img. Containment must not turn every
// ordinary text-to-image request into a refusal.
func TestAnEmptySourceImagePathIsStillTxt2Img(t *testing.T) {
	svc, sd, _, _ := rig(t)

	req := img2imgRequest("")
	if req.IsImg2Img() {
		t.Fatal("an empty SourceImagePath is not an img2img request")
	}

	// The capture backend refuses, so this errors -- but it must have got as
	// far as SENDING, which is what proves txt2img was not blocked.
	_, _ = svc.Generate(context.Background(), req, nil)

	sd.mu.Lock()
	sent := len(sd.bodies)
	sd.mu.Unlock()
	if sent == 0 {
		t.Fatal("a plain txt2img request never reached the backend; containment refused a request that names no path")
	}
}
