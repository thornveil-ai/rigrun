// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"

	"golang.org/x/crypto/pbkdf2"
)

// CONSTANTS

// ENCRYPTED EXPORT WIRE FORMAT
//
// This is a cross-language format: the Go server writes it from
// handleExportConversation, and the desktop client writes the SAME bytes from
// features/sidebar/export-utils.ts (encryptToRigRunEnvelope). Either producer's
// file must be readable by ImportEncrypted, which is what POST
// /conversations/import calls. Change one side and the other must change with
// it -- interop is pinned by TestImportEncrypted_DesktopClientEnvelope.
//
//	v1: 0x01 || salt(32) || nonce(12) || ciphertext+tag       (iterations = 100000, implied)
//	v2: 0x02 || iterations(uint32 BE) || salt(32) || nonce(12) || ciphertext+tag
//
// v2 exists because the two producers had shipped with different PBKDF2 costs
// (server 100k, desktop 210k). Rather than silently downgrade the desktop to the
// server's weaker setting, the cost moved onto the wire: writers emit v2 at the
// current default, readers honor what the file says (within bounds), and v1
// files written by earlier builds still open.

const (
	// encryptedVersionV1 is the original format: no iteration count on the wire.
	encryptedVersionV1 byte = 0x01

	// encryptedVersionV2 is the current format: iteration count on the wire.
	encryptedVersionV2 byte = 0x02

	// encryptedVersionByte is the version new exports are written with.
	encryptedVersionByte = encryptedVersionV2

	// pbkdf2IterationsV1 is the iteration count implied by a v1 envelope. It is
	// only ever used for READING; nothing writes it any more.
	pbkdf2IterationsV1 = 100000

	// pbkdf2Iterations is the number of PBKDF2 iterations new exports use.
	pbkdf2Iterations = 210000

	// pbkdf2MinIterations / pbkdf2MaxIterations bound the count read out of a
	// file. The floor stops a hand-edited envelope from turning a strong
	// passphrase into a cheap one; the ceiling stops a hostile file from pinning
	// a core for minutes on open.
	pbkdf2MinIterations = 100000
	pbkdf2MaxIterations = 10000000

	// pbkdf2SaltLen is the length of the PBKDF2 salt in bytes.
	pbkdf2SaltLen = 32

	// aesKeyLen is the AES-256 key length in bytes.
	aesKeyLen = 32

	// gcmNonceLen is the GCM nonce length in bytes.
	gcmNonceLen = 12

	// encryptedIterFieldLen is the width of the v2 iteration-count field.
	encryptedIterFieldLen = 4

	// encryptedHeaderLenV1 is version(1) + salt(32) + nonce(12).
	encryptedHeaderLenV1 = 1 + pbkdf2SaltLen + gcmNonceLen

	// encryptedHeaderLenV2 is version(1) + iterations(4) + salt(32) + nonce(12).
	encryptedHeaderLenV2 = 1 + encryptedIterFieldLen + pbkdf2SaltLen + gcmNonceLen
)

// ERRORS

var (
	// ErrEmptyPassphrase is returned when an empty passphrase is provided.
	ErrEmptyPassphrase = errors.New("passphrase must not be empty")

	// ErrDecryptionFailed is returned when decryption fails (wrong passphrase or corrupt data).
	ErrDecryptionFailed = errors.New("decryption failed: wrong passphrase or corrupted data")

	// ErrInvalidEncryptedFormat is returned when the encrypted data is too short or has wrong version.
	ErrInvalidEncryptedFormat = errors.New("invalid encrypted export format")
)

// EXPORT ENCRYPTED

// ExportEncrypted exports a conversation as JSON then encrypts it with AES-256-GCM
// using a PBKDF2-derived key from the passphrase.
//
// Output format: version_byte(1) || salt(32) || nonce(12) || ciphertext || tag
func ExportEncrypted(conv *Conversation, messages []*Message, passphrase string) ([]byte, error) {
	if passphrase == "" {
		return nil, ErrEmptyPassphrase
	}

	// Export as JSON first
	plaintext, err := ExportJSON(conv, messages)
	if err != nil {
		return nil, fmt.Errorf("export failed: %w", err)
	}

	// Generate random salt
	salt := make([]byte, pbkdf2SaltLen)
	if _, err := rand.Read(salt); err != nil {
		return nil, fmt.Errorf("failed to generate salt: %w", err)
	}

	// Derive key with PBKDF2-SHA256
	key := pbkdf2.Key([]byte(passphrase), salt, pbkdf2Iterations, aesKeyLen, sha256.New)

	// Create AES-256-GCM cipher
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, fmt.Errorf("failed to create cipher: %w", err)
	}

	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("failed to create GCM: %w", err)
	}

	// Generate random nonce
	nonce := make([]byte, gcmNonceLen)
	if _, err := rand.Read(nonce); err != nil {
		return nil, fmt.Errorf("failed to generate nonce: %w", err)
	}

	// Encrypt
	ciphertext := gcm.Seal(nil, nonce, plaintext, nil)

	// Assemble output: version || iterations || salt || nonce || ciphertext+tag
	output := make([]byte, 0, encryptedHeaderLenV2+len(ciphertext))
	output = append(output, encryptedVersionByte)
	var iterField [encryptedIterFieldLen]byte
	binary.BigEndian.PutUint32(iterField[:], uint32(pbkdf2Iterations))
	output = append(output, iterField[:]...)
	output = append(output, salt...)
	output = append(output, nonce...)
	output = append(output, ciphertext...)

	return output, nil
}

// IMPORT ENCRYPTED

// ImportEncrypted decrypts an encrypted export and returns the conversation and messages.
func ImportEncrypted(data []byte, passphrase string) (*Conversation, []*Message, error) {
	if passphrase == "" {
		return nil, nil, ErrEmptyPassphrase
	}

	if len(data) < 1 {
		return nil, nil, ErrInvalidEncryptedFormat
	}

	// Parse header. The iteration count is on the wire from v2 onward; a v1 file
	// carries no count and is read at the cost it was written with.
	var (
		headerLen  int
		iterations int
		body       []byte
	)
	switch data[0] {
	case encryptedVersionV1:
		headerLen = encryptedHeaderLenV1
		iterations = pbkdf2IterationsV1
		body = data[1:]
	case encryptedVersionV2:
		headerLen = encryptedHeaderLenV2
		if len(data) < headerLen+1 {
			return nil, nil, ErrInvalidEncryptedFormat
		}
		iterations = int(binary.BigEndian.Uint32(data[1 : 1+encryptedIterFieldLen]))
		if iterations < pbkdf2MinIterations || iterations > pbkdf2MaxIterations {
			return nil, nil, fmt.Errorf("%w: iteration count %d outside the permitted range [%d, %d]",
				ErrInvalidEncryptedFormat, iterations, pbkdf2MinIterations, pbkdf2MaxIterations)
		}
		body = data[1+encryptedIterFieldLen:]
	default:
		return nil, nil, fmt.Errorf("%w: unsupported version %d", ErrInvalidEncryptedFormat, data[0])
	}

	if len(data) < headerLen+1 {
		return nil, nil, ErrInvalidEncryptedFormat
	}

	salt := body[:pbkdf2SaltLen]
	nonce := body[pbkdf2SaltLen : pbkdf2SaltLen+gcmNonceLen]
	ciphertext := body[pbkdf2SaltLen+gcmNonceLen:]

	// Derive key with PBKDF2-SHA256
	key := pbkdf2.Key([]byte(passphrase), salt, iterations, aesKeyLen, sha256.New)

	// Create AES-256-GCM cipher
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, nil, fmt.Errorf("failed to create cipher: %w", err)
	}

	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, nil, fmt.Errorf("failed to create GCM: %w", err)
	}

	// Decrypt
	plaintext, err := gcm.Open(nil, nonce, ciphertext, nil)
	if err != nil {
		return nil, nil, ErrDecryptionFailed
	}

	// Import from JSON
	return ImportJSON(plaintext)
}
