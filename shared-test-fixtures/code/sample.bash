#!/bin/bash
set -euo pipefail

# Configuration
readonly LOG_DIR="/var/log/rigrun"
readonly BACKUP_DIR="/data/backups"
readonly MAX_AGE_DAYS=30
readonly DB_NAME="rigrun_prod"

log() {
    local level="$1"
    shift
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] [$level] $*" | tee -a "$LOG_DIR/maintenance.log"
}

check_disk_space() {
    local threshold="${1:-80}"
    local usage
    usage=$(df -h /data | awk 'NR==2 {gsub(/%/,""); print $5}')

    if [[ "$usage" -ge "$threshold" ]]; then
        log "WARN" "Disk usage at ${usage}% (threshold: ${threshold}%)"
        return 1
    fi
    log "INFO" "Disk usage OK: ${usage}%"
    return 0
}

backup_database() {
    local timestamp
    timestamp=$(date '+%Y%m%d_%H%M%S')
    local backup_file="${BACKUP_DIR}/${DB_NAME}_${timestamp}.sql.gz"

    log "INFO" "Starting database backup to ${backup_file}"

    if pg_dump "$DB_NAME" | gzip > "$backup_file"; then
        local size
        size=$(du -h "$backup_file" | cut -f1)
        log "INFO" "Backup complete: ${backup_file} (${size})"
    else
        log "ERROR" "Backup failed for ${DB_NAME}"
        return 1
    fi
}

cleanup_old_backups() {
    local count
    count=$(find "$BACKUP_DIR" -name "*.sql.gz" -mtime "+$MAX_AGE_DAYS" | wc -l)

    if [[ "$count" -gt 0 ]]; then
        log "INFO" "Removing ${count} backups older than ${MAX_AGE_DAYS} days"
        find "$BACKUP_DIR" -name "*.sql.gz" -mtime "+$MAX_AGE_DAYS" -delete
    else
        log "INFO" "No old backups to clean up"
    fi
}

main() {
    log "INFO" "=== Maintenance started ==="

    mkdir -p "$LOG_DIR" "$BACKUP_DIR"

    if ! check_disk_space 90; then
        cleanup_old_backups
        check_disk_space 90 || { log "ERROR" "Disk still full after cleanup"; exit 1; }
    fi

    backup_database
    cleanup_old_backups

    log "INFO" "=== Maintenance complete ==="
}

main "$@"
