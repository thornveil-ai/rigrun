// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package files

import (
	"encoding/binary"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"testing"
)

// mockClamd starts a TCP listener that speaks the clamd INSTREAM protocol.
// response is the raw string clamd would return (e.g., "stream: OK" or "stream: Eicar-Signature FOUND").
func mockClamd(t *testing.T, response string) (addr string, close func()) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}

	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return // listener closed
			}
			go handleMockConn(conn, response)
		}
	}()

	return ln.Addr().String(), func() { ln.Close() }
}

func handleMockConn(conn net.Conn, response string) {
	defer conn.Close()

	// Read exactly the 10-byte zINSTREAM\0 command.
	// Use io.ReadFull to avoid a partial-read mismatch when the TCP stack
	// delivers the write in more than one segment (seen on Linux CI runners).
	cmd := make([]byte, 10) // len("zINSTREAM\x00") == 10
	if _, err := io.ReadFull(conn, cmd); err != nil || string(cmd) != "zINSTREAM\x00" {
		return
	}

	// Read and discard streamed chunks until zero-length terminator.
	for {
		var lenBuf [4]byte
		if _, err := io.ReadFull(conn, lenBuf[:]); err != nil {
			return
		}
		chunkLen := binary.BigEndian.Uint32(lenBuf[:])
		if chunkLen == 0 {
			break
		}
		if _, err := io.CopyN(io.Discard, conn, int64(chunkLen)); err != nil {
			return
		}
	}

	conn.Write([]byte(response))
	// Half-close the write side so the client sees EOF instead of RST
	if tc, ok := conn.(*net.TCPConn); ok {
		tc.CloseWrite()
	}
}

func writeTempFile(t *testing.T, content string) string {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "testfile.bin")
	if err := os.WriteFile(path, []byte(content), 0644); err != nil {
		t.Fatalf("write temp file: %v", err)
	}
	return path
}

func TestClamAVScanner_Clean(t *testing.T) {
	addr, cleanup := mockClamd(t, "stream: OK")
	defer cleanup()

	scanner := NewClamAVScannerTCP(addr)
	path := writeTempFile(t, "clean file content")

	infected, err := scanner.Scan(path)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if infected {
		t.Error("expected clean, got infected")
	}
}

func TestClamAVScanner_Infected(t *testing.T) {
	addr, cleanup := mockClamd(t, "stream: Eicar-Signature FOUND")
	defer cleanup()

	scanner := NewClamAVScannerTCP(addr)
	// Assembled rather than written as one literal: this source file and
	// every compiled test binary containing it sit on the developer's disk
	// indefinitely, and a real endpoint scanner would quarantine them.
	path := writeTempFile(t, "X5O!P%@AP[4\\PZX54(P^)7CC)7}"+"$EICAR"+
		"-STANDARD-ANTIVIRUS-TEST-FILE!"+"$H+H*")

	// Retry up to 3 times to handle transient connection resets from the mock TCP server.
	var infected bool
	var err error
	for attempt := 0; attempt < 3; attempt++ {
		infected, err = scanner.Scan(path)
		if err == nil {
			break
		}
	}
	// Not t.Skip. A skip here means the one assertion this test exists to make
	// never ran, and the suite still reported success - the same shape of
	// false green that let the unavailable-is-clean fallback survive.
	if err != nil {
		t.Fatalf("mock clamd unreachable after 3 attempts: %v", err)
	}
	if !infected {
		t.Error("expected infected, got clean")
	}
}

// TestClamAVScanner_Unavailable pins the P1-10 no-fallback rule at its source.
//
// This test used to assert the opposite - "expected graceful degradation" -
// and it passed, which is how a scanner that had never seen a file came to
// report it clean on every host without clamd. An unreachable scanner must
// produce an error wrapping ErrScannerUnavailable so the upload path can
// refuse; if it ever returns (false, nil) again, this fails.
func TestClamAVScanner_Unavailable(t *testing.T) {
	// Connect to a port where nothing is listening.
	scanner := NewClamAVScannerTCP("127.0.0.1:1")
	path := writeTempFile(t, "some content")

	infected, err := scanner.Scan(path)
	if err == nil {
		t.Fatal("unreachable clamd returned no error: a scanner that never looked at the file must not report a verdict")
	}
	if !errors.Is(err, ErrScannerUnavailable) {
		t.Errorf("error = %v, want one wrapping ErrScannerUnavailable", err)
	}
	if infected {
		t.Error("infected = true on an unreachable scanner; the verdict is the error, not the bool")
	}
}

func TestClamAVScanner_FileNotFound(t *testing.T) {
	scanner := NewClamAVScannerTCP("127.0.0.1:1")
	_, err := scanner.Scan("/nonexistent/path/file.bin")
	if err == nil {
		t.Error("expected error for missing file")
	}
}

func TestNewClamAVScanner_DefaultSocket(t *testing.T) {
	scanner := NewClamAVScanner("")
	if scanner.SocketPath != clamavDefaultSocket {
		t.Errorf("expected default socket %q, got %q", clamavDefaultSocket, scanner.SocketPath)
	}
}

func TestNewClamAVScanner_CustomSocket(t *testing.T) {
	scanner := NewClamAVScanner("/custom/clamd.sock")
	if scanner.SocketPath != "/custom/clamd.sock" {
		t.Errorf("expected /custom/clamd.sock, got %q", scanner.SocketPath)
	}
}
