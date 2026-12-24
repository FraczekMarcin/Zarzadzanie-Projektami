import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Contractor, Project, User } from '../types';
import {
  buildContractorDetailWithOrders,
  buildContractorOrdersFeed,
  buildContractorSummaryList,
  getContractorOrderDeadlineBucket,
  isContractorOrderDueThisWeek,
  isContractorOrderOverdue,
  matchesContractorOrderFilter,
  matchesContractorSummaryFilter,
} from '../utils/contractors';
import { ContractorsView } from '../components/ContractorsView';

const adminUser: User = {
  id: 'u-admin',
  name: 'Admin P164',
  initials: 'AP',
  email: 'admin.p164@example.pl',
  role: 'admin',
  department: 'Zarząd',
};

const baseContractors: Contractor[] = [
  {
    id: 'ctr-overdue',
    name: 'Kontrahent A Po Terminie',
    categoryIds: ['cat-other'],
    isActive: true,
    reminders: { enabled: true, daysBefore: [7, 3, 1], includeOverdue: true },
  },
  {
    id: 'ctr-week',
    name: 'Kontrahent B W Tym Tygodniu',
    categoryIds: ['cat-other'],
    isActive: true,
    reminders: { enabled: true, daysBefore: [7, 3, 1], includeOverdue: true },
  },
  {
    id: 'ctr-later',
    name: 'Kontrahent C Później',
    categoryIds: ['cat-other'],
    isActive: true,
    reminders: { enabled: true, daysBefore: [7, 3, 1], includeOverdue: true },
  },
  {
    id: 'ctr-closed',
    name: 'Kontrahent D Zamknięte',
    categoryIds: ['cat-other'],
    isActive: true,
    reminders: { enabled: true, daysBefore: [7, 3, 1], includeOverdue: true },
  },
];

const baseProjects: Project[] = [
  {
    id: 'proj-p164',
    key: 'P164',
    name: 'Projekt Testowy P164',
    description: 'Fixture P164',
    priority: 'medium',
    status: 'active',
    startDate: '2026-06-01',
    dueDate: '2026-07-31',
    durationDays: 60,
    progress: 0,
    memberIds: [],
    color: '#0284c7',
    companyId: 'comp-1',
    costs: [
      {
        id: 'c-overdue',
        title: 'Zlecenie po terminie',
        category: 'inne',
        projectId: 'proj-p164',
        date: '2026-06-01',
        amountNet: 1000,
        amountGross: 1230,
        status: 'planned',
        contractorId: 'ctr-overdue',
        orderStatus: 'ordered',
        deliveryDueDate: '2026-06-14',
      },
      {
        id: 'c-today',
        title: 'Zlecenie na dziś',
        category: 'inne',
        projectId: 'proj-p164',
        date: '2026-06-01',
        amountNet: 500,
        amountGross: 615,
        status: 'planned',
        contractorId: 'ctr-week',
        orderStatus: 'in_progress',
        deliveryDueDate: '2026-06-15',
      },
      {
        id: 'c-day7',
        title: 'Zlecenie na +7 dzień',
        category: 'inne',
        projectId: 'proj-p164',
        date: '2026-06-01',
        amountNet: 700,
        amountGross: 861,
        status: 'planned',
        contractorId: 'ctr-week',
        orderStatus: 'planned',
        deliveryDueDate: '2026-06-22',
      },
      {
        id: 'c-day8',
        title: 'Zlecenie na +8 dzień',
        category: 'inne',
        projectId: 'proj-p164',
        date: '2026-06-01',
        amountNet: 800,
        amountGross: 984,
        status: 'planned',
        contractorId: 'ctr-later',
        orderStatus: 'ordered',
        deliveryDueDate: '2026-06-23',
      },
      {
        id: 'c-nodate',
        title: 'Zlecenie bez terminu',
        category: 'inne',
        projectId: 'proj-p164',
        date: '2026-06-01',
        amountNet: 300,
        amountGross: 369,
        status: 'planned',
        contractorId: 'ctr-later',
        orderStatus: 'ordered',
      },
      {
        id: 'c-delivered',
        title: 'Zlecenie dostarczone w tym tygodniu',
        category: 'inne',
        projectId: 'proj-p164',
        date: '2026-06-01',
        amountNet: 400,
        amountGross: 492,
        status: 'incurred',
        contractorId: 'ctr-closed',
        orderStatus: 'delivered',
        deliveryDueDate: '2026-06-17',
      },
      {
        id: 'c-accepted',
        title: 'Zlecenie odebrane po terminie',
        category: 'inne',
        projectId: 'proj-p164',
        date: '2026-06-01',
        amountNet: 200,
        amountGross: 246,
        status: 'paid',
        contractorId: 'ctr-closed',
        orderStatus: 'accepted',
        deliveryDueDate: '2026-06-10',
      },
    ],
  },
];

describe('P164: wspólna logika klasyfikacji i filtrowania kafli kontrahentów', () => {
  const todayIso = '2026-06-15';

  it('klasyfikuje terminy granicznymi regułami dla obu statusów otwartych i zamkniętych', () => {
    expect(getContractorOrderDeadlineBucket('ordered', '2026-06-14', todayIso)).toBe('overdue');
    expect(getContractorOrderDeadlineBucket('ordered', '2026-06-15', todayIso)).toBe('due_this_week');
    expect(getContractorOrderDeadlineBucket('planned', '2026-06-22', todayIso)).toBe('due_this_week');
    expect(getContractorOrderDeadlineBucket('planned', '2026-06-23', todayIso)).toBe('later');
    expect(getContractorOrderDeadlineBucket('in_progress', undefined, todayIso)).toBe('no_date');
    expect(getContractorOrderDeadlineBucket('in_progress', '2026-02-30', todayIso)).toBe('no_date');
    expect(getContractorOrderDeadlineBucket('delivered', '2026-06-16', todayIso)).toBe('closed');
    expect(getContractorOrderDeadlineBucket('accepted', '2026-06-10', todayIso)).toBe('closed');

    expect(isContractorOrderOverdue('ordered', '2026-06-14', todayIso)).toBe(true);
    expect(isContractorOrderOverdue('ordered', '2026-06-15', todayIso)).toBe(false);
    expect(isContractorOrderDueThisWeek('ordered', '2026-06-15', todayIso)).toBe(true);
    expect(isContractorOrderDueThisWeek('ordered', '2026-06-22', todayIso)).toBe(true);
    expect(isContractorOrderDueThisWeek('ordered', '2026-06-23', todayIso)).toBe(false);
    expect(isContractorOrderDueThisWeek('delivered', '2026-06-16', todayIso)).toBe(false);
  });

  it('utrzymuje pełną zgodność liczby pozycji z licznikami w podsumowaniu listy, szczegółach i feedzie Wg terminów', () => {
    const appState = { contractors: baseContractors, projects: baseProjects };
    const summaryList = buildContractorSummaryList(appState, adminUser, undefined, todayIso);
    const feed = buildContractorOrdersFeed(appState, adminUser, undefined, todayIso);

    const tileCountsFromList = summaryList.reduce(
      (acc, c) => {
        acc.open += c.openOrdersCount;
        acc.overdue += c.overdueOrdersCount;
        acc.dueThisWeek += c.dueThisWeekOrdersCount;
        return acc;
      },
      { open: 0, overdue: 0, dueThisWeek: 0 }
    );

    expect(tileCountsFromList).toEqual({ open: 5, overdue: 1, dueThisWeek: 2 });
    expect(feed.summary).toEqual({
      openOrdersCount: 5,
      overdueOrdersCount: 1,
      dueThisWeekOrdersCount: 2,
    });

    // Feed ("Wg terminów"): dokładnie tyle wierszy ile na każdym z trzech kafli
    expect(
      feed.orders.filter((o) =>
        matchesContractorOrderFilter(o.orderStatus, o.deliveryDueDate, 'open', todayIso)
      )
    ).toHaveLength(feed.summary.openOrdersCount);
    expect(
      feed.orders.filter((o) =>
        matchesContractorOrderFilter(o.orderStatus, o.deliveryDueDate, 'overdue', todayIso)
      )
    ).toHaveLength(feed.summary.overdueOrdersCount);
    expect(
      feed.orders.filter((o) =>
        matchesContractorOrderFilter(o.orderStatus, o.deliveryDueDate, 'due_this_week', todayIso)
      )
    ).toHaveLength(feed.summary.dueThisWeekOrdersCount);
    expect(
      feed.orders.filter((o) =>
        matchesContractorOrderFilter(o.orderStatus, o.deliveryDueDate, 'all', todayIso)
      )
    ).toHaveLength(7);

    // Lista kontrahentów: filtry zwracają wyłącznie właściwych wykonawców, a ich sumy równają się licznikom
    const openContractors = summaryList.filter((c) => matchesContractorSummaryFilter(c, 'open'));
    expect(openContractors.map((c) => c.id)).toEqual(['ctr-overdue', 'ctr-week', 'ctr-later']);
    expect(openContractors.reduce((s, c) => s + c.openOrdersCount, 0)).toBe(5);

    const overdueContractors = summaryList.filter((c) =>
      matchesContractorSummaryFilter(c, 'overdue')
    );
    expect(overdueContractors.map((c) => c.id)).toEqual(['ctr-overdue']);
    expect(overdueContractors.reduce((s, c) => s + c.overdueOrdersCount, 0)).toBe(1);

    const weekContractors = summaryList.filter((c) =>
      matchesContractorSummaryFilter(c, 'due_this_week')
    );
    expect(weekContractors.map((c) => c.id)).toEqual(['ctr-week']);
    expect(weekContractors.reduce((s, c) => s + c.dueThisWeekOrdersCount, 0)).toBe(2);

    // Szczegóły kontrahenta: identyczne liczniki
    const weekDetail = buildContractorDetailWithOrders(
      appState,
      baseContractors[1],
      adminUser,
      undefined,
      todayIso
    );
    expect(weekDetail.summary.openOrdersCount).toBe(2);
    expect(weekDetail.summary.overdueOrdersCount).toBe(0);
    expect(weekDetail.summary.dueThisWeekOrdersCount).toBe(2);
  });

  it('renderuje wszystkie trzy kafle jako przyciski z aria-pressed', () => {
    const html = renderToStaticMarkup(
      React.createElement(ContractorsView, { currentUser: adminUser })
    );
    expect(html).toContain('data-testid="contractors-tile-open"');
    expect(html).toContain('data-testid="contractors-tile-overdue"');
    expect(html).toContain('data-testid="contractors-tile-due-this-week"');
    expect((html.match(/aria-pressed="false"/g) || []).length).toBeGreaterThanOrEqual(3);
    expect(html).toContain('Tylko z zamówieniami po terminie');
  });
});
