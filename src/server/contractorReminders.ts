import {
  PersistedContractorReminderSentRecord,
  PersistedContractorReminderState,
  buildContractorReminderDigests,
  buildManualContractorReminderDigest,
  computeNextContractorRemindersAt,
  renderContractorReminderEmail,
  shouldRunContractorRemindersNow,
} from '../utils/contractorReminders.js';
import { escapeHtml, localDateString } from '../utils/reminders.js';
import { isValidEmail } from '../utils/settingsSchema.js';
import { logger } from './logger.js';
import { MailerService, formatSmtpErrorPolish } from './mailer.js';
import { REMINDER_DEFAULT_SEND_DELAY_MS } from './reminders.js';
import type { SettingsService } from './settings.js';
import type { StateStore } from './state.js';

export const MAX_PERSISTED_CONTRACTOR_REMINDER_RECORDS = 5000;

export interface ContractorReminderStatusPayload {
  ccOwner: boolean;
  lastRunDate: string | null;
  lastRunAt: string | null;
  sentCount: number;
  skippedCount: number;
  errorCount: number;
  lastError: string | null;
  nextScheduledAt: string | null;
  smtpConfigured: boolean;
}

export interface ContractorReminderRunResult {
  executed: boolean;
  alreadyRanToday: boolean;
  smtpConfigured: boolean;
  date: string;
  sentCount: number;
  skippedCount: number;
  errorCount: number;
  lastError: string | null;
}

export interface ContractorReminderPreviewResult {
  to: string;
  ordersCount: number;
  date: string;
}

export interface ManualContractorReminderPreviewPayload {
  contractorId: string;
  contractorName: string;
  to: string;
  cc: string[];
  subject: string;
  text: string;
  html: string;
  ordersCount: number;
  date: string;
  smtpConfigured: boolean;
}

export interface ManualContractorReminderSendResult {
  sent: boolean;
  to: string;
  cc: string[];
  subject: string;
  ordersCount: number;
  sentAt: string;
}

export interface ContractorReminderService {
  stop: () => void;
  getStatus: () => ContractorReminderStatusPayload;
  tick: () => Promise<ContractorReminderRunResult | null>;
  runNow: (options?: {
    force?: boolean;
    projects?: any[];
    contractors?: any[];
    scoped?: boolean;
  }) => Promise<ContractorReminderRunResult>;
  sendPreview: (
    caller: {
      id: string;
      name?: string;
      email?: string;
      role?: string;
    },
    scope?: { projects?: any[]; contractors?: any[] }
  ) => Promise<ContractorReminderPreviewResult>;
  previewManualReminder: (
    contractorId: string,
    scope?: { projects?: any[] }
  ) =>
    | { ok: true; preview: ManualContractorReminderPreviewPayload }
    | { ok: false; status: number; error: string };
  sendManualReminder: (
    contractorId: string,
    callerId?: string,
    scope?: { projects?: any[] }
  ) => Promise<
    | { ok: true; result: ManualContractorReminderSendResult }
    | { ok: false; status: number; error: string }
  >;
}

function defaultDelay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function getOrInitContractorReminderState(
  appState: any
): PersistedContractorReminderState {
  const existing =
    appState &&
    appState.contractorReminderState &&
    typeof appState.contractorReminderState === 'object'
      ? appState.contractorReminderState
      : {};

  const sentRecords: PersistedContractorReminderSentRecord[] = Array.isArray(existing.sentRecords)
    ? existing.sentRecords.filter(
        (r: any): r is PersistedContractorReminderSentRecord =>
          Boolean(
            r &&
              typeof r === 'object' &&
              typeof r.key === 'string' &&
              typeof r.contractorId === 'string' &&
              typeof r.projectId === 'string' &&
              typeof r.costId === 'string' &&
              typeof r.daysOffset === 'number'
          )
      )
    : [];

  return {
    lastRunDate: typeof existing.lastRunDate === 'string' ? existing.lastRunDate : null,
    lastRunAt: typeof existing.lastRunAt === 'string' ? existing.lastRunAt : null,
    sentCount: typeof existing.sentCount === 'number' ? existing.sentCount : 0,
    skippedCount: typeof existing.skippedCount === 'number' ? existing.skippedCount : 0,
    errorCount: typeof existing.errorCount === 'number' ? existing.errorCount : 0,
    lastError: typeof existing.lastError === 'string' ? existing.lastError : null,
    sentContractorIdsDate:
      typeof existing.sentContractorIdsDate === 'string' ? existing.sentContractorIdsDate : null,
    sentContractorIdsToday: Array.isArray(existing.sentContractorIdsToday)
      ? existing.sentContractorIdsToday.filter((id: unknown): id is string => typeof id === 'string')
      : [],
    sentRecords,
  };
}

export function createContractorReminderService(deps: {
  stateStore: StateStore;
  settingsService: SettingsService;
  mailer: MailerService;
  now?: () => number;
  delayFn?: (ms: number) => Promise<void>;
  sendDelayMs?: number;
}): ContractorReminderService {
  const { stateStore, settingsService, mailer } = deps;
  const now = deps.now ?? (() => Date.now());
  const delayFn = deps.delayFn ?? defaultDelay;
  const sendDelayMs =
    typeof deps.sendDelayMs === 'number' && deps.sendDelayMs >= 0
      ? deps.sendDelayMs
      : REMINDER_DEFAULT_SEND_DELAY_MS;

  let stopped = false;
  let activeRunPromise: Promise<ContractorReminderRunResult> | null = null;
  let lastMissingSmtpLoggedDate: string | null = null;

  async function persistState(nextState: PersistedContractorReminderState): Promise<void> {
    const appState = stateStore.ensureStateStructure();
    const boundedRecords =
      nextState.sentRecords.length > MAX_PERSISTED_CONTRACTOR_REMINDER_RECORDS
        ? nextState.sentRecords.slice(-MAX_PERSISTED_CONTRACTOR_REMINDER_RECORDS)
        : nextState.sentRecords;
    appState.contractorReminderState = {
      ...nextState,
      sentRecords: boundedRecords,
    };
    stateStore.setAppState(appState);
    await stateStore.saveStateAtomicAsync();
  }

  function getStatus(): ContractorReminderStatusPayload {
    const appState = stateStore.ensureStateStructure();
    const persisted = getOrInitContractorReminderState(appState);
    const settings = settingsService.getEffectiveContractorReminderSettings();
    const currentMs = now();

    return {
      ccOwner: settings.ccOwner,
      lastRunDate: persisted.lastRunDate,
      lastRunAt: persisted.lastRunAt,
      sentCount: persisted.sentCount,
      skippedCount: persisted.skippedCount,
      errorCount: persisted.errorCount,
      lastError: persisted.lastError,
      nextScheduledAt: computeNextContractorRemindersAt(
        currentMs,
        settings,
        persisted.lastRunDate
      ),
      smtpConfigured: mailer.isMailConfigured(),
    };
  }

  async function executeRun(options: {
    force: boolean;
    isManual: boolean;
    projects?: any[];
    contractors?: any[];
    scoped?: boolean;
  }): Promise<ContractorReminderRunResult> {
    if (activeRunPromise) {
      return await activeRunPromise;
    }

    const runPromise = (async (): Promise<ContractorReminderRunResult> => {
      const currentMs = now();
      const currentIso = new Date(currentMs).toISOString();
      const settings = settingsService.getEffectiveContractorReminderSettings();
      const todayStr = localDateString(currentMs, settings.timezone);
      const appState = stateStore.ensureStateStructure();
      const persisted = getOrInitContractorReminderState(appState);

      if (persisted.sentContractorIdsDate !== todayStr) {
        persisted.sentContractorIdsDate = todayStr;
        persisted.sentContractorIdsToday = [];
      }

      if (
        !options.force &&
        !options.isManual &&
        !shouldRunContractorRemindersNow(currentMs, settings, persisted.lastRunDate)
      ) {
        return {
          executed: false,
          alreadyRanToday: persisted.lastRunDate === todayStr,
          smtpConfigured: mailer.isMailConfigured(),
          date: todayStr,
          sentCount: 0,
          skippedCount: 0,
          errorCount: 0,
          lastError: persisted.lastError,
        };
      }

      if (!mailer.isMailConfigured()) {
        const msg =
          'Serwer SMTP nie jest skonfigurowany — nie wysłano przypomnień do kontrahentów.';
        persisted.lastRunAt = currentIso;
        persisted.sentCount = 0;
        persisted.skippedCount = 0;
        persisted.errorCount = 1;
        persisted.lastError = msg;
        await persistState(persisted);

        if (options.isManual || lastMissingSmtpLoggedDate !== todayStr) {
          lastMissingSmtpLoggedDate = todayStr;
          await stateStore.securityLogger
            .record('contractor_reminders_failed', {
              details: { sentCount: 0, skippedCount: 0, errorCount: 1, reason: 'smtp_not_configured' },
            })
            .catch(() => {});
          logger.warn(
            '[ContractorReminders] Pominięto wysyłkę: serwer SMTP nie jest skonfigurowany.'
          );
        }

        return {
          executed: false,
          alreadyRanToday: false,
          smtpConfigured: false,
          date: todayStr,
          sentCount: 0,
          skippedCount: 0,
          errorCount: 1,
          lastError: msg,
        };
      }

      const alreadyRanToday = !options.force && !options.scoped && persisted.lastRunDate === todayStr;
      const contractors = Array.isArray(options.contractors)
        ? options.contractors
        : Array.isArray(appState.contractors)
          ? appState.contractors
          : [];
      const projects = Array.isArray(options.projects)
        ? options.projects
        : Array.isArray(appState.projects)
          ? appState.projects
          : [];
      const users = Array.isArray(appState.users) ? appState.users : [];

      const sentRecordKeys = new Set(persisted.sentRecords.map((r) => r.key));
      const digests = buildContractorReminderDigests({
        contractors,
        projects,
        users,
        now: currentMs,
        settings,
        sentRecordKeys,
        force: options.force,
      });

      const eligibleContractorsCount = contractors.filter(
        (c: any) =>
          c &&
          c.id &&
          c.isActive !== false &&
          c.reminders?.enabled !== false &&
          typeof c.email === 'string' &&
          isValidEmail(c.email.trim())
      ).length;

      let skippedCount = Math.max(0, eligibleContractorsCount - digests.length);
      const alreadySentTodaySet = new Set(persisted.sentContractorIdsToday);
      const smtpPassword = settingsService.getRuntimeSmtpConfig().password;

      let sentCount = 0;
      let errorCount = 0;
      let lastError: string | null = null;
      let attemptIndex = 0;

      for (const digest of digests) {
        if (!options.force && alreadySentTodaySet.has(digest.contractor.id)) {
          skippedCount += 1;
          continue;
        }

        if (attemptIndex > 0) {
          await delayFn(sendDelayMs);
        }
        attemptIndex += 1;

        const rendered = renderContractorReminderEmail(digest, settings.appBaseUrl);
        const recipientLower = digest.contractor.email.toLowerCase();
        const ccList = settings.ccOwner
          ? digest.ownerEmails.filter((e) => e.toLowerCase() !== recipientLower)
          : [];
        const replyTo = digest.ownerEmails.length > 0 ? digest.ownerEmails[0] : undefined;

        try {
          await mailer.sendMail({
            to: digest.contractor.email,
            ...(ccList.length > 0 ? { cc: ccList } : {}),
            ...(replyTo ? { replyTo } : {}),
            subject: rendered.subject,
            text: rendered.text,
            html: rendered.html,
          });
          sentCount += 1;
          if (!alreadySentTodaySet.has(digest.contractor.id)) {
            alreadySentTodaySet.add(digest.contractor.id);
            persisted.sentContractorIdsToday.push(digest.contractor.id);
          }
          for (const item of digest.items) {
            if (!sentRecordKeys.has(item.recordKey)) {
              sentRecordKeys.add(item.recordKey);
              persisted.sentRecords.push({
                key: item.recordKey,
                contractorId: digest.contractor.id,
                projectId: item.projectId,
                costId: item.costId,
                kind: item.kind,
                daysOffset: item.daysOffset,
                targetDate: item.deliveryDueDate,
                recipientEmail: digest.contractor.email,
                sentAt: currentIso,
              });
            }
          }
          await persistState(persisted);
        } catch (err: any) {
          errorCount += 1;
          lastError = formatSmtpErrorPolish(err, smtpPassword);
          logger.warn(
            `[ContractorReminders] Nie udało się wysłać przypomnienia do kontrahenta (${digest.contractor.id}): ${lastError}`
          );
        }
      }

      if (!options.scoped) {
        persisted.lastRunDate = todayStr;
        persisted.lastRunAt = currentIso;
        persisted.sentCount = sentCount;
        persisted.skippedCount = skippedCount;
        persisted.errorCount = errorCount;
        persisted.lastError = lastError;
      }
      await persistState(persisted);

      const logDetails = { sentCount, skippedCount, errorCount };
      if (sentCount > 0 || errorCount === 0) {
        await stateStore.securityLogger
          .record('contractor_reminders_sent', { details: logDetails })
          .catch(() => {});
      }
      if (errorCount > 0) {
        await stateStore.securityLogger
          .record('contractor_reminders_failed', { details: logDetails })
          .catch(() => {});
      }

      logger.info(
        `[ContractorReminders] Zakończono przebieg (${todayStr}): wysłano=${sentCount}, pominięto=${skippedCount}, błędy=${errorCount}.`
      );

      return {
        executed: true,
        alreadyRanToday,
        smtpConfigured: true,
        date: todayStr,
        sentCount,
        skippedCount,
        errorCount,
        lastError,
      };
    })();

    activeRunPromise = runPromise;
    try {
      return await runPromise;
    } finally {
      if (activeRunPromise === runPromise) {
        activeRunPromise = null;
      }
    }
  }

  async function tick(): Promise<ContractorReminderRunResult | null> {
    if (stopped) return null;
    const settings = settingsService.getEffectiveContractorReminderSettings();
    const appState = stateStore.ensureStateStructure();
    const persisted = getOrInitContractorReminderState(appState);
    if (!shouldRunContractorRemindersNow(now(), settings, persisted.lastRunDate)) {
      return null;
    }
    return await executeRun({ force: false, isManual: false });
  }

  async function runNow(
    options: { force?: boolean; projects?: any[]; contractors?: any[]; scoped?: boolean } = {}
  ): Promise<ContractorReminderRunResult> {
    return await executeRun({
      force: Boolean(options.force),
      isManual: true,
      projects: options.projects,
      contractors: options.contractors,
      scoped: options.scoped,
    });
  }

  async function sendPreview(
    caller: {
      id: string;
      name?: string;
      email?: string;
      role?: string;
    },
    scope?: { projects?: any[]; contractors?: any[] }
  ): Promise<ContractorReminderPreviewResult> {
    if (!mailer.isMailConfigured()) {
      throw new Error('Serwer SMTP nie jest skonfigurowany. Uzupełnij i zapisz ustawienia SMTP.');
    }
    const cleanEmail = typeof caller.email === 'string' ? caller.email.trim() : '';
    if (!cleanEmail || !isValidEmail(cleanEmail)) {
      throw new Error('Twoje konto nie ma przypisanego prawidłowego adresu e-mail.');
    }

    const currentMs = now();
    const settings = settingsService.getEffectiveContractorReminderSettings();
    const appState = stateStore.ensureStateStructure();
    const contractors = Array.isArray(scope?.contractors)
      ? scope!.contractors
      : Array.isArray(appState.contractors)
        ? appState.contractors
        : [];
    const projects = Array.isArray(scope?.projects)
      ? scope!.projects
      : Array.isArray(appState.projects)
        ? appState.projects
        : [];
    const users = Array.isArray(appState.users) ? appState.users : [];
    const todayStr = localDateString(currentMs, settings.timezone);

    const digests = buildContractorReminderDigests({
      contractors,
      projects,
      users,
      now: currentMs,
      settings,
      force: true,
    });

    if (digests.length > 0) {
      const digest = digests[0];
      const rendered = renderContractorReminderEmail(digest, settings.appBaseUrl);
      await mailer.sendMail({
        to: cleanEmail,
        subject: `[PODGLĄD] ${rendered.subject}`,
        text: rendered.text,
        html: rendered.html,
      });
      return {
        to: cleanEmail,
        ordersCount: digest.items.length,
        date: digest.date,
      };
    }

    const safeName = caller.name || cleanEmail;
    const emptySubject = `[PODGLĄD] Przypomnienie o terminach realizacji zleceń (0) — ${todayStr}`;
    const emptyText = [
      `Dzień dobry, ${safeName}!`,
      '',
      `To jest podgląd przypomnienia do kontrahentów (stan na ${todayStr}, strefa ${settings.timezone}).`,
      'Obecnie żadne zlecenie kontrahentów nie przypada w wybranym oknie dni przed lub po terminie wykonania.',
      '',
      '---',
      'Wiadomości do kontrahentów nie zawierają żadnych kwot ani wartości finansowych.',
    ].join('\n');
    const emptyHtml = `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:640px;margin:0 auto;padding:24px;color:#1e293b;background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;">
      <h2 style="margin:0 0 8px 0;font-size:18px;color:#0f172a;">[PODGLĄD] Przypomnienie o terminach realizacji zleceń</h2>
      <p style="margin:0 0 12px 0;font-size:13px;color:#475569;">
        Dzień dobry, <strong>${escapeHtml(safeName)}</strong>! Stan na dzień <strong>${escapeHtml(todayStr)}</strong> (${escapeHtml(settings.timezone)}).
      </p>
      <p style="margin:0;padding:12px;background:#ffffff;border:1px solid #e2e8f0;border-radius:8px;font-size:13px;color:#334155;">
        Obecnie żadne zlecenie kontrahentów nie przypada w skonfigurowanych progach dni przed lub po terminie wykonania.
      </p>
    </div>`;

    await mailer.sendMail({
      to: cleanEmail,
      subject: emptySubject,
      text: emptyText,
      html: emptyHtml,
    });

    return {
      to: cleanEmail,
      ordersCount: 0,
      date: todayStr,
    };
  }

  function previewManualReminder(
    contractorId: string,
    scope?: { projects?: any[] }
  ):
    | { ok: true; preview: ManualContractorReminderPreviewPayload }
    | { ok: false; status: number; error: string } {
    const appState = stateStore.ensureStateStructure();
    const contractors = Array.isArray(appState.contractors) ? appState.contractors : [];
    const contractor = contractors.find((c: any) => c && c.id === contractorId);
    if (!contractor) {
      return { ok: false, status: 404, error: `Kontrahent o ID "${contractorId}" nie został znaleziony.` };
    }

    const settings = settingsService.getEffectiveContractorReminderSettings();
    const built = buildManualContractorReminderDigest({
      contractor,
      projects: Array.isArray(scope?.projects)
        ? scope!.projects
        : Array.isArray(appState.projects)
          ? appState.projects
          : [],
      users: Array.isArray(appState.users) ? appState.users : [],
      now: now(),
      settings,
    });
    if (!built.ok) {
      return built;
    }

    return {
      ok: true,
      preview: {
        contractorId: contractor.id,
        contractorName: contractor.name,
        to: built.digest.contractor.email,
        cc: built.cc,
        subject: built.subject,
        text: built.text,
        html: built.html,
        ordersCount: built.digest.items.length,
        date: built.digest.date,
        smtpConfigured: mailer.isMailConfigured(),
      },
    };
  }

  async function sendManualReminder(
    contractorId: string,
    callerId?: string,
    scope?: { projects?: any[] }
  ): Promise<
    | { ok: true; result: ManualContractorReminderSendResult }
    | { ok: false; status: number; error: string }
  > {
    if (!mailer.isMailConfigured()) {
      return {
        ok: false,
        status: 400,
        error: 'Serwer SMTP nie jest skonfigurowany. Skonfiguruj pocztę w Ustawieniach > Poczta (SMTP).',
      };
    }

    const appState = stateStore.ensureStateStructure();
    const contractors = Array.isArray(appState.contractors) ? appState.contractors : [];
    const contractor = contractors.find((c: any) => c && c.id === contractorId);
    if (!contractor) {
      return { ok: false, status: 404, error: `Kontrahent o ID "${contractorId}" nie został znaleziony.` };
    }

    const currentMs = now();
    const currentIso = new Date(currentMs).toISOString();
    const settings = settingsService.getEffectiveContractorReminderSettings();
    const built = buildManualContractorReminderDigest({
      contractor,
      projects: Array.isArray(scope?.projects)
        ? scope!.projects
        : Array.isArray(appState.projects)
          ? appState.projects
          : [],
      users: Array.isArray(appState.users) ? appState.users : [],
      now: currentMs,
      settings,
    });
    if (!built.ok) {
      return built;
    }

    const smtpPassword = settingsService.getRuntimeSmtpConfig().password;
    try {
      await mailer.sendMail({
        to: built.digest.contractor.email,
        ...(built.cc.length > 0 ? { cc: built.cc } : {}),
        ...(built.replyTo ? { replyTo: built.replyTo } : {}),
        subject: built.subject,
        text: built.text,
        html: built.html,
      });
    } catch (err: any) {
      const msg = formatSmtpErrorPolish(err, smtpPassword);
      await stateStore.securityLogger
        .record('contractor_reminders_failed', {
          userId: callerId,
          details: { manual: true, contractorId: contractor.id, error: msg },
        })
        .catch(() => {});
      return { ok: false, status: 500, error: msg };
    }

    const persisted = getOrInitContractorReminderState(appState);
    const prevPersisted = structuredClone(persisted);
    try {
      for (const item of built.digest.items) {
        persisted.sentRecords.push({
          key: `${item.recordKey}::${currentIso}`,
          contractorId: contractor.id,
          projectId: item.projectId,
          costId: item.costId,
          kind: item.kind,
          daysOffset: item.daysOffset,
          targetDate: item.deliveryDueDate,
          recipientEmail: built.digest.contractor.email,
          sentAt: currentIso,
        });
      }
      await persistState(persisted);
    } catch (persistErr: any) {
      appState.contractorReminderState = prevPersisted;
      logger.warn(
        `[ContractorReminders] Wysłano ręczne przypomnienie (${contractor.id}), ale zapis historii nie powiódł się: ${persistErr?.message || persistErr}`
      );
    }

    await stateStore.securityLogger
      .record('contractor_reminders_sent', {
        userId: callerId,
        details: {
          manual: true,
          contractorId: contractor.id,
          ordersCount: built.digest.items.length,
        },
      })
      .catch(() => {});

    return {
      ok: true,
      result: {
        sent: true,
        to: built.digest.contractor.email,
        cc: built.cc,
        subject: built.subject,
        ordersCount: built.digest.items.length,
        sentAt: currentIso,
      },
    };
  }

  function stop(): void {
    stopped = true;
  }

  return {
    stop,
    getStatus,
    tick,
    runNow,
    sendPreview,
    previewManualReminder,
    sendManualReminder,
  };
}
