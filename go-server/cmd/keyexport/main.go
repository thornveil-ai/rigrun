// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// keyexport -- take the RAW master key out of the platform key store, and put
// a raw key back into one.
//
// FINISH.md P0-3002. On Windows `master.key` is a DPAPI blob: it is encrypted
// to one Windows account on one machine. Copying that file to a USB stick
// produces something that restores NOWHERE ELSE, and `EnsureInitialized`
// refuses to mint a replacement -- correctly, because a new key would make
// every existing conversation permanently unreadable. So the file-level backup
// everyone reaches for first protects against accidental deletion and not
// against losing the disk, which is the failure the row is about.
//
// The portable secret is the RAW key underneath. This prints it to a FILE,
// never to stdout, because a terminal is scrollback, a log and a screen share.
//
// -import is what makes -export verifiable rather than hopeful: it takes the
// raw key and Store()s it, which re-protects it under WHATEVER account is
// running, producing a DIFFERENT blob that decrypts the SAME conversations.
// That is exactly the restore a new machine performs, so running both halves
// against a scratch profile proves the escrowed material is sufficient.
//
// THIS IS NOT A SHIPPED FEATURE. It is a recovery tool run deliberately by the
// owner. A reviewed version belongs behind an explicit command with a warning
// and an audit record; see the row.
package main

import (
	"encoding/hex"
	"flag"
	"fmt"
	"os"
	"strings"

	"github.com/thornveil-ai/rigrun/internal/security"
)

func fatal(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "[keyexport] "+format+"\n", args...)
	os.Exit(1)
}

func main() {
	var exportTo, importFrom string
	flag.StringVar(&exportTo, "export", "",
		"write the RAW master key, hex-encoded, to this file (never to stdout)")
	flag.StringVar(&importFrom, "import", "",
		"read a hex-encoded raw master key from this file and Store() it in the platform key store")
	flag.Parse()

	if (exportTo == "") == (importFrom == "") {
		fatal("exactly one of -export or -import is required")
	}

	ks, err := security.NewKeyStore()
	if err != nil {
		fatal("COULD NOT CHECK: no key store (%v). Nothing was read or written.", err)
	}

	if exportTo != "" {
		raw, err := ks.Retrieve()
		if err != nil {
			fatal("COULD NOT CHECK: the key store would not release the key (%v).\n"+
				"On Windows that means DPAPI refused -- a different account, a different\n"+
				"machine, or rotated credentials. Nothing was written.", err)
		}
		if len(raw) == 0 {
			fatal("the key store returned an EMPTY key. Refusing to write it: an empty\n" +
				"escrow file is indistinguishable from a full one at restore time.")
		}
		// 0600, and the caller is told the length rather than the value.
		if err := os.WriteFile(exportTo, []byte(hex.EncodeToString(raw)+"\n"), 0o600); err != nil {
			fatal("write %s: %v", exportTo, err)
		}
		fmt.Printf("wrote %d bytes of raw key material, hex-encoded, to %s\n", len(raw), exportTo)
		fmt.Println("the VALUE was not printed; it is in that file and nowhere else in this run")
		return
	}

	b, err := os.ReadFile(importFrom)
	if err != nil {
		fatal("read %s: %v", importFrom, err)
	}
	raw, err := hex.DecodeString(strings.TrimSpace(string(b)))
	if err != nil {
		fatal("%s is not hex-encoded key material: %v", importFrom, err)
	}
	if len(raw) == 0 {
		fatal("%s decoded to zero bytes. Refusing to store an empty key.", importFrom)
	}
	if err := ks.Store(raw); err != nil {
		fatal("the key store refused the key (%v). Nothing was changed.", err)
	}
	fmt.Printf("stored %d bytes of raw key material in the platform key store\n", len(raw))
	fmt.Println("on Windows this is a NEW DPAPI blob, protected to the account running now")
}
