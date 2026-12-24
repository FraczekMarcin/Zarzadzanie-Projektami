import type {
  ContractorOrderStatus,
  CostItem,
  PaymentTranche,
  Project,
  QuotationItem,
  Task,
} from '../types/index.js';
import { buildPaymentTaskTitle, formatPln } from '../utils/economy.js';
import { roundMoney, toGrosze } from '../utils/money.js';
import { isTaskCancelled, isTaskCompleted } from '../utils/taskMeta.js';
import { getTodayIso } from '../utils/today.js';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const RESTORABLE_ORDER_STATUSES = new Set<ContractorOrderStatus>([
  'planned',
  'ordered',
  'in_progress',
  'delivered',
]);

export type PaymentSyncSource =
  | 'cost'
  | 'quotation'
  | 'project_patch'
  | 'contractor_order'
  | 'task'
  | 'project_create';

export interface SynchronizeProjectPaymentsOptions {
  source: PaymentSyncSource;
  prevProject?: Partial<Project> | null;
  taskId?: string;
  todayIso?: string;
  nowIso?: string;
  affectedTaskIds?: Set<string>;
  alreadyBumpedIds?: Set<string>;
  /** Jawna lista ID kosztów, dla których w tym żądaniu zmieniono ręcznie orderStatus. */
  explicitOrderStatusCostIds?: Set<string>;
}

export interface SynchronizeProjectPaymentsResult {
  projectChanged: boolean;
  changedTaskIds: Set<string>;
}

export interface TaskPaymentLinkTarget {
  project: Project;
  kind: 'cost' | 'quotation' | 'tranche';
  itemId: string;
}

export interface PaymentDiscrepancy {
  projectId: string;
  projectKey?: string;
  kind:
    | 'one_way_link'
    | 'cost_quote_mismatch'
    | 'cost_status_flag_mismatch'
    | 'partial_marked_paid'
    | 'contractor_paid_not_accepted'
    | 'missing_scheduled_task'
    | 'task_status_mismatch'
    | 'task_due_date_mismatch';
  itemRef: string;
  message: string;
}

function isValidIsoDate(val: unknown): val is string {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!ISO_DATE_RE.test(trimmed)) return false;
  const [y, m, d] = trimmed.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function normalizeOptionalDate(val: unknown): string | undefined {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeOptionalId(val: unknown): string | undefined {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeOptionalAmount(val: unknown): number | undefined {
  if (typeof val !== 'number' || !Number.isFinite(val)) return undefined;
  return roundMoney(val);
}

function hasPositivePartialPayment(amountNet: number, paidAmount: number | undefined): boolean {
  if (paidAmount === undefined || !Number.isFinite(paidAmount)) return false;
  const paidG = toGrosze(paidAmount);
  const targetG = toGrosze(Math.max(0, amountNet || 0));
  return paidG > 0 && targetG > 0 && paidG < targetG;
}

export function isCostFullyPaid(cost: Partial<CostItem> | undefined | null): boolean {
  if (!cost) return false;
  const targetG = toGrosze(Math.max(0, Number(cost.amountNet || 0)));
  const paidAmount = normalizeOptionalAmount(cost.paidAmount);
  if (paidAmount !== undefined) {
    const paidG = toGrosze(paidAmount);
    if (targetG > 0 && paidG < targetG) return false;
    if (targetG > 0 && paidG >= targetG) return true;
  }
  return Boolean(cost.isPaid === true || cost.status === 'paid');
}

export function isQuotationFullyPaid(quote: Partial<QuotationItem> | undefined | null): boolean {
  if (!quote) return false;
  const targetG = toGrosze(Math.max(0, Number(quote.totalNet || 0)));
  const paidAmount = normalizeOptionalAmount(quote.paidAmount);
  if (paidAmount !== undefined) {
    const paidG = toGrosze(paidAmount);
    if (targetG > 0 && paidG < targetG) return false;
    if (targetG > 0 && paidG >= targetG) return true;
  }
  return Boolean(quote.isPaid === true);
}

function isTrancheFullyPaid(tranche: Partial<PaymentTranche> | undefined | null): boolean {
  if (!tranche) return false;
  const targetG = toGrosze(Math.max(0, Number(tranche.amountNet || 0)));
  const paidAmount = normalizeOptionalAmount(tranche.paidAmount);
  if (paidAmount !== undefined) {
    const paidG = toGrosze(paidAmount);
    if (targetG > 0 && paidG < targetG) return false;
    if (targetG > 0 && paidG >= targetG) return true;
  }
  return Boolean(tranche.isPaid === true);
}

function costRawPaidFlag(cost: Partial<CostItem> | undefined | null): boolean {
  if (!cost) return false;
  return Boolean(cost.isPaid !== undefined ? cost.isPaid : cost.status === 'paid');
}

function quoteRawPaidFlag(quote: Partial<QuotationItem> | undefined | null): boolean {
  if (!quote) return false;
  return Boolean(quote.isPaid === true);
}

function costPaymentSig(c: Partial<CostItem> | undefined): string {
  if (!c) return '';
  return JSON.stringify({
    isPaid: costRawPaidFlag(c),
    status: c.status || 'planned',
    paidAt: normalizeOptionalDate(c.paidAt) || null,
    paidAmount: normalizeOptionalAmount(c.paidAmount) ?? null,
    amountNet: roundMoney(Number(c.amountNet || 0)),
    amountGross: roundMoney(Number(c.amountGross || 0)),
    vatRate: c.vatRate ?? null,
    dueDate: normalizeOptionalDate(c.dueDate) || null,
    scheduledTaskId: normalizeOptionalId(c.scheduledTaskId) || null,
  });
}

function quotePaymentSig(q: Partial<QuotationItem> | undefined): string {
  if (!q) return '';
  return JSON.stringify({
    isPaid: quoteRawPaidFlag(q),
    paidAt: normalizeOptionalDate(q.paidAt) || null,
    paidAmount: normalizeOptionalAmount(q.paidAmount) ?? null,
    totalNet: roundMoney(Number(q.totalNet || 0)),
    totalGross: roundMoney(Number(q.totalGross || 0)),
    vatRate: q.vatRate ?? null,
    dueDate: normalizeOptionalDate(q.dueDate) || null,
    scheduledTaskId: normalizeOptionalId(q.scheduledTaskId) || null,
  });
}

function snapshotCostState(c: CostItem): string {
  return JSON.stringify({
    isPaid: c.isPaid ?? null,
    status: c.status,
    paidAt: c.paidAt ?? null,
    paidAmount: c.paidAmount ?? null,
    amountNet: c.amountNet,
    amountGross: c.amountGross,
    vatRate: c.vatRate ?? null,
    dueDate: c.dueDate ?? null,
    scheduledTaskId: c.scheduledTaskId ?? null,
    sourceQuotationId: c.sourceQuotationId ?? null,
    orderStatus: c.orderStatus ?? null,
    previousOrderStatus: c.previousOrderStatus ?? null,
  });
}

function snapshotQuoteState(q: QuotationItem): string {
  return JSON.stringify({
    isPaid: q.isPaid ?? null,
    paidAt: q.paidAt ?? null,
    paidAmount: q.paidAmount ?? null,
    totalNet: q.totalNet,
    totalGross: q.totalGross,
    unitPriceNet: q.unitPriceNet,
    unitPriceGross: q.unitPriceGross ?? null,
    vatRate: q.vatRate,
    dueDate: q.dueDate ?? null,
    scheduledTaskId: q.scheduledTaskId ?? null,
    linkedCostId: q.linkedCostId ?? null,
  });
}

function applyNormalizedPaidStateToCost(
  cost: CostItem,
  prevCost: CostItem | undefined,
  todayIso: string
): void {
  const amountNet = roundMoney(Number(cost.amountNet || 0));
  const paidAmount = normalizeOptionalAmount(cost.paidAmount);
  const prevPaidAmount = normalizeOptionalAmount(prevCost?.paidAmount);
  const flagNow = costRawPaidFlag(cost);
  const flagBefore = costRawPaidFlag(prevCost);
  const flagFlippedToPaid = flagNow && !flagBefore && prevCost !== undefined;
  const flagFlippedToUnpaid = !flagNow && flagBefore && prevCost !== undefined;
  const paidAmountChanged = paidAmount !== prevPaidAmount;

  if (flagFlippedToUnpaid && !paidAmountChanged) {
    cost.isPaid = false;
    if (cost.status === 'paid') cost.status = 'incurred';
    delete cost.paidAt;
    delete cost.paidAmount;
    return;
  }

  if (flagFlippedToPaid && !paidAmountChanged) {
    cost.isPaid = true;
    cost.status = 'paid';
    cost.paidAt = normalizeOptionalDate(cost.paidAt) || todayIso;
    if (hasPositivePartialPayment(amountNet, paidAmount)) {
      delete cost.paidAmount;
    }
    return;
  }

  if (paidAmount !== undefined && amountNet > 0) {
    const paidG = toGrosze(paidAmount);
    const targetG = toGrosze(amountNet);
    if (paidG === 0) {
      cost.isPaid = false;
      if (cost.status === 'paid') cost.status = 'incurred';
      delete cost.paidAt;
      if (!paidAmountChanged && !flagNow) {
        delete cost.paidAmount;
      }
      return;
    }
    if (paidG < targetG) {
      // Częściowa zapłata — nigdy nie ustawiamy pełnego statusu zapłaty
      cost.isPaid = false;
      if (cost.status === 'paid') cost.status = 'incurred';
      cost.paidAmount = paidAmount;
      return;
    }
    // paidG >= targetG -> pełna zapłata
    cost.isPaid = true;
    cost.status = 'paid';
    cost.paidAt = normalizeOptionalDate(cost.paidAt) || todayIso;
    cost.paidAmount = paidAmount;
    return;
  }

  if (flagNow) {
    cost.isPaid = true;
    cost.status = 'paid';
    cost.paidAt = normalizeOptionalDate(cost.paidAt) || todayIso;
  } else {
    if (cost.isPaid !== undefined) cost.isPaid = false;
    if (cost.status === 'paid') cost.status = 'incurred';
    delete cost.paidAt;
  }
}

function applyNormalizedPaidStateToQuote(
  quote: QuotationItem,
  prevQuote: QuotationItem | undefined,
  todayIso: string
): void {
  const totalNet = roundMoney(Number(quote.totalNet || 0));
  const paidAmount = normalizeOptionalAmount(quote.paidAmount);
  const prevPaidAmount = normalizeOptionalAmount(prevQuote?.paidAmount);
  const flagNow = quoteRawPaidFlag(quote);
  const flagBefore = quoteRawPaidFlag(prevQuote);
  const flagFlippedToPaid = flagNow && !flagBefore && prevQuote !== undefined;
  const flagFlippedToUnpaid = !flagNow && flagBefore && prevQuote !== undefined;
  const paidAmountChanged = paidAmount !== prevPaidAmount;

  if (flagFlippedToUnpaid && !paidAmountChanged) {
    quote.isPaid = false;
    delete quote.paidAt;
    delete quote.paidAmount;
    return;
  }

  if (flagFlippedToPaid && !paidAmountChanged) {
    quote.isPaid = true;
    quote.paidAt = normalizeOptionalDate(quote.paidAt) || todayIso;
    if (hasPositivePartialPayment(totalNet, paidAmount)) {
      delete quote.paidAmount;
    }
    return;
  }

  if (paidAmount !== undefined && totalNet > 0) {
    const paidG = toGrosze(paidAmount);
    const targetG = toGrosze(totalNet);
    if (paidG === 0) {
      quote.isPaid = false;
      delete quote.paidAt;
      return;
    }
    if (paidG < targetG) {
      quote.isPaid = false;
      quote.paidAmount = paidAmount;
      return;
    }
    quote.isPaid = true;
    quote.paidAt = normalizeOptionalDate(quote.paidAt) || todayIso;
    quote.paidAmount = paidAmount;
    return;
  }

  if (flagNow) {
    quote.isPaid = true;
    quote.paidAt = normalizeOptionalDate(quote.paidAt) || todayIso;
  } else {
    quote.isPaid = false;
    delete quote.paidAt;
  }
}

function copyPaymentFieldsFromCostToQuote(cost: CostItem, quote: QuotationItem): void {
  const fullyPaid = isCostFullyPaid(cost);
  quote.isPaid = fullyPaid;
  const paidAt = normalizeOptionalDate(cost.paidAt);
  if (paidAt && (fullyPaid || hasPositivePartialPayment(cost.amountNet, cost.paidAmount))) {
    quote.paidAt = paidAt;
  } else {
    delete quote.paidAt;
  }

  const paidAmount = normalizeOptionalAmount(cost.paidAmount);
  if (paidAmount !== undefined) {
    quote.paidAmount = paidAmount;
  } else {
    delete quote.paidAmount;
  }

  quote.totalNet = roundMoney(Number(cost.amountNet || 0));
  quote.totalGross = roundMoney(Number(cost.amountGross || 0));
  if (cost.vatRate !== undefined) {
    quote.vatRate = cost.vatRate;
  }
  const qty = Number(quote.quantity);
  if (Number.isFinite(qty) && qty > 0) {
    quote.unitPriceNet = roundMoney(quote.totalNet / qty);
    if (quote.unitPriceGross !== undefined) {
      quote.unitPriceGross = roundMoney(quote.totalGross / qty);
    }
  } else {
    quote.unitPriceNet = quote.totalNet;
    if (quote.unitPriceGross !== undefined) {
      quote.unitPriceGross = quote.totalGross;
    }
  }

  const dueDate = normalizeOptionalDate(cost.dueDate);
  if (dueDate) {
    quote.dueDate = dueDate;
  } else {
    delete quote.dueDate;
  }

  const scheduledTaskId = normalizeOptionalId(cost.scheduledTaskId);
  if (scheduledTaskId) {
    quote.scheduledTaskId = scheduledTaskId;
  } else {
    delete quote.scheduledTaskId;
  }
}

function copyPaymentFieldsFromQuoteToCost(quote: QuotationItem, cost: CostItem, todayIso: string): void {
  const fullyPaid = isQuotationFullyPaid(quote);
  const paidAmount = normalizeOptionalAmount(quote.paidAmount);
  cost.isPaid = fullyPaid;
  if (fullyPaid) {
    cost.status = 'paid';
    cost.paidAt = normalizeOptionalDate(quote.paidAt) || todayIso;
  } else {
    if (cost.status === 'paid') cost.status = 'incurred';
    const paidAt = normalizeOptionalDate(quote.paidAt);
    if (paidAt && hasPositivePartialPayment(quote.totalNet, paidAmount)) {
      cost.paidAt = paidAt;
    } else {
      delete cost.paidAt;
    }
  }

  if (paidAmount !== undefined) {
    cost.paidAmount = paidAmount;
  } else {
    delete cost.paidAmount;
  }

  cost.amountNet = roundMoney(Number(quote.totalNet || 0));
  cost.amountGross = roundMoney(Number(quote.totalGross || 0));
  if (quote.vatRate !== undefined) {
    cost.vatRate = quote.vatRate;
  }

  const dueDate = normalizeOptionalDate(quote.dueDate);
  if (dueDate) {
    cost.dueDate = dueDate;
  } else {
    delete cost.dueDate;
  }

  const scheduledTaskId = normalizeOptionalId(quote.scheduledTaskId);
  if (scheduledTaskId) {
    cost.scheduledTaskId = scheduledTaskId;
  } else {
    delete cost.scheduledTaskId;
  }
}

function applyContractorOrderPaymentTransition(
  cost: CostItem,
  prevCost: CostItem | undefined,
  explicitOrderStatus: boolean
): void {
  if (!normalizeOptionalId(cost.contractorId)) return;

  if (explicitOrderStatus) {
    // Ręczna zmiana statusu zamówienia ma pierwszeństwo i czyści zapamiętany previousOrderStatus.
    delete cost.previousOrderStatus;
    return;
  }

  const nowFullyPaid = isCostFullyPaid(cost);
  const wasFullyPaid = prevCost ? isCostFullyPaid(prevCost) : false;

  if (nowFullyPaid) {
    if (cost.orderStatus !== 'accepted') {
      if (cost.orderStatus && RESTORABLE_ORDER_STATUSES.has(cost.orderStatus)) {
        cost.previousOrderStatus = cost.orderStatus;
      }
      cost.orderStatus = 'accepted';
    }
  } else if (wasFullyPaid && !nowFullyPaid) {
    if (cost.orderStatus === 'accepted' && cost.previousOrderStatus) {
      cost.orderStatus = cost.previousOrderStatus;
      delete cost.previousOrderStatus;
    }
  }
}

function bumpTask(
  task: Task,
  nowIso: string,
  changedTaskIds: Set<string>,
  affectedTaskIds?: Set<string>,
  alreadyBumpedIds?: Set<string>
): void {
  changedTaskIds.add(task.id);
  affectedTaskIds?.add(task.id);
  task.updatedAt = nowIso;
  if (!alreadyBumpedIds || !alreadyBumpedIds.has(task.id)) {
    task.revision = (task.revision || 1) + 1;
    alreadyBumpedIds?.add(task.id);
  }
}

function syncItemToScheduledTask(
  task: Task | undefined,
  item: {
    kind: 'cost' | 'quotation' | 'tranche';
    title: string;
    direction: 'wydatek' | 'wpływ';
    isFullyPaid: boolean;
    wasFullyPaid: boolean;
    dueDate?: string;
    prevDueDate?: string;
    amountNet: number;
    amountGross: number;
    prevAmountNet?: number;
    prevAmountGross?: number;
  },
  options: {
    source: PaymentSyncSource;
    hasPrevItem: boolean;
    nowIso: string;
    changedTaskIds: Set<string>;
    affectedTaskIds?: Set<string>;
    alreadyBumpedIds?: Set<string>;
  }
): void {
  if (!task || isTaskCancelled(task)) return;

  let modified = false;
  const completedNow = isTaskCompleted(task);

  if (item.isFullyPaid && !completedNow) {
    task.status = 'done';
    task.progress = 100;
    task.completedAt = options.nowIso;
    modified = true;
  } else if (
    !item.isFullyPaid &&
    completedNow &&
    (item.wasFullyPaid || (!options.hasPrevItem && options.source !== 'project_create'))
  ) {
    if (options.source !== 'task' && item.wasFullyPaid) {
      task.status = 'to_do';
      task.progress = 0;
      delete task.completedAt;
      modified = true;
    }
  }

  const nextDue = normalizeOptionalDate(item.dueDate);
  const prevDue = normalizeOptionalDate(item.prevDueDate);
  const shouldSyncDate =
    options.source !== 'task' &&
    Boolean(nextDue && isValidIsoDate(nextDue)) &&
    (nextDue !== prevDue || (options.source !== 'project_create' && task.dueDate !== nextDue));
  if (shouldSyncDate && nextDue && (task.startDate !== nextDue || task.dueDate !== nextDue)) {
    task.startDate = nextDue;
    task.dueDate = nextDue;
    task.durationDays = 1;
    modified = true;
  }

  const amountChanged =
    options.hasPrevItem &&
    (roundMoney(item.amountNet) !== roundMoney(item.prevAmountNet ?? item.amountNet) ||
      roundMoney(item.amountGross) !== roundMoney(item.prevAmountGross ?? item.amountGross));
  if (
    options.source !== 'task' &&
    amountChanged &&
    typeof task.title === 'string' &&
    task.title.startsWith('Płatność: ')
  ) {
    const usedGross =
      item.prevAmountGross !== undefined &&
      task.title.includes(formatPln(item.prevAmountGross));
    const displayAmount = usedGross ? item.amountGross : item.amountNet;
    const nextTitle = buildPaymentTaskTitle(item.title, displayAmount, item.direction, item.kind);
    if (nextTitle !== task.title) {
      task.title = nextTitle;
      modified = true;
    }
  }

  if (modified) {
    bumpTask(task, options.nowIso, options.changedTaskIds, options.affectedTaskIds, options.alreadyBumpedIds);
  }
}

export function findPaymentLinkedTargetsForTask(
  appState: any,
  taskId: string | undefined | null
): TaskPaymentLinkTarget[] {
  const cleanId = normalizeOptionalId(taskId);
  if (!cleanId) return [];
  const targets: TaskPaymentLinkTarget[] = [];
  const projects: Project[] = Array.isArray(appState?.projects) ? appState.projects : [];
  for (const project of projects) {
    if (!project) continue;
    for (const c of Array.isArray(project.costs) ? project.costs : []) {
      if (c && normalizeOptionalId(c.scheduledTaskId) === cleanId) {
        targets.push({ project, kind: 'cost', itemId: c.id });
      }
    }
    for (const q of Array.isArray(project.quotations) ? project.quotations : []) {
      if (q && normalizeOptionalId(q.scheduledTaskId) === cleanId) {
        targets.push({ project, kind: 'quotation', itemId: q.id });
      }
    }
    for (const t of Array.isArray(project.paymentTranches) ? project.paymentTranches : []) {
      if (t && normalizeOptionalId(t.scheduledTaskId) === cleanId) {
        targets.push({ project, kind: 'tranche', itemId: t.id });
      }
    }
  }
  return targets;
}

export function synchronizeProjectPayments(
  appState: any,
  project: Project,
  options: SynchronizeProjectPaymentsOptions
): SynchronizeProjectPaymentsResult {
  const todayIso = options.todayIso || getTodayIso();
  const nowIso = options.nowIso || new Date().toISOString();
  const changedTaskIds = new Set<string>();
  let projectChanged = false;

  const costs: CostItem[] = Array.isArray(project.costs) ? project.costs : [];
  const quotations: QuotationItem[] = Array.isArray(project.quotations) ? project.quotations : [];
  const tranches: PaymentTranche[] = Array.isArray(project.paymentTranches)
    ? project.paymentTranches
    : [];

  const prevCostsById = new Map<string, CostItem>();
  for (const pc of Array.isArray(options.prevProject?.costs) ? options.prevProject!.costs! : []) {
    if (pc && pc.id) prevCostsById.set(pc.id, pc);
  }
  const prevQuotesById = new Map<string, QuotationItem>();
  for (const pq of Array.isArray(options.prevProject?.quotations)
    ? options.prevProject!.quotations!
    : []) {
    if (pq && pq.id) prevQuotesById.set(pq.id, pq);
  }
  const prevTranchesById = new Map<string, PaymentTranche>();
  for (const pt of Array.isArray(options.prevProject?.paymentTranches)
    ? options.prevProject!.paymentTranches!
    : []) {
    if (pt && pt.id) prevTranchesById.set(pt.id, pt);
  }

  const costById = new Map<string, CostItem>();
  for (const c of costs) {
    if (c && c.id) costById.set(c.id, c);
  }
  const quoteById = new Map<string, QuotationItem>();
  for (const q of quotations) {
    if (q && q.id) quoteById.set(q.id, q);
  }

  const initialCostSnap = new Map<string, string>();
  const initialQuoteSnap = new Map<string, string>();
  for (const c of costs) {
    if (c && c.id) initialCostSnap.set(c.id, snapshotCostState(c));
  }
  for (const q of quotations) {
    if (q && q.id) initialQuoteSnap.set(q.id, snapshotQuoteState(q));
  }

  // 1. Zbierz dwukierunkowe powiązania (cost <-> quotation) w ramach projektu.
  const linkedPairs: Array<{ cost: CostItem; quote: QuotationItem }> = [];
  const pairedCostIds = new Set<string>();
  const pairedQuoteIds = new Set<string>();

  for (const cost of costs) {
    if (!cost || !cost.id) continue;
    const srcQId = normalizeOptionalId(cost.sourceQuotationId);
    if (!srcQId) continue;
    const quote = quoteById.get(srcQId);
    if (!quote) continue;
    if (quote.linkedCostId !== cost.id) {
      quote.linkedCostId = cost.id;
    }
    if (!pairedCostIds.has(cost.id) && !pairedQuoteIds.has(quote.id)) {
      pairedCostIds.add(cost.id);
      pairedQuoteIds.add(quote.id);
      linkedPairs.push({ cost, quote });
    }
  }

  for (const quote of quotations) {
    if (!quote || !quote.id) continue;
    const lnkCId = normalizeOptionalId(quote.linkedCostId);
    if (!lnkCId) continue;
    const cost = costById.get(lnkCId);
    if (!cost) continue;
    if (cost.sourceQuotationId !== quote.id) {
      cost.sourceQuotationId = quote.id;
    }
    if (!pairedCostIds.has(cost.id) && !pairedQuoteIds.has(quote.id)) {
      pairedCostIds.add(cost.id);
      pairedQuoteIds.add(quote.id);
      linkedPairs.push({ cost, quote });
    }
  }

  // 2. Znormalizuj płatności dla każdej pary i zsynchronizuj koszt <-> wycena.
  for (const { cost, quote } of linkedPairs) {
    const prevCost = prevCostsById.get(cost.id);
    const prevQuote = prevQuotesById.get(quote.id);
    const costChanged = prevCost ? costPaymentSig(cost) !== costPaymentSig(prevCost) : false;
    const quoteChanged = prevQuote ? quotePaymentSig(quote) !== quotePaymentSig(prevQuote) : false;

    let direction: 'cost_to_quote' | 'quote_to_cost';
    if (options.source === 'quotation') {
      direction = 'quote_to_cost';
    } else if (options.source === 'cost' || options.source === 'contractor_order') {
      direction = 'cost_to_quote';
    } else if (options.source === 'task' && options.taskId) {
      const taskMatchesCost = normalizeOptionalId(cost.scheduledTaskId) === options.taskId;
      const taskMatchesQuote = normalizeOptionalId(quote.scheduledTaskId) === options.taskId;
      if (taskMatchesQuote && !taskMatchesCost) {
        direction = 'quote_to_cost';
      } else {
        direction = 'cost_to_quote';
      }
    } else if (quoteChanged && !costChanged) {
      direction = 'quote_to_cost';
    } else {
      // Domyślnie koszt jest źródłem prawdy (także gdy obie strony są niespójne lub zmienione).
      direction = 'cost_to_quote';
    }

    if (direction === 'quote_to_cost') {
      applyNormalizedPaidStateToQuote(quote, prevQuote, todayIso);
      copyPaymentFieldsFromQuoteToCost(quote, cost, todayIso);
    } else {
      applyNormalizedPaidStateToCost(cost, prevCost, todayIso);
      copyPaymentFieldsFromCostToQuote(cost, quote);
    }
  }

  // 3. Znormalizuj niepowiązane koszty i wyceny oraz ustaw orderStatus dla kosztów z kontrahentem.
  for (const cost of costs) {
    if (!cost || !cost.id) continue;
    const prevCost = prevCostsById.get(cost.id);
    if (!pairedCostIds.has(cost.id)) {
      applyNormalizedPaidStateToCost(cost, prevCost, todayIso);
    }
    const explicitOrderStatus =
      Boolean(options.explicitOrderStatusCostIds?.has(cost.id)) ||
      (prevCost !== undefined &&
        cost.orderStatus !== prevCost.orderStatus &&
        options.source !== 'task' &&
        isCostFullyPaid(cost) === isCostFullyPaid(prevCost));
    applyContractorOrderPaymentTransition(cost, prevCost, explicitOrderStatus);
  }

  for (const quote of quotations) {
    if (!quote || !quote.id) continue;
    if (!pairedQuoteIds.has(quote.id)) {
      applyNormalizedPaidStateToQuote(quote, prevQuotesById.get(quote.id), todayIso);
    }
  }

  // Wykryj czy projekt uległ zmianie w stosunku do stanu sprzed synchronizacji
  for (const c of costs) {
    if (c && c.id && initialCostSnap.get(c.id) !== snapshotCostState(c)) {
      projectChanged = true;
      break;
    }
  }
  if (!projectChanged) {
    for (const q of quotations) {
      if (q && q.id && initialQuoteSnap.get(q.id) !== snapshotQuoteState(q)) {
        projectChanged = true;
        break;
      }
    }
  }

  // 4. Synchronizuj w przód do zadań płatności (scheduledTaskId).
  const taskById = new Map<string, Task>();
  for (const t of Array.isArray(appState?.tasks) ? appState.tasks : []) {
    if (t && t.id) taskById.set(t.id, t);
  }

  const syncedTaskIds = new Set<string>();
  for (const cost of costs) {
    if (!cost || !cost.id) continue;
    const sTaskId = normalizeOptionalId(cost.scheduledTaskId);
    if (!sTaskId) continue;
    const prevCost = prevCostsById.get(cost.id);
    syncedTaskIds.add(sTaskId);
    syncItemToScheduledTask(
      taskById.get(sTaskId),
      {
        kind: 'cost',
        title: cost.title,
        direction: 'wydatek',
        isFullyPaid: isCostFullyPaid(cost),
        wasFullyPaid: prevCost ? isCostFullyPaid(prevCost) : false,
        dueDate: cost.dueDate,
        prevDueDate: prevCost?.dueDate,
        amountNet: Number(cost.amountNet || 0),
        amountGross: Number(cost.amountGross || 0),
        prevAmountNet: prevCost?.amountNet,
        prevAmountGross: prevCost?.amountGross,
      },
      {
        source: options.source,
        hasPrevItem: Boolean(prevCost),
        nowIso,
        changedTaskIds,
        affectedTaskIds: options.affectedTaskIds,
        alreadyBumpedIds: options.alreadyBumpedIds,
      }
    );
  }

  for (const quote of quotations) {
    if (!quote || !quote.id) continue;
    // Unikaj nadpisywania tego samego zadania drugi raz przez wycenę powiązaną z kosztem
    if (pairedQuoteIds.has(quote.id)) continue;
    const sTaskId = normalizeOptionalId(quote.scheduledTaskId);
    if (!sTaskId || syncedTaskIds.has(sTaskId)) continue;
    const prevQuote = prevQuotesById.get(quote.id);
    syncedTaskIds.add(sTaskId);
    syncItemToScheduledTask(
      taskById.get(sTaskId),
      {
        kind: 'quotation',
        title: quote.title,
        direction: quote.type === 'koszt' ? 'wydatek' : 'wpływ',
        isFullyPaid: isQuotationFullyPaid(quote),
        wasFullyPaid: prevQuote ? isQuotationFullyPaid(prevQuote) : false,
        dueDate: quote.dueDate,
        prevDueDate: prevQuote?.dueDate,
        amountNet: Number(quote.totalNet || 0),
        amountGross: Number(quote.totalGross || 0),
        prevAmountNet: prevQuote?.totalNet,
        prevAmountGross: prevQuote?.totalGross,
      },
      {
        source: options.source,
        hasPrevItem: Boolean(prevQuote),
        nowIso,
        changedTaskIds,
        affectedTaskIds: options.affectedTaskIds,
        alreadyBumpedIds: options.alreadyBumpedIds,
      }
    );
  }

  for (const tranche of tranches) {
    if (!tranche || !tranche.id || tranche.isSkipped) continue;
    const sTaskId = normalizeOptionalId(tranche.scheduledTaskId);
    if (!sTaskId || syncedTaskIds.has(sTaskId)) continue;
    const prevTranche = prevTranchesById.get(tranche.id);
    syncedTaskIds.add(sTaskId);
    syncItemToScheduledTask(
      taskById.get(sTaskId),
      {
        kind: 'tranche',
        title: tranche.title,
        direction: 'wpływ',
        isFullyPaid: isTrancheFullyPaid(tranche),
        wasFullyPaid: prevTranche ? isTrancheFullyPaid(prevTranche) : false,
        dueDate: tranche.dueDate,
        prevDueDate: prevTranche?.dueDate,
        amountNet: Number(tranche.amountNet || 0),
        amountGross: Number(tranche.amountGross || 0),
        prevAmountNet: prevTranche?.amountNet,
        prevAmountGross: prevTranche?.amountGross,
      },
      {
        source: options.source,
        hasPrevItem: Boolean(prevTranche),
        nowIso,
        changedTaskIds,
        affectedTaskIds: options.affectedTaskIds,
        alreadyBumpedIds: options.alreadyBumpedIds,
      }
    );
  }

  return { projectChanged, changedTaskIds };
}

export interface SyncFromTaskResult {
  affectedProjects: Project[];
  changedTaskIds: Set<string>;
}

export function syncPaymentLinksFromTask(
  appState: any,
  task: Task,
  prevTask: Partial<Task>,
  options: {
    todayIso?: string;
    nowIso?: string;
    affectedTaskIds?: Set<string>;
    alreadyBumpedIds?: Set<string>;
  } = {}
): SyncFromTaskResult {
  const targets = findPaymentLinkedTargetsForTask(appState, task.id);
  if (targets.length === 0) {
    return { affectedProjects: [], changedTaskIds: new Set() };
  }

  const todayIso = options.todayIso || getTodayIso();
  const nowIso = options.nowIso || new Date().toISOString();
  const wasCompleted = isTaskCompleted(prevTask as any);
  const isCompletedNow = isTaskCompleted(task);
  const statusToDone = !wasCompleted && isCompletedNow;
  const statusFromDone = wasCompleted && !isCompletedNow;
  const dateChanged =
    normalizeOptionalDate(task.dueDate) !== normalizeOptionalDate(prevTask.dueDate) ||
    normalizeOptionalDate(task.startDate) !== normalizeOptionalDate(prevTask.startDate);
  const nextDue =
    normalizeOptionalDate(task.dueDate) || normalizeOptionalDate(task.startDate);

  const affectedProjectsMap = new Map<string, Project>();
  const changedTaskIds = new Set<string>();

  const targetsByProject = new Map<string, { project: Project; items: TaskPaymentLinkTarget[] }>();
  for (const t of targets) {
    const existing = targetsByProject.get(t.project.id);
    if (existing) existing.items.push(t);
    else targetsByProject.set(t.project.id, { project: t.project, items: [t] });
  }

  for (const { project, items } of targetsByProject.values()) {
    const prevProjectSnapshot: Partial<Project> = {
      costs: Array.isArray(project.costs) ? structuredClone(project.costs) : undefined,
      quotations: Array.isArray(project.quotations) ? structuredClone(project.quotations) : undefined,
      paymentTranches: Array.isArray(project.paymentTranches)
        ? structuredClone(project.paymentTranches)
        : undefined,
    };

    let mutated = false;
    for (const target of items) {
      if (target.kind === 'cost') {
        const cost = (project.costs || []).find((c) => c && c.id === target.itemId);
        if (!cost) continue;
        if (statusToDone) {
          cost.isPaid = true;
          cost.status = 'paid';
          cost.paidAt = normalizeOptionalDate(cost.paidAt) || todayIso;
          delete cost.paidAmount;
          mutated = true;
        } else if (statusFromDone) {
          cost.isPaid = false;
          if (cost.status === 'paid') cost.status = 'incurred';
          delete cost.paidAt;
          delete cost.paidAmount;
          mutated = true;
        }
        if (dateChanged && nextDue && isValidIsoDate(nextDue) && cost.dueDate !== nextDue) {
          cost.dueDate = nextDue;
          mutated = true;
        }
      } else if (target.kind === 'quotation') {
        const quote = (project.quotations || []).find((q) => q && q.id === target.itemId);
        if (!quote) continue;
        if (statusToDone) {
          quote.isPaid = true;
          quote.paidAt = normalizeOptionalDate(quote.paidAt) || todayIso;
          delete quote.paidAmount;
          mutated = true;
        } else if (statusFromDone) {
          quote.isPaid = false;
          delete quote.paidAt;
          delete quote.paidAmount;
          mutated = true;
        }
        if (dateChanged && nextDue && isValidIsoDate(nextDue) && quote.dueDate !== nextDue) {
          quote.dueDate = nextDue;
          mutated = true;
        }
      } else if (target.kind === 'tranche') {
        const tranche = (project.paymentTranches || []).find((t) => t && t.id === target.itemId);
        if (!tranche) continue;
        if (statusToDone) {
          tranche.isPaid = true;
          tranche.paidAt = normalizeOptionalDate(tranche.paidAt) || todayIso;
          delete tranche.paidAmount;
          mutated = true;
        } else if (statusFromDone) {
          tranche.isPaid = false;
          delete tranche.paidAt;
          delete tranche.paidAmount;
          mutated = true;
        }
        if (dateChanged && nextDue && isValidIsoDate(nextDue) && tranche.dueDate !== nextDue) {
          tranche.dueDate = nextDue;
          mutated = true;
        }
      }
    }

    if (!mutated) continue;

    const syncRes = synchronizeProjectPayments(appState, project, {
      source: 'task',
      prevProject: prevProjectSnapshot,
      taskId: task.id,
      todayIso,
      nowIso,
      affectedTaskIds: options.affectedTaskIds,
      alreadyBumpedIds: options.alreadyBumpedIds,
    });
    for (const id of syncRes.changedTaskIds) {
      changedTaskIds.add(id);
    }

    project.revision = (project.revision || 1) + 1;
    affectedProjectsMap.set(project.id, project);
  }

  return {
    affectedProjects: Array.from(affectedProjectsMap.values()),
    changedTaskIds,
  };
}

/**
 * Funkcja wyłącznie do odczytu (nie modyfikuje przekazanego stanu):
 * wykrywa potencjalne niespójności płatności w app_state.json.
 */
export function findPaymentDiscrepancies(appState: any): PaymentDiscrepancy[] {
  const discrepancies: PaymentDiscrepancy[] = [];
  const projects: Project[] = Array.isArray(appState?.projects) ? appState.projects : [];
  const taskById = new Map<string, Task>();
  for (const t of Array.isArray(appState?.tasks) ? appState.tasks : []) {
    if (t && t.id) taskById.set(t.id, t);
  }

  for (const project of projects) {
    if (!project) continue;
    const costs: CostItem[] = Array.isArray(project.costs) ? project.costs : [];
    const quotes: QuotationItem[] = Array.isArray(project.quotations) ? project.quotations : [];
    const tranches: PaymentTranche[] = Array.isArray(project.paymentTranches)
      ? project.paymentTranches
      : [];
    const costById = new Map(costs.filter((c) => c?.id).map((c) => [c.id, c]));
    const quoteById = new Map(quotes.filter((q) => q?.id).map((q) => [q.id, q]));

    const checkedPairs = new Set<string>();
    const checkPair = (cost: CostItem, quote: QuotationItem) => {
      const pairKey = `${cost.id}::${quote.id}`;
      if (checkedPairs.has(pairKey)) return;
      checkedPairs.add(pairKey);

      if (cost.sourceQuotationId !== quote.id || quote.linkedCostId !== cost.id) {
        discrepancies.push({
          projectId: project.id,
          projectKey: project.key,
          kind: 'one_way_link',
          itemRef: `${cost.id} ↔ ${quote.id}`,
          message: `Jednostronne powiązanie kosztu "${cost.title}" z wyceną "${quote.title}" (sourceQuotationId=${cost.sourceQuotationId ?? 'brak'}, linkedCostId=${quote.linkedCostId ?? 'brak'}).`,
        });
      }

      const diffs: string[] = [];
      if (isCostFullyPaid(cost) !== isQuotationFullyPaid(quote)) {
        diffs.push(`isPaid (${isCostFullyPaid(cost)} vs ${isQuotationFullyPaid(quote)})`);
      }
      if ((normalizeOptionalDate(cost.paidAt) ?? null) !== (normalizeOptionalDate(quote.paidAt) ?? null)) {
        diffs.push(`paidAt (${cost.paidAt ?? 'brak'} vs ${quote.paidAt ?? 'brak'})`);
      }
      if ((normalizeOptionalAmount(cost.paidAmount) ?? null) !== (normalizeOptionalAmount(quote.paidAmount) ?? null)) {
        diffs.push(`paidAmount (${cost.paidAmount ?? 'brak'} vs ${quote.paidAmount ?? 'brak'})`);
      }
      if (roundMoney(Number(cost.amountNet || 0)) !== roundMoney(Number(quote.totalNet || 0))) {
        diffs.push(`netto (${cost.amountNet} vs ${quote.totalNet})`);
      }
      if (roundMoney(Number(cost.amountGross || 0)) !== roundMoney(Number(quote.totalGross || 0))) {
        diffs.push(`brutto (${cost.amountGross} vs ${quote.totalGross})`);
      }
      if ((normalizeOptionalDate(cost.dueDate) ?? null) !== (normalizeOptionalDate(quote.dueDate) ?? null)) {
        diffs.push(`dueDate (${cost.dueDate ?? 'brak'} vs ${quote.dueDate ?? 'brak'})`);
      }
      if ((normalizeOptionalId(cost.scheduledTaskId) ?? null) !== (normalizeOptionalId(quote.scheduledTaskId) ?? null)) {
        diffs.push(`scheduledTaskId (${cost.scheduledTaskId ?? 'brak'} vs ${quote.scheduledTaskId ?? 'brak'})`);
      }

      if (diffs.length > 0) {
        discrepancies.push({
          projectId: project.id,
          projectKey: project.key,
          kind: 'cost_quote_mismatch',
          itemRef: `${cost.id} ↔ ${quote.id}`,
          message: `Rozbieżność między kosztem "${cost.title}" a wyceną "${quote.title}": ${diffs.join(', ')}.`,
        });
      }
    };

    for (const c of costs) {
      if (!c) continue;
      if (c.sourceQuotationId) {
        const q = quoteById.get(c.sourceQuotationId);
        if (q) checkPair(c, q);
      }

      const flagPaid = c.isPaid === true;
      const statusPaid = c.status === 'paid';
      if (c.isPaid !== undefined && flagPaid !== statusPaid) {
        discrepancies.push({
          projectId: project.id,
          projectKey: project.key,
          kind: 'cost_status_flag_mismatch',
          itemRef: c.id,
          message: `Koszt "${c.title}" ma sprzeczne isPaid=${String(c.isPaid)} oraz status="${c.status}".`,
        });
      }

      if (hasPositivePartialPayment(c.amountNet, c.paidAmount) && (flagPaid || statusPaid)) {
        discrepancies.push({
          projectId: project.id,
          projectKey: project.key,
          kind: 'partial_marked_paid',
          itemRef: c.id,
          message: `Koszt "${c.title}" ma częściową zapłatę (${c.paidAmount} / ${c.amountNet}), ale jest oznaczony jako zapłacony.`,
        });
      }

      if (normalizeOptionalId(c.contractorId) && isCostFullyPaid(c) && c.orderStatus !== 'accepted') {
        discrepancies.push({
          projectId: project.id,
          projectKey: project.key,
          kind: 'contractor_paid_not_accepted',
          itemRef: c.id,
          message: `Opłacony koszt z kontrahentem "${c.title}" ma orderStatus="${c.orderStatus ?? 'brak'}" zamiast "accepted".`,
        });
      }

      if (c.scheduledTaskId) {
        const task = taskById.get(c.scheduledTaskId);
        if (!task) {
          discrepancies.push({
            projectId: project.id,
            projectKey: project.key,
            kind: 'missing_scheduled_task',
            itemRef: `${c.id} → ${c.scheduledTaskId}`,
            message: `Koszt "${c.title}" wskazuje na nieistniejące zadanie płatności "${c.scheduledTaskId}".`,
          });
        } else if (!isTaskCancelled(task)) {
          if (isCostFullyPaid(c) !== isTaskCompleted(task)) {
            discrepancies.push({
              projectId: project.id,
              projectKey: project.key,
              kind: 'task_status_mismatch',
              itemRef: `${c.id} → ${task.id}`,
              message: `Koszt "${c.title}" (paid=${isCostFullyPaid(c)}) nie zgadza się ze statusem zadania "${task.title}" (status="${task.status}").`,
            });
          }
          if (c.dueDate && task.dueDate !== c.dueDate) {
            discrepancies.push({
              projectId: project.id,
              projectKey: project.key,
              kind: 'task_due_date_mismatch',
              itemRef: `${c.id} → ${task.id}`,
              message: `Koszt "${c.title}" ma termin płatności ${c.dueDate}, a zadanie "${task.title}" ma termin ${task.dueDate}.`,
            });
          }
        }
      }
    }

    for (const q of quotes) {
      if (!q) continue;
      if (q.linkedCostId) {
        const c = costById.get(q.linkedCostId);
        if (c) checkPair(c, q);
      }
      if (hasPositivePartialPayment(q.totalNet, q.paidAmount) && q.isPaid === true) {
        discrepancies.push({
          projectId: project.id,
          projectKey: project.key,
          kind: 'partial_marked_paid',
          itemRef: q.id,
          message: `Wycena "${q.title}" ma częściową zapłatę (${q.paidAmount} / ${q.totalNet}), ale isPaid=true.`,
        });
      }
      if (q.scheduledTaskId && !q.linkedCostId) {
        const task = taskById.get(q.scheduledTaskId);
        if (!task) {
          discrepancies.push({
            projectId: project.id,
            projectKey: project.key,
            kind: 'missing_scheduled_task',
            itemRef: `${q.id} → ${q.scheduledTaskId}`,
            message: `Wycena "${q.title}" wskazuje na nieistniejące zadanie płatności "${q.scheduledTaskId}".`,
          });
        } else if (!isTaskCancelled(task)) {
          if (isQuotationFullyPaid(q) !== isTaskCompleted(task)) {
            discrepancies.push({
              projectId: project.id,
              projectKey: project.key,
              kind: 'task_status_mismatch',
              itemRef: `${q.id} → ${task.id}`,
              message: `Wycena "${q.title}" (paid=${isQuotationFullyPaid(q)}) nie zgadza się ze statusem zadania "${task.title}" (status="${task.status}").`,
            });
          }
          if (q.dueDate && task.dueDate !== q.dueDate) {
            discrepancies.push({
              projectId: project.id,
              projectKey: project.key,
              kind: 'task_due_date_mismatch',
              itemRef: `${q.id} → ${task.id}`,
              message: `Wycena "${q.title}" ma termin płatności ${q.dueDate}, a zadanie "${task.title}" ma termin ${task.dueDate}.`,
            });
          }
        }
      }
    }

    for (const tr of tranches) {
      if (!tr || tr.isSkipped) continue;
      if (tr.scheduledTaskId) {
        const task = taskById.get(tr.scheduledTaskId);
        if (!task) {
          discrepancies.push({
            projectId: project.id,
            projectKey: project.key,
            kind: 'missing_scheduled_task',
            itemRef: `${tr.id} → ${tr.scheduledTaskId}`,
            message: `Transza "${tr.title}" wskazuje na nieistniejące zadanie płatności "${tr.scheduledTaskId}".`,
          });
        } else if (!isTaskCancelled(task)) {
          if (isTrancheFullyPaid(tr) !== isTaskCompleted(task)) {
            discrepancies.push({
              projectId: project.id,
              projectKey: project.key,
              kind: 'task_status_mismatch',
              itemRef: `${tr.id} → ${task.id}`,
              message: `Transza "${tr.title}" (paid=${isTrancheFullyPaid(tr)}) nie zgadza się ze statusem zadania "${task.title}" (status="${task.status}").`,
            });
          }
          if (tr.dueDate && task.dueDate !== tr.dueDate) {
            discrepancies.push({
              projectId: project.id,
              projectKey: project.key,
              kind: 'task_due_date_mismatch',
              itemRef: `${tr.id} → ${task.id}`,
              message: `Transza "${tr.title}" ma termin płatności ${tr.dueDate}, a zadanie "${task.title}" ma termin ${task.dueDate}.`,
            });
          }
        }
      }
    }
  }

  return discrepancies;
}
