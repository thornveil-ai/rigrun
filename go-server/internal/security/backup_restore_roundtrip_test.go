// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
)

// FINISH.md P0-221. THE ROUND TRIP, DRIVEN THROUGH THE ENTRY POINT.
//
// The pre-existing "integration" test for this surface
// (TestIntegration_BackupRestoreCycle) calls createArchive / EncryptFile /
// DecryptFile / extractArchiveToDir by hand. It never calls CreateBackup and it
// never calls RestoreBackup, so it proves the helpers round-trip bytes and
// proves nothing at all about what `rigrun backup restore <id>` does to the
// data directory. These tests drive RestoreBackup, which is what the CLI calls.
//
// Two claims are under test and they are separable:
//   1. a backup taken can be read back  -- the CP-10 capability itself;
//   2. reading it back does not destroy the files the backup did not contain.

// newRoundTripManager builds a BackupManager whose backupRoot() is a scratch
// directory, by pointing RIGRUN_DATA_DIR at it. RestoreBackup resolves its
// destination through backupRoot(), so the env var is the only way to make the
// entry point hermetic.
func newRoundTripManager(t *testing.T) (*BackupManager, string) {
	t.Helper()

	dataDir := filepath.Join(t.TempDir(), "rigrun-data")
	require.NoError(t, os.MkdirAll(dataDir, 0o700))
	t.Setenv("RIGRUN_DATA_DIR", dataDir)

	resolved, err := backupRoot()
	require.NoError(t, err, "backupRoot must resolve to the scratch directory")
	require.Equal(t, dataDir, resolved,
		"the test is not hermetic unless backupRoot() is the scratch directory")

	backupDir := filepath.Join(dataDir, BackupDirName)
	require.NoError(t, os.MkdirAll(backupDir, 0o700))

	bm := &BackupManager{
		backupDir:     backupDir,
		encryptionMgr: createTestEncryptionManagerForBackup(t, dataDir),
		maxBackups:    DefaultMaxBackups,
		retentionDays: DefaultBackupRetentionDays,
		stopScheduler: make(chan struct{}),
	}
	return bm, dataDir
}

// TestRestoreBackupRoundTripsThroughTheEntryPoint proves the CP-10 capability:
// a backup created by CreateBackup is readable back by RestoreBackup, and the
// bytes that come back are the bytes that went in. A restore that runs is a
// restore that produced a file we then read.
func TestRestoreBackupRoundTripsThroughTheEntryPoint(t *testing.T) {
	bm, dataDir := newRoundTripManager(t)

	const original = "[settings]\ntier = \"local\"\n"
	configPath := filepath.Join(dataDir, "config.toml")
	require.NoError(t, os.WriteFile(configPath, []byte(original), 0o600))

	backup, err := bm.CreateBackup(BackupTypeConfig)
	require.NoError(t, err, "CreateBackup must succeed")
	require.NotEmpty(t, backup.ID)

	// Damage the live file so a no-op restore cannot pass this test.
	require.NoError(t, os.WriteFile(configPath, []byte("[settings]\ntier = \"WRONG\"\n"), 0o600))

	require.NoError(t, bm.RestoreBackup(backup.ID), "RestoreBackup must succeed")

	got, err := os.ReadFile(configPath)
	require.NoError(t, err, "the restored file must exist and be readable")
	require.Equal(t, original, string(got),
		"the restored bytes must be the bytes that were backed up")
}

// TestRestoreBackupDoesNotDestroyFilesOutsideTheBackup is the other half, and
// it is the one that matters.
//
// restoreBackupAtomic renames the WHOLE data directory out of the way and
// renames the staging directory -- which contains only the archive's files --
// into its place, then deletes the rollback copy on success. A BackupTypeConfig
// archive holds two files. So restoring one used to delete the chat store, the
// audit log, every other backup, and master.key: without master.key nothing
// else in the directory can ever be decrypted again, and the config backup does
// not contain it.
//
// CP-10 says restore the system to a known state. It does not say delete
// everything the backup did not happen to cover.
func TestRestoreBackupDoesNotDestroyFilesOutsideTheBackup(t *testing.T) {
	bm, dataDir := newRoundTripManager(t)

	configPath := filepath.Join(dataDir, "config.toml")
	require.NoError(t, os.WriteFile(configPath, []byte("[settings]\ntier = \"local\"\n"), 0o600))

	// Everything below is OUTSIDE a BackupTypeConfig archive.
	bystanders := map[string]string{
		filepath.Join(dataDir, "master.key"):          "the only thing that can decrypt the rest",
		filepath.Join(dataDir, "audit.log"):           "AU-2 evidence",
		filepath.Join(dataDir, "chat", "conv-1.json"): "a conversation",
	}
	for path, content := range bystanders {
		require.NoError(t, os.MkdirAll(filepath.Dir(path), 0o700))
		require.NoError(t, os.WriteFile(path, []byte(content), 0o600))
	}

	backup, err := bm.CreateBackup(BackupTypeConfig)
	require.NoError(t, err)
	require.Len(t, backup.Files, 1,
		"a config backup of a directory with one config file holds exactly that file; "+
			"if this changes the blast radius below changes with it")

	require.NoError(t, bm.RestoreBackup(backup.ID))

	for path, content := range bystanders {
		got, err := os.ReadFile(path)
		require.NoErrorf(t, err,
			"restoring a %s backup deleted %s, which the archive never contained",
			BackupTypeConfig, filepath.Base(path))
		require.Equal(t, content, string(got),
			"%s survived the restore but its contents changed", filepath.Base(path))
	}

	// The backup that was just restored must still be on disk afterwards --
	// a restore that eats the backup directory cannot be run twice.
	stillThere, err := bm.ListBackups()
	require.NoError(t, err)
	require.NotEmpty(t, stillThere,
		"the restore deleted the backup directory it restored from")
}
