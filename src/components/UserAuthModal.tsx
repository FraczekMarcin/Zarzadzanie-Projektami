import React, { useState, useRef, useId } from 'react';
import { ScrollRegion } from './ScrollRegion';
import { User, UserRole, ActivityLog } from '../types';
import { 
  X, 
  Users, 
  Shield, 
  Lock, 
  Plus, 
  History, 
  LogIn, 
  CheckCircle2,
  Trash2,
  KeyRound,
  LogOut,
  AlertCircle,
  Eye,
  EyeOff,
  Bell,
  Laptop,
} from 'lucide-react';


import { TwoFactorManager } from './TwoFactorManager';
import { validatePassword } from '../utils/passwordPolicy';
import { PasswordRequirementsChecklist } from './PasswordRequirementsChecklist';
import { TrustedDevicesSection } from './TrustedDevicesSection';
import { useFocusTrap } from '../utils/useFocusTrap';
import { useDismissOnOutsideClick } from '../hooks/useDismissOnOutsideClick';
import { DiscardChangesModal } from './DiscardChangesModal';
import { FormError } from './FormError';
import {
  FormSubmitResult,
  parseApiErrorResponse,
  useFormSubmit,
} from '../hooks/useFormSubmit';
import { canAccessTenders } from '../utils/tenderUi';

interface UserAuthModalProps {
  isOpen: boolean;
  onClose: () => void;
  currentUser: User | null;
  users: User[];
  onSwitchUser: (user: User) => void;
  onAddUser: (
    newUser: Omit<User, 'id' | 'initials'>
  ) => Promise<FormSubmitResult<User> | boolean | void> | void;
  onDeleteUser?: (userId: string) => void;
  onDeleteDemoUsers?: () => void;
  onUpdateUserPassword?: (
    userId: string,
    newPass: string,
    currentPass?: string
  ) => Promise<FormSubmitResult | boolean | void> | void;
  onUserUpdated?: (updated: Partial<User>) => void;
  onLogout?: () => void;
  activityLogs: ActivityLog[];
  onOpenTemplateManager?: () => void;
}

export const UserAuthModal: React.FC<UserAuthModalProps> = ({
  isOpen,
  onClose,
  currentUser,
  users,
  onSwitchUser,
  onAddUser,
  onDeleteUser,
  onDeleteDemoUsers,
  onUpdateUserPassword,
  onUserUpdated,
  onLogout,
  activityLogs,
  onOpenTemplateManager: _onOpenTemplateManager,
}) => {
  const [activeTab, setActiveTab] = useState<'switch' | 'new_user' | 'password' | '2fa' | 'devices' | 'logs'>('switch');

  // Password verification for switching
  const [targetUser, setTargetUser] = useState<User | null>(null);
  const [enteredPassword, setEnteredPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  // New user form state
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<UserRole>('developer');
  const [department, setDepartment] = useState('Pracownia Konstrukcji Budowlanych');

  // Change password state
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordChangeSuccess, setPasswordChangeSuccess] = useState(false);

  const loginSubmit = useFormSubmit();
  const createUserSubmit = useFormSubmit<User>();
  const changePwSubmit = useFormSubmit();
  const isAnySubmitting =
    loginSubmit.isSubmitting || createUserSubmit.isSubmitting || changePwSubmit.isSubmitting;

  // Delete confirmation
  const [userToDelete, setUserToDelete] = useState<User | null>(null);
  const [isUpdatingEmailPref, setIsUpdatingEmailPref] = useState(false);
  const [emailPrefStatus, setEmailPrefStatus] = useState<string | null>(null);
  const [emailPrefError, setEmailPrefError] = useState<string | null>(null);
  const [isUpdatingWeeklyPref, setIsUpdatingWeeklyPref] = useState(false);
  const [weeklyPrefStatus, setWeeklyPrefStatus] = useState<string | null>(null);
  const [weeklyPrefError, setWeeklyPrefError] = useState<string | null>(null);
  const [isUpdatingTenderPref, setIsUpdatingTenderPref] = useState(false);
  const [tenderPrefStatus, setTenderPrefStatus] = useState<string | null>(null);
  const [tenderPrefError, setTenderPrefError] = useState<string | null>(null);
  const modalRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const deleteModalRef = useRef<HTMLDivElement>(null);
  const baseId = useId();
  const titleId = `${baseId}-title`;
  const deleteTitleId = `${baseId}-delete-title`;

  const isAuthFormDirty = Boolean(
    enteredPassword ||
      name.trim() ||
      email.trim() ||
      password ||
      currentPassword ||
      newPassword ||
      confirmPassword
  );

  const handleDiscardAuth = () => {
    if (isAnySubmitting) return;
    setEnteredPassword('');
    loginSubmit.clearError();
    createUserSubmit.clearError();
    changePwSubmit.clearError();
    setName('');
    setEmail('');
    setPassword('');
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    onClose();
  };

  const {
    backdropProps,
    flashClassName,
    requestClose,
    isDiscardModalOpen,
    confirmDiscard,
    cancelDiscard,
  } = useDismissOnOutsideClick({
    isOpen,
    mode: 'form',
    panelRef: modalRef,
    onDismiss: handleDiscardAuth,
    isDirty: isAuthFormDirty,
    cancelButtonRef: closeButtonRef,
  });

  const { backdropProps: deleteBackdropProps } = useDismissOnOutsideClick({
    isOpen: Boolean(isOpen && userToDelete),
    mode: 'form',
    panelRef: deleteModalRef,
    onDismiss: () => setUserToDelete(null),
  });

  useFocusTrap({ isOpen, onClose: requestClose, containerRef: modalRef });
  useFocusTrap({
    isOpen: Boolean(isOpen && userToDelete),
    onClose: () => setUserToDelete(null),
    containerRef: deleteModalRef,
  });

  if (!isOpen) return null;

  const handleInitiateSwitch = (u: User) => {
    if (currentUser && u.id === currentUser.id) return;
    setTargetUser(u);
    setEnteredPassword('');
    loginSubmit.clearError();
  };

  const handleConfirmLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!targetUser) return;
    loginSubmit.clearError();

    const result = await loginSubmit.submit(
      async () => {
        const res = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ email: targetUser.email, password: enteredPassword }),
        });
        if (!res.ok) {
          const parsed = await parseApiErrorResponse(
            res,
            'Nieprawidłowy adres e-mail lub hasło.'
          );
          return {
            ok: false,
            status: res.status,
            error: parsed.error,
            field: parsed.field,
          };
        }
        return { ok: true, status: res.status };
      },
      { fallbackError: 'Błąd połączenia z serwerem podczas logowania.' }
    );

    if (result.ok) {
      onSwitchUser(targetUser);
      setTargetUser(null);
      setEnteredPassword('');
      onClose();
    }
  };

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    createUserSubmit.clearError();
    if (!name.trim() || !email.trim()) {
      createUserSubmit.setValidationError('Wypełnij wymagane pola imię i nazwisko oraz e-mail.');
      return;
    }

    const pwCheck = validatePassword(password, { name, email });
    if (!pwCheck.ok) {
      createUserSubmit.setValidationError(pwCheck.errors.join(' '), 'password');
      return;
    }

    const result = await createUserSubmit.submit(
      async () => {
        const res = await onAddUser({
          name: name.trim(),
          email: email.trim(),
          role,
          department: department.trim(),
          password,
          isDemo: false,
        });
        if (res === false) {
          return { ok: false, error: 'Nie udało się dodać użytkownika.' };
        }
        if (res && typeof res === 'object' && 'ok' in res) {
          return res;
        }
        return { ok: true };
      },
      { fallbackError: 'Nie udało się dodać użytkownika.' }
    );

    if (result.ok) {
      setName('');
      setEmail('');
      setPassword('');
      setActiveTab('switch');
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentUser || !onUpdateUserPassword) return;
    changePwSubmit.clearError();

    if (!currentPassword) {
      changePwSubmit.setValidationError('Wprowadź dotychczasowe hasło', 'currentPassword');
      return;
    }

    const pwCheck = validatePassword(newPassword, {
      name: currentUser.name,
      email: currentUser.email,
    });
    if (!pwCheck.ok) {
      changePwSubmit.setValidationError(pwCheck.errors.join(' '), 'newPassword');
      return;
    }
    if (newPassword !== confirmPassword) {
      changePwSubmit.setValidationError('Nowe hasła nie są identyczne', 'confirmPassword');
      return;
    }

    const result = await changePwSubmit.submit(
      async () => {
        const res = await onUpdateUserPassword(currentUser.id, newPassword, currentPassword);
        if (res === false) {
          return { ok: false, error: 'Nie udało się zmienić hasła.' };
        }
        if (res && typeof res === 'object' && 'ok' in res) {
          return res;
        }
        return { ok: true };
      },
      { fallbackError: 'Nie udało się zmienić hasła.' }
    );

    if (result.ok) {
      setPasswordChangeSuccess(true);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setTimeout(() => setPasswordChangeSuccess(false), 3000);
    }
  };

  const handleToggleEmailReminders = async (nextVal: boolean) => {
    if (!currentUser || !currentUser.id || isUpdatingEmailPref) return;
    setIsUpdatingEmailPref(true);
    setEmailPrefError(null);
    setEmailPrefStatus(null);
    try {
      const res = await fetch('/api/auth/preferences', {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ emailReminders: nextVal }),
      });
      if (!res.ok) {
        const parsed = await parseApiErrorResponse(
          res,
          'Nie udało się zapisać preferencji powiadomień.'
        );
        setEmailPrefError(parsed.error);
        return;
      }
      const json = await res.json().catch(() => ({}));
      onUserUpdated?.({
        emailReminders:
          typeof json.user?.emailReminders === 'boolean' ? json.user.emailReminders : nextVal,
      });
      setEmailPrefStatus(
        nextVal
          ? 'Włączono dzienne przypomnienia e-mail o terminach.'
          : 'Wyłączono dzienne przypomnienia e-mail o terminach.'
      );
    } catch {
      setEmailPrefError('Błąd połączenia z serwerem podczas zapisu preferencji.');
    } finally {
      setIsUpdatingEmailPref(false);
    }
  };

  const handleToggleWeeklySummary = async (nextVal: boolean) => {
    if (!currentUser || !currentUser.id || isUpdatingWeeklyPref) return;
    setIsUpdatingWeeklyPref(true);
    setWeeklyPrefError(null);
    setWeeklyPrefStatus(null);
    try {
      const res = await fetch('/api/auth/preferences', {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ weeklySummary: nextVal }),
      });
      if (!res.ok) {
        const parsed = await parseApiErrorResponse(
          res,
          'Nie udało się zapisać preferencji podsumowania tygodniowego.'
        );
        setWeeklyPrefError(parsed.error);
        return;
      }
      const json = await res.json().catch(() => ({}));
      onUserUpdated?.({
        weeklySummary:
          typeof json.user?.weeklySummary === 'boolean' ? json.user.weeklySummary : nextVal,
      });
      setWeeklyPrefStatus(
        nextVal
          ? 'Włączono cotygodniowe podsumowanie projektów e-mail.'
          : 'Wyłączono cotygodniowe podsumowanie projektów e-mail.'
      );
    } catch {
      setWeeklyPrefError('Błąd połączenia z serwerem podczas zapisu preferencji.');
    } finally {
      setIsUpdatingWeeklyPref(false);
    }
  };

  const handleToggleTenderReminders = async (nextVal: boolean) => {
    if (!currentUser || !currentUser.id || isUpdatingTenderPref) return;
    setIsUpdatingTenderPref(true);
    setTenderPrefError(null);
    setTenderPrefStatus(null);
    try {
      const res = await fetch('/api/auth/preferences', {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tenderReminders: nextVal }),
      });
      if (!res.ok) {
        const parsed = await parseApiErrorResponse(
          res,
          'Nie udało się zapisać preferencji przypomnień o przetargach.'
        );
        setTenderPrefError(parsed.error);
        return;
      }
      const json = await res.json().catch(() => ({}));
      onUserUpdated?.({
        tenderReminders:
          typeof json.user?.tenderReminders === 'boolean' ? json.user.tenderReminders : nextVal,
      });
      setTenderPrefStatus(
        nextVal
          ? 'Włączono przypomnienia e-mail o terminach przetargów.'
          : 'Wyłączono przypomnienia e-mail o terminach przetargów.'
      );
    } catch {
      setTenderPrefError('Błąd połączenia z serwerem podczas zapisu preferencji.');
    } finally {
      setIsUpdatingTenderPref(false);
    }
  };

  const getRoleBadge = (role: UserRole) => {
    switch (role) {
      case 'admin':
        return <span className="text-[11px] font-semibold text-rose-700 bg-rose-50 dark:bg-rose-950/40 dark:text-rose-300 px-2 py-0.5 rounded border border-rose-200 dark:border-rose-900/50">Główny Architekt (Admin)</span>;
      case 'project_manager':
        return <span className="text-[11px] font-semibold text-purple-700 bg-purple-50 dark:bg-purple-950/40 dark:text-purple-300 px-2 py-0.5 rounded border border-purple-200 dark:border-purple-900/50">Koordynator Projektu</span>;
      case 'developer':
        return <span className="text-[11px] font-medium text-sky-700 bg-sky-50 dark:bg-sky-950/40 dark:text-sky-300 px-2 py-0.5 rounded border border-sky-200 dark:border-sky-900/50">Projektant Branżowy</span>;
      case 'tester':
        return <span className="text-[11px] font-medium text-emerald-700 bg-emerald-50 dark:bg-emerald-950/40 dark:text-emerald-300 px-2 py-0.5 rounded border border-emerald-200 dark:border-emerald-900/50">Sprawdzający / Rzeczoznawca</span>;
      default:
        return <span className="text-[11px] text-slate-600 bg-slate-100 dark:bg-slate-800 dark:text-slate-300 px-2 py-0.5 rounded border border-slate-200 dark:border-slate-700">Inwestor / Obserwator</span>;
    }
  };

  const demoUsersCount = users.filter((u) => u.isDemo).length;

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-xs flex items-center justify-center p-4"
      {...backdropProps}
    >
      <div
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={`bg-white dark:bg-slate-900 rounded-xl shadow-2xl border border-slate-200 dark:border-slate-800 w-full max-w-xl max-h-[90vh] flex flex-col overflow-hidden animate-in fade-in zoom-in-95 ${flashClassName}`}
      >
        {/* Header */}
        <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/70 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-full bg-slate-900 dark:bg-sky-700 text-white font-bold text-xs flex items-center justify-center shadow-xs">
              {currentUser?.initials || '??'}
            </div>
            <div>
              <h3 id={titleId} className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <span>Uwierzytelnianie & Zespół Pracowni</span>
                {currentUser && (
                  <span className="text-[10px] font-normal px-2 py-0.5 bg-emerald-100 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-300 rounded border border-emerald-200 dark:border-emerald-800">
                    Zalogowano
                  </span>
                )}
              </h3>
              <p className="text-xs text-slate-600 dark:text-slate-400">
                {currentUser ? (
                  <>Aktywny projektant: <strong className="text-slate-800 dark:text-slate-200">{currentUser.name}</strong> ({currentUser.email})</>
                ) : (
                  'Brak aktywnej sesji — wybierz użytkownika i wprowadź hasło'
                )}
              </p>
            </div>
          </div>
          
          <div className="flex items-center gap-2">
            {currentUser && onLogout && (
              <button
                type="button"
                onClick={() => {
                  onLogout();
                  setActiveTab('switch');
                }}
                title="Wyloguj z systemu"
                className="flex items-center gap-1 px-2.5 py-1 text-xs text-rose-700 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 rounded border border-rose-200 dark:border-rose-900/40 transition-colors"
              >
                <LogOut className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Wyloguj</span>
              </button>
            )}
            <button
              ref={closeButtonRef}
              type="button"
              onClick={onClose}
              aria-label="Zamknij okno uwierzytelniania"
              className="p-1 rounded text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-800 transition-colors"
            >
              <X className="w-5 h-5" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Tab switchers */}
        <div role="tablist" aria-label="Opcje konta i zespołu" className="px-6 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center gap-3 text-xs font-medium overflow-x-auto">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'switch'}
            onClick={() => {
              setActiveTab('switch');
              setTargetUser(null);
            }}
            className={`py-3 border-b-2 transition-colors flex items-center gap-1.5 whitespace-nowrap ${
              activeTab === 'switch'
                ? 'border-sky-600 text-sky-700 dark:text-sky-400 font-semibold'
                : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            <Users className="w-4 h-4" aria-hidden="true" />
            <span>Wybór i logowanie ({users.length})</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'new_user'}
            onClick={() => {
              setActiveTab('new_user');
              setTargetUser(null);
            }}
            className={`py-3 border-b-2 transition-colors flex items-center gap-1.5 whitespace-nowrap ${
              activeTab === 'new_user'
                ? 'border-sky-600 text-sky-700 dark:text-sky-400 font-semibold'
                : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            <Plus className="w-4 h-4" aria-hidden="true" />
            <span>Nowy użytkownik</span>
          </button>

          {currentUser && onUpdateUserPassword && (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'password'}
              onClick={() => {
                setActiveTab('password');
                setTargetUser(null);
              }}
              className={`py-3 border-b-2 transition-colors flex items-center gap-1.5 whitespace-nowrap ${
                activeTab === 'password'
                  ? 'border-sky-600 text-sky-700 dark:text-sky-400 font-semibold'
                  : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              <KeyRound className="w-4 h-4" aria-hidden="true" />
              <span>Zmień hasło</span>
            </button>
          )}

          {currentUser && (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === '2fa'}
              onClick={() => {
                setActiveTab('2fa');
                setTargetUser(null);
              }}
              className={`py-3 border-b-2 transition-colors flex items-center gap-1.5 whitespace-nowrap ${
                activeTab === '2fa'
                  ? 'border-sky-600 text-sky-700 dark:text-sky-400 font-semibold'
                  : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              <Shield className="w-4 h-4" aria-hidden="true" />
              <span>Weryfikacja 2FA</span>
            </button>
          )}

          {currentUser && (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'devices'}
              onClick={() => {
                setActiveTab('devices');
                setTargetUser(null);
              }}
              className={`py-3 border-b-2 transition-colors flex items-center gap-1.5 whitespace-nowrap ${
                activeTab === 'devices'
                  ? 'border-sky-600 text-sky-700 dark:text-sky-400 font-semibold'
                  : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              <Laptop className="w-4 h-4" aria-hidden="true" />
              <span>Zaufane urządzenia</span>
            </button>
          )}

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'logs'}
            onClick={() => {
              setActiveTab('logs');
              setTargetUser(null);
            }}
            className={`py-3 border-b-2 transition-colors flex items-center gap-1.5 whitespace-nowrap ${
              activeTab === 'logs'
                ? 'border-sky-600 text-sky-700 dark:text-sky-400 font-semibold'
                : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            <History className="w-4 h-4" aria-hidden="true" />
            <span>Dziennik audytu</span>
          </button>
        </div>

        {/* Tab 1: User Switching with Password Requirement */}
        {activeTab === 'switch' && (
          <ScrollRegion label="Lista profili użytkowników" className="p-6 overflow-y-auto space-y-4 flex-1">
            {currentUser && currentUser.id && (
              <div className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/50 space-y-2">
                <div className="flex items-start justify-between gap-3">
                  <label className="flex items-start gap-2.5 cursor-pointer select-none flex-1">
                    <input
                      id={`${baseId}-email-reminders`}
                      type="checkbox"
                      checked={currentUser.emailReminders !== false}
                      disabled={isUpdatingEmailPref}
                      onChange={(e) => handleToggleEmailReminders(e.target.checked)}
                      className="mt-0.5 rounded border-slate-300 dark:border-slate-600 text-sky-700 focus:ring-sky-600"
                    />
                    <span>
                      <span className="flex items-center gap-1.5 text-xs font-semibold text-slate-900 dark:text-white">
                        <Bell className="w-3.5 h-3.5 text-sky-700 dark:text-sky-400" aria-hidden="true" />
                        <span>Dzienne przypomnienia e-mail o terminach zadań</span>
                      </span>
                      <span className="block text-[11px] text-slate-600 dark:text-slate-400 mt-0.5">
                        Otrzymuj zbiorcze zestawienie zadań z nadchodzącym lub przekroczonym terminem na adres {currentUser.email}.
                      </span>
                    </span>
                  </label>
                </div>
                {emailPrefError && (
                  <p role="alert" className="text-[11px] text-rose-700 dark:text-rose-400 font-medium">
                    {emailPrefError}
                  </p>
                )}
                {emailPrefStatus && (
                  <p role="status" className="text-[11px] text-emerald-700 dark:text-emerald-400 font-medium">
                    {emailPrefStatus}
                  </p>
                )}

                {(currentUser.role === 'admin' || currentUser.role === 'project_manager') && (
                  <div className="pt-2 border-t border-slate-200 dark:border-slate-700 space-y-2">
                    <div className="flex items-start justify-between gap-3">
                      <label className="flex items-start gap-2.5 cursor-pointer select-none flex-1">
                        <input
                          id={`${baseId}-weekly-summary`}
                          type="checkbox"
                          checked={currentUser.weeklySummary !== false}
                          disabled={isUpdatingWeeklyPref}
                          onChange={(e) => handleToggleWeeklySummary(e.target.checked)}
                          className="mt-0.5 rounded border-slate-300 dark:border-slate-600 text-sky-700 focus:ring-sky-600"
                        />
                        <span>
                          <span className="flex items-center gap-1.5 text-xs font-semibold text-slate-900 dark:text-white">
                            <span>Cotygodniowe podsumowanie projektów dla kierowników (e-mail)</span>
                          </span>
                          <span className="block text-[11px] text-slate-600 dark:text-slate-400 mt-0.5">
                            Otrzymuj raz w tygodniu zbiorczy raport zaległych i kończących się zadań ze wszystkich aktywnych projektów.
                          </span>
                        </span>
                      </label>
                    </div>
                    {weeklyPrefError && (
                      <p role="alert" className="text-[11px] text-rose-700 dark:text-rose-400 font-medium">
                        {weeklyPrefError}
                      </p>
                    )}
                    {weeklyPrefStatus && (
                      <p role="status" className="text-[11px] text-emerald-700 dark:text-emerald-400 font-medium">
                        {weeklyPrefStatus}
                      </p>
                    )}
                  </div>
                )}

                {canAccessTenders(currentUser) && (
                  <div className="pt-2 border-t border-slate-200 dark:border-slate-700 space-y-2">
                    <div className="flex items-start justify-between gap-3">
                      <label className="flex items-start gap-2.5 cursor-pointer select-none flex-1">
                        <input
                          id={`${baseId}-tender-reminders`}
                          type="checkbox"
                          checked={currentUser.tenderReminders !== false}
                          disabled={isUpdatingTenderPref}
                          onChange={(e) => handleToggleTenderReminders(e.target.checked)}
                          className="mt-0.5 rounded border-slate-300 dark:border-slate-600 text-sky-700 focus:ring-sky-600"
                        />
                        <span>
                          <span className="flex items-center gap-1.5 text-xs font-semibold text-slate-900 dark:text-white">
                            <span>Przypomnienia e-mail o terminach przetargów</span>
                          </span>
                          <span className="block text-[11px] text-slate-600 dark:text-slate-400 mt-0.5">
                            Otrzymuj zbiorcze powiadomienia o nadchodzących terminach składania ofert przetargowych na adres {currentUser.email}.
                          </span>
                        </span>
                      </label>
                    </div>
                    {tenderPrefError && (
                      <p role="alert" className="text-[11px] text-rose-700 dark:text-rose-400 font-medium">
                        {tenderPrefError}
                      </p>
                    )}
                    {tenderPrefStatus && (
                      <p role="status" className="text-[11px] text-emerald-700 dark:text-emerald-400 font-medium">
                        {tenderPrefStatus}
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Banner for demo users */}
            {demoUsersCount > 0 && onDeleteDemoUsers && (
              <div className="p-3 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/50 rounded-lg flex items-center justify-between text-xs text-amber-900 dark:text-amber-200">
                <div className="flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 text-amber-700 dark:text-amber-400 shrink-0" aria-hidden="true" />
                  <span>Wykryto {demoUsersCount} użytkowników pokazowych.</span>
                </div>
                <button
                  type="button"
                  onClick={onDeleteDemoUsers}
                  className="px-2.5 py-1 text-[11px] font-medium bg-amber-700 hover:bg-amber-800 text-white rounded transition-colors"
                >
                  Usuń konta pokazowe
                </button>
              </div>
            )}

            {/* Target user login prompt if selected */}
            {targetUser ? (
              <form onSubmit={handleConfirmLogin} className="p-4 bg-sky-50/70 dark:bg-sky-950/40 border border-sky-300 dark:border-sky-800 rounded-xl space-y-3 animate-in fade-in zoom-in-95">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2.5">
                    <div className="w-8 h-8 rounded-full bg-sky-700 text-white text-xs font-bold flex items-center justify-center" aria-hidden="true">
                      {targetUser.initials}
                    </div>
                    <div>
                      <h4 className="text-xs font-bold text-slate-900 dark:text-white">
                        Logowanie: {targetUser.name}
                      </h4>
                      <p className="text-[11px] text-slate-600 dark:text-slate-400">
                        {targetUser.email} · {targetUser.department}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={loginSubmit.isSubmitting}
                    onClick={() => {
                      setTargetUser(null);
                      setEnteredPassword('');
                      loginSubmit.clearError();
                    }}
                    className="text-xs text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 p-1 disabled:opacity-50"
                  >
                    Anuluj
                  </button>
                </div>

                <div>
                  <label htmlFor={`${baseId}-switch-pass`} className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Wprowadź hasło użytkownika <span className="text-rose-600 dark:text-rose-400">*</span>
                  </label>
                  <div className="relative">
                    <input
                      id={`${baseId}-switch-pass`}
                      type={showPassword ? 'text' : 'password'}
                      autoFocus
                      required
                      value={enteredPassword}
                      onChange={(e) => {
                        setEnteredPassword(e.target.value);
                        loginSubmit.clearError();
                      }}
                      {...loginSubmit.getFieldA11yProps('password', `${baseId}-switch-error`)}
                      placeholder="Wprowadź hasło"
                      className="w-full border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 rounded-md px-3 py-2 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-sky-500 pr-9 font-mono"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword(!showPassword)}
                      aria-label={showPassword ? 'Ukryj hasło' : 'Pokaż hasło'}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200"
                    >
                      {showPassword ? <EyeOff className="w-3.5 h-3.5" aria-hidden="true" /> : <Eye className="w-3.5 h-3.5" aria-hidden="true" />}
                    </button>
                  </div>
                  <FormError
                    id={`${baseId}-switch-error`}
                    error={loginSubmit.submitError}
                    alertRef={loginSubmit.alertRef}
                    onDismiss={loginSubmit.clearError}
                    className="mt-2"
                  />
                  <p className="text-[10px] text-slate-600 dark:text-slate-400 mt-1">
                    🔒 Bezpieczne logowanie: wymagane hasło przy każdej zmianie konta projektanta.
                  </p>
                </div>

                <div className="flex items-center justify-end gap-2 pt-1">
                  <button
                    type="button"
                    disabled={loginSubmit.isSubmitting}
                    onClick={() => setTargetUser(null)}
                    className="px-3 py-1.5 rounded text-xs text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
                  >
                    Wróć
                  </button>
                  <button
                    type="submit"
                    disabled={loginSubmit.isSubmitting}
                    className="flex items-center gap-1.5 px-4 py-1.5 bg-sky-700 hover:bg-sky-800 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded text-xs font-semibold shadow-xs transition-colors"
                  >
                    <LogIn className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>{loginSubmit.isSubmitting ? 'Logowanie...' : `Zaloguj jako ${targetUser.name.split(' ')[0]}`}</span>
                  </button>
                </div>
              </form>
            ) : null}

            {/* User List */}
            <div className="space-y-2">
              <p className="text-xs text-slate-600 dark:text-slate-400 mb-2">
                Wybierz konto projektanta i wprowadź hasło, aby się zalogować:
              </p>

              {users.map((u) => {
                const isActive = currentUser ? u.id === currentUser.id : false;
                return (
                  <div
                    key={u.id}
                    className={`p-3 rounded-lg border flex items-center justify-between transition-all ${
                      isActive
                        ? 'bg-sky-50/80 dark:bg-sky-950/40 border-sky-300 dark:border-sky-700 ring-1 ring-sky-300 dark:ring-sky-700'
                        : 'bg-white dark:bg-slate-800/80 border-slate-200 dark:border-slate-700 hover:border-slate-300 dark:hover:border-slate-600 hover:bg-slate-50 dark:hover:bg-slate-800'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <div className="w-8 h-8 rounded-full bg-slate-200 dark:bg-slate-700 text-slate-800 dark:text-slate-200 text-xs font-bold flex items-center justify-center">
                        {u.initials}
                      </div>
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-bold text-slate-900 dark:text-white">{u.name}</span>
                          {isActive && (
                            <span className="text-[10px] text-sky-700 dark:text-sky-300 font-semibold bg-sky-100 dark:bg-sky-950/60 px-1.5 py-0.2 rounded">
                              Aktywna sesja
                            </span>
                          )}
                          {u.isDemo && (
                            <span className="text-[10px] text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-700 px-1.5 py-0.2 rounded">
                              Demo
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-slate-600 dark:text-slate-400">
                          {u.email} · {u.department}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-2">
                      {getRoleBadge(u.role)}

                      {!isActive ? (
                        <button
                          type="button"
                          onClick={() => handleInitiateSwitch(u)}
                          className="flex items-center gap-1 text-xs px-2.5 py-1 rounded bg-sky-50 dark:bg-sky-950/50 text-sky-700 dark:text-sky-400 hover:bg-sky-600 hover:text-white dark:hover:bg-sky-600 border border-sky-200 dark:border-sky-800 transition-colors font-medium"
                        >
                          <Lock className="w-3 h-3" aria-hidden="true" />
                          <span>Zaloguj</span>
                        </button>
                      ) : (
                        <span className="text-xs font-semibold text-emerald-700 dark:text-emerald-400 flex items-center gap-1">
                          <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                          <span>Zalogowany</span>
                        </span>
                      )}

                      {/* Delete user button (disabled for active or last user) */}
                      {onDeleteUser && users.length > 1 && (
                        <button
                          type="button"
                          onClick={() => setUserToDelete(u)}
                          disabled={isActive}
                          aria-label={isActive ? `Nie można usunąć aktualnie zalogowanego użytkownika ${u.name}` : `Usuń użytkownika ${u.name}`}
                          title={isActive ? 'Nie możesz usunąć aktualnie zalogowanego użytkownika' : 'Usuń użytkownika'}
                          className={`p-1 rounded text-slate-600 dark:text-slate-400 hover:text-rose-700 dark:hover:text-rose-400 transition-colors ${
                            isActive ? 'opacity-30 cursor-not-allowed' : 'hover:bg-rose-50 dark:hover:bg-rose-950/40'
                          }`}
                        >
                          <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </ScrollRegion>
        )}

        {/* Tab 2: Register New User */}
        {activeTab === 'new_user' && (
          <form onSubmit={handleCreateUser} className="p-6 overflow-y-auto space-y-4 flex-1 text-xs">
            <FormError
              id={`${baseId}-new-error`}
              error={createUserSubmit.submitError}
              alertRef={createUserSubmit.alertRef}
              onDismiss={createUserSubmit.clearError}
            />

            <div>
              <label htmlFor={`${baseId}-new-name`} className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Imię i nazwisko *</label>
              <input
                id={`${baseId}-new-name`}
                type="text"
                required
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  createUserSubmit.clearError();
                }}
                {...createUserSubmit.getFieldA11yProps('name', `${baseId}-new-error`)}
                placeholder="np. inż. Jan Kowalski"
                className="w-full border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 rounded px-3 py-2 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-1 focus:ring-sky-500"
              />
            </div>

            <div>
              <label htmlFor={`${baseId}-new-email`} className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Adres e-mail *</label>
              <input
                id={`${baseId}-new-email`}
                type="email"
                required
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  createUserSubmit.clearError();
                }}
                {...createUserSubmit.getFieldA11yProps('email', `${baseId}-new-error`)}
                placeholder="j.kowalski@twojadomena.pl"
                className="w-full border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 rounded px-3 py-2 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-1 focus:ring-sky-500"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor={`${baseId}-new-role`} className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Rola w systemie *</label>
                <select
                  id={`${baseId}-new-role`}
                  value={role}
                  onChange={(e) => setRole(e.target.value as UserRole)}
                  className="w-full border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 rounded px-3 py-2 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-1 focus:ring-sky-500"
                >
                  <option value="admin">Główny Architekt / Szef Pracowni (Admin)</option>
                  <option value="project_manager">Koordynator Projektu / KPA</option>
                  <option value="developer">Projektant Branżowy (Konstrukcja / Instalacje)</option>
                  <option value="tester">Sprawdzający / Rzeczoznawca PPOŻ / Sanepid</option>
                  <option value="viewer">Inwestor / Zamawiający (Tylko odczyt)</option>
                </select>
              </div>

              <div>
                <label htmlFor={`${baseId}-new-dept`} className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Pracownia / Dział branżowy</label>
                <input
                  id={`${baseId}-new-dept`}
                  type="text"
                  value={department}
                  onChange={(e) => setDepartment(e.target.value)}
                  placeholder="np. Pracownia Konstrukcji Budowlanych"
                  className="w-full border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 rounded px-3 py-2 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-1 focus:ring-sky-500"
                />
              </div>
            </div>

            <div>
              <label htmlFor={`${baseId}-new-pass`} className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Hasło początkowe (12–128 znaków) *</label>
              <input
                id={`${baseId}-new-pass`}
                type="password"
                required
                minLength={12}
                maxLength={128}
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  createUserSubmit.clearError();
                }}
                {...createUserSubmit.getFieldA11yProps('password', `${baseId}-new-error`)}
                placeholder="Wpisz hasło do logowania (12–128 znaków)"
                className="w-full border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 rounded px-3 py-2 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-1 focus:ring-sky-500 font-mono"
              />
              <PasswordRequirementsChecklist password={password} context={{ name, email }} />
              <span className="text-[10px] text-slate-600 dark:text-slate-400 mt-1 block">
                Użytkownik będzie musiał podać to hasło podczas logowania.
              </span>
            </div>

            <div className="pt-2 flex justify-end">
              <button
                type="submit"
                disabled={createUserSubmit.isSubmitting || !validatePassword(password, { name, email }).ok}
                className="bg-slate-900 dark:bg-sky-700 hover:bg-slate-800 dark:hover:bg-sky-800 disabled:opacity-50 disabled:cursor-not-allowed text-white font-medium px-4 py-2 rounded text-xs transition-colors"
              >
                {createUserSubmit.isSubmitting ? 'Tworzenie konta...' : 'Zarejestruj i utwórz konto'}
              </button>
            </div>
          </form>
        )}

        {/* Tab 3: Change Password */}
        {activeTab === 'password' && currentUser && (
          <form onSubmit={handleChangePassword} className="p-6 overflow-y-auto space-y-4 flex-1 text-xs">
            <div className="p-3 bg-sky-50 dark:bg-sky-950/40 border border-sky-200 dark:border-sky-800 rounded-md">
              <p className="text-slate-700 dark:text-slate-300">
                Zmiana hasła dla użytkownika: <strong>{currentUser.name}</strong> ({currentUser.email})
              </p>
            </div>

            {passwordChangeSuccess && (
              <div role="status" aria-live="polite" className="p-3 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-300 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200 rounded flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-700 dark:text-emerald-400" aria-hidden="true" />
                <span>Hasło zostało pomyślnie zaktualizowane!</span>
              </div>
            )}

            <FormError
              id={`${baseId}-pw-error`}
              error={changePwSubmit.submitError}
              alertRef={changePwSubmit.alertRef}
              onDismiss={changePwSubmit.clearError}
            />

            <div>
              <label htmlFor={`${baseId}-cur-pass`} className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                Dotychczasowe hasło *
              </label>
              <input
                id={`${baseId}-cur-pass`}
                type="password"
                required
                value={currentPassword}
                onChange={(e) => {
                  setCurrentPassword(e.target.value);
                  changePwSubmit.clearError();
                }}
                {...changePwSubmit.getFieldA11yProps('currentPassword', `${baseId}-pw-error`)}
                placeholder="Wpisz swoje aktualne hasło"
                className="w-full border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 rounded px-3 py-2 text-xs text-slate-900 dark:text-white focus:outline-hidden focus:ring-1 focus:ring-sky-500 font-mono"
              />
            </div>

            <div>
              <label htmlFor={`${baseId}-upd-pass`} className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                Nowe hasło * (12–128 znaków)
              </label>
              <input
                id={`${baseId}-upd-pass`}
                type="password"
                required
                minLength={12}
                maxLength={128}
                value={newPassword}
                onChange={(e) => {
                  setNewPassword(e.target.value);
                  changePwSubmit.clearError();
                }}
                {...changePwSubmit.getFieldA11yProps('newPassword', `${baseId}-pw-error`)}
                placeholder="Wpisz nowe hasło (12–128 znaków)"
                className="w-full border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 rounded px-3 py-2 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-1 focus:ring-sky-500 font-mono"
              />
              <PasswordRequirementsChecklist
                password={newPassword}
                context={{ name: currentUser.name, email: currentUser.email }}
              />
            </div>

            <div>
              <label htmlFor={`${baseId}-cnf-pass`} className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Powtórz nowe hasło *</label>
              <input
                id={`${baseId}-cnf-pass`}
                type="password"
                required
                minLength={12}
                maxLength={128}
                value={confirmPassword}
                onChange={(e) => {
                  setConfirmPassword(e.target.value);
                  changePwSubmit.clearError();
                }}
                {...changePwSubmit.getFieldA11yProps('confirmPassword', `${baseId}-pw-error`)}
                placeholder="Wpisz ponownie nowe hasło"
                className="w-full border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 rounded px-3 py-2 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-1 focus:ring-sky-500 font-mono"
              />
              {confirmPassword.length > 0 && newPassword !== confirmPassword && (
                <p role="alert" className="text-rose-700 dark:text-rose-400 text-[11px] font-medium mt-1">Nowe hasła nie są identyczne.</p>
              )}
            </div>

            <div className="pt-2 flex justify-end">
              <button
                type="submit"
                disabled={
                  changePwSubmit.isSubmitting ||
                  !currentPassword ||
                  !validatePassword(newPassword, { name: currentUser.name, email: currentUser.email }).ok ||
                  newPassword !== confirmPassword
                }
                className="bg-sky-700 hover:bg-sky-800 disabled:opacity-50 disabled:cursor-not-allowed text-white font-medium px-4 py-2 rounded text-xs transition-colors"
              >
                {changePwSubmit.isSubmitting ? 'Zapisywanie...' : 'Zapisz nowe hasło'}
              </button>
            </div>
          </form>
        )}

        {/* Tab: 2FA Authentication */}
        {activeTab === '2fa' && currentUser && (
          <ScrollRegion label="Ustawienia uwierzytelniania dwuskładnikowego" className="p-6 overflow-y-auto flex-1">
            <TwoFactorManager currentUser={currentUser} onUserUpdated={onUserUpdated} />
          </ScrollRegion>
        )}

        {/* Tab: Trusted Devices */}
        {activeTab === 'devices' && currentUser && (
          <ScrollRegion label="Sekcja zaufanych urządzeń konta" className="p-6 overflow-y-auto flex-1">
            <TrustedDevicesSection isOpen={isOpen && activeTab === 'devices'} />
          </ScrollRegion>
        )}

        {/* Tab 4: Audit Log */}
        {activeTab === 'logs' && (
          <ScrollRegion label="Dziennik ostatnich zmian w pracowni" className="p-6 overflow-y-auto space-y-3 flex-1 text-xs">
            <p className="text-slate-600 dark:text-slate-400 mb-2">
              Śledzenie edycji w czasie rzeczywistym — każda modyfikacja zadań przez różnych użytkowników jest rejestrowana:
            </p>

            <div className="space-y-2">
              {activityLogs.map((log) => {
                const user = users.find((u) => u.id === log.userId);
                return (
                  <div key={log.id} className="p-3 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-md">
                    <div className="flex items-center justify-between mb-1">
                      <span className="font-semibold text-slate-900 dark:text-slate-100">{user?.name || 'Użytkownik'}</span>
                      <span className="text-[10px] text-slate-600 dark:text-slate-400 font-mono tabular-nums">
                        {log.timestamp.slice(0, 10)} {log.timestamp.slice(11, 16)}
                      </span>
                    </div>
                    <p className="text-slate-700 dark:text-slate-300">{log.action}</p>
                    {log.details && <p className="text-[11px] text-slate-600 dark:text-slate-400 mt-0.5">{log.details}</p>}
                  </div>
                );
              })}
            </div>
          </ScrollRegion>
        )}

        {/* Delete user confirmation sub-modal */}
        {userToDelete && (
          <div
            className="fixed inset-0 z-60 bg-black/60 backdrop-blur-2xs flex items-center justify-center p-4"
            {...deleteBackdropProps}
          >
            <div
              ref={deleteModalRef}
              role="dialog"
              aria-modal="true"
              aria-labelledby={deleteTitleId}
              className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 max-w-sm w-full shadow-2xl space-y-3 animate-in fade-in zoom-in-95"
            >
              <div className="flex items-center gap-2.5 text-rose-700 dark:text-rose-400">
                <Trash2 className="w-5 h-5 shrink-0" aria-hidden="true" />
                <h4 id={deleteTitleId} className="text-sm font-bold text-slate-900 dark:text-white">Usuń użytkownika</h4>
              </div>
              <p className="text-xs text-slate-600 dark:text-slate-400">
                Czy na pewno chcesz bezpowrotnie usunąć profil <strong>{userToDelete.name}</strong> ({userToDelete.email})?
              </p>
              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setUserToDelete(null)}
                  className="px-3 py-1.5 rounded text-xs text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  Anuluj
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (onDeleteUser) onDeleteUser(userToDelete.id);
                    setUserToDelete(null);
                  }}
                  className="px-3 py-1.5 bg-rose-700 hover:bg-rose-800 text-white rounded text-xs font-semibold shadow-xs"
                >
                  Tak, usuń użytkownika
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
      <DiscardChangesModal
        isOpen={isDiscardModalOpen}
        onCancel={cancelDiscard}
        onConfirm={confirmDiscard}
      />
    </div>
  );
};
