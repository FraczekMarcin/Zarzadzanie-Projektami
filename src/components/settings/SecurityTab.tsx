import React, { useState, useEffect } from 'react';
import { Shield, Filter, RefreshCw, AlertCircle } from 'lucide-react';
import type { User } from '../../types';
import type { SecurityEvent, SecurityEventType } from '../../utils/securityLog';
import { ScrollRegion } from '../ScrollRegion';

const SECURITY_EVENT_LABELS: Record<SecurityEventType, string> = {
  login_success: 'Udane logowanie',
  login_failure: 'Nieudane logowanie',
  logout: 'Wylogowanie',
  password_changed: 'Zmiana hasła',
  password_reset_requested: 'Żądanie resetu hasła',
  password_reset_completed: 'Zakończenie resetu hasła',
  twofa_enabled: 'Włączenie 2FA',
  twofa_disabled: 'Wyłączenie 2FA',
  twofa_backup_code_used: 'Użycie kodu zapasowego 2FA',
  user_created: 'Utworzenie użytkownika',
  user_deleted: 'Usunięcie użytkownika',
  user_approved: 'Zatwierdzenie użytkownika',
  user_role_changed: 'Zmiana roli użytkownika',
  permission_changed: 'Zmiana uprawnień użytkowników lub grup',
  session_revoked: 'Unieważnienie sesji',
  registration: 'Wniosek rejestracyjny',
  setup_admin: 'Inicjalizacja administratora',
  origin_blocked: 'Zablokowane źródło Origin',
  google_sync_started: 'Rozpoczęcie synchronizacji Google Calendar',
  google_sync_completed: 'Zakończenie synchronizacji Google Calendar',
  google_sync_failed: 'Błąd synchronizacji Google Calendar',
  backup_stale: 'Brak świeżej kopii zapasowej',
  backup_recovered: 'Kopia zapasowa znów aktualna',
  backup_target_changed: 'Zmiana konfiguracji celów kopii zapasowych',
  backup_created: 'Utworzono migawkę kopii zapasowej',
  backup_upload_succeeded: 'Wysłano kopię zapasową na cel zewnętrzny',
  backup_upload_failed: 'Błąd wysyłki kopii zapasowej na cel zewnętrzny',
  backup_host_key_changed: 'Wykryto zmianę klucza hosta SFTP',
  settings_changed: 'Zmiana ustawień administratora',
  smtp_test_sent: 'Wysłano wiadomość testową SMTP',
  smtp_test_failed: 'Błąd wysyłki testowej SMTP',
  trash_restored: 'Przywrócenie elementu z kosza',
  trash_purged: 'Trwałe usunięcie elementu z kosza',
  trash_emptied: 'Opróżnienie kosza',
  reminders_sent: 'Wysłano dzienne przypomnienia o terminach',
  reminders_failed: 'Błąd wysyłki dziennych przypomnień o terminach',
  weekly_summary_sent: 'Wysłano podsumowanie tygodniowe dla kierowników projektów',
  weekly_summary_failed: 'Błąd wysyłki podsumowania tygodniowego',
  tender_reminders_sent: 'Wysłano przypomnienia o terminach przetargów',
  tender_reminders_failed: 'Błąd wysyłki przypomnień o przetargach',
  disk_low: 'Mało miejsca na dysku serwera',
  disk_recovered: 'Miejsce na dysku znów wystarczające',
  disk_write_failed: 'Błąd zapisu stanu (brak miejsca na dysku)',
  device_trusted: 'Dodanie zaufanego urządzenia',
  device_login: 'Logowanie zaufanym urządzeniem',
  device_revoked: 'Cofnięcie zaufania urządzenia',
  device_token_reuse: 'Wykryto ponowne użycie starego tokena urządzenia',
  variables_changed: 'Zmiana zmiennych systemowych',
  company_created: 'Utworzenie firmy',
  company_updated: 'Aktualizacja firmy',
  company_deleted: 'Usunięcie firmy',
  vat_limits_changed: 'Zmiana globalnych limitów zwolnienia z VAT',
  finance_changed: 'Zmiana danych finansowych projektu',
  task_deleted: 'Usunięcie zadania',
  task_cancelled: 'Anulowanie zadania',
  task_restored: 'Przywrócenie anulowanego zadania',
  tender_created: 'Utworzenie przetargu',
  tender_updated: 'Aktualizacja przetargu',
  tender_deleted: 'Usunięcie przetargu',
  tender_project_created: 'Utworzenie projektu z przetargu',
  template_created: 'Utworzenie szablonu projektu',
  template_updated: 'Aktualizacja szablonu projektu',
  template_deleted: 'Usunięcie szablonu projektu',
  client_created: 'Utworzenie zamawiającego',
  client_updated: 'Aktualizacja zamawiającego',
  client_deleted: 'Usunięcie zamawiającego',
  client_merged: 'Scalenie duplikatów zamawiających',
  contractor_created: 'Utworzenie kontrahenta',
  contractor_updated: 'Aktualizacja kontrahenta',
  contractor_deleted: 'Usunięcie kontrahenta',
  contractor_merged: 'Scalenie duplikatów kontrahentów',
  contractor_reminders_sent: 'Wysłano przypomnienia o terminach do kontrahentów',
  contractor_reminders_failed: 'Błąd wysyłki przypomnień do kontrahentów',
  state_import: 'Import całego stanu aplikacji',
};

export interface SecurityTabProps {
  isOpen: boolean;
  users: User[];
  currentUser: User | null;
}

export const SecurityTab: React.FC<SecurityTabProps> = ({ isOpen, users, currentUser }) => {
  const [securityEvents, setSecurityEvents] = useState<SecurityEvent[]>([]);
  const [isLoadingSecurityEvents, setIsLoadingSecurityEvents] = useState(false);
  const [securityFilterType, setSecurityFilterType] = useState<string>('all');
  const [securityLogError, setSecurityLogError] = useState<string | null>(null);

  const loadSecurityEvents = async () => {
    if (currentUser?.role !== 'admin') return;
    setIsLoadingSecurityEvents(true);
    setSecurityLogError(null);
    try {
      const url = securityFilterType && securityFilterType !== 'all'
        ? `/api/security/events?limit=200&type=${encodeURIComponent(securityFilterType)}`
        : '/api/security/events?limit=200';
      const res = await fetch(url, { credentials: 'same-origin' });
      if (res.ok) {
        const data = await res.json();
        setSecurityEvents(Array.isArray(data.events) ? data.events : []);
      } else {
        const errData = await res.json().catch(() => ({}));
        setSecurityLogError(errData.error || 'Błąd pobierania dziennika bezpieczeństwa');
      }
    } catch (err: any) {
      setSecurityLogError(err.message || 'Błąd połączenia z serwerem');
    } finally {
      setIsLoadingSecurityEvents(false);
    }
  };

  useEffect(() => {
    if (isOpen) {
      loadSecurityEvents();
    }
  }, [isOpen, securityFilterType]);

  return (
    <div className="space-y-4 w-full min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h4 className="font-bold text-slate-900 dark:text-white text-base flex items-center gap-2">
            <Shield className="w-4 h-4 text-emerald-700 dark:text-emerald-400" aria-hidden="true" />
            <span>Dziennik bezpieczeństwa</span>
          </h4>
          <p className="text-slate-600 dark:text-slate-400 text-xs">
            Rejestr zdarzeń uwierzytelniania, operacji na kontach, sesjach oraz zmian konfiguracji 2FA (od najnowszych).
          </p>
        </div>

        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1.5 bg-slate-50 dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg px-2.5 py-1">
            <Filter className="w-3.5 h-3.5 text-slate-600 dark:text-slate-400" aria-hidden="true" />
            <select
              value={securityFilterType}
              onChange={(e) => setSecurityFilterType(e.target.value)}
              aria-label="Filtr typu zdarzenia"
              className="bg-transparent text-xs text-slate-700 dark:text-slate-200 focus:outline-none"
            >
              <option value="all" className="bg-white dark:bg-slate-900">Wszystkie typy zdarzeń</option>
              {(Object.keys(SECURITY_EVENT_LABELS) as SecurityEventType[]).map((evType) => (
                <option key={evType} value={evType} className="bg-white dark:bg-slate-900">
                  {SECURITY_EVENT_LABELS[evType]}
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            onClick={loadSecurityEvents}
            disabled={isLoadingSecurityEvents}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoadingSecurityEvents ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>Odśwież</span>
          </button>
        </div>
      </div>

      {securityLogError && (
        <div role="alert" className="p-3 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 rounded-lg text-rose-700 dark:text-rose-300 text-xs flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>{securityLogError}</span>
        </div>
      )}

      <ScrollRegion
        label="Tabela dziennika bezpieczeństwa"
        data-testid="security-log-table-container"
        className="border border-slate-200 dark:border-slate-800 rounded-xl overflow-x-auto w-full min-w-0"
      >
        <table
          data-testid="security-log-table"
          className="w-full min-w-[600px] table-fixed text-left text-xs"
        >
          <colgroup>
            <col className="w-[18%]" />
            <col className="w-[19%]" />
            <col className="w-[21%]" />
            <col className="w-[16%]" />
            <col className="w-[26%]" />
          </colgroup>
          <thead className="sticky top-0 z-10 bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-b border-slate-200 dark:border-slate-700">
            <tr>
              <th scope="col" className="py-2.5 px-2.5 font-semibold min-w-[104px]">Data</th>
              <th scope="col" className="py-2.5 px-2.5 font-semibold">Typ zdarzenia</th>
              <th scope="col" className="py-2.5 px-2.5 font-semibold">Użytkownik / E-mail</th>
              <th scope="col" className="py-2.5 px-2.5 font-semibold min-w-[96px]">Adres IP</th>
              <th scope="col" className="py-2.5 px-2.5 font-semibold">Szczegóły</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200 dark:divide-slate-800 bg-white dark:bg-slate-900">
              {securityEvents.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-8 text-center text-slate-600 dark:text-slate-400">
                    {isLoadingSecurityEvents
                      ? 'Ładowanie zdarzeń bezpieczeństwa...'
                      : 'Brak zarejestrowanych zdarzeń dla wybranego filtra.'}
                  </td>
                </tr>
              ) : (
                securityEvents.map((ev, idx) => {
                  const isFailure =
                    ev.type === 'login_failure' ||
                    ev.type === 'origin_blocked' ||
                    ev.type === 'google_sync_failed' ||
                    ev.type === 'smtp_test_failed' ||
                    ev.type === 'disk_low' ||
                    ev.type === 'disk_write_failed' ||
                    ev.type === 'device_token_reuse';
                  const matchedUser = ev.userId ? users.find((u) => u.id === ev.userId) : undefined;
                  const label = SECURITY_EVENT_LABELS[ev.type] || ev.type;
                  const detailsText = ev.details && Object.keys(ev.details).length > 0
                    ? Object.entries(ev.details)
                        .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
                        .join(', ')
                    : '—';

                  return (
                    <tr
                      key={`${ev.ts}-${ev.type}-${idx}`}
                      className={
                        isFailure
                          ? 'bg-rose-50/80 dark:bg-rose-950/30 hover:bg-rose-100/70 dark:hover:bg-rose-950/50'
                          : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                      }
                    >
                      <td className="py-2.5 px-2.5 font-mono tabular-nums text-[11px] text-slate-600 dark:text-slate-300 align-top min-w-[104px] break-words">
                        {new Date(ev.ts).toLocaleString('pl-PL')}
                      </td>
                      <td className="py-2.5 px-2.5 align-top min-w-0">
                        <span
                          className={`inline-block max-w-full px-1.5 py-0.5 rounded text-[11px] font-semibold leading-tight border whitespace-normal break-words ${
                            isFailure
                              ? 'bg-rose-100 dark:bg-rose-950 text-rose-800 dark:text-rose-300 border-rose-300 dark:border-rose-800'
                              : ev.type === 'login_success' ||
                                ev.type === 'twofa_enabled' ||
                                ev.type === 'user_approved' ||
                                ev.type === 'google_sync_completed' ||
                                ev.type === 'smtp_test_sent' ||
                                ev.type === 'disk_recovered' ||
                                ev.type === 'device_trusted' ||
                                ev.type === 'device_login'
                              ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                              : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                          }`}
                        >
                          {label}
                        </span>
                      </td>
                      <td className="py-2.5 px-2.5 text-[11px] align-top min-w-0 break-words">
                        {matchedUser ? (
                          <div className="min-w-0">
                            <span className="font-semibold text-slate-900 dark:text-white break-words">
                              {matchedUser.name}
                            </span>
                            <span className="block text-[10px] text-slate-600 dark:text-slate-400 font-mono break-all">
                              {ev.email || matchedUser.email || ev.userId}
                            </span>
                          </div>
                        ) : (
                          <div className="font-mono text-slate-700 dark:text-slate-300 break-all">
                            {ev.email || ev.userId || '—'}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-2.5 font-mono tabular-nums text-[11px] text-slate-600 dark:text-slate-300 align-top min-w-[96px] break-all">
                        {ev.ip || '—'}
                      </td>
                      <td className="py-2.5 px-2.5 text-[11px] text-slate-600 dark:text-slate-400 align-top min-w-0 break-words">
                        <div className="break-words">{detailsText}</div>
                        {ev.userAgent && (
                          <span className="block text-[10px] text-slate-600 dark:text-slate-400 font-mono truncate mt-0.5" title={ev.userAgent}>
                            UA: {ev.userAgent}
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
          </tbody>
        </table>
      </ScrollRegion>
    </div>
  );
};

export default SecurityTab;
