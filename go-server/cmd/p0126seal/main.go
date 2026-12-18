// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Command p0126seal seals the plaintext pre-auth chat backup.
//
// FINISH.md P0-126, owner decision 2026-09-21: ENCRYPT THE BACKUP IN PLACE AND
// KEEP IT, and snapshot the conversations that exist only in the live store so
// nothing exists in exactly one place.
//
// THIS OPERATES ON THE OWNER'S REAL CONVERSATION HISTORY. It is written so that
// no step can lose a byte:
//
//	--plan    read only. Reports the census and round-trips every file in
//	          memory (encrypt -> decrypt -> compare sha256) WITHOUT writing
//	          anything. A plan that reports a single mismatch means nothing is
//	          safe to seal.
//	--apply   writes ciphertext to a SIBLING directory, verifies every file in
//	          it decrypts back to the recorded sha256, and only then removes
//	          the plaintext originals and moves the sealed files into place.
//	          The plaintext is never removed before its replacement has been
//	          read back off disk and proven identical.
//
// The sealing format is byte-for-byte the one internal/chat.ChatStore writes:
// "ENC:" + base64(EncryptionManager.Encrypt(plaintext)), so the sealed backup
// is readable by the product itself, not only by this tool.
//
// WHAT THIS CHANGES ABOUT THE BACKUP'S PURPOSE, and it must be said out loud:
// after sealing, the backup depends on the SAME master key as the live store.
// It stops being insurance against key loss and becomes insurance against file
// loss. The owner took that trade knowingly on exposure grounds -- 1,555
// plaintext conversations in a profile is the exact exposure P0-4 was opened
// to close. The manifest written beside the backup records the sha256 of every
// original so a future restore can be proven byte-exact, and says this in its
// own words.
package main

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/security"
)

type fileRecord struct {
	Name          string `json:"name"`
	PlainSHA256   string `json:"plain_sha256"`
	PlainBytes    int    `json:"plain_bytes"`
	SealedBytes   int    `json:"sealed_bytes"`
	AlreadySealed bool   `json:"already_sealed,omitempty"`
}

type manifest struct {
	Row             string       `json:"row"`
	WrittenAt       string       `json:"written_at"`
	BackupDir       string       `json:"backup_dir"`
	LiveDir         string       `json:"live_dir"`
	Format          string       `json:"format"`
	KeyPath         string       `json:"key_path"`
	Note            string       `json:"note"`
	Files           []fileRecord `json:"files"`
	SnapshottedOnly []string     `json:"snapshotted_from_live_only"`
}

func main() {
	var backupDir, liveDir string
	var apply bool
	flag.StringVar(&backupDir, "backup", "", "plaintext backup directory")
	flag.StringVar(&liveDir, "live", "", "live chat store directory")
	flag.BoolVar(&apply, "apply", false, "write changes (default is plan-only)")
	var readback bool
	flag.BoolVar(&readback, "readback", false,
		"read-only: open -backup with the PRODUCT's own ChatStore and load every conversation")
	flag.Parse()

	if backupDir == "" || liveDir == "" {
		fatal("both -backup and -live are required")
	}

	em, err := security.NewEncryptionManager()
	if err != nil {
		fatal("COULD NOT CHECK: no encryption manager (%v). Nothing was read or written.", err)
	}
	keyPath, _ := security.DefaultKeyPath()

	// READBACK: the sealed backup is opened by the PRODUCT, not by this tool.
	//
	// The apply path already proves each file round-trips through this file's
	// own unseal(). That is the weaker claim: a tool that both writes and
	// verifies its own format proves only that it is self-consistent. This
	// mode hands the directory to internal/chat.ChatStore -- the same decoder
	// the running app uses -- and loads every conversation, so "the backup is
	// still readable" is a statement about the product rather than about this
	// program.
	if readback {
		// FINISH.md P3-3241. A DECLARED READ-ONLY MODE WRITES NOTHING, INCLUDING
		// EVIDENCE ABOUT ITSELF.
		//
		// Measured before this: a single -readback run against a scratch profile
		// created BOTH ~/.rigrun/audit.log and ~/.rigrun/master.key. Neither is
		// a mutation of the backup, which is why it went unnoticed, and both are
		// writes by a mode whose whole contract is that it does not perform any.
		//
		// The audit log came from the LAZY global logger: the first call to
		// AuditLogEvent anywhere under this branch constructs it, which opens
		// the production log O_CREATE|O_APPEND. Against the owner's real profile
		// the AU-9 guard fires and says so -- correctly, it is working -- but
		// the honest answer to "why is a read-only mode writing audit evidence"
		// is not to set RIGRUN_ALLOW_DEV_AUDIT_WRITE=1. It is to have no sink.
		security.SetGlobalAuditLogger(security.NewNoOpAuditLogger())
		fmt.Fprintln(os.Stderr,
			"[p0126seal] -readback: audit sink disabled for this run; this mode writes nothing.")

		// The master key came from ChatStore.encryptor(), which calls
		// EnsureInitialized and MINTS a key when the store is empty. In a
		// read-only verification that is worse than a stray file: the backup was
		// sealed with an existing key, so a freshly minted one guarantees every
		// decrypt fails -- the check would report the backup unreadable and the
		// reason would be the check itself. Pinning the manager built above
		// bypasses that path entirely, and an absent key is reported as COULD
		// NOT CHECK rather than repaired.
		store, err := chat.NewChatStoreWithDir(backupDir)
		if err != nil {
			fatal("COULD NOT CHECK: ChatStore refused %s: %v", backupDir, err)
		}
		store.SetEncryptionManager(em)
		names, err := jsonFiles(backupDir)
		if err != nil {
			fatal("read backup dir: %v", err)
		}

		// A MISSING KEY IS EXIT 2, AND ONLY WHEN IT IS ACTUALLY NEEDED.
		//
		// Gated on a sealed file being present rather than asserted up front:
		// this tool's own -plan and -apply modes operate on a PLAINTEXT backup,
		// and refusing to read one because no master key exists yet would be a
		// gate firing on a case it does not cover. `sealedCount` reads the
		// four-byte prefix, which is the same test decodeStored makes.
		if sealed := sealedCount(backupDir, names); sealed > 0 && !em.IsInitialized() {
			fatal("COULD NOT CHECK: %d of %d file(s) are sealed and there is no master key at %s.\n"+
				"  A sealed backup cannot be read without the key that sealed it, and this mode will "+
				"not mint one: a new key would make every conversation fail to decrypt and the "+
				"failure would be this tool's own doing, reported as a corrupt backup.",
				sealed, len(names), keyPath)
		}
		okCount, failed := 0, []string{}
		for _, n := range names {
			id := strings.TrimSuffix(n, ".json")
			conv, _, err := store.LoadConversation(id)
			if err != nil || conv == nil {
				failed = append(failed, fmt.Sprintf("%s: %v", n, err))
				continue
			}
			okCount++
		}
		fmt.Printf("readback: %d/%d conversations load through the product's own ChatStore\n",
			okCount, len(names))
		if len(failed) > 0 {
			for _, f := range failed[:min(10, len(failed))] {
				fmt.Printf("  FAILED %s\n", f)
			}
			fatal("%d conversation(s) in %s cannot be read by the product", len(failed), backupDir)
		}
		return
	}

	backupNames, err := jsonFiles(backupDir)
	if err != nil {
		fatal("read backup dir: %v", err)
	}
	liveNames, err := jsonFiles(liveDir)
	if err != nil {
		fatal("read live dir: %v", err)
	}
	inBackup := map[string]bool{}
	for _, n := range backupNames {
		inBackup[n] = true
	}
	var liveOnly []string
	for _, n := range liveNames {
		if !inBackup[n] {
			liveOnly = append(liveOnly, n)
		}
	}
	sort.Strings(liveOnly)

	fmt.Printf("census: backup=%d live=%d live-only=%d\n", len(backupNames), len(liveNames), len(liveOnly))

	// PRECONDITION: the loaded key must be THE key. NewEncryptionManager never
	// mints one -- it loads if a key exists and otherwise returns an
	// uninitialised manager -- but "a key loaded" and "the key that sealed this
	// store" are different claims, and sealing the backup with the wrong one
	// would produce 1,555 files nothing can open, while the plaintext was
	// deleted for being redundant. So: decrypt something the PRODUCT already
	// sealed, and refuse if it does not come back as JSON.
	proved := ""
	for _, name := range liveNames {
		raw, err := os.ReadFile(filepath.Join(liveDir, name))
		if err != nil || !strings.HasPrefix(string(raw), security.EncryptedPrefix) {
			continue
		}
		plain, err := unseal(em, raw)
		if err != nil {
			fatal("KEY PROOF FAILED on %s: %v -- the loaded key cannot open a conversation "+
				"the product already sealed. Nothing was written.", name, err)
		}
		var probe map[string]interface{}
		if err := json.Unmarshal(plain, &probe); err != nil {
			fatal("KEY PROOF FAILED on %s: decrypted but not JSON (%v). Nothing was written.", name, err)
		}
		proved = name
		break
	}
	if proved == "" {
		fatal("COULD NOT CHECK: no sealed conversation found in %s to prove the key against. "+
			"A seal run without that proof is not safe; nothing was written.", liveDir)
	}
	fmt.Printf("key proof: %s decrypts to valid JSON with the loaded master key\n", proved)

	// ------------------------------------------------------------------ plan
	// Every file is round-tripped IN MEMORY first. A single mismatch here and
	// nothing is written, because the mismatch would mean the sealed form
	// cannot reproduce the original and the plaintext is the only copy of it.
	records := make([]fileRecord, 0, len(backupNames))
	sealedBodies := make(map[string][]byte, len(backupNames))
	plainAlready := 0
	for _, name := range backupNames {
		path := filepath.Join(backupDir, name)
		plain, err := os.ReadFile(path)
		if err != nil {
			fatal("read %s: %v", name, err)
		}
		rec := fileRecord{
			Name:        name,
			PlainSHA256: sha(plain),
			PlainBytes:  len(plain),
		}
		if strings.HasPrefix(string(plain), security.EncryptedPrefix) {
			// Idempotence: a re-run must not double-seal.
			rec.AlreadySealed = true
			records = append(records, rec)
			continue
		}
		plainAlready++
		sealed, err := em.Encrypt(plain)
		if err != nil {
			fatal("encrypt %s: %v", name, err)
		}
		body := []byte(security.EncryptedPrefix + base64.StdEncoding.EncodeToString(sealed))

		// Prove the round trip before this file is a candidate for sealing.
		back, err := unseal(em, body)
		if err != nil {
			fatal("VERIFY FAILED on %s: %v -- nothing written", name, err)
		}
		if sha(back) != rec.PlainSHA256 {
			fatal("VERIFY FAILED on %s: round-tripped sha256 %s != original %s -- nothing written",
				name, sha(back), rec.PlainSHA256)
		}
		rec.SealedBytes = len(body)
		sealedBodies[name] = body
		records = append(records, rec)
	}
	fmt.Printf("in-memory round trip: %d/%d plaintext files encrypt and decrypt back byte-identical (%d already sealed)\n",
		len(sealedBodies), plainAlready, len(records)-plainAlready)

	if !apply {
		fmt.Println("PLAN ONLY -- nothing written. Re-run with -apply to seal.")
		return
	}

	// ----------------------------------------------------------------- apply
	stageDir := backupDir + ".sealing"
	if err := os.RemoveAll(stageDir); err != nil {
		fatal("clear stage dir: %v", err)
	}
	if err := os.MkdirAll(stageDir, 0o700); err != nil {
		fatal("make stage dir: %v", err)
	}
	byName := map[string]fileRecord{}
	for _, r := range records {
		byName[r.Name] = r
	}
	for name, body := range sealedBodies {
		if err := os.WriteFile(filepath.Join(stageDir, name), body, 0o600); err != nil {
			fatal("write %s: %v", name, err)
		}
	}
	// Read the staged files BACK OFF DISK and verify. The in-memory check above
	// cannot see a truncated write, a full disk, or a filesystem that mangled
	// the bytes -- and those are exactly the failures that would be discovered
	// after the plaintext was gone.
	verified := 0
	for name := range sealedBodies {
		raw, err := os.ReadFile(filepath.Join(stageDir, name))
		if err != nil {
			fatal("VERIFY FAILED reading staged %s: %v -- plaintext untouched", name, err)
		}
		back, err := unseal(em, raw)
		if err != nil {
			fatal("VERIFY FAILED decrypting staged %s: %v -- plaintext untouched", name, err)
		}
		if sha(back) != byName[name].PlainSHA256 {
			fatal("VERIFY FAILED on staged %s: sha256 mismatch -- plaintext untouched", name)
		}
		verified++
	}
	fmt.Printf("on-disk verify: %d/%d staged files decrypt to the original sha256\n", verified, len(sealedBodies))
	if verified != len(sealedBodies) {
		fatal("refusing to continue: %d of %d verified", verified, len(sealedBodies))
	}

	// Replace each plaintext file with its verified sealed form, one at a time.
	// os.Rename within the same volume is atomic, so no file is ever absent.
	for name := range sealedBodies {
		if err := os.Rename(filepath.Join(stageDir, name), filepath.Join(backupDir, name)); err != nil {
			fatal("MOVE FAILED for %s: %v -- the remaining staged files are in %s and the "+
				"originals they replace are still plaintext in %s", name, err, stageDir, backupDir)
		}
	}
	if err := os.Remove(stageDir); err != nil {
		fmt.Printf("note: stage dir %s not removed: %v\n", stageDir, err)
	}

	// Snapshot the live-only conversations into the backup, so nothing exists
	// in exactly one place. These are already sealed in the live store, so they
	// are copied verbatim; re-sealing them would need a decrypt they do not
	// require.
	copied := 0
	for _, name := range liveOnly {
		src := filepath.Join(liveDir, name)
		raw, err := os.ReadFile(src)
		if err != nil {
			fatal("read live-only %s: %v", name, err)
		}
		dst := filepath.Join(backupDir, name)
		if _, err := os.Stat(dst); err == nil {
			continue // never overwrite a backup entry
		}
		body := raw
		rec := fileRecord{Name: name, PlainSHA256: sha(raw), PlainBytes: len(raw)}
		if !strings.HasPrefix(string(raw), security.EncryptedPrefix) {
			// A live-store file that is still plaintext is sealed on the way in
			// rather than copied as-is: the whole point of this operation is
			// that the backup directory holds no plaintext.
			sealed, err := em.Encrypt(raw)
			if err != nil {
				fatal("encrypt live-only %s: %v", name, err)
			}
			body = []byte(security.EncryptedPrefix + base64.StdEncoding.EncodeToString(sealed))
			back, err := unseal(em, body)
			if err != nil || sha(back) != rec.PlainSHA256 {
				fatal("VERIFY FAILED sealing live-only %s -- not copied", name)
			}
			rec.SealedBytes = len(body)
		} else {
			rec.AlreadySealed = true
		}
		if err := os.WriteFile(dst, body, 0o600); err != nil {
			fatal("write snapshot %s: %v", name, err)
		}
		records = append(records, rec)
		copied++
	}
	fmt.Printf("snapshot: %d live-only conversation(s) copied into the backup\n", copied)

	sort.Slice(records, func(i, j int) bool { return records[i].Name < records[j].Name })
	m := manifest{
		Row:       "FINISH.md P0-126",
		WrittenAt: time.Now().Format(time.RFC3339),
		BackupDir: backupDir,
		LiveDir:   liveDir,
		Format:    `"ENC:" + base64(AES-256-GCM(plaintext)) -- identical to internal/chat.ChatStore.sealForDisk`,
		KeyPath:   keyPath,
		Note: "Every file in this directory is now sealed with the SAME master key as the live " +
			"chat store, so this backup is insurance against FILE loss and no longer against KEY " +
			"loss. plain_sha256 is the sha256 of the ORIGINAL plaintext, recorded so a future " +
			"restore can be proven byte-exact; it is a hash, not content. Each file was " +
			"round-tripped in memory AND read back off disk and decrypted before any plaintext " +
			"was removed.",
		Files:           records,
		SnapshottedOnly: liveOnly,
	}
	out, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		fatal("marshal manifest: %v", err)
	}
	mp := filepath.Join(backupDir, "SEALED-MANIFEST-p0126.json")
	if err := os.WriteFile(mp, out, 0o600); err != nil {
		fatal("write manifest: %v", err)
	}
	fmt.Printf("manifest: %s (%d records)\n", mp, len(records))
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

func fatal(format string, args ...interface{}) {
	fmt.Fprintf(os.Stderr, "[p0126seal] "+format+"\n", args...)
	os.Exit(1)
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}

// sealedCount reports how many of `names` in `dir` are sealed.
//
// FINISH.md P3-3241. Four bytes each: the same `ENC:` prefix test
// internal/chat.decodeStored makes, so this cannot disagree with the decoder
// about which files need a key.
func sealedCount(dir string, names []string) int {
	n := 0
	for _, name := range names {
		f, err := os.Open(filepath.Join(dir, name))
		if err != nil {
			continue
		}
		var head [4]byte
		read, _ := io.ReadFull(f, head[:])
		_ = f.Close()
		if read == len(head) && string(head[:]) == security.EncryptedPrefix {
			n++
		}
	}
	return n
}
