import type { Project, Task, User } from '../types';
import { CURRENT_APP_VERSION } from '../data/dockerConfig';

export type BackupTargetType = 'directory' | 'ftp' | 'ftps' | 'sftp' | 'smb';
export type SmbProtocol = 'SMB2' | 'SMB3';
export type TargetLastStatus = 'never' | 'success' | 'failed' | 'host_key_changed';

export interface BackupScheduleConfig {
  enabled: boolean;
  hour: number;
  minute: number;
  daysOfWeek: number[];
}

export interface BackupLocalRetentionConfig {
  maxCopies: number;
  maxAgeDays: number;
  minKeep: number;
}

export interface TargetRuntimeStatus {
  targetId: string;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastStatus: TargetLastStatus;
  lastError: string | null;
  lastSizeBytes: number | null;
  consecutiveFailures: number;
  retryCount: number;
  nextRetryAt: string | null;
}

export interface PublicBackupTarget {
  id: string;
  name: string;
  type: BackupTargetType;
  enabled: boolean;
  retention: number;
  directoryPath?: string;
  host?: string;
  port?: number;
  user?: string;
  passwordSet: boolean;
  remotePath?: string;
  passive?: boolean;
  allowSelfSigned?: boolean;
  privateKeySet: boolean;
  privateKeyPassphraseSet: boolean;
  trustedHostKeyFingerprint?: string;
  pendingHostKeyFingerprint?: string;
  hostKeyChangedAt?: string;
  share?: string;
  subdirectory?: string;
  domain?: string;
  smbProtocol?: SmbProtocol;
  status: TargetRuntimeStatus;
}

export interface BackupConfigResponse {
  passphraseSet: boolean;
  schedule: BackupScheduleConfig;
  localRetention: BackupLocalRetentionConfig;
  targets: PublicBackupTarget[];
  state: {
    lastScheduledDate: string | null;
    lastRunAt: string | null;
    lastSnapshotFilename: string | null;
    lastSnapshotSizeBytes: number | null;
    lastSnapshotEncrypted: boolean;
  };
}

export interface LocalBackupFileEntry {
  filename: string;
  sizeBytes: number;
  encrypted: boolean;
  createdAt: string;
}

export interface BackupRunTargetResult {
  targetId: string;
  name: string;
  type: BackupTargetType;
  ok: boolean;
  skipped?: boolean;
  hostKeyChanged?: boolean;
  sizeBytes?: number;
  durationMs?: number;
  deletedRemoteCount?: number;
  error?: string;
}

export interface BackupRunReport {
  snapshot: {
    filename: string;
    sizeBytes: number;
    encrypted: boolean;
    createdAt: string;
    deletedLocalFiles: string[];
  };
  targets: BackupRunTargetResult[];
  allSucceeded: boolean;
}

export interface BackupTargetTestResponse {
  ok: boolean;
  targetId: string;
  durationMs: number;
  message?: string;
  error?: string;
  hostKeyChanged?: boolean;
  trustedHostKeyFingerprint?: string;
  pendingHostKeyFingerprint?: string;
}

export interface BackupStatusTargetSummary {
  id: string;
  name: string;
  type: BackupTargetType;
  enabled: boolean;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastStatus: TargetLastStatus;
  lastError: string | null;
  lastSizeBytes: number | null;
  consecutiveFailures: number;
}

export const DAYS_OF_WEEK_PL: Array<{ value: number; shortLabel: string; label: string }> = [
  { value: 1, shortLabel: 'Pn', label: 'Poniedziałek' },
  { value: 2, shortLabel: 'Wt', label: 'Wtorek' },
  { value: 3, shortLabel: 'Śr', label: 'Środa' },
  { value: 4, shortLabel: 'Cz', label: 'Czwartek' },
  { value: 5, shortLabel: 'Pt', label: 'Piątek' },
  { value: 6, shortLabel: 'Sb', label: 'Sobota' },
  { value: 7, shortLabel: 'Nd', label: 'Niedziela' },
];

export const TARGET_TYPE_LABELS: Record<BackupTargetType, string> = {
  directory: 'Katalog',
  ftp: 'FTP',
  ftps: 'FTPS',
  sftp: 'SFTP',
  smb: 'SMB',
};

export function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
  const val = bytes / Math.pow(k, i);
  return `${i === 0 ? Math.round(val) : val.toFixed(1)} ${sizes[i]}`;
}

export function formatTimestampPl(iso: string | null | undefined, timezone?: string): string {
  if (!iso) return 'Brak';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat('pl-PL', {
      ...(timezone ? { timeZone: timezone } : {}),
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).format(date);
  } catch {
    return date.toLocaleString('pl-PL');
  }
}

const WEEKDAY_SHORT_TO_ISO: Record<string, number> = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7,
};

function getZonedDateParts(
  date: Date,
  timezone: string
): { dateStr: string; isoWeekday: number; hour: number; minute: number } {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      weekday: 'short',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
  } catch {
    parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'UTC',
      weekday: 'short',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
  }
  const get = (type: Intl.DateTimeFormatPartTypes, fallback: string) =>
    parts.find((p) => p.type === type)?.value ?? fallback;

  const year = get('year', '1970');
  const month = get('month', '01');
  const day = get('day', '01');
  const wk = get('weekday', 'Mon');
  const hour = Number.parseInt(get('hour', '0'), 10);
  const minute = Number.parseInt(get('minute', '0'), 10);

  return {
    dateStr: `${year}-${month}-${day}`,
    isoWeekday: WEEKDAY_SHORT_TO_ISO[wk] ?? 1,
    hour: Number.isFinite(hour) ? ((hour % 24) + 24) % 24 : 0,
    minute: Number.isFinite(minute) ? ((minute % 60) + 60) % 60 : 0,
  };
}

/**
 * Wylicza przybliżoną następną zaplanowaną datę kopii zapasowej w strefie czasowej serwera.
 */
export function computeNextScheduledBackupLabel(
  schedule: BackupScheduleConfig,
  lastScheduledDate: string | null,
  timezone: string = 'Europe/Warsaw',
  nowMs: number = Date.now()
): string {
  if (!schedule.enabled) return 'Harmonogram wyłączony';
  const daysSet = new Set(schedule.daysOfWeek);
  if (daysSet.size === 0) return 'Brak wybranych dni';

  const nowParts = getZonedDateParts(new Date(nowMs), timezone);
  const scheduledMins = schedule.hour * 60 + schedule.minute;
  const nowMins = nowParts.hour * 60 + nowParts.minute;
  const timeText = `${String(schedule.hour).padStart(2, '0')}:${String(schedule.minute).padStart(2, '0')}`;

  for (let offset = 0; offset <= 7; offset++) {
    const candidateMs = nowMs + offset * 24 * 60 * 60 * 1000;
    const parts = getZonedDateParts(new Date(candidateMs), timezone);
    if (!daysSet.has(parts.isoWeekday)) continue;
    if (offset === 0) {
      if (lastScheduledDate && lastScheduledDate >= parts.dateStr) continue;
      if (nowMins > scheduledMins) continue;
    }
    if (offset === 0) return `Dzisiaj o ${timeText} (${timezone})`;
    if (offset === 1) return `Jutro o ${timeText} (${timezone})`;
    const dayObj = DAYS_OF_WEEK_PL.find((d) => d.value === parts.isoWeekday);
    return `${dayObj?.label ?? parts.dateStr} (${parts.dateStr}) o ${timeText} (${timezone})`;
  }

  return `Codziennie o ${timeText} (${timezone})`;
}

export function escapeCsvCell(raw: unknown): string {
  const str = raw === null || raw === undefined ? '' : String(raw);
  const neutralized = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  return `"${neutralized.replace(/"/g, '""')}"`;
}

export function buildVisibleProjectsCsv(projects: Project[]): string {
  const headers = ['Kod', 'Nazwa projektu', 'Status', 'Priorytet', 'Data rozpoczęcia', 'Termin', 'Postęp (%)', 'Archiwalny'];
  const rows = projects.map((p) =>
    [
      escapeCsvCell(p.key),
      escapeCsvCell(p.name),
      escapeCsvCell(p.status),
      escapeCsvCell(p.priority),
      escapeCsvCell(p.startDate),
      escapeCsvCell(p.dueDate),
      escapeCsvCell(Math.round(p.progress ?? 0)),
      escapeCsvCell(p.isArchived ? 'Tak' : 'Nie'),
    ].join(';')
  );
  return `\uFEFF${[headers.map(escapeCsvCell).join(';'), ...rows].join('\r\n')}\r\n`;
}

export function buildVisibleTasksCsv(tasks: Task[], projects: Project[], users: User[]): string {
  const projectMap = new Map(projects.map((p) => [p.id, p]));
  const userMap = new Map(users.map((u) => [u.id, u.name]));
  const headers = ['Kod zadania', 'Projekt', 'Tytuł zadania', 'Status', 'Priorytet', 'Data rozpoczęcia', 'Termin', 'Postęp (%)', 'Przypisani'];
  const rows = tasks.map((t) => {
    const project = projectMap.get(t.projectId);
    const assignee = t.assigneeId ? userMap.get(t.assigneeId) || t.assigneeId : '';
    return [
      escapeCsvCell(t.code),
      escapeCsvCell(project ? `${project.key} — ${project.name}` : t.projectId),
      escapeCsvCell(t.title),
      escapeCsvCell(t.status),
      escapeCsvCell(t.priority),
      escapeCsvCell(t.startDate),
      escapeCsvCell(t.dueDate),
      escapeCsvCell(Math.round(t.progress ?? 0)),
      escapeCsvCell(assignee),
    ].join(';');
  });
  return `\uFEFF${[headers.map(escapeCsvCell).join(';'), ...rows].join('\r\n')}\r\n`;
}

export const LEGACY_FAKE_BACKUP_STORAGE_KEYS = [
  'oph_auto_backup_config',
  'oph_auto_backups',
  'oph_nas_backup_path',
  'oph_google_account_paired',
  'oph_google_calendar_sync',
  'oph_google_drive_sync',
] as const;

export function cleanupLegacyMockBackupStorage(): void {
  try {
    for (const key of LEGACY_FAKE_BACKUP_STORAGE_KEYS) {
      localStorage.removeItem(key);
    }
  } catch {
    // Ignoruj błędy dostępu do localStorage
  }
}

/**
 * Generates ready-to-run Linux cron script for host server Docker automatic backups of app_state.json
 */
export function generateLinuxCronBackupScript(): string {
  return `#!/usr/bin/env bash
# ==============================================================================
# Zarządzanie Projektami - Kopia Zapasowa Pliku Stanu (app_state.json)
# Wersja: ${CURRENT_APP_VERSION}
# Repozytorium: https://github.com/FraczekMarcin/Zarzadzanie-Projektami
# Ścieżka docelowa: /opt/zarzadzanie-projektami/backup.sh
# ==============================================================================
set -Eeuo pipefail

INSTALL_DIR="\${INSTALL_DIR:-/opt/zarzadzanie-projektami}"
BACKUP_DIR="\${BACKUP_DIR:-\${INSTALL_DIR}/backups}"
CONTAINER_NAME="\${CONTAINER_NAME:-zarzadzanie_app}"
TIMESTAMP=\$(date +"%Y-%m-%d_%H%M%S")
FILENAME="app_state_\${TIMESTAMP}.json.gz"
TARGET_GZ="\${BACKUP_DIR}/\${FILENAME}"
TMP_JSON="\${BACKUP_DIR}/.app_state_\${TIMESTAMP}.tmp.json"
TMP_GZ="\${BACKUP_DIR}/.app_state_\${TIMESTAMP}.tmp.gz"
MIN_KEEP=7
RETENTION_DAYS=14

cleanup() {
    rm -f "\$TMP_JSON" "\$TMP_GZ" 2>/dev/null || true
}
trap cleanup EXIT ERR

mkdir -p "\$BACKUP_DIR"

if ! docker inspect --type=container "\$CONTAINER_NAME" >/dev/null 2>&1; then
    echo "[\$(date '+%Y-%m-%d %H:%M:%S')] BŁĄD: Kontener '\$CONTAINER_NAME' nie istnieje lub nie jest dostępny!" >&2
    exit 1
fi

docker exec "\$CONTAINER_NAME" cat /app/data/app_state.json > "\$TMP_JSON"

if [ ! -f "\$TMP_JSON" ] || [ \$(wc -c < "\$TMP_JSON" | tr -d ' ') -le 100 ]; then
    echo "[\$(date '+%Y-%m-%d %H:%M:%S')] BŁĄD: Plik stanu jest pusty lub zbyt mały!" >&2
    exit 1
fi

if command -v jq >/dev/null 2>&1; then
    if ! jq empty "\$TMP_JSON" >/dev/null 2>&1; then
        echo "[\$(date '+%Y-%m-%d %H:%M:%S')] BŁĄD: Niepoprawny format JSON!" >&2
        exit 1
    fi
fi

gzip -c "\$TMP_JSON" > "\$TMP_GZ"

if ! gzip -t "\$TMP_GZ" >/dev/null 2>&1; then
    echo "[\$(date '+%Y-%m-%d %H:%M:%S')] BŁĄD: Test integralności gzip -t nie powiódł się!" >&2
    exit 1
fi

mv "\$TMP_GZ" "\$TARGET_GZ"
chmod 600 "\$TARGET_GZ"
rm -f "\$TMP_JSON"

mapfile -t ALL_BACKUPS < <(find "\$BACKUP_DIR" -maxdepth 1 -type f -name "app_state_*.json.gz" | sort -r)
COUNT=\${#ALL_BACKUPS[@]}

if [ "\$COUNT" -gt "\$MIN_KEEP" ]; then
    for ((i=MIN_KEEP; i<COUNT; i++)); do
        OLD_FILE="\${ALL_BACKUPS[\$i]}"
        if [ -n "\$(find "\$OLD_FILE" -mtime +\$RETENTION_DAYS -print 2>/dev/null)" ]; then
            rm -f "\$OLD_FILE"
        fi
    done
fi

echo "[\$(date '+%Y-%m-%d %H:%M:%S')] Kopia zapasowa gotowa: \$TARGET_GZ"
`;
}

export const RESTORE_TEST_CMD = 'bash /opt/zarzadzanie-projektami/restore-test.sh';

export const ENCRYPTED_APP_BACKUP_RESTORE_TEST_CMD = `(
  set -euo pipefail
  umask 077
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  cd /opt/zarzadzanie-projektami
  latest=$(docker compose exec -T app sh -c 'ls -1t /app/data/backups/*.json.gz.enc 2>/dev/null | head -n 1 || true' | tr -d '\\r')
  if [ -z "$latest" ]; then
    echo "Brak zaszyfrowanej kopii (*.json.gz.enc) w /app/data/backups usługi app." >&2
    exit 1
  fi
  backup_file="$tmp/$(basename "$latest")"
  docker compose cp "app:\${latest}" "$backup_file"
  IFS= read -rs -p 'Fraza szyfrowania z Ustawień: ' p
  echo
  if [ -z "$p" ]; then
    echo "BŁĄD: Fraza szyfrowania nie może być pusta." >&2
    exit 1
  fi
  printf '%s\\n' "$p" > "$tmp/pass"
  chmod 600 "$tmp/pass"
  unset p
  BACKUP_PASSPHRASE_FILE="$tmp/pass" bash restore-test.sh "$backup_file"
)`;

