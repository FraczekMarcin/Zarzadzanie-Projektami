import type {
  Company,
  CostCategory,
  CostItem,
  PaymentTranche,
  Project,
  ProjectMilestone,
  ProjectStatusOption,
  ProjectTypeOption,
  QuotationItem,
} from '../types/index.js';
import {
  addMoney,
  calcGrossFromNet,
  calcMarginPercent,
  MONEY_PRECISION_ERROR,
  parseMoney,
  parseQuantity,
  QUANTITY_PRECISION_ERROR,
  roundMoney,
  subtractMoney,
  toGrosze,
} from './money.js';
import { sumProjectCostItems } from './contractors.js';
import { isProjectStatusClosed } from './projectMeta.js';
import { getTodayIso } from './today.js';
export {
  validateProjectFinanceFields,
  type FinanceValidationResult,
  type FinanceValidationOptions,
} from './financeValidation.js';

export interface ProjectFinanceSummary {
  isVatExempt: boolean;
  vatExemptionBasis?: string;
  hasHistoricalNonZeroRevenueVat: boolean;
  baseProjectValueNet: number;
  baseProjectValueGross: number;
  nominalBaseProjectValueGross: number;
  projectVatRate: number;
  totalQuotationNet: number;
  totalQuotationGross: number;
  nominalTotalQuotationGross: number;
  totalRevenueNet: number;
  totalRevenueGross: number;
  nominalTotalRevenueGross: number;
  skippedTranchesNet: number;
  skippedTranchesGross: number;
  skippedTranchesCount: number;
  effectiveRevenueNet: number;
  effectiveRevenueGross: number;
  directCostsNet: number;
  directCostsGross: number;
  nominalDirectCostsNet: number;
  nominalDirectCostsGross: number;
  quoteCostsNet: number;
  quoteCostsGross: number;
  nominalQuoteCostsNet: number;
  nominalQuoteCostsGross: number;
  totalCostsNet: number;
  totalCostsGross: number;
  nominalTotalCostsNet: number;
  nominalTotalCostsGross: number;
  economicTotalCosts: number;
  profitNet: number;
  profitGross: number;
  marginPercent: number;
  paidRevenueNet: number;
  unpaidRevenueNet: number;
  paidCostsNet: number;
  paidCostsEconomic: number;
  unpaidCostsNet: number;
  tranchesTotalNet: number;
  tranchesTotalGross: number;
  tranchesPaidNet: number;
  tranchesRemainingNet: number;
  tranchesExceedProjectValue: boolean;
  expectedInflowNet: number;
  expectedInflowGross: number;
  expectedOutflowNet: number;
  expectedOutflowGross: number;
  economicExpectedOutflow: number;
  nextPaymentDate: string | null;
  costsByCategory: Record<CostCategory, number>;
  milestonesTotalNet: number;
  milestonesTotalGross: number;
  milestonesAcceptedNet: number;
  milestonesAcceptedGross: number;
  milestonesDiffFromProjectValueNet: number;
  milestonesMatchWarning: boolean;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isPaymentOverdue(
  dueDate?: string | null,
  isPaid?: boolean,
  todayIso: string = getTodayIso(),
  isSkipped?: boolean
): boolean {
  if (isPaid || isSkipped) return false;
  const trimmed = typeof dueDate === 'string' ? dueDate.trim() : '';
  if (!trimmed || !ISO_DATE_RE.test(trimmed)) return false;
  return trimmed < todayIso;
}

export type ProjectFinanceCompanyInput = Pick<Company, 'vatPayer' | 'vatExemptionBasis'>;

export interface ComputeProjectFinanceOptions {
  todayIso?: string;
  projectStatuses?: ProjectStatusOption[] | null;
}

export function computeProjectFinance(
  project: Pick<
    Project,
    | 'projectValue'
    | 'projectValueGross'
    | 'projectVatRate'
    | 'status'
    | 'isBaseContractPaid'
    | 'quotations'
    | 'costs'
    | 'paymentTranches'
    | 'milestones'
  >,
  companyOrOptions?: ProjectFinanceCompanyInput | ComputeProjectFinanceOptions | null,
  maybeOptions?: ComputeProjectFinanceOptions
): ProjectFinanceSummary {
  const hasCompanyShape =
    companyOrOptions !== null &&
    companyOrOptions !== undefined &&
    ('vatPayer' in companyOrOptions || 'vatExemptionBasis' in companyOrOptions);
  const company = hasCompanyShape ? (companyOrOptions as ProjectFinanceCompanyInput) : null;
  const options = hasCompanyShape
    ? maybeOptions
    : ((companyOrOptions as ComputeProjectFinanceOptions | null | undefined) ?? maybeOptions);

  const isVatExempt = company?.vatPayer === false;
  const vatExemptionBasis =
    isVatExempt && typeof company?.vatExemptionBasis === 'string' && company.vatExemptionBasis.trim()
      ? company.vatExemptionBasis.trim()
      : undefined;

  const todayIso = options?.todayIso || getTodayIso();
  const rawProjectVatRate = project.projectVatRate !== undefined ? Number(project.projectVatRate) : 23;
  const baseProjectValueNet = roundMoney(Number(project.projectValue || 0));
  const nominalBaseProjectValueGross =
    project.projectValueGross !== undefined && baseProjectValueNet > 0
      ? roundMoney(Number(project.projectValueGross))
      : calcGrossFromNet(baseProjectValueNet, rawProjectVatRate);

  const projectVatRate = isVatExempt ? 0 : rawProjectVatRate;
  const baseProjectValueGross = isVatExempt ? baseProjectValueNet : nominalBaseProjectValueGross;

  const quotations: QuotationItem[] = Array.isArray(project.quotations) ? project.quotations : [];
  const costs: CostItem[] = Array.isArray(project.costs) ? project.costs : [];
  const tranches: PaymentTranche[] = Array.isArray(project.paymentTranches)
    ? project.paymentTranches
    : [];
  const milestones: ProjectMilestone[] = Array.isArray(project.milestones)
    ? project.milestones
    : [];

  const selectedQuotations = quotations.filter((q) => q.isSelected !== false);
  const revenueQuotes = selectedQuotations.filter((q) => q.type !== 'koszt');
  // Wyceny kosztowe przeniesione do kosztów (linkedCostId) są wyłączone z wycen kosztowych,
  // aby nie dopuścić do podwójnego liczenia tej samej kwoty w kosztach i bilansie.
  const costQuotesUnlinked = selectedQuotations.filter(
    (q) => q.type === 'koszt' && !q.linkedCostId
  );

  const baseHasHistoricalVat =
    isVatExempt &&
    baseProjectValueNet > 0 &&
    ((project.projectVatRate !== undefined && Number(project.projectVatRate) !== 0) ||
      (project.projectValueGross !== undefined &&
        toGrosze(project.projectValueGross) !== toGrosze(baseProjectValueNet)));

  const quoteHasHistoricalVat =
    isVatExempt &&
    revenueQuotes.some(
      (q) =>
        ((q.vatRate || 0) > 0 && q.taxType !== 'zwolniony') ||
        toGrosze(q.totalGross || 0) !== toGrosze(q.totalNet || 0)
    );

  const trancheHasHistoricalVat =
    isVatExempt &&
    tranches.some(
      (t) =>
        t.amountGross !== undefined &&
        toGrosze(t.amountGross) !== toGrosze(t.amountNet || 0)
    );

  const milestoneHasHistoricalVat =
    isVatExempt &&
    milestones.some(
      (m) =>
        m.amountGross !== undefined &&
        toGrosze(m.amountGross) !== toGrosze(m.amountNet || 0)
    );

  const hasHistoricalNonZeroRevenueVat =
    isVatExempt &&
    (baseHasHistoricalVat || quoteHasHistoricalVat || trancheHasHistoricalVat || milestoneHasHistoricalVat);

  const totalQuotationNet = addMoney(...revenueQuotes.map((q) => q.totalNet || 0));
  const nominalTotalQuotationGross = addMoney(...revenueQuotes.map((q) => q.totalGross || 0));
  const totalQuotationGross = isVatExempt ? totalQuotationNet : nominalTotalQuotationGross;

  const totalRevenueNet = addMoney(baseProjectValueNet, totalQuotationNet);
  const nominalTotalRevenueGross = addMoney(nominalBaseProjectValueGross, nominalTotalQuotationGross);
  const totalRevenueGross = isVatExempt ? totalRevenueNet : nominalTotalRevenueGross;

  const skippedTranches = tranches.filter((t) => Boolean(t?.isSkipped));
  const activeTranches = tranches.filter((t) => !t?.isSkipped);
  const skippedTranchesCount = skippedTranches.length;
  const skippedTranchesNet = addMoney(...skippedTranches.map((t) => t.amountNet || 0));
  const skippedTranchesGross = isVatExempt
    ? skippedTranchesNet
    : addMoney(
        ...skippedTranches.map((t) =>
          t.amountGross !== undefined
            ? t.amountGross
            : calcGrossFromNet(t.amountNet || 0, rawProjectVatRate)
        )
      );

  const effectiveRevenueNet = subtractMoney(totalRevenueNet, skippedTranchesNet);
  const effectiveRevenueGross = isVatExempt
    ? effectiveRevenueNet
    : subtractMoney(totalRevenueGross, skippedTranchesGross);

  const directCostSums = sumProjectCostItems(costs);
  const nominalDirectCostsNet = directCostSums.totalNet;
  const nominalDirectCostsGross = directCostSums.totalGross;

  const nominalQuoteCostsNet = addMoney(...costQuotesUnlinked.map((q) => q.totalNet || 0));
  const nominalQuoteCostsGross = addMoney(...costQuotesUnlinked.map((q) => q.totalGross || 0));

  const nominalTotalCostsNet = addMoney(nominalDirectCostsNet, nominalQuoteCostsNet);
  const nominalTotalCostsGross = addMoney(nominalDirectCostsGross, nominalQuoteCostsGross);

  const directCostsNet = nominalDirectCostsNet;
  const directCostsGross = nominalDirectCostsGross;
  const quoteCostsNet = nominalQuoteCostsNet;
  const quoteCostsGross = nominalQuoteCostsGross;
  const totalCostsNet = nominalTotalCostsNet;
  const totalCostsGross = nominalTotalCostsGross;

  const economicTotalCosts = isVatExempt ? totalCostsGross : totalCostsNet;

  const profitNet = subtractMoney(effectiveRevenueNet, economicTotalCosts);
  const profitGross = subtractMoney(effectiveRevenueGross, totalCostsGross);
  const marginPercent = calcMarginPercent(effectiveRevenueNet, profitNet);

  // Transze płatności od zamawiającego (z wyłączeniem pominiętych)
  const tranchesTotalNet = addMoney(...activeTranches.map((t) => t.amountNet || 0));
  const tranchesTotalGross = isVatExempt
    ? tranchesTotalNet
    : addMoney(
        ...activeTranches.map((t) =>
          t.amountGross !== undefined
            ? t.amountGross
            : calcGrossFromNet(t.amountNet || 0, rawProjectVatRate)
        )
      );
  const tranchesPaidNet = addMoney(
    ...activeTranches
      .filter((t) => t.isPaid)
      .map((t) => (t.paidAmount !== undefined ? t.paidAmount : t.amountNet || 0))
  );
  const tranchesRemainingNet = Math.max(0, subtractMoney(tranchesTotalNet, tranchesPaidNet));
  const tranchesExceedProjectValue =
    totalRevenueNet > 0 && toGrosze(tranchesTotalNet) > toGrosze(totalRevenueNet);

  // Rozliczone vs nierozliczone przychody i koszty
  const isBasePaid =
    project.isBaseContractPaid !== undefined
      ? Boolean(project.isBaseContractPaid)
      : isProjectStatusClosed(project.status, options?.projectStatuses);

  const paidRevenueQuotesNet = addMoney(
    ...revenueQuotes
      .filter((q) => q.isPaid)
      .map((q) => (q.paidAmount !== undefined ? q.paidAmount : q.totalNet || 0))
  );
  const baseContractEffectiveNet =
    tranches.length > 0
      ? Math.max(0, subtractMoney(baseProjectValueNet, skippedTranchesNet))
      : baseProjectValueNet;
  const baseOrTranchesPaidNet =
    tranches.length > 0
      ? Math.max(isBasePaid ? baseContractEffectiveNet : 0, tranchesPaidNet)
      : isBasePaid
        ? baseProjectValueNet
        : 0;
  const paidRevenueNet = addMoney(baseOrTranchesPaidNet, paidRevenueQuotesNet);
  const unpaidRevenueNet = Math.max(0, subtractMoney(effectiveRevenueNet, paidRevenueNet));

  const paidDirectCostsNet = addMoney(
    ...costs.filter((c) => c.isPaid || c.status === 'paid').map((c) => c.amountNet || 0)
  );
  const paidQuoteCostsNet = addMoney(
    ...costQuotesUnlinked.filter((q) => q.isPaid).map((q) => q.totalNet || 0)
  );
  const paidCostsNet = addMoney(paidDirectCostsNet, paidQuoteCostsNet);
  const paidDirectCostsGross = addMoney(
    ...costs.filter((c) => c.isPaid || c.status === 'paid').map((c) => c.amountGross || c.amountNet || 0)
  );
  const paidQuoteCostsGross = addMoney(
    ...costQuotesUnlinked.filter((q) => q.isPaid).map((q) => q.totalGross || q.totalNet || 0)
  );
  const paidCostsEconomic = isVatExempt
    ? addMoney(paidDirectCostsGross, paidQuoteCostsGross)
    : paidCostsNet;
  const unpaidCostsNet = Math.max(0, subtractMoney(totalCostsNet, paidCostsNet));

  // Oczekiwane wpływy: niezapłacone transze (z uwzględnieniem terminu powiązanego odbioru) i wyceny przychodowe z terminem płatności
  const milestoneById = new Map<string, ProjectMilestone>();
  for (const m of milestones) {
    if (m && m.id) milestoneById.set(m.id, m);
  }
  const resolveTrancheDueDate = (t: PaymentTranche): string => {
    const direct = typeof t.dueDate === 'string' ? t.dueDate.trim() : '';
    if (direct) return direct;
    if (t.milestoneId) {
      const ms = milestoneById.get(t.milestoneId);
      const msDate = typeof ms?.plannedAcceptanceDate === 'string' ? ms.plannedAcceptanceDate.trim() : '';
      if (msDate) return msDate;
    }
    return '';
  };

  const datedUnpaidTranches = activeTranches.filter(
    (t) => !t.isPaid && Boolean(resolveTrancheDueDate(t))
  );
  const datedUnpaidRevenueQuotes = revenueQuotes.filter(
    (q) => !q.isPaid && Boolean(q.dueDate && q.dueDate.trim())
  );
  const expectedInflowNet = addMoney(
    ...datedUnpaidTranches.map((t) => Math.max(0, subtractMoney(t.amountNet || 0, t.paidAmount || 0))),
    ...datedUnpaidRevenueQuotes.map((q) => Math.max(0, subtractMoney(q.totalNet || 0, q.paidAmount || 0)))
  );
  const expectedInflowGross = isVatExempt
    ? expectedInflowNet
    : addMoney(
        ...datedUnpaidTranches.map((t) => {
          const gross =
            t.amountGross !== undefined
              ? t.amountGross
              : calcGrossFromNet(t.amountNet || 0, rawProjectVatRate);
          const paidGross = t.paidAmount ? calcGrossFromNet(t.paidAmount, rawProjectVatRate) : 0;
          return Math.max(0, subtractMoney(gross, paidGross));
        }),
        ...datedUnpaidRevenueQuotes.map((q) => {
          const gross =
            q.totalGross !== undefined
              ? q.totalGross
              : calcGrossFromNet(q.totalNet || 0, q.vatRate ?? rawProjectVatRate);
          const paidGross = q.paidAmount ? calcGrossFromNet(q.paidAmount, q.vatRate ?? rawProjectVatRate) : 0;
          return Math.max(0, subtractMoney(gross, paidGross));
        })
      );

  // Oczekiwane wydatki: niezapłacone i planowane koszty z terminem płatności
  const datedUnpaidCosts = costs.filter(
    (c) => !(c.isPaid || c.status === 'paid') && Boolean(c.dueDate && c.dueDate.trim())
  );
  const datedUnpaidCostQuotes = costQuotesUnlinked.filter(
    (q) => !q.isPaid && Boolean(q.dueDate && q.dueDate.trim())
  );
  const expectedOutflowNet = addMoney(
    ...datedUnpaidCosts.map((c) => c.amountNet || 0),
    ...datedUnpaidCostQuotes.map((q) => q.totalNet || 0)
  );
  const expectedOutflowGross = addMoney(
    ...datedUnpaidCosts.map((c) =>
      c.amountGross !== undefined
        ? c.amountGross
        : calcGrossFromNet(c.amountNet || 0, c.vatRate ?? rawProjectVatRate)
    ),
    ...datedUnpaidCostQuotes.map((q) =>
      q.totalGross !== undefined
        ? q.totalGross
        : calcGrossFromNet(q.totalNet || 0, q.vatRate ?? rawProjectVatRate)
    )
  );
  const economicExpectedOutflow = isVatExempt ? expectedOutflowGross : expectedOutflowNet;

  // Najbliższy termin płatności (preferuje daty >= todayIso, w przeciwnym razie najwcześniejszy zaległy)
  const candidateDates: string[] = [];
  for (const t of datedUnpaidTranches) {
    const due = resolveTrancheDueDate(t);
    if (due && ISO_DATE_RE.test(due)) candidateDates.push(due);
  }
  for (const q of datedUnpaidRevenueQuotes) {
    if (q.dueDate && ISO_DATE_RE.test(q.dueDate.trim())) candidateDates.push(q.dueDate.trim());
  }
  for (const c of datedUnpaidCosts) {
    if (c.dueDate && ISO_DATE_RE.test(c.dueDate.trim())) candidateDates.push(c.dueDate.trim());
  }
  for (const q of datedUnpaidCostQuotes) {
    if (q.dueDate && ISO_DATE_RE.test(q.dueDate.trim())) candidateDates.push(q.dueDate.trim());
  }

  let nextPaymentDate: string | null = null;
  if (candidateDates.length > 0) {
    const upcoming = candidateDates.filter((d) => d >= todayIso).sort();
    if (upcoming.length > 0) {
      nextPaymentDate = upcoming[0];
    } else {
      nextPaymentDate = [...candidateDates].sort()[0];
    }
  }

  // Struktura kosztów wg kategorii (w firmie zwolnionej wg kwoty brutto / nieodliczalny VAT)
  const costsByCategory = costs.reduce((acc, c) => {
    const amount = isVatExempt ? c.amountGross || c.amountNet || 0 : c.amountNet || 0;
    acc[c.category] = addMoney(acc[c.category] || 0, amount);
    return acc;
  }, {} as Record<CostCategory, number>);

  const milestonesTotalNet = addMoney(...milestones.map((m) => m.amountNet || 0));
  const milestonesTotalGross = isVatExempt
    ? milestonesTotalNet
    : addMoney(
        ...milestones.map((m) =>
          m.amountGross !== undefined ? m.amountGross : calcGrossFromNet(m.amountNet || 0, rawProjectVatRate)
        )
      );
  const acceptedMilestones = milestones.filter((m) => m.isAccepted);
  const milestonesAcceptedNet = addMoney(...acceptedMilestones.map((m) => m.amountNet || 0));
  const milestonesAcceptedGross = isVatExempt
    ? milestonesAcceptedNet
    : addMoney(
        ...acceptedMilestones.map((m) =>
          m.amountGross !== undefined ? m.amountGross : calcGrossFromNet(m.amountNet || 0, rawProjectVatRate)
        )
      );
  const milestonesDiffFromProjectValueNet = subtractMoney(milestonesTotalNet, baseProjectValueNet);
  const milestonesMatchWarning =
    milestones.length > 0 && Math.abs(toGrosze(milestonesDiffFromProjectValueNet)) > 5;

  return {
    isVatExempt,
    ...(vatExemptionBasis ? { vatExemptionBasis } : {}),
    hasHistoricalNonZeroRevenueVat,
    baseProjectValueNet,
    baseProjectValueGross,
    nominalBaseProjectValueGross,
    projectVatRate,
    totalQuotationNet,
    totalQuotationGross,
    nominalTotalQuotationGross,
    totalRevenueNet,
    totalRevenueGross,
    nominalTotalRevenueGross,
    skippedTranchesNet,
    skippedTranchesGross,
    skippedTranchesCount,
    effectiveRevenueNet,
    effectiveRevenueGross,
    directCostsNet,
    directCostsGross,
    nominalDirectCostsNet,
    nominalDirectCostsGross,
    quoteCostsNet,
    quoteCostsGross,
    nominalQuoteCostsNet,
    nominalQuoteCostsGross,
    totalCostsNet,
    totalCostsGross,
    nominalTotalCostsNet,
    nominalTotalCostsGross,
    economicTotalCosts,
    profitNet,
    profitGross,
    marginPercent,
    paidRevenueNet,
    unpaidRevenueNet,
    paidCostsNet,
    paidCostsEconomic,
    unpaidCostsNet,
    tranchesTotalNet,
    tranchesTotalGross,
    tranchesPaidNet,
    tranchesRemainingNet,
    tranchesExceedProjectValue,
    expectedInflowNet,
    expectedInflowGross,
    expectedOutflowNet,
    expectedOutflowGross,
    economicExpectedOutflow,
    nextPaymentDate,
    costsByCategory,
    milestonesTotalNet,
    milestonesTotalGross,
    milestonesAcceptedNet,
    milestonesAcceptedGross,
    milestonesDiffFromProjectValueNet,
    milestonesMatchWarning,
  };
}

export interface MilestonePaymentSummary {
  milestone: ProjectMilestone;
  linkedTranches: PaymentTranche[];
  valueNet: number;
  valueGross: number;
  paidNet: number;
  paidGross: number;
  remainingNet: number;
  remainingGross: number;
  paymentState: 'paid' | 'partial' | 'unpaid';
}

export function computeMilestonePaymentSummaries(
  project: Pick<Project, 'milestones' | 'paymentTranches' | 'projectVatRate'>,
  company?: ProjectFinanceCompanyInput | null
): MilestonePaymentSummary[] {
  const isVatExempt = company?.vatPayer === false;
  const rawVatRate = project.projectVatRate !== undefined ? Number(project.projectVatRate) : 23;
  const milestones: ProjectMilestone[] = Array.isArray(project.milestones) ? project.milestones : [];
  const tranches: PaymentTranche[] = Array.isArray(project.paymentTranches)
    ? project.paymentTranches
    : [];

  return milestones.map((m) => {
    const valueNet = roundMoney(Number(m.amountNet || 0));
    const valueGross = isVatExempt
      ? valueNet
      : m.amountGross !== undefined
        ? roundMoney(Number(m.amountGross))
        : calcGrossFromNet(valueNet, rawVatRate);
    const linkedTranches = tranches.filter((t) => t && t.milestoneId === m.id && !t.isSkipped);
    const paidNet = addMoney(
      ...linkedTranches
        .filter((t) => t.isPaid)
        .map((t) => (t.paidAmount !== undefined ? t.paidAmount : t.amountNet || 0))
    );
    const paidGross = isVatExempt
      ? paidNet
      : addMoney(
          ...linkedTranches
            .filter((t) => t.isPaid)
            .map((t) => {
              if (t.paidAmount !== undefined && t.paidAmount !== t.amountNet) {
                return calcGrossFromNet(t.paidAmount, rawVatRate);
              }
              return t.amountGross !== undefined
                ? t.amountGross
                : calcGrossFromNet(t.amountNet || 0, rawVatRate);
            })
        );
    const remainingNet = Math.max(0, subtractMoney(valueNet, paidNet));
    const remainingGross = Math.max(0, subtractMoney(valueGross, paidGross));
    const paymentState: 'paid' | 'partial' | 'unpaid' =
      toGrosze(valueNet) > 0 && toGrosze(remainingNet) <= 0
        ? 'paid'
        : toGrosze(paidNet) > 0
          ? 'partial'
          : 'unpaid';

    return {
      milestone: m,
      linkedTranches,
      valueNet,
      valueGross,
      paidNet,
      paidGross,
      remainingNet,
      remainingGross,
      paymentState,
    };
  });
}

export interface ProjectTypeBreakdownSubtypeRow {
  key: string;
  typeId?: string;
  subtypeId?: string;
  typeLabel: string;
  subtypeLabel?: string;
  elementNames: string[];
  elementsCount: number;
  valueNet: number;
  valueGross: number;
  acceptedNet: number;
  acceptedGross: number;
  paidNet: number;
  paidGross: number;
  remainingNet: number;
  remainingGross: number;
  costsNet: number;
  costsGross: number;
  costsEconomic: number;
  balanceNet: number;
  balanceGross: number;
}

export interface ProjectTypeBreakdownRow {
  typeKey: string;
  typeId?: string;
  typeLabel: string;
  elementNames: string[];
  elementsCount: number;
  valueNet: number;
  valueGross: number;
  acceptedNet: number;
  acceptedGross: number;
  paidNet: number;
  paidGross: number;
  remainingNet: number;
  remainingGross: number;
  costsNet: number;
  costsGross: number;
  costsEconomic: number;
  balanceNet: number;
  balanceGross: number;
  subtypes: ProjectTypeBreakdownSubtypeRow[];
}

export function computeProjectTypeBreakdown(
  project: Pick<
    Project,
    | 'typeId'
    | 'subtypeId'
    | 'projectValue'
    | 'projectValueGross'
    | 'projectVatRate'
    | 'isBaseContractPaid'
    | 'status'
    | 'milestones'
    | 'paymentTranches'
    | 'costs'
  >,
  company?: ProjectFinanceCompanyInput | null,
  projectTypes?: readonly ProjectTypeOption[] | null
): {
  milestoneSummaries: MilestonePaymentSummary[];
  byType: ProjectTypeBreakdownRow[];
} {
  const isVatExempt = company?.vatPayer === false;
  const rawVatRate = project.projectVatRate !== undefined ? Number(project.projectVatRate) : 23;
  const typeMap = new Map<string, ProjectTypeOption>();
  for (const t of projectTypes || []) {
    if (t && t.id) typeMap.set(t.id, t);
  }

  const resolveLabels = (typeId?: string, subtypeId?: string) => {
    const typeOpt = typeId ? typeMap.get(typeId) : undefined;
    const typeLabel = typeOpt ? typeOpt.label : typeId ? typeId : 'Bez rodzaju';
    const subOpt =
      subtypeId && typeOpt && Array.isArray(typeOpt.subtypes)
        ? typeOpt.subtypes.find((s) => s.id === subtypeId)
        : undefined;
    const subtypeLabel = subOpt ? subOpt.label : subtypeId ? subtypeId : undefined;
    return { typeLabel, subtypeLabel };
  };

  const milestoneSummaries = computeMilestonePaymentSummaries(project, company);
  const typeGroups = new Map<string, ProjectTypeBreakdownRow>();
  const subtypeGroups = new Map<string, ProjectTypeBreakdownSubtypeRow>();

  const ensureTypeRow = (typeId?: string): ProjectTypeBreakdownRow => {
    const typeKey = typeId && typeId.trim() ? typeId.trim() : '__unassigned';
    let row = typeGroups.get(typeKey);
    if (!row) {
      const { typeLabel } = resolveLabels(typeId);
      row = {
        typeKey,
        ...(typeId && typeId.trim() ? { typeId: typeId.trim() } : {}),
        typeLabel,
        elementNames: [],
        elementsCount: 0,
        valueNet: 0,
        valueGross: 0,
        acceptedNet: 0,
        acceptedGross: 0,
        paidNet: 0,
        paidGross: 0,
        remainingNet: 0,
        remainingGross: 0,
        costsNet: 0,
        costsGross: 0,
        costsEconomic: 0,
        balanceNet: 0,
        balanceGross: 0,
        subtypes: [],
      };
      typeGroups.set(typeKey, row);
    }
    return row;
  };

  const ensureSubtypeRow = (typeId?: string, subtypeId?: string): ProjectTypeBreakdownSubtypeRow => {
    const typeRow = ensureTypeRow(typeId);
    const cleanTypeId = typeRow.typeId;
    const cleanSubId = subtypeId && subtypeId.trim() ? subtypeId.trim() : undefined;
    const subKey = `${typeRow.typeKey}::${cleanSubId || '__none'}`;
    let subRow = subtypeGroups.get(subKey);
    if (!subRow) {
      const { typeLabel, subtypeLabel } = resolveLabels(cleanTypeId, cleanSubId);
      subRow = {
        key: subKey,
        ...(cleanTypeId ? { typeId: cleanTypeId } : {}),
        ...(cleanSubId ? { subtypeId: cleanSubId } : {}),
        typeLabel,
        ...(subtypeLabel ? { subtypeLabel } : {}),
        elementNames: [],
        elementsCount: 0,
        valueNet: 0,
        valueGross: 0,
        acceptedNet: 0,
        acceptedGross: 0,
        paidNet: 0,
        paidGross: 0,
        remainingNet: 0,
        remainingGross: 0,
        costsNet: 0,
        costsGross: 0,
        costsEconomic: 0,
        balanceNet: 0,
        balanceGross: 0,
      };
      subtypeGroups.set(subKey, subRow);
      typeRow.subtypes.push(subRow);
    }
    return subRow;
  };

  if (milestoneSummaries.length > 0) {
    for (const ms of milestoneSummaries) {
      const m = ms.milestone;
      const typeRow = ensureTypeRow(m.typeId);
      const subRow = ensureSubtypeRow(m.typeId, m.subtypeId);

      typeRow.elementNames.push(m.name);
      typeRow.elementsCount += 1;
      typeRow.valueNet = addMoney(typeRow.valueNet, ms.valueNet);
      typeRow.valueGross = addMoney(typeRow.valueGross, ms.valueGross);
      if (m.isAccepted) {
        typeRow.acceptedNet = addMoney(typeRow.acceptedNet, ms.valueNet);
        typeRow.acceptedGross = addMoney(typeRow.acceptedGross, ms.valueGross);
      }
      typeRow.paidNet = addMoney(typeRow.paidNet, ms.paidNet);
      typeRow.paidGross = addMoney(typeRow.paidGross, ms.paidGross);
      typeRow.remainingNet = Math.max(0, subtractMoney(typeRow.valueNet, typeRow.paidNet));
      typeRow.remainingGross = Math.max(0, subtractMoney(typeRow.valueGross, typeRow.paidGross));

      subRow.elementNames.push(m.name);
      subRow.elementsCount += 1;
      subRow.valueNet = addMoney(subRow.valueNet, ms.valueNet);
      subRow.valueGross = addMoney(subRow.valueGross, ms.valueGross);
      if (m.isAccepted) {
        subRow.acceptedNet = addMoney(subRow.acceptedNet, ms.valueNet);
        subRow.acceptedGross = addMoney(subRow.acceptedGross, ms.valueGross);
      }
      subRow.paidNet = addMoney(subRow.paidNet, ms.paidNet);
      subRow.paidGross = addMoney(subRow.paidGross, ms.paidGross);
      subRow.remainingNet = Math.max(0, subtractMoney(subRow.valueNet, subRow.paidNet));
      subRow.remainingGross = Math.max(0, subtractMoney(subRow.valueGross, subRow.paidGross));
    }
  } else if (typeof project.projectValue === 'number' && project.projectValue > 0) {
    const valNet = roundMoney(project.projectValue);
    const valGross = isVatExempt
      ? valNet
      : project.projectValueGross !== undefined
        ? roundMoney(project.projectValueGross)
        : calcGrossFromNet(valNet, rawVatRate);
    const tranches: PaymentTranche[] = Array.isArray(project.paymentTranches)
      ? project.paymentTranches
      : [];
    const paidFromTranchesNet = addMoney(
      ...tranches
        .filter((t) => !t.isSkipped && t.isPaid)
        .map((t) => (t.paidAmount !== undefined ? t.paidAmount : t.amountNet || 0))
    );
    const paidFromTranchesGross = isVatExempt
      ? paidFromTranchesNet
      : addMoney(
          ...tranches
            .filter((t) => !t.isSkipped && t.isPaid)
            .map((t) => t.amountGross ?? calcGrossFromNet(t.amountNet || 0, rawVatRate))
        );
    const paidNet = project.isBaseContractPaid
      ? Math.max(valNet, paidFromTranchesNet)
      : paidFromTranchesNet;
    const paidGross = project.isBaseContractPaid
      ? Math.max(valGross, paidFromTranchesGross)
      : paidFromTranchesGross;

    const typeRow = ensureTypeRow(project.typeId);
    const subRow = ensureSubtypeRow(project.typeId, project.subtypeId);
    for (const target of [typeRow, subRow]) {
      target.elementNames.push('Umowa bazowa');
      target.elementsCount += 1;
      target.valueNet = addMoney(target.valueNet, valNet);
      target.valueGross = addMoney(target.valueGross, valGross);
      target.paidNet = addMoney(target.paidNet, paidNet);
      target.paidGross = addMoney(target.paidGross, paidGross);
      target.remainingNet = Math.max(0, subtractMoney(target.valueNet, target.paidNet));
      target.remainingGross = Math.max(0, subtractMoney(target.valueGross, target.paidGross));
    }
  }

  for (const c of project.costs || []) {
    if (!c) continue;
    const cNet = roundMoney(Number(c.amountNet || 0));
    const cGross = roundMoney(Number(c.amountGross ?? cNet));
    const cEcon = isVatExempt ? cGross : cNet;

    const typeRow = ensureTypeRow(c.typeId);
    const subRow = ensureSubtypeRow(c.typeId, c.subtypeId);

    typeRow.costsNet = addMoney(typeRow.costsNet, cNet);
    typeRow.costsGross = addMoney(typeRow.costsGross, cGross);
    typeRow.costsEconomic = addMoney(typeRow.costsEconomic, cEcon);

    subRow.costsNet = addMoney(subRow.costsNet, cNet);
    subRow.costsGross = addMoney(subRow.costsGross, cGross);
    subRow.costsEconomic = addMoney(subRow.costsEconomic, cEcon);
  }

  const byType = Array.from(typeGroups.values()).map((row) => {
    const finalizedSubtypes = row.subtypes.map((sub) => ({
      ...sub,
      balanceNet: subtractMoney(sub.valueNet, sub.costsEconomic),
      balanceGross: subtractMoney(sub.valueGross, sub.costsGross),
    }));
    return {
      ...row,
      balanceNet: subtractMoney(row.valueNet, row.costsEconomic),
      balanceGross: subtractMoney(row.valueGross, row.costsGross),
      subtypes: finalizedSubtypes,
    };
  });

  byType.sort((a, b) => {
    if (a.typeKey === '__unassigned' && b.typeKey !== '__unassigned') return 1;
    if (b.typeKey === '__unassigned' && a.typeKey !== '__unassigned') return -1;
    return a.typeLabel.localeCompare(b.typeLabel, 'pl');
  });

  return { milestoneSummaries, byType };
}

export const FINANCE_MODAL_PATCH_FIELDS = [
  'clientId',
  'clientName',
  'clientContactPerson',
  'clientPhone',
  'clientEmail',
  'clientNip',
  'clientAddress',
  'diskPath',
  'startDate',
  'dueDate',
  'originalDueDate',
  'projectValue',
  'projectValueGross',
  'projectVatRate',
  'originalValueNet',
  'isBaseContractPaid',
  'budget',
  'quotations',
  'costs',
  'paymentTranches',
  'milestones',
  'valueFromMilestones',
] as const;

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) {
    return a === b;
  }
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => deepEqualJson(item, b[idx]));
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const objA = a as Record<string, unknown>;
    const objB = b as Record<string, unknown>;
    const keys = new Set([...Object.keys(objA), ...Object.keys(objB)]);
    for (const key of keys) {
      if (!deepEqualJson(objA[key], objB[key])) return false;
    }
    return true;
  }
  return false;
}

function sanitizePaymentTranchesForPatch(val: unknown): unknown {
  if (!Array.isArray(val)) return val;
  return val.map((t) => {
    if (!t || typeof t !== 'object' || Array.isArray(t)) return t;
    const { skippedAt: _skippedAt, skippedBy: _skippedBy, ...rest } = t as Record<string, unknown>;
    return rest;
  });
}

/**
 * Zwraca obiekt zawierający wyłącznie zmienione pola spośród sekcji finansowych/klienta/dat.
 */
export function buildFinancePatch(
  original: Project,
  draft: Partial<Project>
): Partial<Project> {
  const patch: Record<string, any> = {};

  for (const field of FINANCE_MODAL_PATCH_FIELDS) {
    if (!(field in draft)) continue;
    const rawOrigVal = (original as any)[field];
    const rawNextVal = (draft as any)[field];
    const origVal =
      field === 'paymentTranches' ? sanitizePaymentTranchesForPatch(rawOrigVal) : rawOrigVal;
    const nextVal =
      field === 'paymentTranches' ? sanitizePaymentTranchesForPatch(rawNextVal) : rawNextVal;

    // Normalizuj undefined vs pusty ciąg/tablica przy porównaniu niezmienionych pól
    if (
      (field === 'quotations' ||
        field === 'costs' ||
        field === 'paymentTranches' ||
        field === 'milestones') &&
      origVal === undefined &&
      Array.isArray(nextVal) &&
      nextVal.length === 0
    ) {
      continue;
    }
    if (field === 'valueFromMilestones' && origVal === undefined && nextVal === false) {
      continue;
    }

    if (!deepEqualJson(origVal, nextVal)) {
      patch[field] = nextVal;
    }
  }

  return patch as Partial<Project>;
}
