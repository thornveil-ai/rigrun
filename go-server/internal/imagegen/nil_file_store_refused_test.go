// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package imagegen

import (
	"bytes"
	"context"
	imagepkg "image"
	"image/png"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// TestANilFileStoreRegistersNoProvider.
//
// cmd/serve/main.go:685 passes nil. Both providers dereference the store at
// the end of a SUCCESSFUL generation, so with a working ComfyUI the server
// answered 200, opened an SSE stream, emitted imagegen_start, and then
// panicked on a nil pointer — after which the recovery middleware appended
// "Internal Server Error" to the open stream.
//
// The service now refuses at construction. An image request gets "provider not
// configured", which is true, instead of a panic mid-stream.
func TestANilFileStoreRegistersNoProvider(t *testing.T) {
	svc := NewService(Config{ComfyUIURL: "http://127.0.0.1:8188", SDWebUIURL: "http://127.0.0.1:7860"}, nil)

	if n := len(svc.providers); n != 0 {
		names := make([]string, 0, n)
		for p := range svc.providers {
			names = append(names, string(p))
		}
		t.Fatalf("%d provider(s) registered with a nil file store: %v.\n\n"+
			"Each one dereferences fileStore at the end of a successful generation "+
			"(comfyui.go:590, sdwebui.go:488), so registering one schedules a nil "+
			"pointer dereference inside an already-open SSE stream.", n, names)
	}
}

// TestANilFileStoreFailsWithAReasonNotAPanic drives the real request path and
// asserts the failure is an error a caller can read, not a panic.
func TestANilFileStoreFailsWithAReasonNotAPanic(t *testing.T) {
	svc := NewService(Config{ComfyUIURL: "http://127.0.0.1:8188"}, nil)

	defer func() {
		if r := recover(); r != nil {
			t.Fatalf("generating with a nil file store PANICKED: %v", r)
		}
	}()

	_, err := svc.Generate(context.Background(), GenerationRequest{Prompt: "a cat", UserID: "user_1"}, nil)
	if err == nil {
		t.Fatal("generating with no configured provider returned no error")
	}
	if !strings.Contains(strings.ToLower(err.Error()), "provider") {
		t.Errorf("error %q does not say a provider is unavailable, which is the true reason", err)
	}
}

// TestP0308CmdServePassesARealFileStore replaces
// TestFileStorerHasNoProductionImplementation, which existed to fail the day
// somebody wrote an implementation. That day is P0-308 and the implementation
// is imagegenapi.UserScopedFileStore, so the assertion inverts: the wiring
// must STAY.
//
// It reads cmd/serve/main.go because this package cannot import the one that
// holds the implementation (imagegenapi imports imagegen). A source read is
// the weaker instrument and is used deliberately for the one thing a unit test
// in this package cannot reach; the behaviour is asserted for real in
// internal/server/imagegenapi/p0_308_user_scoped_images_test.go, which drives
// the store and then reads the file back through the file API's own ownership
// check.
func TestP0308CmdServePassesARealFileStore(t *testing.T) {
	root := goServerRootForImagegenTest(t)
	src, err := os.ReadFile(filepath.Join(root, "cmd", "serve", "main.go"))
	if err != nil {
		t.Fatalf("COULD NOT CHECK: cannot read cmd/serve/main.go: %v", err)
	}
	var code strings.Builder
	for _, line := range strings.Split(string(src), "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		code.WriteString(line)
		code.WriteString("\n")
	}
	body := code.String()
	if strings.Contains(body, "imagegen.NewService(imagegenCfg, nil)") {
		t.Fatal("cmd/serve passes nil to imagegen.NewService again. Wave 50 made that a refusal rather " +
			"than a panic, so the symptom is silent: image generation is simply never available.")
	}
	if !strings.Contains(body, "imagegenapi.NewUserScopedFileStore(") {
		t.Errorf("cmd/serve no longer builds a user-scoped image store, so nothing implements " +
			"imagegen.FileStorer in production and the feature is off.")
	}
	if !strings.Contains(body, "imagegen.NewService(imagegenCfg, igStore)") {
		t.Errorf("cmd/serve builds a store but does not hand it to the service")
	}
}

// TestImageDimensionsComeFromTheImage. comfyui.go set Width: 0, Height: 0 with
// a comment saying "ComfyUI doesn't return dimensions in the history; they
// match the request". Zero is not the request's width, and a workflow need not
// honour the requested size anyway — a latent upscale changes it. The bytes
// were already in hand.
func TestImageDimensionsComeFromTheImage(t *testing.T) {
	src := imagepkg.NewRGBA(imagepkg.Rect(0, 0, 37, 11))
	var buf bytes.Buffer
	if err := png.Encode(&buf, src); err != nil {
		t.Fatalf("COULD NOT CHECK: encoding the fixture: %v", err)
	}

	w, h := imageDimensions(buf.Bytes())
	if w != 37 || h != 11 {
		t.Errorf("imageDimensions = %dx%d, want 37x11 — the dimensions are not being read from the image", w, h)
	}

	// A format this build cannot read reports NOT KNOWN, not a guess.
	if w, h := imageDimensions([]byte("RIFF....WEBPVP8 not really")); w != 0 || h != 0 {
		t.Errorf("an unreadable format reported %dx%d; unknown must stay unknown", w, h)
	}
}

// TestPollProgressEmitsNoFabricatedFraction. The running branch used to emit
// progress = 0.5, forwarded verbatim to the client as an SSE `progress` field,
// so every ComfyUI generation drew a bar frozen at 50%.
func TestPollProgressEmitsNoFabricatedFraction(t *testing.T) {
	root := goServerRootForImagegenTest(t)
	src, err := os.ReadFile(filepath.Join(root, "internal", "imagegen", "comfyui.go"))
	if err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	body := string(src)

	// Strip comments so the paragraph explaining the defect does not satisfy
	// the check that the defect is gone — P0-284's lesson.
	var code strings.Builder
	for _, line := range strings.Split(body, "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		code.WriteString(line)
		code.WriteString("\n")
	}

	if strings.Contains(code.String(), "progress := 0.5") {
		t.Error("comfyui.go still assigns a fabricated 0.5 progress value")
	}
	// The measured 1.0 on completion is real and must stay.
	if !strings.Contains(code.String(), "Progress:   1.0") {
		t.Error("the completion event's Progress: 1.0 is gone; that one was measured")
	}
}

func goServerRootForImagegenTest(t *testing.T) string {
	t.Helper()
	_, self, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("COULD NOT CHECK: runtime.Caller failed")
	}
	dir := filepath.Dir(self)
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatal("COULD NOT CHECK: no go.mod above the test file")
		}
		dir = parent
	}
}
