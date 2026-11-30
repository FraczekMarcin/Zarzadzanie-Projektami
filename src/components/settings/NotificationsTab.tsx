import React, { useEffect, useState } from 'react';
import {
  Bell,
  CalendarClock,
  Gavel,
  Save,
  Send,
  Play,
  Lock,
  AlertTriangle,
  AlertCircle,
  CheckCircle2,
  RefreshCw,
} from 'lucide-react';
import type { User } from '../../types';
import type { AdminSettingsResponse } from '../../utils/settingsSchema';
import { POPULAR_TIMEZONES } from '../../utils/reminders';
import {
  WEEKLY_DAY_OPTIONS,
  WEEKLY_MAX_ITEMS_PER_PROJECT,
  WEEKLY_MIN_ITEMS_PER_PROJECT,
} from '../../utils/weeklySummary';
import { normalizeSubmitError, parseApiErrorResponse, useFormSubmit } from '../../hooks/useFormSubmit';
import { FormError } from '../FormError';
import { useSettingsTabDirty } from './SettingsDirtyContext';

export interface ReminderStatusResponse {
  enabled: boolean;
  lastRunDate: string | null;
  lastRunAt: string | null;
  sentCount: number;
  skippedCount: number;
  errorCount: number;
  lastError: string | null;
  nextScheduledAt: string | null;
  smtpConfigured: boolean;
}

export interface WeeklySummaryStatusResponse {
  enabled: boolean;
  lastSentWeekKey: string | null;
  lastRunAt: string | null;
  sentCount: number;
  skippedCount: number;
  errorCount: number;
  lastError: string | null;
  nextScheduledAt: string | null;
  timezone: string;
  smtpConfigured: boolean;
}

export interface TenderReminderStatusResponse {
  enabled: boolean;
  lastRunDate: string | null;
  lastRunAt: string | null;
  sentCount: number;
  skippedCount: number;
  errorCount: number;
  lastError: string | null;
  nextScheduledAt: string | null;
  smtpConfigured: boolean;
}

export interface NotificationsTabProps {
  isOpen: boolean;
  currentUser: User | null;
  onOpenSmtpTab?: () => void;
}

const DAY_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 7, label: '7 dni przed terminem' },
  { value: 3, label: '3 dni przed terminem' },
  { value: 2, label: '2 dni przed terminem' },
  { value: 1, label: '1 dzień przed terminem (jutro)' },
  { value: 0, label: 'W dniu terminu (0 dni)' },
];

const TENDER_DAY_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 30, label: '30 dni przed terminem' },
  { value: 14, label: '14 dni przed terminem' },
  { value: 7, label: '7 dni przed terminem' },
  { value: 3, label: '3 dni przed terminem' },
  { value: 1, label: '1 dzień przed terminem (jutro)' },
  { value: 0, label: 'W dniu terminu (0 dni)' },
];

export const NotificationsTab: React.FC<NotificationsTabProps> = ({
  isOpen,
  currentUser,
  onOpenSmtpTab,
}) => {
  const reportTabDirty = useSettingsTabDirty();
  const [data, setData] = useState<AdminSettingsResponse | null>(null);
  const [status, setStatus] = useState<ReminderStatusResponse | null>(null);
  const [weeklyStatus, setWeeklyStatus] = useState<WeeklySummaryStatusResponse | null>(null);
  const [tenderStatus, setTenderStatus] = useState<TenderReminderStatusResponse | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Pola formularza — przypomnienia dzienne
  const [enabled, setEnabled] = useState(false);
  const [sendHour, setSendHour] = useState<number>(8);
  const [timezone, setTimezone] = useState<string>('Europe/Warsaw');
  const [useCustomTimezone, setUseCustomTimezone] = useState(false);
  const [daysBefore, setDaysBefore] = useState<number[]>([1, 0]);
  const [notifyOverdue, setNotifyOverdue] = useState(true);
  const [appBaseUrl, setAppBaseUrl] = useState('');

  // Pola formularza — podsumowanie tygodniowe
  const [wsEnabled, setWsEnabled] = useState(false);
  const [wsDayOfWeek, setWsDayOfWeek] = useState<number>(1);
  const [wsTime, setWsTime] = useState<string>('08:00');
  const [wsWindowDays, setWsWindowDays] = useState<7 | 14>(7);
  const [wsIncludeAdmins, setWsIncludeAdmins] = useState(true);
  const [wsMaxItemsPerProject, setWsMaxItemsPerProject] = useState<number>(15);

  // Pola formularza — przypomnienia o przetargach
  const [trEnabled, setTrEnabled] = useState(true);
  const [trDaysBefore, setTrDaysBefore] = useState<number[]>([14, 7, 3, 1, 0]);
  const [trIncludeResolution, setTrIncludeResolution] = useState(false);

  const [currentPassword, setCurrentPassword] = useState('');
  const saveSubmit = useFormSubmit();
  const [saveSuccess, setSaveSuccess] = useState<string | null>(null);
  const saveErrorId = 'notifications-save-error';

  // Podgląd i ręczne uruchomienie — przypomnienia dzienne
  const dailyActionSubmit = useFormSubmit();
  const [dailyActionKind, setDailyActionKind] = useState<'preview' | 'run' | null>(null);
  const [forceRun, setForceRun] = useState(false);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);

  // Podgląd i ręczne uruchomienie — podsumowanie tygodniowe
  const weeklyActionSubmit = useFormSubmit();
  const [weeklyActionKind, setWeeklyActionKind] = useState<'preview' | 'run' | null>(null);
  const [forceWeeklyRun, setForceWeeklyRun] = useState(false);
  const [weeklyActionSuccess, setWeeklyActionSuccess] = useState<string | null>(null);

  // Podgląd i ręczne uruchomienie — przypomnienia o przetargach
  const tenderActionSubmit = useFormSubmit();
  const [tenderActionKind, setTenderActionKind] = useState<'preview' | 'run' | null>(null);
  const [forceTenderRun, setForceTenderRun] = useState(false);
  const [tenderActionSuccess, setTenderActionSuccess] = useState<string | null>(null);

  const applyResponseToForm = (payload: AdminSettingsResponse) => {
    setData(payload);
    setEnabled(payload.reminders.enabled.value);
    setSendHour(payload.reminders.sendHour.value);
    const tz = payload.reminders.timezone.value || 'Europe/Warsaw';
    setTimezone(tz);
    setUseCustomTimezone(!POPULAR_TIMEZONES.includes(tz));
    setDaysBefore([...payload.reminders.daysBefore.value]);
    setNotifyOverdue(payload.reminders.notifyOverdue.value);
    setAppBaseUrl(payload.reminders.appBaseUrl.value || '');

    if (payload.weeklySummary) {
      setWsEnabled(payload.weeklySummary.enabled.value);
      setWsDayOfWeek(payload.weeklySummary.dayOfWeek.value);
      setWsTime(payload.weeklySummary.time.value || '08:00');
      setWsWindowDays(payload.weeklySummary.windowDays.value === 14 ? 14 : 7);
      setWsIncludeAdmins(payload.weeklySummary.includeAdmins.value);
      setWsMaxItemsPerProject(payload.weeklySummary.maxItemsPerProject.value);
    }

    if (payload.tenderReminders) {
      setTrEnabled(payload.tenderReminders.enabled.value);
      setTrDaysBefore([...payload.tenderReminders.daysBefore.value]);
      setTrIncludeResolution(payload.tenderReminders.includeResolution.value);
    }
  };

  const fetchAll = async () => {
    if (currentUser?.role !== 'admin') return;
    setIsLoading(true);
    setLoadError(null);
    try {
      const [settingsRes, statusRes, weeklyStatusRes, tenderStatusRes] = await Promise.all([
        fetch('/api/admin/settings', { credentials: 'same-origin' }),
        fetch('/api/admin/reminders/status', { credentials: 'same-origin' }),
        fetch('/api/admin/weekly-summary/status', { credentials: 'same-origin' }),
        fetch('/api/admin/tender-reminders/status', { credentials: 'same-origin' }),
      ]);

      if (!settingsRes.ok) {
        const parsed = await parseApiErrorResponse(
          settingsRes,
          'Nie udało się pobrać ustawień powiadomień.'
        );
        setLoadError(parsed.error);
        return;
      }
      const settingsJson = await settingsRes.json();
      applyResponseToForm(settingsJson as AdminSettingsResponse);
      if (statusRes.ok) {
        const statusJson = await statusRes.json().catch(() => null);
        if (statusJson) setStatus(statusJson as ReminderStatusResponse);
      }
      if (weeklyStatusRes.ok) {
        const weeklyStatusJson = await weeklyStatusRes.json().catch(() => null);
        if (weeklyStatusJson) setWeeklyStatus(weeklyStatusJson as WeeklySummaryStatusResponse);
      }
      if (tenderStatusRes.ok) {
        const tenderStatusJson = await tenderStatusRes.json().catch(() => null);
        if (tenderStatusJson) setTenderStatus(tenderStatusJson as TenderReminderStatusResponse);
      }
    } catch (err: unknown) {
      setLoadError(normalizeSubmitError(err, 'Błąd połączenia z serwerem.').error);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    if (isOpen && currentUser?.role === 'admin') {
      fetchAll();
    }
  }, [isOpen]);

  const isDaysEqual =
    Boolean(data) &&
    daysBefore.length === data!.reminders.daysBefore.value.length &&
    daysBefore.every((d, i) => d === data!.reminders.daysBefore.value[i]);

  const isTenderDaysEqual =
    Boolean(data?.tenderReminders) &&
    trDaysBefore.length === data!.tenderReminders.daysBefore.value.length &&
    trDaysBefore.every((d, i) => d === data!.tenderReminders.daysBefore.value[i]);

  const isDirty = Boolean(
    isOpen &&
      data &&
      (enabled !== data.reminders.enabled.value ||
        sendHour !== data.reminders.sendHour.value ||
        timezone !== (data.reminders.timezone.value || 'Europe/Warsaw') ||
        !isDaysEqual ||
        notifyOverdue !== data.reminders.notifyOverdue.value ||
        appBaseUrl !== (data.reminders.appBaseUrl.value || '') ||
        (data.weeklySummary &&
          (wsEnabled !== data.weeklySummary.enabled.value ||
            wsDayOfWeek !== data.weeklySummary.dayOfWeek.value ||
            wsTime !== (data.weeklySummary.time.value || '08:00') ||
            wsWindowDays !== (data.weeklySummary.windowDays.value === 14 ? 14 : 7) ||
            wsIncludeAdmins !== data.weeklySummary.includeAdmins.value ||
            wsMaxItemsPerProject !== data.weeklySummary.maxItemsPerProject.value)) ||
        (data.tenderReminders &&
          (trEnabled !== data.tenderReminders.enabled.value ||
            !isTenderDaysEqual ||
            trIncludeResolution !== data.tenderReminders.includeResolution.value)) ||
        currentPassword.length > 0)
  );

  useEffect(() => {
    reportTabDirty('notifications', isDirty);
    return () => reportTabDirty('notifications', false);
  }, [isDirty, reportTabDirty]);

  const toggleDay = (day: number) => {
    setDaysBefore((prev) =>
      prev.includes(day)
        ? prev.filter((d) => d !== day)
        : [...prev, day].sort((a, b) => b - a)
    );
  };

  const toggleTenderDay = (day: number) => {
    setTrDaysBefore((prev) =>
      prev.includes(day)
        ? prev.filter((d) => d !== day)
        : [...prev, day].sort((a, b) => b - a)
    );
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!data) return;

    saveSubmit.clearError();
    setSaveSuccess(null);

    if (!currentPassword) {
      saveSubmit.setValidationError(
        'Podaj aktualne hasło administratora, aby zapisać ustawienia.',
        'currentPassword'
      );
      return;
    }

    const remindersPatch: Record<string, any> = {
      daysBefore,
      notifyOverdue,
      appBaseUrl: appBaseUrl.trim(),
    };
    if (!data.reminders.enabled.locked) remindersPatch.enabled = enabled;
    if (!data.reminders.sendHour.locked) remindersPatch.sendHour = sendHour;
    if (!data.reminders.timezone.locked) remindersPatch.timezone = timezone.trim();

    const weeklySummaryPatch: Record<string, any> = {
      windowDays: wsWindowDays,
      includeAdmins: wsIncludeAdmins,
      maxItemsPerProject: wsMaxItemsPerProject,
    };
    if (!data.weeklySummary.enabled.locked) weeklySummaryPatch.enabled = wsEnabled;
    if (!data.weeklySummary.dayOfWeek.locked) weeklySummaryPatch.dayOfWeek = wsDayOfWeek;
    if (!data.weeklySummary.time.locked) weeklySummaryPatch.time = wsTime.trim();

    const tenderRemindersPatch: Record<string, any> = {
      enabled: trEnabled,
      daysBefore: trDaysBefore,
      includeResolution: trIncludeResolution,
    };

    await saveSubmit.submit(
      async () => {
        const res = await fetch('/api/admin/settings', {
          method: 'PUT',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            currentPassword,
            reminders: remindersPatch,
            weeklySummary: weeklySummaryPatch,
            tenderReminders: tenderRemindersPatch,
          }),
        });
        if (!res.ok) {
          const parsed = await parseApiErrorResponse(
            res,
            'Nie udało się zapisać ustawień powiadomień.'
          );
          return { ok: false, status: res.status, ...parsed };
        }
        const json = await res.json().catch(() => ({}));
        if (json.settings) {
          applyResponseToForm(json.settings as AdminSettingsResponse);
        }
        setCurrentPassword('');
        setSaveSuccess(
          Array.isArray(json.changedFields) && json.changedFields.length > 0
            ? 'Ustawienia powiadomień zostały zapisane i obowiązują natychmiast.'
            : 'Brak nowych zmian do zapisania.'
        );
        // Odśwież status harmonogramów (np. nextScheduledAt)
        const [statusRes, weeklyStatusRes, tenderStatusRes] = await Promise.all([
          fetch('/api/admin/reminders/status', { credentials: 'same-origin' }),
          fetch('/api/admin/weekly-summary/status', { credentials: 'same-origin' }),
          fetch('/api/admin/tender-reminders/status', { credentials: 'same-origin' }),
        ]);
        if (statusRes.ok) {
          const statusJson = await statusRes.json().catch(() => null);
          if (statusJson) setStatus(statusJson);
        }
        if (weeklyStatusRes.ok) {
          const weeklyStatusJson = await weeklyStatusRes.json().catch(() => null);
          if (weeklyStatusJson) setWeeklyStatus(weeklyStatusJson);
        }
        if (tenderStatusRes.ok) {
          const tenderStatusJson = await tenderStatusRes.json().catch(() => null);
          if (tenderStatusJson) setTenderStatus(tenderStatusJson);
        }
        return { ok: true };
      },
      { fallbackError: 'Nie udało się zapisać ustawień powiadomień.' }
    );
  };

  const handleSendPreview = async () => {
    setActionSuccess(null);
    setDailyActionKind('preview');
    try {
      await dailyActionSubmit.submit(
        async () => {
          const res = await fetch('/api/admin/reminders/preview', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
          });
          if (!res.ok) {
            const parsed = await parseApiErrorResponse(
              res,
              'Nie udało się wysłać wiadomości podglądu.'
            );
            return { ok: false, status: res.status, ...parsed };
          }
          const json = await res.json().catch(() => ({}));
          setActionSuccess(
            json.message || 'Wiadomość podglądu została wysłana na Twój adres e-mail.'
          );
          return { ok: true };
        },
        { fallbackError: 'Nie udało się wysłać wiadomości podglądu.' }
      );
    } finally {
      setDailyActionKind(null);
    }
  };

  const handleRunNow = async () => {
    setActionSuccess(null);
    setDailyActionKind('run');
    try {
      await dailyActionSubmit.submit(
        async () => {
          const res = await fetch('/api/admin/reminders/run-now', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ force: forceRun }),
          });
          if (!res.ok) {
            const parsed = await parseApiErrorResponse(
              res,
              'Nie udało się uruchomić wysyłki przypomnień.'
            );
            return { ok: false, status: res.status, ...parsed };
          }
          const json = await res.json().catch(() => ({}));
          if (json.status) {
            setStatus(json.status as ReminderStatusResponse);
          }
          setActionSuccess(
            `Przebieg przypomnień zakończony: wysłano ${json.sentCount ?? 0}, pominięto ${json.skippedCount ?? 0}, błędy ${json.errorCount ?? 0}.`
          );
          return { ok: true };
        },
        { fallbackError: 'Nie udało się uruchomić wysyłki przypomnień.' }
      );
    } finally {
      setDailyActionKind(null);
    }
  };

  const handleSendWeeklyPreview = async () => {
    setWeeklyActionSuccess(null);
    setWeeklyActionKind('preview');
    try {
      await weeklyActionSubmit.submit(
        async () => {
          const res = await fetch('/api/admin/weekly-summary/preview', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
          });
          if (!res.ok) {
            const parsed = await parseApiErrorResponse(
              res,
              'Nie udało się wysłać podglądu podsumowania tygodniowego.'
            );
            return { ok: false, status: res.status, ...parsed };
          }
          const json = await res.json().catch(() => ({}));
          setWeeklyActionSuccess(
            json.message ||
              'Podgląd podsumowania tygodniowego został wysłany na Twój adres e-mail.'
          );
          return { ok: true };
        },
        { fallbackError: 'Nie udało się wysłać podglądu podsumowania tygodniowego.' }
      );
    } finally {
      setWeeklyActionKind(null);
    }
  };

  const handleRunWeeklyNow = async () => {
    setWeeklyActionSuccess(null);
    setWeeklyActionKind('run');
    try {
      await weeklyActionSubmit.submit(
        async () => {
          const res = await fetch('/api/admin/weekly-summary/run-now', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ force: forceWeeklyRun }),
          });
          if (!res.ok) {
            const parsed = await parseApiErrorResponse(
              res,
              'Nie udało się uruchomić wysyłki podsumowania tygodniowego.'
            );
            return { ok: false, status: res.status, ...parsed };
          }
          const json = await res.json().catch(() => ({}));
          if (json.status) {
            setWeeklyStatus(json.status as WeeklySummaryStatusResponse);
          }
          setWeeklyActionSuccess(
            `Przebieg podsumowania tygodniowego (${json.weekKey ?? ''}) zakończony: wysłano ${json.sentCount ?? 0}, pominięto ${json.skippedCount ?? 0}, błędy ${json.errorCount ?? 0}.`
          );
          return { ok: true };
        },
        { fallbackError: 'Nie udało się uruchomić wysyłki podsumowania tygodniowego.' }
      );
    } finally {
      setWeeklyActionKind(null);
    }
  };

  const handleSendTenderPreview = async () => {
    setTenderActionSuccess(null);
    setTenderActionKind('preview');
    try {
      await tenderActionSubmit.submit(
        async () => {
          const res = await fetch('/api/admin/tender-reminders/preview', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
          });
          if (!res.ok) {
            const parsed = await parseApiErrorResponse(
              res,
              'Nie udało się wysłać podglądu przypomnień o przetargach.'
            );
            return { ok: false, status: res.status, ...parsed };
          }
          const json = await res.json().catch(() => ({}));
          setTenderActionSuccess(
            json.message || 'Podgląd przypomnień o przetargach został wysłany na Twój adres e-mail.'
          );
          return { ok: true };
        },
        { fallbackError: 'Nie udało się wysłać podglądu przypomnień o przetargach.' }
      );
    } finally {
      setTenderActionKind(null);
    }
  };

  const handleRunTenderNow = async () => {
    setTenderActionSuccess(null);
    setTenderActionKind('run');
    try {
      await tenderActionSubmit.submit(
        async () => {
          const res = await fetch('/api/admin/tender-reminders/run-now', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ force: forceTenderRun }),
          });
          if (!res.ok) {
            const parsed = await parseApiErrorResponse(
              res,
              'Nie udało się uruchomić wysyłki przypomnień o przetargach.'
            );
            return { ok: false, status: res.status, ...parsed };
          }
          const json = await res.json().catch(() => ({}));
          if (json.status) {
            setTenderStatus(json.status as TenderReminderStatusResponse);
          }
          setTenderActionSuccess(
            `Przebieg przypomnień o przetargach zakończony: wysłano ${json.sentCount ?? 0}, pominięto ${json.skippedCount ?? 0}, błędy ${json.errorCount ?? 0}.`
          );
          return { ok: true };
        },
        { fallbackError: 'Nie udało się uruchomić wysyłki przypomnień o przetargach.' }
      );
    } finally {
      setTenderActionKind(null);
    }
  };

  const renderEnvLockNote = (envVar?: string) => (
    <p className="mt-1 text-[11px] text-amber-800 dark:text-amber-300 flex items-center gap-1">
      <Lock className="w-3 h-3 shrink-0" aria-hidden="true" />
      <span>Ustawione zmienną środowiskową {envVar}</span>
    </p>
  );

  const formatNextWeeklyRunPl = (isoUtc: string | null, tz: string): string => {
    if (!isoUtc) return 'Harmonogram wyłączony';
    try {
      const formatted = new Intl.DateTimeFormat('pl-PL', {
        timeZone: tz,
        weekday: 'long',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).format(new Date(isoUtc));
      return `${formatted} (${tz})`;
    } catch {
      return `${isoUtc} (${tz})`;
    }
  };

  const smtpConfigured = status
    ? status.smtpConfigured
    : weeklyStatus
    ? weeklyStatus.smtpConfigured
    : Boolean(data?.smtp.configured);

  return (
    <div className="space-y-5 max-w-3xl">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h4 className="font-bold text-slate-900 dark:text-white text-base flex items-center gap-2">
            <Bell className="w-4 h-4 text-sky-700 dark:text-sky-400" aria-hidden="true" />
            <span>Powiadomienia</span>
          </h4>
          <p className="text-slate-600 dark:text-slate-400 text-xs mt-0.5">
            Dzienne zbiorcze przypomnienia e-mail o zbliżających się i zaległych terminach zadań (maksymalnie jedna wiadomość dziennie na osobę).
          </p>
        </div>

        <button
          type="button"
          onClick={fetchAll}
          disabled={isLoading}
          className="flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} aria-hidden="true" />
          <span>Odśwież</span>
        </button>
      </div>

      {loadError && (
        <div role="alert" className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-xs flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>{loadError}</span>
        </div>
      )}

      {data && !smtpConfigured && (
        <div role="alert" className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-200 text-xs flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-2.5 flex-1 min-w-[220px]">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-700 dark:text-amber-400" aria-hidden="true" />
            <div>
              <div className="font-bold">Poczta SMTP nie jest skonfigurowana</div>
              <p className="mt-0.5">
                Wysyłka przypomnień e-mail wymaga skonfigurowania serwera pocztowego w zakładce Poczta (SMTP).
              </p>
            </div>
          </div>
          {onOpenSmtpTab && (
            <button
              type="button"
              onClick={onOpenSmtpTab}
              className="px-3 py-1.5 rounded-lg bg-amber-700 hover:bg-amber-800 text-white text-xs font-semibold shrink-0 transition-colors"
            >
              Przejdź do Poczta (SMTP)
            </button>
          )}
        </div>
      )}

      {data && (
        <>
          <form onSubmit={handleSave} className="space-y-4 p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-950/30">
            <div>
              <label className="flex items-start gap-2.5 cursor-pointer select-none">
                <input
                  id="reminders-enabled"
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => setEnabled(e.target.checked)}
                  disabled={data.reminders.enabled.locked}
                  className="mt-0.5 rounded border-slate-300 dark:border-slate-700 text-sky-700 focus:ring-sky-600"
                />
                <span>
                  <span className="block text-xs font-semibold text-slate-900 dark:text-white">
                    Włącz codzienne przypomnienia e-mail o terminach zadań
                  </span>
                  <span className="block text-[11px] text-slate-600 dark:text-slate-400">
                    Każdy aktywny użytkownik z przypisanymi zadaniami otrzyma co najwyżej jedno zbiorcze zestawienie dziennie.
                  </span>
                </span>
              </label>
              {data.reminders.enabled.locked && renderEnvLockNote(data.reminders.enabled.envVar)}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label htmlFor="reminders-send-hour" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Godzina wysyłki (0–23)
                </label>
                <select
                  id="reminders-send-hour"
                  value={sendHour}
                  onChange={(e) => setSendHour(Number(e.target.value))}
                  disabled={data.reminders.sendHour.locked}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs disabled:opacity-60 disabled:bg-slate-100 dark:disabled:bg-slate-800"
                >
                  {Array.from({ length: 24 }, (_, h) => (
                    <option key={h} value={h}>
                      {String(h).padStart(2, '0')}:00
                    </option>
                  ))}
                </select>
                {data.reminders.sendHour.locked && renderEnvLockNote(data.reminders.sendHour.envVar)}
              </div>

              <div>
                <label htmlFor="reminders-timezone-select" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Strefa czasowa (IANA)
                </label>
                <select
                  id="reminders-timezone-select"
                  value={useCustomTimezone ? '__custom__' : timezone}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (val === '__custom__') {
                      setUseCustomTimezone(true);
                    } else {
                      setUseCustomTimezone(false);
                      setTimezone(val);
                    }
                  }}
                  disabled={data.reminders.timezone.locked}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs disabled:opacity-60 disabled:bg-slate-100 dark:disabled:bg-slate-800"
                >
                  {POPULAR_TIMEZONES.map((tz) => (
                    <option key={tz} value={tz}>
                      {tz}
                    </option>
                  ))}
                  <option value="__custom__">Inna strefa IANA (wpisz ręcznie)</option>
                </select>
                {useCustomTimezone && (
                  <input
                    id="reminders-timezone-custom"
                    type="text"
                    value={timezone}
                    onChange={(e) => setTimezone(e.target.value)}
                    disabled={data.reminders.timezone.locked}
                    aria-label="Własna strefa czasowa IANA"
                    placeholder="np. Europe/Zurich"
                    className="mt-2 w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs disabled:opacity-60 disabled:bg-slate-100 dark:disabled:bg-slate-800"
                  />
                )}
                {data.reminders.timezone.locked && renderEnvLockNote(data.reminders.timezone.envVar)}
              </div>
            </div>

            <div>
              <div className="text-xs font-semibold text-slate-700 dark:text-slate-300 mb-2">
                Kiedy uwzględniać zbliżające się zadania
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {DAY_OPTIONS.map((opt) => (
                  <label
                    key={opt.value}
                    className="flex items-center gap-2 p-2 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 cursor-pointer select-none"
                  >
                    <input
                      type="checkbox"
                      checked={daysBefore.includes(opt.value)}
                      onChange={() => toggleDay(opt.value)}
                      className="rounded border-slate-300 dark:border-slate-700 text-sky-700 focus:ring-sky-600"
                    />
                    <span className="text-xs text-slate-800 dark:text-slate-200">{opt.label}</span>
                  </label>
                ))}
              </div>
            </div>

            <div>
              <label className="flex items-start gap-2.5 cursor-pointer select-none">
                <input
                  id="reminders-notify-overdue"
                  type="checkbox"
                  checked={notifyOverdue}
                  onChange={(e) => setNotifyOverdue(e.target.checked)}
                  className="mt-0.5 rounded border-slate-300 dark:border-slate-700 text-sky-700 focus:ring-sky-600"
                />
                <span>
                  <span className="block text-xs font-semibold text-slate-800 dark:text-slate-200">
                    Dołącz zadania po terminie (maksymalnie przez 3 dni po upływie terminu)
                  </span>
                </span>
              </label>
            </div>

            <div>
              <label htmlFor="reminders-app-base-url" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                Adres bazowy aplikacji w linkach (appBaseUrl)
              </label>
              <input
                id="reminders-app-base-url"
                type="url"
                value={appBaseUrl}
                onChange={(e) => setAppBaseUrl(e.target.value)}
                placeholder="https://projekty.twojadomena.pl"
                className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs"
              />
              <p className="mt-1 text-[11px] text-slate-600 dark:text-slate-400">
                Gdy pusty, wiadomości e-mail nie będą zawierać linków klikalnych do zadań (domyślnie używa PUBLIC_BASE_URL lub https://APP_HOST w trybie HTTPS).
              </p>
            </div>

            {/* Sekcja: Podsumowanie tygodniowe dla kierowników projektów */}
            <div className="pt-4 border-t border-slate-200 dark:border-slate-800 space-y-4">
              <div>
                <h5 className="font-bold text-slate-900 dark:text-white text-sm flex items-center gap-2">
                  <CalendarClock className="w-4 h-4 text-sky-700 dark:text-sky-400" aria-hidden="true" />
                  <span>Podsumowanie tygodniowe</span>
                </h5>
                <p className="text-[11px] text-slate-600 dark:text-slate-400 mt-0.5">
                  Cotygodniowy zbiorczy raport zaległych i kończących się zadań ze wszystkich aktywnych projektów dla kierowników projektów (korzysta z powyższej strefy czasowej IANA i appBaseUrl).
                </p>
              </div>

              <div>
                <label className="flex items-start gap-2.5 cursor-pointer select-none">
                  <input
                    id="weekly-summary-enabled"
                    type="checkbox"
                    checked={wsEnabled}
                    onChange={(e) => setWsEnabled(e.target.checked)}
                    disabled={data.weeklySummary.enabled.locked}
                    className="mt-0.5 rounded border-slate-300 dark:border-slate-700 text-sky-700 focus:ring-sky-600"
                  />
                  <span>
                    <span className="block text-xs font-semibold text-slate-900 dark:text-white">
                      Włącz cotygodniowe podsumowanie dla kierowników projektów
                    </span>
                    <span className="block text-[11px] text-slate-600 dark:text-slate-400">
                      Wysyłane raz w tygodniu w wybranym dniu i godzinie (puste raporty bez zaległych i kończących się zadań są pomijane).
                    </span>
                  </span>
                </label>
                {data.weeklySummary.enabled.locked && renderEnvLockNote(data.weeklySummary.enabled.envVar)}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div>
                  <label htmlFor="weekly-summary-day" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Dzień wysyłki
                  </label>
                  <select
                    id="weekly-summary-day"
                    value={wsDayOfWeek}
                    onChange={(e) => setWsDayOfWeek(Number(e.target.value))}
                    disabled={data.weeklySummary.dayOfWeek.locked}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs disabled:opacity-60 disabled:bg-slate-100 dark:disabled:bg-slate-800"
                  >
                    {WEEKLY_DAY_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  {data.weeklySummary.dayOfWeek.locked && renderEnvLockNote(data.weeklySummary.dayOfWeek.envVar)}
                </div>

                <div>
                  <label htmlFor="weekly-summary-time" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Godzina wysyłki (HH:MM)
                  </label>
                  <input
                    id="weekly-summary-time"
                    type="time"
                    value={wsTime}
                    onChange={(e) => setWsTime(e.target.value)}
                    disabled={data.weeklySummary.time.locked}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs disabled:opacity-60 disabled:bg-slate-100 dark:disabled:bg-slate-800"
                  />
                  {data.weeklySummary.time.locked && renderEnvLockNote(data.weeklySummary.time.envVar)}
                </div>

                <div>
                  <label htmlFor="weekly-summary-window" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Okno dla kończących się zadań
                  </label>
                  <select
                    id="weekly-summary-window"
                    value={wsWindowDays}
                    onChange={(e) => setWsWindowDays(Number(e.target.value) === 14 ? 14 : 7)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs"
                  >
                    <option value={7}>7 dni naprzód</option>
                    <option value={14}>14 dni naprzód</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 items-center">
                <div>
                  <label className="flex items-start gap-2.5 cursor-pointer select-none">
                    <input
                      id="weekly-summary-include-admins"
                      type="checkbox"
                      checked={wsIncludeAdmins}
                      onChange={(e) => setWsIncludeAdmins(e.target.checked)}
                      className="mt-0.5 rounded border-slate-300 dark:border-slate-700 text-sky-700 focus:ring-sky-600"
                    />
                    <span className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                      Uwzględnij administratorów (oprócz kierowników projektów)
                    </span>
                  </label>
                </div>

                <div>
                  <label htmlFor="weekly-summary-max-items" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Maks. zadań w sekcji projektu ({WEEKLY_MIN_ITEMS_PER_PROJECT}–{WEEKLY_MAX_ITEMS_PER_PROJECT})
                  </label>
                  <input
                    id="weekly-summary-max-items"
                    type="number"
                    min={WEEKLY_MIN_ITEMS_PER_PROJECT}
                    max={WEEKLY_MAX_ITEMS_PER_PROJECT}
                    value={wsMaxItemsPerProject}
                    onChange={(e) => setWsMaxItemsPerProject(Number(e.target.value))}
                    className="w-full sm:w-32 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs"
                  />
                </div>
              </div>
            </div>

            {/* Sekcja: Przypomnienia o terminach przetargów */}
            <div className="pt-4 border-t border-slate-200 dark:border-slate-800 space-y-4">
              <div>
                <h5 className="font-bold text-slate-900 dark:text-white text-sm flex items-center gap-2">
                  <Gavel className="w-4 h-4 text-sky-700 dark:text-sky-400" aria-hidden="true" />
                  <span>Przypomnienia o przetargach</span>
                </h5>
                <p className="text-[11px] text-slate-600 dark:text-slate-400 mt-0.5">
                  Zbiorcze powiadomienia e-mail dla użytkowników z uprawnieniem tenders.view o ogłoszonych przetargach z nadchodzącymi terminami (bez kwot i cen w treści wiadomości).
                </p>
              </div>

              <div>
                <label className="flex items-start gap-2.5 cursor-pointer select-none">
                  <input
                    id="tender-reminders-enabled"
                    type="checkbox"
                    checked={trEnabled}
                    onChange={(e) => setTrEnabled(e.target.checked)}
                    className="mt-0.5 rounded border-slate-300 dark:border-slate-700 text-sky-700 focus:ring-sky-600"
                  />
                  <span>
                    <span className="block text-xs font-semibold text-slate-900 dark:text-white">
                      Włącz codzienne przypomnienia e-mail o terminach przetargów
                    </span>
                    <span className="block text-[11px] text-slate-600 dark:text-slate-400">
                      Korzysta z powyższej godziny wysyłki, strefy czasowej IANA oraz adresu appBaseUrl. Maksymalnie jedna wiadomość dziennie na użytkownika.
                    </span>
                  </span>
                </label>
              </div>

              <div>
                <div className="text-xs font-semibold text-slate-700 dark:text-slate-300 mb-2">
                  Dni przed terminem przetargu
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  {TENDER_DAY_OPTIONS.map((opt) => (
                    <label
                      key={opt.value}
                      className="flex items-center gap-2 p-2 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 cursor-pointer select-none"
                    >
                      <input
                        type="checkbox"
                        checked={trDaysBefore.includes(opt.value)}
                        onChange={() => toggleTenderDay(opt.value)}
                        className="rounded border-slate-300 dark:border-slate-700 text-sky-700 focus:ring-sky-600"
                      />
                      <span className="text-xs text-slate-800 dark:text-slate-200">{opt.label}</span>
                    </label>
                  ))}
                </div>
              </div>

              <div>
                <label className="flex items-start gap-2.5 cursor-pointer select-none">
                  <input
                    id="tender-reminders-include-resolution"
                    type="checkbox"
                    checked={trIncludeResolution}
                    onChange={(e) => setTrIncludeResolution(e.target.checked)}
                    className="mt-0.5 rounded border-slate-300 dark:border-slate-700 text-sky-700 focus:ring-sky-600"
                  />
                  <span>
                    <span className="block text-xs font-semibold text-slate-800 dark:text-slate-200">
                      Dołącz przypomnienia o dacie rozstrzygnięcia przetargu
                    </span>
                    <span className="block text-[11px] text-slate-600 dark:text-slate-400">
                      Oprócz terminu składania ofert przypominaj także o planowanej dacie rozstrzygnięcia ogłoszonych postępowań.
                    </span>
                  </span>
                </label>
              </div>
            </div>

            <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-3">
              <div>
                <label htmlFor="reminders-admin-current-password" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Aktualne hasło administratora (wymagane do zapisu zmian)
                </label>
                <input
                  id="reminders-admin-current-password"
                  type="password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  autoComplete="current-password"
                  placeholder="Wpisz swoje aktualne hasło logowania"
                  {...saveSubmit.getFieldA11yProps('currentPassword', saveErrorId)}
                  className="w-full sm:max-w-sm px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs"
                />
              </div>

              <FormError
                id={saveErrorId}
                error={saveSubmit.submitError}
                alertRef={saveSubmit.alertRef}
                onDismiss={saveSubmit.clearError}
              />

              {saveSuccess && (
                <div role="status" className="p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 text-xs flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>{saveSuccess}</span>
                </div>
              )}

              <div className="flex items-center justify-end">
                <button
                  type="submit"
                  disabled={saveSubmit.isSubmitting}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-sky-700 hover:bg-sky-800 disabled:opacity-60 text-white text-xs font-semibold shadow-xs transition-colors"
                >
                  <Save className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{saveSubmit.isSubmitting ? 'Zapisywanie...' : 'Zapisz'}</span>
                </button>
              </div>
            </div>
          </form>

          {/* Status harmonogramu i ręczne akcje */}
          <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h5 className="font-bold text-slate-900 dark:text-white text-xs">
                Status harmonogramu i test wysyłki
              </h5>
              {status && (
                <span
                  className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold border ${
                    status.enabled
                      ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                      : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700'
                  }`}
                >
                  {status.enabled ? 'Harmonogram aktywny' : 'Harmonogram wyłączony'}
                </span>
              )}
            </div>

            {status && (
              <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-2 text-xs p-3 rounded-lg bg-slate-50 dark:bg-slate-950/50 border border-slate-200 dark:border-slate-800">
                <div>
                  <dt className="text-[11px] text-slate-600 dark:text-slate-400">Ostatnie uruchomienie</dt>
                  <dd className="font-mono text-slate-900 dark:text-slate-100">
                    {status.lastRunAt ? status.lastRunAt.replace('T', ' ').slice(0, 19) + ' UTC' : 'Brak'}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-slate-600 dark:text-slate-400">Następne planowane</dt>
                  <dd className="font-mono text-slate-900 dark:text-slate-100">
                    {status.nextScheduledAt ? status.nextScheduledAt.replace('T', ' ').slice(0, 19) + ' UTC' : 'Nie zaplanowano'}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-slate-600 dark:text-slate-400">Wynik ostatniego przebiegu</dt>
                  <dd className="text-slate-900 dark:text-slate-100">
                    Wysłano: <strong>{status.sentCount}</strong> · Pominięto: <strong>{status.skippedCount}</strong> · Błędy: <strong>{status.errorCount}</strong>
                  </dd>
                </div>
                {status.lastError && (
                  <div className="sm:col-span-2">
                    <dt className="text-[11px] text-rose-700 dark:text-rose-400">Ostatni błąd</dt>
                    <dd className="text-rose-700 dark:text-rose-300">{status.lastError}</dd>
                  </div>
                )}
              </dl>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={forceRun}
                  onChange={(e) => setForceRun(e.target.checked)}
                  className="rounded border-slate-300 dark:border-slate-700 text-sky-700 focus:ring-sky-600"
                />
                <span>Wymuś ponowną wysyłkę przy ręcznym uruchomieniu (force)</span>
              </label>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleSendPreview}
                  disabled={dailyActionSubmit.isSubmitting || !smtpConfigured}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-50 text-slate-800 dark:text-slate-100 text-xs font-semibold border border-slate-300 dark:border-slate-700 transition-colors"
                >
                  <Send className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{dailyActionKind === 'preview' && dailyActionSubmit.isSubmitting ? 'Wysyłanie...' : 'Wyślij podgląd do mnie'}</span>
                </button>

                <button
                  type="button"
                  onClick={handleRunNow}
                  disabled={dailyActionSubmit.isSubmitting || !smtpConfigured}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-slate-900 dark:bg-sky-700 hover:bg-slate-800 dark:hover:bg-sky-800 disabled:opacity-50 text-white text-xs font-semibold shadow-xs transition-colors"
                >
                  <Play className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{dailyActionKind === 'run' && dailyActionSubmit.isSubmitting ? 'Wysyłanie...' : 'Uruchom teraz'}</span>
                </button>
              </div>
            </div>

            <FormError
              error={dailyActionSubmit.submitError}
              alertRef={dailyActionSubmit.alertRef}
              onDismiss={dailyActionSubmit.clearError}
            />

            {actionSuccess && (
              <div role="status" className="p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 text-xs flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>{actionSuccess}</span>
              </div>
            )}
          </div>

          {/* Status i ręczne akcje — Podsumowanie tygodniowe */}
          <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h5 className="font-bold text-slate-900 dark:text-white text-xs flex items-center gap-1.5">
                <CalendarClock className="w-3.5 h-3.5 text-sky-700 dark:text-sky-400" aria-hidden="true" />
                <span>Podsumowanie tygodniowe — harmonogram i test wysyłki</span>
              </h5>
              {weeklyStatus && (
                <span
                  className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold border ${
                    weeklyStatus.enabled
                      ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                      : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700'
                  }`}
                >
                  {weeklyStatus.enabled ? 'Harmonogram aktywny' : 'Harmonogram wyłączony'}
                </span>
              )}
            </div>

            {!smtpConfigured && (
              <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-200 text-[11px] flex flex-wrap items-center justify-between gap-2">
                <span>Wysyłka podsumowania tygodniowego wymaga konfiguracji serwera SMTP.</span>
                {onOpenSmtpTab && (
                  <button
                    type="button"
                    onClick={onOpenSmtpTab}
                    className="px-2.5 py-1 rounded bg-amber-700 hover:bg-amber-800 text-white font-semibold transition-colors"
                  >
                    Przejdź do Poczta (SMTP)
                  </button>
                )}
              </div>
            )}

            {weeklyStatus && (
              <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-2 text-xs p-3 rounded-lg bg-slate-50 dark:bg-slate-950/50 border border-slate-200 dark:border-slate-800">
                <div className="sm:col-span-2">
                  <dt className="text-[11px] text-slate-600 dark:text-slate-400">Następna wysyłka</dt>
                  <dd className="font-semibold text-slate-900 dark:text-slate-100">
                    {formatNextWeeklyRunPl(weeklyStatus.nextScheduledAt, weeklyStatus.timezone)}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-slate-600 dark:text-slate-400">Ostatnie uruchomienie</dt>
                  <dd className="font-mono text-slate-900 dark:text-slate-100">
                    {weeklyStatus.lastRunAt
                      ? `${weeklyStatus.lastRunAt.replace('T', ' ').slice(0, 19)} UTC${weeklyStatus.lastSentWeekKey ? ` (${weeklyStatus.lastSentWeekKey})` : ''}`
                      : 'Brak'}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-slate-600 dark:text-slate-400">Wynik ostatniego przebiegu</dt>
                  <dd className="text-slate-900 dark:text-slate-100">
                    Wysłano: <strong>{weeklyStatus.sentCount}</strong> · Pominięto: <strong>{weeklyStatus.skippedCount}</strong> · Błędy: <strong>{weeklyStatus.errorCount}</strong>
                  </dd>
                </div>
                {weeklyStatus.lastError && (
                  <div className="sm:col-span-2">
                    <dt className="text-[11px] text-rose-700 dark:text-rose-400">Ostatni błąd</dt>
                    <dd className="text-rose-700 dark:text-rose-300">{weeklyStatus.lastError}</dd>
                  </div>
                )}
              </dl>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={forceWeeklyRun}
                  onChange={(e) => setForceWeeklyRun(e.target.checked)}
                  className="rounded border-slate-300 dark:border-slate-700 text-sky-700 focus:ring-sky-600"
                />
                <span>Wymuś ponowną wysyłkę w tym tygodniu (force)</span>
              </label>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleSendWeeklyPreview}
                  disabled={weeklyActionSubmit.isSubmitting || !smtpConfigured}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-50 text-slate-800 dark:text-slate-100 text-xs font-semibold border border-slate-300 dark:border-slate-700 transition-colors"
                >
                  <Send className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{weeklyActionKind === 'preview' && weeklyActionSubmit.isSubmitting ? 'Wysyłanie...' : 'Wyślij podgląd do mnie'}</span>
                </button>

                <button
                  type="button"
                  onClick={handleRunWeeklyNow}
                  disabled={weeklyActionSubmit.isSubmitting || !smtpConfigured}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-slate-900 dark:bg-sky-700 hover:bg-slate-800 dark:hover:bg-sky-800 disabled:opacity-50 text-white text-xs font-semibold shadow-xs transition-colors"
                >
                  <Play className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{weeklyActionKind === 'run' && weeklyActionSubmit.isSubmitting ? 'Wysyłanie...' : 'Wyślij teraz'}</span>
                </button>
              </div>
            </div>

            <FormError
              error={weeklyActionSubmit.submitError}
              alertRef={weeklyActionSubmit.alertRef}
              onDismiss={weeklyActionSubmit.clearError}
            />

            {weeklyActionSuccess && (
              <div role="status" className="p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 text-xs flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>{weeklyActionSuccess}</span>
              </div>
            )}
          </div>

          {/* Status i ręczne akcje — Przypomnienia o przetargach */}
          <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h5 className="font-bold text-slate-900 dark:text-white text-xs flex items-center gap-1.5">
                <Gavel className="w-3.5 h-3.5 text-sky-700 dark:text-sky-400" aria-hidden="true" />
                <span>Przypomnienia o przetargach — harmonogram i test wysyłki</span>
              </h5>
              {tenderStatus && (
                <span
                  className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold border ${
                    tenderStatus.enabled
                      ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                      : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700'
                  }`}
                >
                  {tenderStatus.enabled ? 'Harmonogram aktywny' : 'Harmonogram wyłączony'}
                </span>
              )}
            </div>

            {tenderStatus && (
              <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-2 text-xs p-3 rounded-lg bg-slate-50 dark:bg-slate-950/50 border border-slate-200 dark:border-slate-800">
                <div>
                  <dt className="text-[11px] text-slate-600 dark:text-slate-400">Ostatnie uruchomienie</dt>
                  <dd className="font-mono text-slate-900 dark:text-slate-100">
                    {tenderStatus.lastRunAt ? tenderStatus.lastRunAt.replace('T', ' ').slice(0, 19) + ' UTC' : 'Brak'}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-slate-600 dark:text-slate-400">Następne planowane</dt>
                  <dd className="font-mono text-slate-900 dark:text-slate-100">
                    {tenderStatus.nextScheduledAt ? tenderStatus.nextScheduledAt.replace('T', ' ').slice(0, 19) + ' UTC' : 'Nie zaplanowano'}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-slate-600 dark:text-slate-400">Wynik ostatniego przebiegu</dt>
                  <dd className="text-slate-900 dark:text-slate-100">
                    Wysłano: <strong>{tenderStatus.sentCount}</strong> · Pominięto: <strong>{tenderStatus.skippedCount}</strong> · Błędy: <strong>{tenderStatus.errorCount}</strong>
                  </dd>
                </div>
                {tenderStatus.lastError && (
                  <div className="sm:col-span-2">
                    <dt className="text-[11px] text-rose-700 dark:text-rose-400">Ostatni błąd</dt>
                    <dd className="text-rose-700 dark:text-rose-300">{tenderStatus.lastError}</dd>
                  </div>
                )}
              </dl>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={forceTenderRun}
                  onChange={(e) => setForceTenderRun(e.target.checked)}
                  className="rounded border-slate-300 dark:border-slate-700 text-sky-700 focus:ring-sky-600"
                />
                <span>Wymuś ponowną wysyłkę przy ręcznym uruchomieniu (force)</span>
              </label>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleSendTenderPreview}
                  disabled={tenderActionSubmit.isSubmitting || !smtpConfigured}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-50 text-slate-800 dark:text-slate-100 text-xs font-semibold border border-slate-300 dark:border-slate-700 transition-colors"
                >
                  <Send className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{tenderActionKind === 'preview' && tenderActionSubmit.isSubmitting ? 'Wysyłanie...' : 'Wyślij podgląd do mnie'}</span>
                </button>

                <button
                  type="button"
                  onClick={handleRunTenderNow}
                  disabled={tenderActionSubmit.isSubmitting || !smtpConfigured}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-slate-900 dark:bg-sky-700 hover:bg-slate-800 dark:hover:bg-sky-800 disabled:opacity-50 text-white text-xs font-semibold shadow-xs transition-colors"
                >
                  <Play className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{tenderActionKind === 'run' && tenderActionSubmit.isSubmitting ? 'Wysyłanie...' : 'Uruchom teraz'}</span>
                </button>
              </div>
            </div>

            <FormError
              error={tenderActionSubmit.submitError}
              alertRef={tenderActionSubmit.alertRef}
              onDismiss={tenderActionSubmit.clearError}
            />

            {tenderActionSuccess && (
              <div role="status" className="p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 text-xs flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>{tenderActionSuccess}</span>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
};

export default NotificationsTab;
