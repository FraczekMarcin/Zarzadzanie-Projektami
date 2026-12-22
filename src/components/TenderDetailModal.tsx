import React, { useId, useMemo, useRef, useState } from 'react';
import { ScrollRegion } from './ScrollRegion';
import type { Company, Contractor, Project, User } from '../types';
import { ProjectNameLabel } from './ProjectNameLabel';
import { VatLimitNotice } from './VatLimitNotice';
import { getTenderRevenueEntries } from '../utils/vatLimitTenders';
import { useDismissOnOutsideClick } from '../hooks/useDismissOnOutsideClick';
import { useFocusTrap } from '../utils/useFocusTrap';
import { useVariables } from '../hooks/useVariables';
import { formatMoney, roundMoney } from '../utils/money';
import {
  canDeleteTender,
  canEditTender,
  computeScopeQuotesBalance,
  formatScopeOfferDifferenceFromCheapest,
  formatScopeQuotesBalanceStatus,
  formatTenderPercent,
  formatTenderPln,
  formatTenderPricePerUnit,
  formatTenderScope,
  isValidTenderHttpUrl,
  resolveTenderCompanyDisplay,
  resolveTenderVatLimitMode,
  sortComputedBiddersForDetail,
  TENDER_PARTICIPATION_LABELS,
  TENDER_PRICE_BASIS_LABELS,
  TENDER_STATUS_LABELS,
  TENDER_WATCHING_COPY_HINT,
  TenderDetail,
} from '../utils/tenderUi';
import { can, canUserUseCompanyPermission } from '../utils/permissions';
import {
  AlertTriangle,
  Ban,
  Building2,
  Calendar,
  CheckCircle2,
  Clock,
  Edit3,
  ExternalLink,
  Eye,
  FolderPlus,
  Info,
  Link2,
  Trash2,
  Trophy,
  X,
  XCircle,
} from 'lucide-react';

interface TenderDetailModalProps {
  isOpen: boolean;
  tender: TenderDetail | null;
  companies: Company[];
  contractors?: Contractor[];
  projects: Project[];
  currentUser: User;
  onClose: () => void;
  onEdit: (tender: TenderDetail) => void;
  onDelete: (tenderId: string) => Promise<void>;
  onCopyToProject: (tender: TenderDetail) => void;
  onOpenProject: (projectId: string) => void;
  refreshKey?: number | string;
}

export const TenderDetailModal: React.FC<TenderDetailModalProps> = ({
  isOpen,
  tender,
  companies,
  contractors = [],
  projects,
  currentUser,
  onClose,
  onEdit,
  onDelete,
  onCopyToProject,
  onOpenProject,
  refreshKey,
}) => {
  const panelRef = useRef<HTMLDivElement>(null);
  const deleteDialogRef = useRef<HTMLDivElement>(null);
  const deleteCancelRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const deleteTitleId = useId();

  const [isDeleteConfirmOpen, setIsDeleteConfirmOpen] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const activeDialog = isOpen && Boolean(tender);

  const { backdropProps: detailBackdropProps } = useDismissOnOutsideClick({
    isOpen: activeDialog && !isDeleteConfirmOpen,
    mode: 'dismiss',
    panelRef,
    onDismiss: onClose,
    disabled: isDeleteConfirmOpen || isDeleting,
  });

  useFocusTrap({
    isOpen: activeDialog && !isDeleteConfirmOpen,
    containerRef: panelRef,
    onClose,
    disableEscape: isDeleteConfirmOpen || isDeleting,
  });

  const { backdropProps: deleteBackdropProps, flashClassName: deleteFlashClassName } =
    useDismissOnOutsideClick({
      isOpen: activeDialog && isDeleteConfirmOpen,
      mode: 'form',
      panelRef: deleteDialogRef,
      onDismiss: () => {
        if (!isDeleting) setIsDeleteConfirmOpen(false);
      },
      disabled: isDeleting,
      cancelButtonRef: deleteCancelRef,
    });

  useFocusTrap({
    isOpen: activeDialog && isDeleteConfirmOpen,
    containerRef: deleteDialogRef,
    onClose: () => {
      if (!isDeleting) setIsDeleteConfirmOpen(false);
    },
    disableEscape: isDeleting,
  });

  const { projectTypes, vatRates } = useVariables();

  const companyMap = useMemo(() => {
    const map = new Map<string, Company>();
    for (const c of companies) {
      if (c && c.id) map.set(c.id, c);
    }
    return map;
  }, [companies]);

  const subtypeLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const pt of projectTypes || []) {
      for (const st of pt.subtypes || []) {
        if (st && st.id) {
          map.set(st.id, `${pt.label} / ${st.label}`);
        }
      }
    }
    return map;
  }, [projectTypes]);

  const linkedProject = useMemo(() => {
    if (!tender?.linkedProjectId) return null;
    return projects.find((p) => p && p.id === tender.linkedProjectId) || null;
  }, [projects, tender?.linkedProjectId]);

  const sortedBidders = useMemo(
    () => (tender ? sortComputedBiddersForDetail(tender.bidders) : []),
    [tender]
  );

  if (!activeDialog || !tender) return null;

  const allowEdit = canEditTender(currentUser, tender);
  const allowDelete = canDeleteTender(currentUser, tender);
  const canCreateProjectFromTender =
    can(currentUser, 'projects.create') ||
    canUserUseCompanyPermission(currentUser, 'projects.create');
  const isWatching = tender.participation === 'watching';
  const assignedCompany = resolveTenderCompanyDisplay(tender, companyMap);
  const canCopyToProject = Boolean(
    !isWatching && tender.wonByUs && allowEdit && canCreateProjectFromTender
  );
  const safeUrl =
    tender.url && tender.url.trim() && isValidTenderHttpUrl(tender.url)
      ? tender.url.trim()
      : null;

  const copyDisabledReason = !allowEdit
    ? 'Brak uprawnienia: tenders.edit. Poproś administratora.'
    : !canCreateProjectFromTender
      ? 'Brak uprawnienia: projects.create. Poproś administratora.'
      : isWatching
        ? TENDER_WATCHING_COPY_HINT
        : tender.wonByUs
          ? undefined
          : tender.status !== 'resolved'
            ? 'Kopiowanie do projektu jest dostępne po oznaczeniu statusu przetargu jako „Rozstrzygnięty”.'
            : 'Przycisk jest aktywny wyłącznie wtedy, gdy nasza oferta została wskazana jako zwycięzca przetargu.';

  const handleConfirmDelete = async () => {
    setIsDeleting(true);
    setDeleteError(null);
    try {
      await onDelete(tender.id);
      setIsDeleteConfirmOpen(false);
    } catch (err: any) {
      setDeleteError(err?.message || 'Nie udało się usunąć przetargu.');
    } finally {
      setIsDeleting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-2xs flex justify-end"
      {...detailBackdropProps}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="w-full max-w-3xl h-full bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border-l border-slate-200 dark:border-slate-800 shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Nagłówek szuflady */}
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-start justify-between gap-4 bg-slate-50/70 dark:bg-slate-950/50 text-slate-900 dark:text-slate-100">
          <div className="min-w-0 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              {tender.status === 'resolved' ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold bg-emerald-100 dark:bg-emerald-950/60 text-emerald-900 dark:text-emerald-200 border border-emerald-300 dark:border-emerald-800">
                  <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{TENDER_STATUS_LABELS[tender.status]}</span>
                </span>
              ) : tender.status === 'cancelled' ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold bg-rose-100 dark:bg-rose-950/60 text-rose-900 dark:text-rose-200 border border-rose-300 dark:border-rose-800">
                  <XCircle className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{TENDER_STATUS_LABELS[tender.status]}</span>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold bg-amber-100 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200 border border-amber-300 dark:border-amber-800">
                  <Clock className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{TENDER_STATUS_LABELS[tender.status]}</span>
                </span>
              )}

              <span className="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium bg-slate-200/80 dark:bg-slate-800 text-slate-800 dark:text-slate-200">
                Ceny: {TENDER_PRICE_BASIS_LABELS[tender.priceBasis]}
              </span>

              {isWatching && (
                <span
                  data-testid="tender-detail-participation-badge"
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold bg-slate-200 dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-600"
                >
                  <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{TENDER_PARTICIPATION_LABELS.watching}</span>
                </span>
              )}

              {assignedCompany && (
                <span
                  data-testid="tender-detail-company"
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200 border border-slate-300 dark:border-slate-700"
                >
                  <Building2 className="w-3.5 h-3.5 text-slate-600 dark:text-slate-400" aria-hidden="true" />
                  <span className="font-mono font-bold">[{assignedCompany.letter}]</span>
                  <span>{assignedCompany.name}</span>
                </span>
              )}

              {tender.wonByUs && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-bold bg-sky-100 dark:bg-sky-950/70 text-sky-900 dark:text-sky-200 border border-sky-300 dark:border-sky-800">
                  <Trophy className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Wygrany przez nas</span>
                </span>
              )}

              {linkedProject && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenProject(linkedProject.id);
                    }}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-mono font-bold bg-indigo-100 dark:bg-indigo-950/60 text-indigo-900 dark:text-indigo-200 border border-indigo-300 dark:border-indigo-700 hover:bg-indigo-200 dark:hover:bg-indigo-900/60 transition-colors"
                  >
                    <Link2 className="w-3 h-3" aria-hidden="true" />
                    <span>Projekt: {linkedProject.key}</span>
                  </button>
                  <span className="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-semibold bg-slate-200/80 dark:bg-slate-800 text-slate-800 dark:text-slate-200">
                    <ProjectNameLabel project={linkedProject} />
                  </span>
                </>
              )}
            </div>

            <h2
              id={titleId}
              className="text-base font-bold text-slate-900 dark:text-white leading-snug break-words"
            >
              {tender.name}
            </h2>

            <p className="text-xs text-slate-700 dark:text-slate-300">
              Zamawiający: <strong className="font-semibold text-slate-900 dark:text-slate-100">{tender.contractingAuthority}</strong>
              {tender.referenceNumber && (
                <>
                  {' · '}Nr ref.: <span className="font-mono">{tender.referenceNumber}</span>
                </>
              )}
            </p>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Zamknij szczegóły przetargu"
            className="p-1.5 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800 transition-colors shrink-0"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Treść szuflady */}
        <ScrollRegion
          label="Szczegóły przetargu"
          className="flex-1 overflow-y-auto p-5 space-y-5 text-xs"
        >
          {/* Terminy i kluczowe wartości */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 text-slate-900 dark:text-slate-100 p-3 space-y-1">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                <Calendar className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Harmonogram postępowania</span>
              </div>
              <dl className="space-y-0.5 text-[11px]">
                <div className="flex justify-between gap-2">
                  <dt className="text-slate-600 dark:text-slate-400">Ogłoszenie:</dt>
                  <dd className="font-mono">{tender.announcementDate || '—'}</dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-slate-600 dark:text-slate-400">Składanie ofert:</dt>
                  <dd className="font-mono">{tender.submissionDeadline || '—'}</dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-slate-600 dark:text-slate-400">Rozstrzygnięcie:</dt>
                  <dd className="font-mono font-semibold text-slate-900 dark:text-white">
                    {tender.resolutionDate}
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-slate-600 dark:text-slate-400">Termin wykonania:</dt>
                  <dd className="font-mono text-slate-900 dark:text-white" data-testid="tender-detail-execution-date">
                    {tender.executionDate || '—'}
                  </dd>
                </div>
              </dl>
            </div>

            <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 text-slate-900 dark:text-slate-100 p-3 space-y-1">
              <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                Budżet i zakres zamawiającego
              </div>
              <dl className="space-y-0.5 text-[11px]">
                <div className="flex justify-between gap-2">
                  <dt className="text-slate-600 dark:text-slate-400">
                    Cena zam. ({TENDER_PRICE_BASIS_LABELS[tender.priceBasis].toLowerCase()}):
                  </dt>
                  <dd className="font-mono font-semibold tabular-nums">
                    {formatTenderPln(tender.authorityBudget)}
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-slate-600 dark:text-slate-400">Zakres:</dt>
                  <dd className="font-mono tabular-nums">
                    {formatTenderScope(tender.scopeQuantity, tender.scopeUnit)}
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-slate-600 dark:text-slate-400">Budżet/jedn.:</dt>
                  <dd className="font-mono tabular-nums">
                    {formatTenderPricePerUnit(tender.authorityBudgetPerUnit, tender.scopeUnit)}
                  </dd>
                </div>
              </dl>
            </div>

            <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 text-slate-900 dark:text-slate-100 p-3 space-y-1">
              <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                Wynik porównawczy
              </div>
              <dl className="space-y-0.5 text-[11px]">
                <div className="flex justify-between gap-2">
                  <dt className="text-slate-600 dark:text-slate-400">Cena zwycięzcy:</dt>
                  <dd className="font-mono font-semibold tabular-nums">
                    {formatTenderPln(tender.winnerPrice)}
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-slate-600 dark:text-slate-400">Nasza oferta:</dt>
                  <dd className="font-mono tabular-nums">
                    {tender.ourPrice !== null
                      ? `${formatTenderPln(tender.ourPrice)}${tender.ourRank ? ` (#${tender.ourRank})` : ''}`
                      : 'Brak'}
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-slate-600 dark:text-slate-400">% budżetu (zw.):</dt>
                  <dd className="font-mono tabular-nums">
                    {formatTenderPercent(tender.winnerToBudgetPct)}
                  </dd>
                </div>
              </dl>
            </div>
          </div>

          {(() => {
            if (tender.linkedProjectId || tender.status === 'cancelled') return null;
            const limitMode = resolveTenderVatLimitMode(assignedCompany, tender.participation);
            const vatRev =
              limitMode.countsTowardLimit && assignedCompany
                ? getTenderRevenueEntries(tender, companies, vatRates)
                : { entries: [], warnings: [] };
            const fallbackDateStr = tender.executionDate || tender.resolutionDate;
            const fallbackYearNum =
              fallbackDateStr && /^\d{4}/.test(fallbackDateStr)
                ? Number(fallbackDateStr.slice(0, 4))
                : new Date().getFullYear();
            return (
              <VatLimitNotice
                companyId={assignedCompany?.id || ''}
                isVatExempt={assignedCompany?.vatPayer === false}
                participation={tender.participation ?? 'bidding'}
                showNotCountedNote={true}
                notCountedMessage={limitMode.notCountedReason || undefined}
                entries={vatRev.entries}
                fallbackYears={[fallbackYearNum]}
                excludeTenderId={tender.id}
                refreshKey={refreshKey}
                subjectLabel="po uwzględnieniu przetargu"
                extraWarnings={vatRev.warnings}
                testId="tender-detail-vat-limit-notice"
              />
            );
          })()}

          {Array.isArray(tender.plannedPayments) && tender.plannedPayments.length > 0 && (
            <div className="space-y-2" data-testid="tender-detail-planned-payments">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-bold text-slate-900 dark:text-white">
                  Płatności częściowe ({tender.plannedPayments.length})
                </h3>
                <span className="text-[11px] text-slate-600 dark:text-slate-400">
                  Podstawa: {TENDER_PRICE_BASIS_LABELS[tender.priceBasis]}
                </span>
              </div>
              <ScrollRegion
                label="Tabela płatności częściowych przetargu"
                className="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800"
              >
                <table className="w-full text-left border-collapse">
                  <thead className="bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 text-[11px]">
                    <tr>
                      <th scope="col" className="px-3 py-2 font-semibold">Tytuł</th>
                      <th scope="col" className="px-3 py-2 font-semibold text-right">Kwota</th>
                      <th scope="col" className="px-3 py-2 font-semibold text-right">Termin płatności</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-800 text-xs">
                    {tender.plannedPayments.map((pp) => (
                      <tr key={pp.id} className="bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-200">
                        <td className="px-3 py-2 font-semibold text-slate-900 dark:text-white">{pp.title}</td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap font-semibold">
                          {formatTenderPln(pp.amount)}
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                          {pp.dueDate || '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </ScrollRegion>
            </div>
          )}

          {safeUrl && (
            <div className="flex items-center gap-2 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-800/30 text-slate-800 dark:text-slate-200 px-3 py-2">
              <ExternalLink className="w-3.5 h-3.5 text-sky-700 dark:text-sky-400 shrink-0" aria-hidden="true" />
              <span className="text-slate-600 dark:text-slate-400 shrink-0">Link do ogłoszenia:</span>
              <a
                href={safeUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-sky-700 dark:text-sky-400 hover:underline truncate font-medium"
              >
                {safeUrl}
              </a>
            </div>
          )}

          {(tender.description || tender.notes) && (
            <div className="space-y-3">
              {tender.description && (
                <div className="space-y-1">
                  <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                    Opis przedmiotu zamówienia
                  </h3>
                  <p className="text-xs text-slate-800 dark:text-slate-200 whitespace-pre-line leading-relaxed bg-slate-50/60 dark:bg-slate-800/30 rounded-lg border border-slate-200/80 dark:border-slate-800 p-3">
                    {tender.description}
                  </p>
                </div>
              )}
              {tender.notes && (
                <div className="space-y-1">
                  <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                    Notatki wewnętrzne
                  </h3>
                  <p className="text-xs text-slate-700 dark:text-slate-300 whitespace-pre-line leading-relaxed bg-slate-50/60 dark:bg-slate-800/30 rounded-lg border border-slate-200/80 dark:border-slate-800 p-3">
                    {tender.notes}
                  </p>
                </div>
              )}
            </div>
          )}

          {/* Tabela oferentów posortowana cenowo */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-bold text-slate-900 dark:text-white">
                Złożone oferty ({sortedBidders.length})
              </h3>
              <span className="text-[11px] text-slate-600 dark:text-slate-400">
                Podstawa: {TENDER_PRICE_BASIS_LABELS[tender.priceBasis]}
              </span>
            </div>

            {sortedBidders.length === 0 ? (
              <div className="rounded-lg border border-dashed border-slate-300 dark:border-slate-700 p-4 text-center text-slate-600 dark:text-slate-400">
                Brak zapisanych oferentów dla tego przetargu.
              </div>
            ) : (
              <ScrollRegion
                label="Tabela oferentów przetargu"
                className="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800"
              >
                <table className="w-full text-left border-collapse">
                  <caption className="sr-only">
                    Oferenci w postępowaniu przetargowym {tender.name}, posortowani według ceny
                  </caption>
                  <thead className="bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 text-[11px]">
                    <tr>
                      <th scope="col" className="px-3 py-2 font-semibold">Oferent</th>
                      <th scope="col" className="px-3 py-2 font-semibold text-right">Cena oferty</th>
                      <th scope="col" className="px-3 py-2 font-semibold text-center">Miejsce</th>
                      <th scope="col" className="px-3 py-2 font-semibold text-right">Cena/jedn.</th>
                      <th scope="col" className="px-3 py-2 font-semibold text-right">% budżetu</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-800 text-xs">
                    {sortedBidders.map((bidder) => {
                      const isWinner =
                        tender.status === 'resolved' &&
                        tender.winnerBidderId === bidder.id &&
                        !bidder.isDisqualified;
                      const company = bidder.companyId ? companyMap.get(bidder.companyId) : undefined;
                      const rowBgClass = isWinner
                        ? 'bg-emerald-50/70 dark:bg-emerald-950/30 text-slate-900 dark:text-slate-100'
                        : bidder.isOurs
                          ? 'bg-sky-50/50 dark:bg-sky-950/20 text-slate-900 dark:text-slate-100'
                          : 'bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-200';

                      return (
                        <tr key={bidder.id} className={rowBgClass}>
                          <td className="px-3 py-2.5 align-top">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className={
                                  bidder.isDisqualified
                                    ? 'line-through text-slate-500 dark:text-slate-400 font-medium'
                                    : 'font-semibold text-slate-900 dark:text-slate-100'
                                }
                              >
                                {bidder.name}
                              </span>

                              {isWinner && (
                                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-emerald-100 dark:bg-emerald-900/70 text-emerald-900 dark:text-emerald-200 border border-emerald-300 dark:border-emerald-700">
                                  <Trophy className="w-3 h-3" aria-hidden="true" />
                                  <span>Zwycięzca</span>
                                </span>
                              )}

                              {bidder.isOurs && (
                                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-sky-100 dark:bg-sky-900/70 text-sky-900 dark:text-sky-200 border border-sky-300 dark:border-sky-700">
                                  <Building2 className="w-3 h-3" aria-hidden="true" />
                                  <span>
                                    Nasza oferta{company ? ` (${company.letter})` : ''}
                                  </span>
                                </span>
                              )}

                              {bidder.isDisqualified && (
                                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-rose-100 dark:bg-rose-950/70 text-rose-900 dark:text-rose-200 border border-rose-300 dark:border-rose-800">
                                  <Ban className="w-3 h-3" aria-hidden="true" />
                                  <span>Odrzucona</span>
                                </span>
                              )}
                            </div>

                            {bidder.notes && (
                              <div className="mt-0.5 text-[11px] text-slate-600 dark:text-slate-400">
                                {bidder.notes}
                              </div>
                            )}
                          </td>

                          <td
                            className={`px-3 py-2.5 text-right font-mono tabular-nums whitespace-nowrap align-top ${
                              bidder.isDisqualified
                                ? 'line-through text-slate-500 dark:text-slate-400'
                                : 'font-semibold'
                            }`}
                          >
                            {formatTenderPln(bidder.price)}
                          </td>

                          <td className="px-3 py-2.5 text-center font-mono tabular-nums whitespace-nowrap align-top">
                            {bidder.isDisqualified ? (
                              <span className="text-[11px] text-rose-700 dark:text-rose-300 font-medium">
                                Odrzucona
                              </span>
                            ) : bidder.rank !== null ? (
                              <span className="font-semibold">#{bidder.rank}</span>
                            ) : (
                              '—'
                            )}
                          </td>

                          <td className="px-3 py-2.5 text-right font-mono tabular-nums whitespace-nowrap align-top">
                            {formatTenderPricePerUnit(bidder.pricePerUnit, tender.scopeUnit)}
                          </td>

                          <td className="px-3 py-2.5 text-right font-mono tabular-nums whitespace-nowrap align-top">
                            {formatTenderPercent(bidder.pctOfBudget)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </ScrollRegion>
            )}
          </div>

          {(() => {
            const ourBidder = sortedBidders.find(
              (b) => b.isOurs && Array.isArray(b.components) && b.components.length > 0
            );
            if (!ourBidder || !ourBidder.components) return null;
            const totalComponents = roundMoney(
              ourBidder.components.reduce((acc, c) => acc + (Number(c.amount) || 0), 0)
            );
            const denom =
              typeof ourBidder.price === 'number' && ourBidder.price > 0
                ? ourBidder.price
                : totalComponents > 0
                  ? totalComponents
                  : null;

            return (
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-xs font-bold text-slate-900 dark:text-white">
                    Składowe ceny naszej oferty ({ourBidder.components.length})
                  </h3>
                  <span className="text-[11px] text-slate-600 dark:text-slate-400">
                    Podstawa: {TENDER_PRICE_BASIS_LABELS[tender.priceBasis]}
                  </span>
                </div>

                <ScrollRegion
                  label="Tabela składowych ceny naszej oferty"
                  className="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800"
                >
                  <table className="w-full text-left border-collapse">
                    <caption className="sr-only">
                      Składowe ceny naszej oferty dla przetargu {tender.name}
                    </caption>
                    <thead className="bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 text-[11px]">
                      <tr>
                        <th scope="col" className="px-3 py-2 font-semibold">Składowa</th>
                        <th scope="col" className="px-3 py-2 font-semibold">Rodzaj</th>
                        <th scope="col" className="px-3 py-2 font-semibold">Podrodzaj</th>
                        <th scope="col" className="px-3 py-2 font-semibold">Uwagi</th>
                        <th scope="col" className="px-3 py-2 font-semibold text-right">Kwota</th>
                        <th scope="col" className="px-3 py-2 font-semibold text-right">% ceny oferty</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 dark:divide-slate-800 text-xs">
                      {ourBidder.components.map((comp) => {
                        const sharePct =
                          denom && denom > 0 ? roundMoney((comp.amount / denom) * 100) : null;
                        const subName = comp.contractorId
                          ? contractors.find((ct) => ct.id === comp.contractorId)?.name ||
                            comp.contractorName ||
                            comp.contractorId
                          : comp.contractorName;
                        const sourceQuote =
                          comp.sourceScopeQuoteId && Array.isArray(tender.scopeQuotes)
                            ? tender.scopeQuotes.find((sq) => sq.id === comp.sourceScopeQuoteId)
                            : undefined;
                        return (
                          <tr key={comp.id} className="bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-200">
                            <td className="px-3 py-2 font-semibold text-slate-900 dark:text-white">
                              {comp.name}
                            </td>
                            <td className="px-3 py-2 whitespace-nowrap">
                              <div className="flex flex-wrap items-center gap-1">
                                <span
                                  className={`inline-flex px-1.5 py-0.5 rounded text-[10px] font-semibold border ${
                                    comp.kind === 'subcontract'
                                      ? 'bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-200 border-amber-200 dark:border-amber-800'
                                      : 'bg-sky-50 dark:bg-sky-950/50 text-sky-800 dark:text-sky-200 border-sky-200 dark:border-sky-800'
                                  }`}
                                >
                                  {comp.kind === 'subcontract' ? 'Podwykonawstwo' : 'Własne'}
                                </span>
                                {comp.kind === 'subcontract' && comp.sourceScopeQuoteId && (
                                  <span
                                    data-testid={`detail-component-source-badge-${comp.id}`}
                                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-200 border border-emerald-200 dark:border-emerald-800"
                                  >
                                    Z wyceny branżowej{sourceQuote ? ` (${sourceQuote.name})` : ''}
                                  </span>
                                )}
                              </div>
                              {comp.kind === 'subcontract' && subName && (
                                <div className="mt-1 text-[10px] text-slate-700 dark:text-slate-300 font-medium">
                                  {subName}
                                </div>
                              )}
                            </td>
                            <td className="px-3 py-2 text-[11px] text-slate-600 dark:text-slate-300">
                              {comp.subtypeId
                                ? subtypeLabelMap.get(comp.subtypeId) || comp.subtypeId
                                : '—'}
                            </td>
                            <td className="px-3 py-2 text-[11px] text-slate-600 dark:text-slate-400">
                              {comp.notes || '—'}
                            </td>
                            <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap font-semibold">
                              {formatTenderPln(comp.amount)}
                            </td>
                            <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                              {formatTenderPercent(sharePct)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                    <tfoot className="bg-slate-50 dark:bg-slate-800/60 border-t border-slate-200 dark:border-slate-700 text-xs font-semibold">
                      <tr>
                        <td colSpan={4} className="px-3 py-2 text-right text-slate-700 dark:text-slate-300">
                          Suma składowych:
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-900 dark:text-white">
                          {formatMoney(totalComponents)} zł
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                          {formatTenderPercent(
                            denom && denom > 0 ? roundMoney((totalComponents / denom) * 100) : null
                          )}
                        </td>
                      </tr>
                    </tfoot>
                  </table>
                </ScrollRegion>
              </div>
            );
          })()}

          {(() => {
            if (!Array.isArray(tender.scopeQuotes) || tender.scopeQuotes.length === 0) {
              return null;
            }
            const scopeBalance = tender.scopeQuotesBalance ?? computeScopeQuotesBalance(tender);
            const balanceStatus = formatScopeQuotesBalanceStatus(scopeBalance.tenderBalance);
            const cheapestStatus = formatScopeQuotesBalanceStatus(
              scopeBalance.tenderBalanceAtCheapest
            );
            const contractorsById = new Map(contractors.map((c) => [c.id, c]));

            const resolveOfferContractorLabel = (offer: {
              contractorId?: string;
              contractorName?: string;
              id: string;
            }) => {
              if (offer.contractorId) {
                const ctr = contractorsById.get(offer.contractorId);
                if (ctr?.name) return ctr.name;
              }
              return offer.contractorName || offer.contractorId || offer.id;
            };

            return (
              <section
                aria-label="Wyceny branżowe i bilans przetargu"
                data-testid="tender-detail-scope-quotes"
                className="space-y-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-xs font-bold text-slate-900 dark:text-white">
                    Wyceny branżowe i bilans ({scopeBalance.quotesCount})
                  </h3>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {scopeBalance.unselectedCount > 0 && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold bg-amber-100 dark:bg-amber-950/80 text-amber-900 dark:text-amber-200 border border-amber-300 dark:border-amber-700">
                        <AlertTriangle className="w-3 h-3" aria-hidden="true" />
                        <span>Niewybrane branże: {scopeBalance.unselectedCount}</span>
                      </span>
                    )}
                    {balanceStatus.isLoss && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold bg-rose-100 dark:bg-rose-950/80 text-rose-900 dark:text-rose-200 border border-rose-300 dark:border-rose-700">
                        <AlertTriangle className="w-3 h-3" aria-hidden="true" />
                        <span>Strata</span>
                      </span>
                    )}
                    <span className="text-[11px] text-slate-600 dark:text-slate-400">
                      Podstawa: {TENDER_PRICE_BASIS_LABELS[scopeBalance.priceBasis]}
                    </span>
                  </div>
                </div>

                <ScrollRegion
                  label="Tabela wycen branżowych"
                  className="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800"
                >
                  <table className="w-full text-left border-collapse">
                    <caption className="sr-only">
                      Wyceny branżowe i oferty podwykonawców dla przetargu {tender.name}
                    </caption>
                    <thead className="bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 text-[11px]">
                      <tr>
                        <th scope="col" className="px-3 py-2 font-semibold">Branża</th>
                        <th scope="col" className="px-3 py-2 font-semibold text-right whitespace-nowrap">
                          Proponowana wycena
                        </th>
                        <th scope="col" className="px-3 py-2 font-semibold">
                          Wybrany podwykonawca
                        </th>
                        <th scope="col" className="px-3 py-2 font-semibold text-right whitespace-nowrap">
                          Koszt
                        </th>
                        <th scope="col" className="px-3 py-2 font-semibold text-right whitespace-nowrap">
                          Marża
                        </th>
                        <th scope="col" className="px-3 py-2 font-semibold text-right whitespace-nowrap">
                          Najtańsza oferta
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 dark:divide-slate-800 text-xs">
                      {scopeBalance.quotes.map((sq) => {
                        const selectedOffer = sq.selectedOfferId
                          ? sq.offers.find((o) => o.id === sq.selectedOfferId)
                          : undefined;
                        const cheapestOffer = sq.cheapestOfferId
                          ? sq.offers.find((o) => o.id === sq.cheapestOfferId)
                          : undefined;
                        const diffLabel = formatScopeOfferDifferenceFromCheapest(
                          sq.differenceSelectedVsCheapest
                        );

                        return (
                          <tr
                            key={sq.id}
                            className="bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-200"
                          >
                            <td className="px-3 py-2 align-top">
                              <div className="font-semibold text-slate-900 dark:text-white">
                                {sq.name}
                              </div>
                              {sq.notes && (
                                <div className="mt-0.5 text-[11px] text-slate-600 dark:text-slate-400">
                                  {sq.notes}
                                </div>
                              )}
                            </td>

                            <td className="px-3 py-2 align-top text-right font-mono tabular-nums whitespace-nowrap font-semibold">
                              {formatTenderPln(sq.proposedPrice)}
                            </td>

                            <td className="px-3 py-2 align-top">
                              {selectedOffer ? (
                                <div className="space-y-0.5">
                                  <div className="font-semibold text-slate-900 dark:text-white">
                                    {resolveOfferContractorLabel(selectedOffer)}
                                  </div>
                                  {selectedOffer.validUntil && (
                                    <div className="text-[10px] font-mono text-slate-600 dark:text-slate-400">
                                      Ważna do: {selectedOffer.validUntil}
                                    </div>
                                  )}
                                  {selectedOffer.notes && (
                                    <div className="text-[10px] text-slate-600 dark:text-slate-400">
                                      {selectedOffer.notes}
                                    </div>
                                  )}
                                  {diffLabel && (
                                    <div className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-100 dark:bg-amber-950/70 text-amber-900 dark:text-amber-200 border border-amber-300 dark:border-amber-700 font-mono tabular-nums">
                                      {diffLabel}
                                    </div>
                                  )}
                                </div>
                              ) : (
                                <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-100 dark:bg-amber-950/70 text-amber-900 dark:text-amber-200 border border-amber-300 dark:border-amber-700">
                                  Brak wyboru ({sq.offers.length} ofert)
                                </span>
                              )}
                            </td>

                            <td className="px-3 py-2 align-top text-right font-mono tabular-nums whitespace-nowrap font-semibold">
                              {sq.isSelected ? formatTenderPln(sq.selectedCost) : '—'}
                            </td>

                            <td
                              className={`px-3 py-2 align-top text-right font-mono tabular-nums whitespace-nowrap font-semibold ${
                                sq.isSelected && sq.margin !== null && sq.margin < 0
                                  ? 'text-rose-700 dark:text-rose-300'
                                  : 'text-slate-900 dark:text-white'
                              }`}
                            >
                              {sq.isSelected ? (
                                <div>
                                  <div>{formatTenderPln(sq.margin)}</div>
                                  {sq.marginPercent !== null && (
                                    <div className="text-[10px] font-normal text-slate-600 dark:text-slate-400">
                                      {formatTenderPercent(sq.marginPercent)}
                                    </div>
                                  )}
                                </div>
                              ) : (
                                '—'
                              )}
                            </td>

                            <td className="px-3 py-2 align-top text-right whitespace-nowrap">
                              {cheapestOffer ? (
                                <div className="space-y-0.5">
                                  <div className="font-mono tabular-nums font-semibold text-emerald-800 dark:text-emerald-300">
                                    {formatTenderPln(sq.cheapestCost)}
                                  </div>
                                  <div className="text-[10px] text-slate-600 dark:text-slate-400">
                                    {resolveOfferContractorLabel(cheapestOffer)}
                                  </div>
                                </div>
                              ) : (
                                <span className="text-[11px] text-slate-600 dark:text-slate-400">
                                  Brak ofert
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                    <tfoot className="bg-slate-50 dark:bg-slate-800/60 border-t border-slate-200 dark:border-slate-700 text-xs font-semibold">
                      <tr>
                        <td className="px-3 py-2 text-slate-700 dark:text-slate-300">
                          Razem ({scopeBalance.selectedCount}/{scopeBalance.quotesCount} wybranych):
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-900 dark:text-white whitespace-nowrap">
                          {formatTenderPln(scopeBalance.totalProposedPrice)}
                        </td>
                        <td className="px-3 py-2 text-[11px] text-slate-600 dark:text-slate-400">
                          —
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-900 dark:text-white whitespace-nowrap">
                          {formatTenderPln(scopeBalance.totalSelectedCost)}
                        </td>
                        <td
                          className={`px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap ${
                            scopeBalance.totalMargin !== null && scopeBalance.totalMargin < 0
                              ? 'text-rose-700 dark:text-rose-300'
                              : 'text-slate-900 dark:text-white'
                          }`}
                        >
                          {formatTenderPln(scopeBalance.totalMargin)}
                          {scopeBalance.totalMarginPercent !== null
                            ? ` (${formatTenderPercent(scopeBalance.totalMarginPercent)})`
                            : ''}
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums text-emerald-800 dark:text-emerald-300 whitespace-nowrap">
                          {formatTenderPln(scopeBalance.totalCheapestCost)}
                        </td>
                      </tr>
                    </tfoot>
                  </table>
                </ScrollRegion>

                <div
                  data-testid="tender-detail-scope-quotes-balance"
                  className={`rounded-lg border p-3 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5 text-xs ${
                    balanceStatus.isLoss
                      ? 'border-rose-300 dark:border-rose-800 bg-rose-50/70 dark:bg-rose-950/30'
                      : 'border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40'
                  }`}
                >
                  <div>
                    <div className="text-[11px] text-slate-600 dark:text-slate-400">Cena naszej oferty</div>
                    <div className="font-mono tabular-nums font-bold text-slate-900 dark:text-white">
                      {formatTenderPln(scopeBalance.ourOfferPrice)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-600 dark:text-slate-400">Suma wycen branż</div>
                    <div className="font-mono tabular-nums font-bold text-slate-900 dark:text-white">
                      {formatTenderPln(scopeBalance.totalProposedPrice)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-600 dark:text-slate-400">Koszty wybrane</div>
                    <div className="font-mono tabular-nums font-bold text-slate-900 dark:text-white">
                      {formatTenderPln(scopeBalance.totalSelectedCost)}
                    </div>
                    {scopeBalance.ownComponentsCost > 0 && (
                      <div className="text-[10px] text-slate-600 dark:text-slate-400 font-mono tabular-nums">
                        + własne: {formatTenderPln(scopeBalance.ownComponentsCost)}
                      </div>
                    )}
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-700 dark:text-slate-300">Bilans przetargu</div>
                    <div
                      className={`font-mono tabular-nums font-bold ${
                        balanceStatus.isLoss
                          ? 'text-rose-800 dark:text-rose-200'
                          : 'text-emerald-800 dark:text-emerald-300'
                      }`}
                    >
                      {balanceStatus.formatted}
                      {balanceStatus.isLoss ? ' (Strata)' : ''}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-600 dark:text-slate-400">
                      Bilans przy najtańszych
                    </div>
                    <div
                      className={`font-mono tabular-nums font-bold ${
                        cheapestStatus.isLoss
                          ? 'text-rose-800 dark:text-rose-200'
                          : 'text-slate-900 dark:text-white'
                      }`}
                    >
                      {cheapestStatus.formatted}
                      {cheapestStatus.isLoss ? ' (Strata)' : ''}
                    </div>
                  </div>
                </div>
              </section>
            );
          })()}

          {tender.wonByUs && (() => {
            const winningBidder =
              (tender.winnerBidderId
                ? tender.bidders.find((b) => b.id === tender.winnerBidderId)
                : null) || tender.bidders.find((b) => b.isOurs);
            const selectedQuotes = Array.isArray(tender.scopeQuotes)
              ? tender.scopeQuotes
                  .map((q) => {
                    const offer = q.selectedOfferId
                      ? q.offers.find((o) => o.id === q.selectedOfferId)
                      : undefined;
                    return offer ? { quote: q, offer } : null;
                  })
                  .filter((item): item is NonNullable<typeof item> => item !== null)
              : [];

            const normalizeTxt = (val?: string) =>
              String(val || '')
                .trim()
                .toLowerCase()
                .replace(/\s+/g, ' ');

            const consumedIndices = new Set<number>();
            const matchedCompIds = new Set<string>();
            const comps =
              winningBidder?.isOurs && Array.isArray(winningBidder.components)
                ? winningBidder.components
                : [];

            for (const c of comps) {
              if (c.kind === 'subcontract' && c.sourceScopeQuoteId && c.sourceOfferId) {
                const idx = selectedQuotes.findIndex(
                  (entry, i) =>
                    !consumedIndices.has(i) &&
                    entry.quote.id === c.sourceScopeQuoteId &&
                    entry.offer.id === c.sourceOfferId
                );
                if (idx !== -1) {
                  consumedIndices.add(idx);
                  matchedCompIds.add(c.id);
                }
              }
            }

            let extraSubcontractCostsCount = 0;
            for (const c of comps) {
              if (c.kind !== 'subcontract' || matchedCompIds.has(c.id)) continue;
              if (!c.sourceScopeQuoteId) {
                const cName = normalizeTxt(c.name);
                const heuristicIdx = selectedQuotes.findIndex((entry, i) => {
                  if (consumedIndices.has(i)) return false;
                  const compat =
                    !c.contractorId ||
                    !entry.offer.contractorId ||
                    c.contractorId === entry.offer.contractorId;
                  if (!compat) return false;
                  const qName = normalizeTxt(entry.quote.name);
                  const sameName = Boolean(cName && cName === qName);
                  const sameSubtype = Boolean(
                    c.subtypeId && entry.quote.subtypeId && c.subtypeId === entry.quote.subtypeId
                  );
                  return sameName || sameSubtype;
                });
                if (heuristicIdx !== -1) {
                  consumedIndices.add(heuristicIdx);
                  matchedCompIds.add(c.id);
                  continue;
                }
              }
              extraSubcontractCostsCount += 1;
            }

            const costQuotationsCount = selectedQuotes.length;
            const revenueQuotationsCount = comps.length;
            const costItemsCount = selectedQuotes.length + extraSubcontractCostsCount;

            return (
              <section
                aria-label="Zakres przeniesienia do projektu"
                data-testid="tender-detail-project-transfer-info"
                className="rounded-lg border border-sky-200 dark:border-sky-800/80 bg-sky-50/70 dark:bg-sky-950/30 text-slate-900 dark:text-slate-100 p-3.5 space-y-2"
              >
                <div className="flex items-center gap-2 font-bold text-sky-900 dark:text-sky-200 text-xs">
                  <Info className="w-4 h-4 text-sky-700 dark:text-sky-400 shrink-0" aria-hidden="true" />
                  <span>Zakres przeniesienia do projektu (Kopiuj jako projekt)</span>
                </div>
                {costQuotationsCount === 0 && revenueQuotationsCount === 0 && costItemsCount === 0 ? (
                  <p className="text-[11px] text-slate-700 dark:text-slate-300">
                    Do nowego projektu zostaną przeniesione podstawowe dane wygranego przetargu (nazwa, zamawiający, budżet ofertowy). Brak zdefiniowanych składowych oferty ani wybranych wycen branżowych.
                  </p>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-[11px]">
                    <div className="rounded border border-sky-200/80 dark:border-sky-800/60 bg-white/80 dark:bg-slate-900/60 px-2.5 py-2">
                      <div className="text-slate-600 dark:text-slate-400">Wyceny przychodowe</div>
                      <div className="font-mono font-bold text-slate-900 dark:text-white text-sm">
                        {revenueQuotationsCount} poz.
                      </div>
                    </div>
                    <div className="rounded border border-sky-200/80 dark:border-sky-800/60 bg-white/80 dark:bg-slate-900/60 px-2.5 py-2">
                      <div className="text-slate-600 dark:text-slate-400">Wyceny kosztowe (koszt)</div>
                      <div className="font-mono font-bold text-slate-900 dark:text-white text-sm">
                        {costQuotationsCount} poz.
                      </div>
                    </div>
                    <div className="rounded border border-sky-200/80 dark:border-sky-800/60 bg-white/80 dark:bg-slate-900/60 px-2.5 py-2">
                      <div className="text-slate-600 dark:text-slate-400">Koszty podwykonawców</div>
                      <div className="font-mono font-bold text-slate-900 dark:text-white text-sm">
                        {costItemsCount} poz.
                      </div>
                    </div>
                  </div>
                )}
              </section>
            );
          })()}
        </ScrollRegion>

        {/* Stopka akcji */}
        <div className="px-5 py-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 text-slate-900 dark:text-slate-100 flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={!allowEdit}
                title={
                  !allowEdit
                    ? 'Brak uprawnienia: tenders.edit. Poproś administratora.'
                    : undefined
                }
                onClick={() => {
                  if (!allowEdit) return;
                  onEdit(tender);
                }}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-50 disabled:cursor-not-allowed font-semibold text-xs transition-colors"
              >
                <Edit3 className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Edytuj</span>
              </button>

              {allowDelete && (
                <button
                  type="button"
                  onClick={() => {
                    setDeleteError(null);
                    setIsDeleteConfirmOpen(true);
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/50 text-rose-800 dark:text-rose-200 hover:bg-rose-100 dark:hover:bg-rose-900/50 font-semibold text-xs transition-colors"
                >
                  <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Usuń</span>
                </button>
              )}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 font-semibold text-xs transition-colors"
              >
                Zamknij
              </button>

              <button
                type="button"
                disabled={!canCopyToProject}
                title={copyDisabledReason}
                onClick={() => {
                  if (!canCopyToProject) return;
                  onCopyToProject(tender);
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-sky-700 hover:bg-sky-800 disabled:bg-slate-300 dark:disabled:bg-slate-800 text-white disabled:text-slate-600 dark:disabled:text-slate-400 font-semibold text-xs transition-colors disabled:cursor-not-allowed"
              >
                <FolderPlus className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Kopiuj jako projekt</span>
              </button>
            </div>
          </div>

          {!canCopyToProject && copyDisabledReason && (
            <p
              data-testid="tender-copy-disabled-reason"
              className="text-[11px] text-slate-700 dark:text-slate-300 text-right"
            >
              {copyDisabledReason}
            </p>
          )}
        </div>
      </div>

      {/* Okno potwierdzenia usunięcia przetargu */}
      {isDeleteConfirmOpen && (
        <div
          className="fixed inset-0 z-[70] bg-slate-950/75 backdrop-blur-2xs flex items-center justify-center p-4"
          {...deleteBackdropProps}
        >
          <div
            ref={deleteDialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={deleteTitleId}
            className={`w-full max-w-md rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 p-5 shadow-2xl space-y-4 text-xs ${deleteFlashClassName}`}
          >
            <div className="flex items-start gap-3">
              <div className="p-2 rounded-lg bg-rose-100 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 shrink-0">
                <AlertTriangle className="w-5 h-5" aria-hidden="true" />
              </div>
              <div className="space-y-1">
                <h3 id={deleteTitleId} className="text-sm font-bold text-slate-900 dark:text-white">
                  Usunąć przetarg?
                </h3>
                <p className="text-slate-700 dark:text-slate-300 leading-relaxed">
                  Czy na pewno chcesz trwale usunąć postępowanie{' '}
                  <strong className="text-slate-900 dark:text-white">{tender.name}</strong>? Tej operacji nie można cofnąć.
                </p>
              </div>
            </div>

            {deleteError && (
              <div
                role="alert"
                className="rounded-lg border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/50 text-rose-900 dark:text-rose-200 px-3 py-2"
              >
                {deleteError}
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
              <button
                ref={deleteCancelRef}
                type="button"
                disabled={isDeleting}
                onClick={() => setIsDeleteConfirmOpen(false)}
                className="px-3.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 font-semibold transition-colors"
              >
                Anuluj
              </button>
              <button
                type="button"
                disabled={isDeleting}
                onClick={handleConfirmDelete}
                className="px-4 py-2 rounded-lg bg-rose-700 hover:bg-rose-800 disabled:opacity-60 text-white font-semibold transition-colors"
              >
                {isDeleting ? 'Usuwanie...' : 'Tak, usuń przetarg'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
