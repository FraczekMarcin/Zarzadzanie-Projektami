import nodemailer from 'nodemailer';
import { escapeHtml } from '../utils/reminders.js';
import type { BackupTargetHealthSummary } from './backups/service.js';
import { BackupStatusResult, computeBackupStatus } from './backupStatus.js';
import { ServerConfig } from './config.js';
import { logger } from './logger.js';
import type { MailerService } from './mailer.js';
import { StateStore } from './state.js';

export const BACKUP_WATCH_INITIAL_DELAY_MS = 2 * 60 * 1000;
export const BACKUP_WATCH_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const BACKUP_ALERT_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const BACKUP_TARGET_MAX_CONSECUTIVE_FAILURES = 3;

export interface BackupAlertEmailPayload {
  to: string[];
  subject: string;
  text: string;
  html: string;
}

export type BackupAlertMailer = (mail: BackupAlertEmailPayload) => Promise<void>;

export interface BackupWatchService {
  runCheck: () => Promise<BackupStatusResult | null>;
  stop: () => void;
}

export function resolveBackupAlertRecipients(
  configuredEmails: string[],
  users: Array<{ role?: string; isApproved?: boolean; email?: string }>
): string[] {
  const fromConfig = Array.from(
    new Set(
      (configuredEmails || [])
        .map((e) => String(e || '').trim())
        .filter((e) => e.length > 0)
    )
  );
  if (fromConfig.length > 0) {
    return fromConfig;
  }

  return Array.from(
    new Set(
      (users || [])
        .filter(
          (u) =>
            u &&
            u.role === 'admin' &&
            u.isApproved !== false &&
            typeof u.email === 'string' &&
            u.email.trim().length > 0
        )
        .map((u) => u.email!.trim())
    )
  );
}

async function sendSmtpMail(payload: BackupAlertEmailPayload): Promise<void> {
  const port = parseInt(process.env.SMTP_PORT || '587', 10);
  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure: port === 465,
    auth: process.env.SMTP_USER
      ? {
          user: process.env.SMTP_USER,
          pass: process.env.SMTP_PASS || '',
        }
      : undefined,
  });

  await transporter.sendMail({
    from: process.env.SMTP_FROM || '"Zarządzanie Projektami" <noreply@pracownia.pl>',
    to: payload.to.join(', '),
    subject: payload.subject,
    text: payload.text,
    html: payload.html,
  });
}

export function evaluateTargetHealthForAlert(
  target: BackupTargetHealthSummary,
  maxAgeHours: number,
  nowMs: number
): {
  unhealthy: boolean;
  reasonCode?: 'consecutive_failures' | 'host_key_changed' | 'stale_success';
  ageHours: number | null;
} {
  const maxAgeMs = maxAgeHours * 60 * 60 * 1000;
  const parsedSuccess = target.lastSuccessAt ? Date.parse(target.lastSuccessAt) : NaN;
  const ageHours =
    Number.isFinite(parsedSuccess) ? Math.max(0, (nowMs - parsedSuccess) / (60 * 60 * 1000)) : null;

  if (target.lastStatus === 'host_key_changed') {
    return { unhealthy: true, reasonCode: 'host_key_changed', ageHours };
  }

  if (target.consecutiveFailures >= BACKUP_TARGET_MAX_CONSECUTIVE_FAILURES) {
    return { unhealthy: true, reasonCode: 'consecutive_failures', ageHours };
  }

  if (Number.isFinite(parsedSuccess) && nowMs - parsedSuccess > maxAgeMs) {
    return { unhealthy: true, reasonCode: 'stale_success', ageHours };
  }

  if (!target.lastSuccessAt && target.lastAttemptAt) {
    const parsedAttempt = Date.parse(target.lastAttemptAt);
    if (Number.isFinite(parsedAttempt) && nowMs - parsedAttempt > maxAgeMs) {
      return { unhealthy: true, reasonCode: 'stale_success', ageHours: null };
    }
  }

  return { unhealthy: false, ageHours };
}

export function createBackupWatchService(deps: {
  config: ServerConfig;
  stateStore: StateStore;
  mailer?: MailerService;
  disableTimers?: boolean;
  checkStatusOverride?: () => Promise<BackupStatusResult>;
  getTargetStatuses?: () => BackupTargetHealthSummary[];
  mailerOverride?: BackupAlertMailer;
  now?: () => number;
}): BackupWatchService {
  const { config, stateStore, disableTimers, checkStatusOverride, getTargetStatuses, mailerOverride } = deps;
  const now = deps.now ?? (() => Date.now());
  const isMailConfigured = () =>
    deps.mailer ? deps.mailer.isMailConfigured() : config.isSmtpConfigured();
  const mailer: BackupAlertMailer =
    mailerOverride ??
    (deps.mailer
      ? (payload) => deps.mailer!.sendMail(payload)
      : sendSmtpMail);

  let stopped = false;
  let checking = false;
  let isAlertActive = false;
  let lastAlertAtMs: number | null = null;
  const targetAlerts = new Map<string, { isAlertActive: boolean; lastAlertAtMs: number | null }>();
  let initialTimer: NodeJS.Timeout | null = null;
  let intervalTimer: NodeJS.Timeout | null = null;

  const checkStatus = async (): Promise<BackupStatusResult> => {
    if (checkStatusOverride) {
      return await checkStatusOverride();
    }
    return await computeBackupStatus({
      dataDir: config.dataDir,
      maxAgeHours: config.backupMaxAgeHours,
      nowMs: now(),
      targets: getTargetStatuses ? getTargetStatuses() : undefined,
    });
  };

  async function checkEnabledTargets(currentMs: number): Promise<void> {
    if (!getTargetStatuses) return;
    const enabledTargets = getTargetStatuses().filter((t) => t && t.enabled);
    const activeIds = new Set(enabledTargets.map((t) => t.id));
    for (const oldId of targetAlerts.keys()) {
      if (!activeIds.has(oldId)) {
        targetAlerts.delete(oldId);
      }
    }

    for (const target of enabledTargets) {
      const evaluation = evaluateTargetHealthForAlert(target, config.backupMaxAgeHours, currentMs);
      const alertState = targetAlerts.get(target.id) || {
        isAlertActive: false,
        lastAlertAtMs: null,
      };
      const roundedAge =
        evaluation.ageHours !== null ? Math.round(evaluation.ageHours * 10) / 10 : null;

      if (evaluation.unhealthy) {
        const shouldAlert =
          alertState.lastAlertAtMs === null ||
          currentMs - alertState.lastAlertAtMs >= BACKUP_ALERT_COOLDOWN_MS;

        if (shouldAlert) {
          alertState.lastAlertAtMs = currentMs;
          alertState.isAlertActive = true;
          targetAlerts.set(target.id, alertState);

          await stateStore.securityLogger
            .record('backup_stale', {
              details: {
                targetId: target.id,
                targetName: target.name,
                targetType: target.type,
                consecutiveFailures: target.consecutiveFailures,
                ...(roundedAge !== null ? { ageHours: roundedAge } : {}),
              },
            })
            .catch(() => {});

          if (!isMailConfigured()) {
            logger.warn(
              `[BackupWatch] Problem z celem kopii "${target.name}" (${target.type}): kolejne błędy=${target.consecutiveFailures}; SMTP nie jest skonfigurowane.`
            );
          } else {
            const recipients = resolveBackupAlertRecipients(
              config.backupAlertEmails,
              stateStore.getUsers() || []
            );
            if (recipients.length > 0) {
              const reasonLine =
                evaluation.reasonCode === 'host_key_changed'
                  ? 'wykryto niezgodny klucz hosta SFTP (wysyłka wstrzymana do czasu zatwierdzenia)'
                  : evaluation.reasonCode === 'consecutive_failures'
                  ? `${target.consecutiveFailures} kolejne próby wysyłki zakończyły się błędem`
                  : roundedAge !== null
                  ? `brak udanej wysyłki od ${roundedAge} h (próg: ${config.backupMaxAgeHours} h)`
                  : `brak udanej wysyłki od ponad ${config.backupMaxAgeHours} h`;

              const safeName = escapeHtml(target.name);
              const safeType = escapeHtml(target.type.toUpperCase());
              const safeErr = target.lastError ? escapeHtml(target.lastError) : '';

              const subject = `Alert: problem z celem kopii "${target.name}" — Zarządzanie Projektami`;
              const text = [
                `Wykryto problem z zewnętrznym celem kopii zapasowej "${target.name}" (${target.type.toUpperCase()}): ${reasonLine}.`,
                target.lastError ? `Ostatni błąd: ${target.lastError}` : '',
                'Zweryfikuj konfigurację oraz połączenie z celem kopii zapasowych w Ustawieniach.',
              ]
                .filter(Boolean)
                .join('\n');
              const html = `<div style="font-family: sans-serif; padding: 20px; color: #1e293b;">
                <h2 style="color: #be123c; margin-top: 0;">Problem z celem kopii zapasowej: ${safeName}</h2>
                <p>Typ celu: <strong>${safeType}</strong></p>
                <p>Przyczyna alertu: <strong>${escapeHtml(reasonLine)}</strong>.</p>
                ${safeErr ? `<p>Ostatni błąd: <code>${safeErr}</code></p>` : ''}
                <p>Zweryfikuj ustawienia celów kopii zapasowych w panelu administratora.</p>
              </div>`;

              try {
                await mailer({ to: recipients, subject, text, html });
                logger.warn(
                  `[BackupWatch] Wysłano alert o problemie z celem kopii "${target.name}" (odbiorców: ${recipients.length}).`
                );
              } catch (mailErr: any) {
                logger.error(
                  '[BackupWatch] Błąd wysyłki alertu SMTP o stanie celu kopii:',
                  mailErr?.message || mailErr
                );
              }
            }
          }
        }
      } else if (alertState.isAlertActive) {
        alertState.isAlertActive = false;
        alertState.lastAlertAtMs = null;
        targetAlerts.set(target.id, alertState);

        await stateStore.securityLogger
          .record('backup_recovered', {
            details: {
              targetId: target.id,
              targetName: target.name,
              targetType: target.type,
              ...(roundedAge !== null ? { ageHours: roundedAge } : {}),
            },
          })
          .catch(() => {});

        if (isMailConfigured()) {
          const recipients = resolveBackupAlertRecipients(
            config.backupAlertEmails,
            stateStore.getUsers() || []
          );
          if (recipients.length > 0) {
            const safeName = escapeHtml(target.name);
            const subject = `Zarządzanie Projektami — cel kopii "${target.name}" znów działa`;
            const text = `Cel kopii zapasowej "${target.name}" (${target.type.toUpperCase()}): wysyłka znów działa prawidłowo.`;
            const html = `<div style="font-family: sans-serif; padding: 20px; color: #1e293b;">
              <h2 style="color: #047857; margin-top: 0;">Cel kopii zapasowej znów działa</h2>
              <p>Wysyłka kopii zapasowej na cel <strong>${safeName}</strong> została przywrócona.</p>
            </div>`;
            try {
              await mailer({ to: recipients, subject, text, html });
            } catch (mailErr: any) {
              logger.error(
                '[BackupWatch] Błąd wysyłki powiadomienia o przywróceniu celu kopii:',
                mailErr?.message || mailErr
              );
            }
          }
        }
      }
    }
  }

  const runCheck = async (): Promise<BackupStatusResult | null> => {
    if (stopped || checking) return null;
    checking = true;
    try {
      const status = await checkStatus();
      const currentMs = now();
      const ageHours = status.lastBackup ? status.lastBackup.ageHours : null;

      if (!status.active) {
        const shouldAlert =
          lastAlertAtMs === null || currentMs - lastAlertAtMs >= BACKUP_ALERT_COOLDOWN_MS;

        if (shouldAlert) {
          lastAlertAtMs = currentMs;
          isAlertActive = true;

          await stateStore.securityLogger
            .record('backup_stale', {
              details: ageHours !== null ? { ageHours } : undefined,
            })
            .catch(() => {});

          if (!isMailConfigured()) {
            logger.warn(
              `[BackupWatch] Brak świeżej kopii zapasowej (wiek: ${ageHours !== null ? `${ageHours} h` : 'brak'}); SMTP nie jest skonfigurowane — zapisano wyłącznie zdarzenie.`
            );
          } else {
            const recipients = resolveBackupAlertRecipients(
              config.backupAlertEmails,
              stateStore.getUsers() || []
            );
            if (recipients.length === 0) {
              logger.warn(
                '[BackupWatch] Brak świeżej kopii zapasowej, ale nie znaleziono adresatów alertu.'
              );
            } else {
              const ageText =
                ageHours !== null ? `${ageHours} h temu` : 'brak jakiejkolwiek kopii';
              const subject = 'Alert: brak świeżej kopii zapasowej — Zarządzanie Projektami';
              const text = `Wykryto brak świeżej kopii zapasowej (ostatnia: ${ageText}; próg: ${config.backupMaxAgeHours} h). Zweryfikuj harmonogram wykonywania kopii zapasowych na serwerze.`;
              const html = `<div style="font-family: sans-serif; padding: 20px; color: #1e293b;">
                <h2 style="color: #be123c; margin-top: 0;">Brak świeżej kopii zapasowej</h2>
                <p>Ostatnia kopia zapasowa na serwerze przekroczyła dopuszczalny wiek (${config.backupMaxAgeHours} h): <strong>${ageText}</strong>.</p>
                <p>Zweryfikuj harmonogram kopii zapasowych (cron / skrypt backupu).</p>
              </div>`;

              try {
                await mailer({ to: recipients, subject, text, html });
                logger.warn(
                  `[BackupWatch] Wysłano alert o braku świeżej kopii zapasowej (liczba odbiorców: ${recipients.length}, wiek: ${ageHours ?? 'brak'}).`
                );
              } catch (mailErr: any) {
                logger.error(
                  '[BackupWatch] Błąd wysyłki alertu SMTP o braku kopii zapasowej:',
                  mailErr?.message || mailErr
                );
              }
            }
          }
        }
      } else if (isAlertActive) {
        isAlertActive = false;
        lastAlertAtMs = null;

        await stateStore.securityLogger
          .record('backup_recovered', {
            details: ageHours !== null ? { ageHours } : undefined,
          })
          .catch(() => {});

        if (!isMailConfigured()) {
          logger.info(
            `[BackupWatch] Kopia zapasowa znów aktualna (wiek: ${ageHours !== null ? `${ageHours} h` : '0 h'}); SMTP nie jest skonfigurowane.`
          );
        } else {
          const recipients = resolveBackupAlertRecipients(
            config.backupAlertEmails,
            stateStore.getUsers() || []
          );
          if (recipients.length > 0) {
            const ageText = ageHours !== null ? `${ageHours} h temu` : 'przed chwilą';
            const subject = 'Zarządzanie Projektami — kopia znów aktualna';
            const text = `Kopia zapasowa na serwerze: kopia znów aktualna (ostatnia kopia: ${ageText}).`;
            const html = `<div style="font-family: sans-serif; padding: 20px; color: #1e293b;">
              <h2 style="color: #047857; margin-top: 0;">Kopia zapasowa znów aktualna</h2>
              <p>Ostatnia kopia zapasowa na serwerze została wykonana prawidłowo (wiek: <strong>${ageText}</strong>).</p>
            </div>`;

            try {
              await mailer({ to: recipients, subject, text, html });
              logger.info(
                `[BackupWatch] Wysłano powiadomienie o powrocie kopii do normy (liczba odbiorców: ${recipients.length}).`
              );
            } catch (mailErr: any) {
              logger.error(
                '[BackupWatch] Błąd wysyłki powiadomienia SMTP o powrocie kopii do normy:',
                mailErr?.message || mailErr
              );
            }
          }
        }
      }

      await checkEnabledTargets(currentMs);

      return status;
    } catch (err: any) {
      logger.error('[BackupWatch] Błąd sprawdzania statusu kopii zapasowej:', err?.message || err);
      return null;
    } finally {
      checking = false;
    }
  };

  if (!disableTimers) {
    initialTimer = setTimeout(() => {
      initialTimer = null;
      if (stopped) return;
      void runCheck();
      intervalTimer = setInterval(() => {
        if (!stopped) {
          void runCheck();
        }
      }, BACKUP_WATCH_INTERVAL_MS);
      intervalTimer.unref?.();
    }, BACKUP_WATCH_INITIAL_DELAY_MS);
    initialTimer.unref?.();
  }

  const stop = () => {
    stopped = true;
    if (initialTimer) {
      clearTimeout(initialTimer);
      initialTimer = null;
    }
    if (intervalTimer) {
      clearInterval(intervalTimer);
      intervalTimer = null;
    }
  };

  return {
    runCheck,
    stop,
  };
}
