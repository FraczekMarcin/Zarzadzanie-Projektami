import { execFileSync, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import {
  ENCRYPTED_APP_BACKUP_RESTORE_TEST_CMD,
  RESTORE_TEST_CMD,
} from '../utils/backupHelpers';

const ROOT_DIR = path.resolve(__dirname, '..', '..');

describe('P173: polecenie testu zaszyfrowanej kopii z harmonogramu aplikacji', () => {
  it('RESTORE_TEST_CMD wywołuje restore-test.sh przez bash', () => {
    expect(RESTORE_TEST_CMD).toBe('bash /opt/zarzadzanie-projektami/restore-test.sh');
  });

  it('ENCRYPTED_APP_BACKUP_RESTORE_TEST_CMD przechodzi bash -n i spełnia wymagania bezpieczeństwa', () => {
    expect(() =>
      execFileSync('bash', ['-n'], {
        input: ENCRYPTED_APP_BACKUP_RESTORE_TEST_CMD,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    ).not.toThrow();

    const trimmed = ENCRYPTED_APP_BACKUP_RESTORE_TEST_CMD.trim();
    expect(trimmed.startsWith('(')).toBe(true);
    expect(trimmed.endsWith(')')).toBe(true);
    expect(trimmed).toContain('cd /opt/zarzadzanie-projektami');
    expect(trimmed).toContain('/app/data/backups/*.json.gz.enc');
    expect(trimmed).toContain('docker compose cp');
    expect(trimmed).toContain('mktemp -d');
    expect(trimmed).toContain('read -rs');
    expect(trimmed).toContain('chmod 600 "$tmp/pass"');
    expect(trimmed).toContain('BACKUP_PASSPHRASE_FILE="$tmp/pass" bash restore-test.sh "$backup_file"');
    expect(trimmed).toContain('trap \'rm -rf "$tmp"\' EXIT');
    expect(trimmed).toContain("trap 'exit 130' INT");
    expect(trimmed).toContain("trap 'exit 143' TERM");
    expect(trimmed).toContain('Brak zaszyfrowanej kopii');
    expect(trimmed).not.toContain('curl ');
    expect(trimmed).not.toContain('wget ');
  });

  it('polecenie kopiuje najnowszą kopię .enc, ustawia 600 na pliku frazy i zawsze sprząta katalog tymczasowy', () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p173-sandbox-'));
    const binDir = path.join(sandbox, 'bin');
    const appDir = path.join(sandbox, 'appdir');
    const tmpRoot = path.join(sandbox, 'tmproot');
    const reportPath = path.join(sandbox, 'report.txt');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(appDir, { recursive: true });
    fs.mkdirSync(tmpRoot, { recursive: true });

    try {
      const dockerStub = path.join(binDir, 'docker');
      fs.writeFileSync(
        dockerStub,
        `#!/usr/bin/env bash
set -euo pipefail
if [ "$1" = "compose" ] && [ "$2" = "exec" ]; then
  if [ "\${MOCK_NO_ENC:-0}" = "1" ]; then
    exit 0
  fi
  echo "/app/data/backups/app_state_2026-12-26_030000.json.gz.enc"
  exit 0
fi
if [ "$1" = "compose" ] && [ "$2" = "cp" ]; then
  src="$3"
  dst="$4"
  echo "CP:$src" >> "${reportPath}"
  printf 'fake-enc-data' > "$dst"
  exit 0
fi
exit 1
`,
        { mode: 0o755 }
      );

      fs.writeFileSync(
        path.join(appDir, 'restore-test.sh'),
        `#!/usr/bin/env bash
set -euo pipefail
mode=$(stat -c '%a' "$BACKUP_PASSPHRASE_FILE")
pass_content=$(cat "$BACKUP_PASSPHRASE_FILE")
echo "BACKUP:$1" >> "${reportPath}"
echo "PASS_FILE:$BACKUP_PASSPHRASE_FILE" >> "${reportPath}"
echo "PASS_MODE:$mode" >> "${reportPath}"
echo "PASS_VAL:$pass_content" >> "${reportPath}"
echo "TMP_DIR:$(dirname "$BACKUP_PASSPHRASE_FILE")" >> "${reportPath}"
if [ "\${MOCK_RESTORE_FAIL:-0}" = "1" ]; then
  exit 1
fi
`,
        { mode: 0o644 }
      );

      const adaptedCmd = ENCRYPTED_APP_BACKUP_RESTORE_TEST_CMD.replace(
        '/opt/zarzadzanie-projektami',
        appDir
      );

      // Przypadek 1: sukces
      const okRes = spawnSync('bash', ['-c', adaptedCmd], {
        input: 'TajnaFraza!2026\n',
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH || ''}`,
          TMPDIR: tmpRoot,
        },
        encoding: 'utf8',
      });
      expect(okRes.status, okRes.stderr).toBe(0);
      const report = fs.readFileSync(reportPath, 'utf8');
      expect(report).toContain('CP:app:/app/data/backups/app_state_2026-12-26_030000.json.gz.enc');
      expect(report).toContain('PASS_MODE:600');
      expect(report).toContain('PASS_VAL:TajnaFraza!2026');
      expect(fs.readdirSync(tmpRoot)).toEqual([]);

      // Przypadek 2: błąd w restore-test.sh również sprząta katalog tymczasowy
      const failRes = spawnSync('bash', ['-c', adaptedCmd], {
        input: 'InnaFraza\n',
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH || ''}`,
          TMPDIR: tmpRoot,
          MOCK_RESTORE_FAIL: '1',
        },
        encoding: 'utf8',
      });
      expect(failRes.status).toBe(1);
      expect(fs.readdirSync(tmpRoot)).toEqual([]);

      // Przypadek 3: brak pliku .enc daje czytelny komunikat i sprząta katalog tymczasowy
      const noEncRes = spawnSync('bash', ['-c', adaptedCmd], {
        input: '',
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH || ''}`,
          TMPDIR: tmpRoot,
          MOCK_NO_ENC: '1',
        },
        encoding: 'utf8',
      });
      expect(noEncRes.status).toBe(1);
      expect(noEncRes.stderr).toContain('Brak zaszyfrowanej kopii');
      expect(fs.readdirSync(tmpRoot)).toEqual([]);
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it('README wywołuje restore-test.sh przez bash, opisuje jq i zawiera identyczny blok dla kopii .enc', () => {
    const readme = fs.readFileSync(path.join(ROOT_DIR, 'README.md'), 'utf8');
    expect(readme).toContain('sudo apt install jq');
    expect(readme).toContain(
      '0 4 1 * * root BACKUP_PASSPHRASE_FILE=/opt/zarzadzanie-projektami/backup.key bash /opt/zarzadzanie-projektami/restore-test.sh >> /var/log/zp-restore-test.log 2>&1'
    );
    expect(readme).toContain(ENCRYPTED_APP_BACKUP_RESTORE_TEST_CMD);
    expect(readme).toContain('/app/data/backups');
    // Każde wywołanie skryptu w README musi używać bash (brak gołego wywołania na początku linii)
    expect(readme).not.toMatch(/^\/opt\/zarzadzanie-projektami\/restore-test\.sh/m);
    expect(readme).not.toMatch(
      /BACKUP_PASSPHRASE_FILE=[^ ]+ \/opt\/zarzadzanie-projektami\/restore-test\.sh/
    );
  });
});
