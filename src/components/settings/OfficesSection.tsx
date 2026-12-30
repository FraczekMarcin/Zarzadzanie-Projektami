import React, { useMemo, useState, useEffect } from 'react';
import {
  Landmark,
  Plus,
  Edit3,
  Trash2,
  X,
  Phone,
  Mail,
  MapPin,
  UserRound,
  AlertTriangle,
} from 'lucide-react';
import type { OfficeContact, OfficeRecord, Task } from '../../types';
import {
  OFFICE_LIMITS,
  getOfficeMailtoHref,
  getOfficeTelHref,
  validateOfficesList,
} from '../../utils/offices';
import type { ServerVariablesState } from '../../utils/variableSettings';

interface DraftContact {
  id: string;
  name: string;
  position: string;
  phone: string;
  email: string;
}

interface OfficesSectionProps {
  offices: readonly OfficeRecord[];
  tasks: readonly Task[];
  isAdmin: boolean;
  isSaving: boolean;
  onPersist: (
    patch: Partial<Omit<ServerVariablesState, 'initialized'>>,
    successMsg: string
  ) => Promise<boolean>;
  onValidationError: (msg: string) => void;
  onClearError: () => void;
  onDirtyChange?: (dirty: boolean) => void;
}

function createEmptyContactDraft(idx = 1): DraftContact {
  return {
    id: `oc-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
    name: '',
    position: '',
    phone: '',
    email: '',
  };
}

export const OfficesSection: React.FC<OfficesSectionProps> = ({
  offices,
  tasks,
  isAdmin,
  isSaving,
  onPersist,
  onValidationError,
  onClearError,
  onDirtyChange,
}) => {
  const [formOpen, setFormOpen] = useState(false);
  const [editingOfficeId, setEditingOfficeId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [contacts, setContacts] = useState<DraftContact[]>([]);
  const [deleteTarget, setDeleteTarget] = useState<OfficeRecord | null>(null);

  const usageCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const t of tasks) {
      if (t?.officeId) {
        map.set(t.officeId, (map.get(t.officeId) || 0) + 1);
      }
    }
    return map;
  }, [tasks]);

  useEffect(() => {
    onDirtyChange?.(formOpen);
    return () => {
      onDirtyChange?.(false);
    };
  }, [formOpen, onDirtyChange]);

  const resetForm = () => {
    setFormOpen(false);
    setEditingOfficeId(null);
    setName('');
    setAddress('');
    setPhone('');
    setEmail('');
    setContacts([]);
  };

  const handleOpenAdd = () => {
    onClearError();
    setDeleteTarget(null);
    setEditingOfficeId(null);
    setName('');
    setAddress('');
    setPhone('');
    setEmail('');
    setContacts([]);
    setFormOpen(true);
  };

  const handleOpenEdit = (office: OfficeRecord) => {
    onClearError();
    setDeleteTarget(null);
    setEditingOfficeId(office.id);
    setName(office.name || '');
    setAddress(office.address || '');
    setPhone(office.phone || '');
    setEmail(office.email || '');
    setContacts(
      (office.contacts || []).map((c) => ({
        id: c.id,
        name: c.name || '',
        position: c.position || '',
        phone: c.phone || '',
        email: c.email || '',
      }))
    );
    setFormOpen(true);
  };

  const handleAddContactRow = () => {
    if (contacts.length >= OFFICE_LIMITS.contactsMax) {
      onValidationError(`Urząd może mieć maksymalnie ${OFFICE_LIMITS.contactsMax} osób kontaktowych.`);
      return;
    }
    setContacts((prev) => [...prev, createEmptyContactDraft(prev.length + 1)]);
  };

  const handleUpdateContactRow = (id: string, field: keyof Omit<DraftContact, 'id'>, value: string) => {
    setContacts((prev) => prev.map((c) => (c.id === id ? { ...c, [field]: value } : c)));
  };

  const handleRemoveContactRow = (id: string) => {
    setContacts((prev) => prev.filter((c) => c.id !== id));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAdmin) return;
    onClearError();

    const trimmedName = name.trim();
    if (!trimmedName) {
      onValidationError('Nazwa urzędu jest wymagana.');
      return;
    }

    const cleanedContacts: OfficeContact[] = [];
    for (let i = 0; i < contacts.length; i += 1) {
      const c = contacts[i];
      const cName = c.name.trim();
      if (!cName) {
        onValidationError(`Podaj imię i nazwisko osoby kontaktowej w wierszu ${i + 1} lub usuń pusty wiersz.`);
        return;
      }
      const nextC: OfficeContact = { id: c.id, name: cName };
      if (c.position.trim()) nextC.position = c.position.trim();
      if (c.phone.trim()) nextC.phone = c.phone.trim();
      if (c.email.trim()) nextC.email = c.email.trim();
      cleanedContacts.push(nextC);
    }

    const nowIso = new Date().toISOString();
    const record: OfficeRecord = {
      id: editingOfficeId || `off-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: trimmedName,
      contacts: cleanedContacts,
      createdAt: editingOfficeId
        ? offices.find((o) => o.id === editingOfficeId)?.createdAt || nowIso
        : nowIso,
      updatedAt: nowIso,
    };
    if (address.trim()) record.address = address.trim();
    if (phone.trim()) record.phone = phone.trim();
    if (email.trim()) record.email = email.trim();

    const candidateList = editingOfficeId
      ? offices.map((o) => (o.id === editingOfficeId ? record : o))
      : [...offices, record];

    const validation = validateOfficesList(candidateList);
    if (!validation.ok) {
      onValidationError(validation.errors.join(' '));
      return;
    }

    const ok = await onPersist(
      { offices: validation.offices },
      editingOfficeId
        ? `Zapisano zmiany urzędu „${record.name}”.`
        : `Dodano urząd „${record.name}”.`
    );
    if (ok) {
      resetForm();
    }
  };

  const handleConfirmDelete = async () => {
    if (!isAdmin || !deleteTarget) return;
    onClearError();
    const usageCount = usageCounts.get(deleteTarget.id) || 0;
    if (usageCount > 0) {
      onValidationError(
        `Nie można usunąć urzędu „${deleteTarget.name}”, ponieważ jest przypisany do ${usageCount} zadań. Odepnij zadania przed usunięciem.`
      );
      setDeleteTarget(null);
      return;
    }
    const nextList = offices.filter((o) => o.id !== deleteTarget.id);
    const ok = await onPersist(
      { offices: nextList },
      `Usunięto urząd „${deleteTarget.name}”.`
    );
    if (ok) {
      setDeleteTarget(null);
    }
  };

  return (
    <section
      data-testid="settings-offices-section"
      aria-labelledby="settings-offices-heading"
      className="p-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl space-y-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h4
            id="settings-offices-heading"
            className="font-bold text-slate-900 dark:text-white text-xs flex items-center gap-2"
          >
            <Landmark className="w-4 h-4 text-sky-700 dark:text-sky-400" aria-hidden="true" />
            <span>
              Urzędy ({offices.length}/{OFFICE_LIMITS.officesMax})
            </span>
          </h4>
          <p className="text-slate-600 dark:text-slate-400 text-xs mt-0.5">
            Słownik urzędów i osób kontaktowych przypisywanych do zadań urzędowych, uzgodnień oraz oczekiwania na urząd.
          </p>
        </div>

        {isAdmin && !formOpen && (
          <button
            type="button"
            data-testid="office-add-btn"
            disabled={isSaving || offices.length >= OFFICE_LIMITS.officesMax}
            onClick={handleOpenAdd}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-sky-700 hover:bg-sky-800 disabled:opacity-50 text-white text-xs font-semibold transition-colors"
          >
            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Dodaj urząd</span>
          </button>
        )}
      </div>

      {/* Add/Edit form */}
      {isAdmin && formOpen && (
        <form
          onSubmit={handleSubmit}
          data-testid="office-form"
          className="p-3.5 rounded-lg border border-sky-200 dark:border-sky-800 bg-sky-50/50 dark:bg-sky-950/30 space-y-3"
        >
          <div className="flex items-center justify-between">
            <h5 className="font-bold text-xs text-slate-900 dark:text-white">
              {editingOfficeId ? 'Edytuj urząd' : 'Nowy urząd'}
            </h5>
            <button
              type="button"
              onClick={resetForm}
              aria-label="Zamknij formularz urzędu"
              className="p-1 rounded text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800"
            >
              <X className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div>
              <label htmlFor="office-name-input" className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1">
                Nazwa urzędu *
              </label>
              <input
                id="office-name-input"
                data-testid="office-name-input"
                type="text"
                required
                maxLength={OFFICE_LIMITS.nameMax}
                disabled={isSaving}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="np. Starostwo Powiatowe"
                className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded px-2.5 py-1.5 text-xs text-slate-900 dark:text-white"
              />
            </div>

            <div>
              <label htmlFor="office-address-input" className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1">
                Adres
              </label>
              <input
                id="office-address-input"
                data-testid="office-address-input"
                type="text"
                maxLength={OFFICE_LIMITS.fieldMax}
                disabled={isSaving}
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                placeholder="ul. Przykładowa 1, 00-001 Miasto"
                className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded px-2.5 py-1.5 text-xs text-slate-900 dark:text-white"
              />
            </div>

            <div>
              <label htmlFor="office-phone-input" className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1">
                Telefon
              </label>
              <input
                id="office-phone-input"
                data-testid="office-phone-input"
                type="tel"
                maxLength={OFFICE_LIMITS.fieldMax}
                disabled={isSaving}
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder="+48 22 000 00 00"
                className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded px-2.5 py-1.5 text-xs text-slate-900 dark:text-white"
              />
            </div>

            <div>
              <label htmlFor="office-email-input" className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1">
                E-mail
              </label>
              <input
                id="office-email-input"
                data-testid="office-email-input"
                type="email"
                maxLength={OFFICE_LIMITS.fieldMax}
                disabled={isSaving}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="sekretariat@urzad.gov.pl"
                className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded px-2.5 py-1.5 text-xs text-slate-900 dark:text-white"
              />
            </div>
          </div>

          {/* Contacts list inside office form */}
          <div className="pt-2 border-t border-sky-200/80 dark:border-sky-800/70 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-bold text-slate-800 dark:text-slate-200">
                Osoby w urzędzie ({contacts.length})
              </span>
              <button
                type="button"
                data-testid="office-contact-add-btn"
                disabled={isSaving || contacts.length >= OFFICE_LIMITS.contactsMax}
                onClick={handleAddContactRow}
                className="inline-flex items-center gap-1 px-2 py-1 rounded border border-sky-300 dark:border-sky-700 bg-white dark:bg-slate-900 hover:bg-sky-50 dark:hover:bg-sky-950/60 text-sky-800 dark:text-sky-200 text-[11px] font-semibold"
              >
                <Plus className="w-3 h-3" aria-hidden="true" />
                <span>Dodaj osobę</span>
              </button>
            </div>

            {contacts.length === 0 ? (
              <p className="text-[11px] text-slate-600 dark:text-slate-400 italic">
                Brak dodanych osób kontaktowych.
              </p>
            ) : (
              <div className="space-y-2">
                {contacts.map((c, idx) => (
                  <div
                    key={c.id}
                    data-testid="office-contact-form-row"
                    className="p-2.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 grid grid-cols-1 sm:grid-cols-4 gap-2 items-end"
                  >
                    <div>
                      <label htmlFor={`office-contact-name-${c.id}`} className="block text-[10px] font-semibold text-slate-700 dark:text-slate-300 mb-0.5">
                        Imię i nazwisko *
                      </label>
                      <input
                        id={`office-contact-name-${c.id}`}
                        data-testid={`office-contact-name-input-${idx}`}
                        type="text"
                        required
                        maxLength={OFFICE_LIMITS.nameMax}
                        disabled={isSaving}
                        value={c.name}
                        onChange={(e) => handleUpdateContactRow(c.id, 'name', e.target.value)}
                        placeholder="Jan Kowalski"
                        className="w-full bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded px-2 py-1 text-xs text-slate-900 dark:text-white"
                      />
                    </div>
                    <div>
                      <label htmlFor={`office-contact-pos-${c.id}`} className="block text-[10px] font-semibold text-slate-700 dark:text-slate-300 mb-0.5">
                        Stanowisko
                      </label>
                      <input
                        id={`office-contact-pos-${c.id}`}
                        data-testid={`office-contact-position-input-${idx}`}
                        type="text"
                        maxLength={OFFICE_LIMITS.fieldMax}
                        disabled={isSaving}
                        value={c.position}
                        onChange={(e) => handleUpdateContactRow(c.id, 'position', e.target.value)}
                        placeholder="Inspektor"
                        className="w-full bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded px-2 py-1 text-xs text-slate-900 dark:text-white"
                      />
                    </div>
                    <div>
                      <label htmlFor={`office-contact-phone-${c.id}`} className="block text-[10px] font-semibold text-slate-700 dark:text-slate-300 mb-0.5">
                        Telefon
                      </label>
                      <input
                        id={`office-contact-phone-${c.id}`}
                        data-testid={`office-contact-phone-input-${idx}`}
                        type="tel"
                        maxLength={OFFICE_LIMITS.fieldMax}
                        disabled={isSaving}
                        value={c.phone}
                        onChange={(e) => handleUpdateContactRow(c.id, 'phone', e.target.value)}
                        placeholder="+48 500 000 000"
                        className="w-full bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded px-2 py-1 text-xs text-slate-900 dark:text-white"
                      />
                    </div>
                    <div className="flex items-end gap-1.5">
                      <div className="flex-1 min-w-0">
                        <label htmlFor={`office-contact-email-${c.id}`} className="block text-[10px] font-semibold text-slate-700 dark:text-slate-300 mb-0.5">
                          E-mail
                        </label>
                        <input
                          id={`office-contact-email-${c.id}`}
                          data-testid={`office-contact-email-input-${idx}`}
                          type="email"
                          maxLength={OFFICE_LIMITS.fieldMax}
                          disabled={isSaving}
                          value={c.email}
                          onChange={(e) => handleUpdateContactRow(c.id, 'email', e.target.value)}
                          placeholder="jan@urzad.gov.pl"
                          className="w-full bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded px-2 py-1 text-xs text-slate-900 dark:text-white"
                        />
                      </div>
                      <button
                        type="button"
                        data-testid={`office-contact-remove-btn-${idx}`}
                        disabled={isSaving}
                        onClick={() => handleRemoveContactRow(c.id)}
                        aria-label={`Usuń osobę ${c.name || idx + 1}`}
                        className="p-1.5 rounded text-rose-700 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/60 shrink-0"
                      >
                        <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              disabled={isSaving}
              onClick={resetForm}
              className="px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 text-xs font-semibold"
            >
              Anuluj
            </button>
            <button
              type="submit"
              data-testid="office-save-btn"
              disabled={isSaving}
              className="px-3.5 py-1.5 rounded bg-sky-700 hover:bg-sky-800 disabled:opacity-50 text-white text-xs font-semibold"
            >
              {editingOfficeId ? 'Zapisz urząd' : 'Dodaj urząd'}
            </button>
          </div>
        </form>
      )}

      {/* Delete confirmation panel */}
      {isAdmin && deleteTarget && (
        <div
          role="alertdialog"
          aria-labelledby="office-delete-confirm-title"
          data-testid="office-delete-confirm-dialog"
          className="p-3.5 rounded-lg border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 space-y-2.5"
        >
          <div className="flex items-start gap-2 text-rose-900 dark:text-rose-200">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
            <div className="text-xs space-y-1">
              <p id="office-delete-confirm-title" className="font-bold">
                Usunąć urząd „{deleteTarget.name}”?
              </p>
              <p className="text-rose-800 dark:text-rose-300">
                Ta operacja usunie urząd oraz zapisane przy nim osoby kontaktowe ze słownika.
              </p>
            </div>
          </div>
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              disabled={isSaving}
              onClick={() => setDeleteTarget(null)}
              className="px-3 py-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-200 text-xs font-semibold"
            >
              Anuluj
            </button>
            <button
              type="button"
              data-testid="office-delete-confirm-btn"
              disabled={isSaving}
              onClick={handleConfirmDelete}
              className="px-3 py-1 rounded bg-rose-700 hover:bg-rose-800 disabled:opacity-50 text-white text-xs font-semibold"
            >
              Tak, usuń urząd
            </button>
          </div>
        </div>
      )}

      {/* Offices list */}
      {offices.length === 0 ? (
        <div
          data-testid="offices-empty-state"
          className="p-4 text-center rounded-lg border border-dashed border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-400 text-xs"
        >
          Brak zapisanych urzędów. {isAdmin ? 'Kliknij „Dodaj urząd”, aby utworzyć pierwszą pozycję.' : ''}
        </div>
      ) : (
        <ul data-testid="offices-list" className="space-y-2.5">
          {offices.map((office) => {
            const usageCount = usageCounts.get(office.id) || 0;
            const telHref = getOfficeTelHref(office.phone);
            const mailHref = getOfficeMailtoHref(office.email);

            return (
              <li
                key={office.id}
                data-testid="office-list-item"
                className="p-3 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 space-y-2"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="space-y-1 min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-bold text-slate-900 dark:text-white text-xs">
                        {office.name}
                      </span>
                      <span
                        data-testid="office-usage-count"
                        className={`text-[10px] font-mono px-1.5 py-0.5 rounded border ${
                          usageCount > 0
                            ? 'bg-amber-100 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200 border-amber-300 dark:border-amber-800'
                            : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700'
                        }`}
                      >
                        Zadania: {usageCount}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-700 dark:text-slate-300">
                      {office.address && (
                        <span className="inline-flex items-center gap-1">
                          <MapPin className="w-3 h-3 shrink-0 text-slate-500 dark:text-slate-400" aria-hidden="true" />
                          <span>{office.address}</span>
                        </span>
                      )}
                      {office.phone &&
                        (telHref ? (
                          <a
                            href={telHref}
                            className="inline-flex items-center gap-1 text-sky-800 dark:text-sky-300 hover:underline font-medium"
                          >
                            <Phone className="w-3 h-3 shrink-0" aria-hidden="true" />
                            <span>{office.phone}</span>
                          </a>
                        ) : (
                          <span className="inline-flex items-center gap-1">
                            <Phone className="w-3 h-3 shrink-0" aria-hidden="true" />
                            <span>{office.phone}</span>
                          </span>
                        ))}
                      {office.email &&
                        (mailHref ? (
                          <a
                            href={mailHref}
                            className="inline-flex items-center gap-1 text-sky-800 dark:text-sky-300 hover:underline font-medium break-all"
                          >
                            <Mail className="w-3 h-3 shrink-0" aria-hidden="true" />
                            <span>{office.email}</span>
                          </a>
                        ) : (
                          <span className="inline-flex items-center gap-1 break-all">
                            <Mail className="w-3 h-3 shrink-0" aria-hidden="true" />
                            <span>{office.email}</span>
                          </span>
                        ))}
                    </div>
                  </div>

                  {isAdmin && (
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        data-testid="office-edit-btn"
                        disabled={isSaving}
                        onClick={() => handleOpenEdit(office)}
                        aria-label={`Edytuj urząd ${office.name}`}
                        className="p-1.5 rounded text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700"
                      >
                        <Edit3 className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        data-testid="office-delete-btn"
                        disabled={isSaving || usageCount > 0}
                        onClick={() => {
                          onClearError();
                          setDeleteTarget(office);
                        }}
                        title={
                          usageCount > 0
                            ? `Przypisany do ${usageCount} zadań — odepnij zadania przed usunięciem`
                            : `Usuń urząd ${office.name}`
                        }
                        aria-label={
                          usageCount > 0
                            ? `Nie można usunąć urzędu ${office.name} — przypisany do ${usageCount} zadań`
                            : `Usuń urząd ${office.name}`
                        }
                        className="p-1.5 rounded text-rose-700 dark:text-rose-400 hover:bg-rose-100 dark:hover:bg-rose-950/60 disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  )}
                </div>

                {office.contacts && office.contacts.length > 0 && (
                  <div className="pt-2 border-t border-slate-200 dark:border-slate-700 space-y-1">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                      Osoby w urzędzie ({office.contacts.length})
                    </span>
                    <ul className="space-y-1">
                      {office.contacts.map((c) => {
                        const cTel = getOfficeTelHref(c.phone);
                        const cMail = getOfficeMailtoHref(c.email);
                        return (
                          <li
                            key={c.id}
                            data-testid="office-contact-item"
                            className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-slate-800 dark:text-slate-200"
                          >
                            <span className="inline-flex items-center gap-1 font-semibold">
                              <UserRound className="w-3 h-3 shrink-0 text-slate-500 dark:text-slate-400" aria-hidden="true" />
                              <span>{c.name}</span>
                            </span>
                            {c.position && (
                              <span className="text-slate-600 dark:text-slate-400">
                                ({c.position})
                              </span>
                            )}
                            {c.phone &&
                              (cTel ? (
                                <a href={cTel} className="text-sky-800 dark:text-sky-300 hover:underline">
                                  {c.phone}
                                </a>
                              ) : (
                                <span>{c.phone}</span>
                              ))}
                            {c.email &&
                              (cMail ? (
                                <a href={cMail} className="text-sky-800 dark:text-sky-300 hover:underline break-all">
                                  {c.email}
                                </a>
                              ) : (
                                <span className="break-all">{c.email}</span>
                              ))}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
};
