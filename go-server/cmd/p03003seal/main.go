// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Command p03003seal seals the conversations left plaintext in the LIVE chat
// store.
//
// FINISH.md P0-3003. [[P0-126]] sealed the pre-auth backup and proved it by
// loading 1,595 files through the product's own ChatStore. It did not touch
// the live store, because mutating `~/.rigrun/chat` while the app may be
// running is a larger act than that row authorised. Eight conversations were
// left unsealed there. `ChatStore.decodeStored` reads both forms forever, so
// nothing is broken -- they are simply the only cleartext conversations left
// on the owner's disk, which is the exposure [[P0-4]] was opened to close.
//
// THIS OPERATES ON THE OWNER'S REAL CONVERSATION HISTORY, so the design rule
// is that no step can lose a byte and every step is reversible until the last:
//
//	--plan   read only. Reports the census, and for every plaintext file finds
//	         its counterpart in the sealed backup, decrypts it, and compares
//	         sha256 against the live plaintext. Nothing is written.
//	--apply  copies each PROVEN-EQUAL sealed file from the backup into a
//	         sibling stage directory, reads it back off disk, decrypts it,
//	         compares sha256 to the live plaintext AGAIN, snapshots the
//	         plaintext original into --keep, and only then renames the sealed
//	         file into place.
//
// WHY THE BYTES COME FROM THE BACKUP RATHER THAN FROM A FRESH ENCRYPT.
// Re-encrypting is the obvious move and it is the weaker one. Copying a file
// that ALREADY EXISTS, sealed, in a second location means the operation can be
// stated as an equality that is checked rather than as a transformation that
// is trusted: after the move, live[x] and backup[x] are byte-identical, and
// both decrypt to the sha256 this program recorded from the live plaintext
// before it touched anything. A fresh encrypt produces a third artefact whose
// only witness is the program that made it. If a file has no proven-equal
// counterpart in the backup, this program REFUSES it by name rather than
// falling back to encrypting -- a fallback here would silently convert the
// strong claim into the weak one on exactly the file where it mattered.
//
// Exit 0 clean, 1 the operation is unsafe or failed, 2 COULD NOT CHECK.
package main

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/security"
)

type record struct {
	Name        string `json:"name"`
	PlainSHA256 string `json:"plain_sha256"`
	PlainBytes  int    `json:"plain_bytes"`
	SealedBytes int    `json:"sealed_bytes"`
	SealedFrom  string `json:"sealed_from"`
}

type manifest struct {
	Row       string   `json:"row"`
	WrittenAt string   `json:"written_at"`
	LiveDir   string   `json:"live_dir"`
	BackupDir string   `json:"backup_dir"`
	KeptDir   string   `json:"kept_plaintext_dir"`
	KeyPath   string   `json:"key_path"`
	Note      string   `json:"note"`
	Files     []record `json:"files"`
}

func main() {
	var liveDir, backupDir, keepDir string
	var apply bool
	flag.StringVar(&liveDir, "live", "", "live chat store directory")
	flag.StringVar(&backupDir, "backup", "", "sealed backup directory (source of the ciphertext)")
	flag.StringVar(&keepDir, "keep", "", "directory the plaintext originals are moved into (required with -apply)")
	flag.BoolVar(&apply, "apply", false, "write changes (default is plan-only)")
	flag.Parse()

	if liveDir == "" || backupDir == "" {
		fatal(2, "both -live and -backup are required")
	}
	if apply && keepDir == "" {
		fatal(2, "-apply requires -keep: the plaintext original is never deleted, only moved")
	}

	em, err := security.NewEncryptionManager()
	if err != nil {
		fatal(2, "COULD NOT CHECK: no encryption manager (%v). Nothing was read or written.", err)
	}
	keyPath, _ := security.DefaultKeyPath()

	liveNames, err := jsonFiles(liveDir)
	if err != nil {
		fatal(2, "COULD NOT CHECK: read live dir: %v", err)
	}
	if len(liveNames) == 0 {
		fatal(2, "COULD NOT CHECK: %s holds no conversations. A zero subject is not a pass.", liveDir)
	}

	var plaintext []string
	sealedCount := 0
	for _, n := range liveNames {
		raw, err := os.ReadFile(filepath.Join(liveDir, n))
		if err != nil {
			fatal(2, "COULD NOT CHECK: read %s: %v", n, err)
		}
		if strings.HasPrefix(string(raw), security.EncryptedPrefix) {
			sealedCount++
			continue
		}
		plaintext = append(plaintext, n)
	}
	sort.Strings(plaintext)
	fmt.Printf("census: live=%d sealed=%d plaintext=%d\n", len(liveNames), sealedCount, len(plaintext))

	if len(plaintext) == 0 {
		fmt.Println("Nothing to do: every conversation in the live store is sealed.")
		return
	}

	// PRECONDITION: the loaded key must be THE key. NewEncryptionManager loads
	// a key if one exists and otherwise returns an uninitialised manager, so
	// "a key loaded" and "the key that sealed this store" are different claims.
	// Prove it by opening something the PRODUCT sealed, before anything else.
	proved := ""
	for _, n := range liveNames {
		raw, err := os.ReadFile(filepath.Join(liveDir, n))
		if err != nil || !strings.HasPrefix(string(raw), security.EncryptedPrefix) {
			continue
		}
		plain, err := unseal(em, raw)
		if err != nil {
			fatal(1, "KEY PROOF FAILED on %s: %v -- the loaded key cannot open a conversation "+
				"the product already sealed. Nothing was written.", n, err)
		}
		var probe map[string]interface{}
		if err := json.Unmarshal(plain, &probe); err != nil {
			fatal(1, "KEY PROOF FAILED on %s: decrypted but not JSON (%v). Nothing was written.", n, err)
		}
		proved = n
		break
	}
	if proved == "" {
		fatal(2, "COULD NOT CHECK: no sealed conversation in %s to prove the key against.", liveDir)
	}
	fmt.Printf("key proof: %s decrypts to valid JSON with the loaded master key\n", proved)

	// ------------------------------------------------------------------ plan
	records := make([]record, 0, len(plaintext))
	bodies := make(map[string][]byte, len(plaintext))
	var refused []string
	for _, name := range plaintext {
		plain, err := os.ReadFile(filepath.Join(liveDir, name))
		if err != nil {
			fatal(2, "COULD NOT CHECK: read %s: %v", name, err)
		}
		want := sha(plain)

		src := filepath.Join(backupDir, name)
		sealed, err := os.ReadFile(src)
		if err != nil {
			refused = append(refused, fmt.Sprintf("%s: no counterpart in the backup (%v)", name, err))
			continue
		}
		if !strings.HasPrefix(string(sealed), security.EncryptedPrefix) {
			refused = append(refused, name+": the backup copy is ALSO plaintext, so there is nothing sealed to copy")
			continue
		}
		back, err := unseal(em, sealed)
		if err != nil {
			refused = append(refused, fmt.Sprintf("%s: the backup copy does not decrypt (%v)", name, err))
			continue
		}
		if sha(back) != want {
			refused = append(refused, fmt.Sprintf("%s: the backup copy decrypts to a DIFFERENT conversation "+
				"(%s vs %s). Copying it would overwrite the live version with another one.", name, sha(back)[:16], want[:16]))
			continue
		}
		bodies[name] = sealed
		records = append(records, record{
			Name: name, PlainSHA256: want, PlainBytes: len(plain),
			SealedBytes: len(sealed), SealedFrom: src,
		})
	}

	fmt.Printf("proof: %d/%d plaintext file(s) have a byte-identical sealed counterpart in the backup\n",
		len(bodies), len(plaintext))
	for _, r := range refused {
		fmt.Printf("  REFUSED %s\n", r)
	}
	if len(refused) > 0 {
		fatal(1, "%d file(s) cannot be sealed by copy. This program does NOT fall back to "+
			"re-encrypting them, because that is a weaker claim made silently on exactly the "+
			"files where it matters. Nothing was written.", len(refused))
	}

	if !apply {
		fmt.Println("PLAN ONLY -- nothing written. Re-run with -apply -keep <dir> to seal.")
		return
	}

	// ----------------------------------------------------------------- apply
	if err := os.MkdirAll(keepDir, 0o700); err != nil {
		fatal(1, "make keep dir: %v", err)
	}
	stageDir := liveDir + ".p03003staging"
	if err := os.RemoveAll(stageDir); err != nil {
		fatal(1, "clear stage dir: %v", err)
	}
	if err := os.MkdirAll(stageDir, 0o700); err != nil {
		fatal(1, "make stage dir: %v", err)
	}

	byName := map[string]record{}
	for _, r := range records {
		byName[r.Name] = r
	}

	// 1. Stage the ciphertext.
	for name, body := range bodies {
		if err := os.WriteFile(filepath.Join(stageDir, name), body, 0o600); err != nil {
			fatal(1, "write staged %s: %v -- the live store is untouched", name, err)
		}
	}
	// 2. Read it BACK OFF DISK and verify. The in-memory check cannot see a
	//    truncated write, a full disk, or a filesystem that mangled the bytes,
	//    and those are exactly the failures discovered after the plaintext is
	//    gone.
	verified := 0
	for name := range bodies {
		raw, err := os.ReadFile(filepath.Join(stageDir, name))
		if err != nil {
			fatal(1, "VERIFY FAILED reading staged %s: %v -- the live store is untouched", name, err)
		}
		back, err := unseal(em, raw)
		if err != nil {
			fatal(1, "VERIFY FAILED decrypting staged %s: %v -- the live store is untouched", name, err)
		}
		if sha(back) != byName[name].PlainSHA256 {
			fatal(1, "VERIFY FAILED on staged %s: sha256 mismatch -- the live store is untouched", name)
		}
		verified++
	}
	fmt.Printf("on-disk verify: %d/%d staged files decrypt to the live plaintext's sha256\n", verified, len(bodies))
	if verified != len(bodies) {
		fatal(1, "refusing to continue: %d of %d verified", verified, len(bodies))
	}

	// 3. MOVE the plaintext aside before anything replaces it, then rename the
	//    verified ciphertext into place. os.Rename within a volume is atomic,
	//    so the live path never holds a partial file, and the plaintext is
	//    still on disk in -keep if any of this has to be undone.
	moved := 0
	for name := range bodies {
		if err := copyFile(filepath.Join(liveDir, name), filepath.Join(keepDir, name)); err != nil {
			fatal(1, "KEEP FAILED for %s: %v -- nothing replaced; %d file(s) already done", name, err, moved)
		}
		if err := os.Rename(filepath.Join(stageDir, name), filepath.Join(liveDir, name)); err != nil {
			fatal(1, "MOVE FAILED for %s: %v -- the plaintext original is still in place AND "+
				"copied to %s; remaining staged files are in %s", name, err, keepDir, stageDir)
		}
		moved++
	}
	if err := os.Remove(stageDir); err != nil {
		fmt.Printf("note: stage dir %s not removed: %v\n", stageDir, err)
	}
	fmt.Printf("sealed: %d conversation(s) in the live store; plaintext originals kept in %s\n", moved, keepDir)

	sort.Slice(records, func(i, j int) bool { return records[i].Name < records[j].Name })
	m := manifest{
		Row:       "FINISH.md P0-3003",
		WrittenAt: time.Now().Format(time.RFC3339),
		LiveDir:   liveDir,
		BackupDir: backupDir,
		KeptDir:   keepDir,
		KeyPath:   keyPath,
		Note: "Each file listed here was PLAINTEXT in the live chat store and was replaced by " +
			"the byte-identical sealed copy already present in the backup -- not by a fresh " +
			"encrypt. plain_sha256 is the sha256 of the original plaintext, recorded before " +
			"anything was written and re-checked against the staged ciphertext read back off " +
			"disk. The plaintext originals were COPIED to kept_plaintext_dir, not deleted; " +
			"delete that directory deliberately once the store has been opened in the app.",
		Files: records,
	}
	out, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		fatal(1, "marshal manifest: %v", err)
	}
	// NOT inside liveDir: the chat directory holds conversations and nothing
	// else, and a stray file there is a file every future census has to
	// special-case. p0126seal writes its manifest into the backup it owns;
	// this one owns no directory, so it writes beside the one it kept.
	mp := filepath.Join(keepDir, "SEALED-MANIFEST-p0-3003.json")
	if err := os.WriteFile(mp, out, 0o600); err != nil {
		fatal(1, "write manifest: %v", err)
	}
	fmt.Printf("manifest: %s (%d records)\n", mp, len(records))
}

func copyFile(src, dst string) error {
	b, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	if err := os.WriteFile(dst, b, 0o600); err != nil {
		return err
	}
	back, err := os.ReadFile(dst)
	if err != nil {
		return err
	}
	if sha(back) != sha(b) {
		return fmt.Errorf("the copy at %s does not match %s", dst, src)
	}
	return nil
}

func unseal(em *security.EncryptionManager, body []byte) ([]byte, error) {
	if !strings.HasPrefix(string(body), security.EncryptedPrefix) {
		return nil, fmt.Errorf("missing %s prefix", security.EncryptedPrefix)
	}
	raw, err := base64.StdEncoding.DecodeString(string(body[len(security.EncryptedPrefix):]))
	if err != nil {
		return nil, err
	}
	return em.Decrypt(raw)
}

func jsonFiles(dir string) ([]string, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	var out []string
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		if strings.HasPrefix(e.Name(), "SEALED-MANIFEST") {
			continue
		}
		out = append(out, e.Name())
	}
	sort.Strings(out)
	return out, nil
}

func sha(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func fatal(code int, format string, args ...interface{}) {
	fmt.Fprintf(os.Stderr, "[p03003seal] "+format+"\n", args...)
	os.Exit(code)
}
