import { describe, expect, it } from 'vitest';
import type { ProjectDeliverable, TemplateDeliverableBlueprint } from '../types/index.js';
import { DELIVERABLE_LIMITS, getDeliverablesSummary } from '../utils/deliverables.js';
import {
  addDeliverableItem,
  addDeliverableSubitem,
  addTemplateDeliverableSubitem,
  applyLocalDeliverableDoneCopies,
  buildNextSubitemDraft,
  computeDeliverablePercent,
  countTotalDeliverableEntries,
  countTotalTemplateDeliverableEntries,
  formatDeliverableProgressText,
  getDeliverableCompletionStatus,
  moveDeliverableItem,
  moveDeliverableSubitem,
  moveTemplateDeliverableSubitem,
  removeDeliverableItem,
  removeDeliverableSubitem,
  removeTemplateDeliverableSubitem,
  sanitizeTemplateDeliverablesForSave,
  updateDeliverableItemFields,
  updateDeliverableSubitemFields,
  updateTemplateDeliverableSubitem,
  validateDeliverableNumericDoneCopies,
  validateNewDeliverableDraft,
  validateNewSubitemDraft,
} from '../utils/deliverablesUi.js';

describe('P108 — pomocniki interfejsu elementów do odbioru (deliverablesUi)', () => {
  it('formatDeliverableProgressText, getDeliverableCompletionStatus i computeDeliverablePercent liczą spójnie', () => {
    expect(formatDeliverableProgressText(3, 6, 'egz.')).toBe('Wykonano 3 z 6 egz.');
    expect(formatDeliverableProgressText(10, 4, '')).toBe('Wykonano 4 z 4 egz.');

    expect(getDeliverableCompletionStatus(0, 6)).toBe('none');
    expect(getDeliverableCompletionStatus(3, 6)).toBe('partial');
    expect(getDeliverableCompletionStatus(6, 6)).toBe('done');

    expect(computeDeliverablePercent(0, 0)).toBe(0);
    expect(computeDeliverablePercent(3, 6)).toBe(50);
    expect(computeDeliverablePercent(6, 6)).toBe(100);
  });

  it('walidacja pól przestrzega DELIVERABLE_LIMITS dla elementów, podkategorii i liczby wykonanych', () => {
    const emptyName = validateNewDeliverableDraft({
      name: '   ',
      copies: 2,
      unit: 'egz.',
      currentItemsCount: 0,
      currentTotalEntries: 0,
    });
    expect(emptyName).toEqual({
      ok: false,
      field: 'name',
      error: 'Podaj nazwę elementu do odbioru.',
    });

    const tooLongName = validateNewDeliverableDraft({
      name: 'X'.repeat(DELIVERABLE_LIMITS.nameMax + 1),
      copies: 2,
      unit: 'egz.',
      currentItemsCount: 0,
      currentTotalEntries: 0,
    });
    expect(tooLongName.ok).toBe(false);
    if (!tooLongName.ok) expect(tooLongName.field).toBe('name');

    const badCopies = validateNewSubitemDraft({
      name: 'Wydruk kolor',
      copies: 0,
      unit: 'egz.',
      currentSubitemsCount: 0,
      currentTotalEntries: 1,
    });
    expect(badCopies.ok).toBe(false);
    if (!badCopies.ok) expect(badCopies.field).toBe('copies');

    const overSubLimit = validateNewSubitemDraft({
      name: 'Podkategoria',
      copies: 1,
      unit: 'egz.',
      currentSubitemsCount: DELIVERABLE_LIMITS.maxSubitemsPerItem,
      currentTotalEntries: DELIVERABLE_LIMITS.maxSubitemsPerItem + 1,
    });
    expect(overSubLimit.ok).toBe(false);
    if (!overSubLimit.ok) expect(overSubLimit.field).toBe('limit');

    const overTotalLimit = validateNewDeliverableDraft({
      name: 'Pozycja',
      copies: 1,
      unit: 'egz.',
      currentItemsCount: 10,
      currentTotalEntries: DELIVERABLE_LIMITS.maxTotalEntries,
    });
    expect(overTotalLimit.ok).toBe(false);
    if (!overTotalLimit.ok) expect(overTotalLimit.field).toBe('limit');

    expect(validateDeliverableNumericDoneCopies('3', 6)).toEqual({ ok: true, value: 3 });
    expect(validateDeliverableNumericDoneCopies('7', 6).ok).toBe(false);
    expect(validateDeliverableNumericDoneCopies('2.5', 6).ok).toBe(false);
  });

  it('CRUD elementów i podkategorii utrzymuje pochodne sumy rodzica oraz bezpiecznie przechodzi na liść po usunięciu ostatniej podkategorii', () => {
    let list: ProjectDeliverable[] = [];
    list = addDeliverableItem(list, { name: 'Projekt budowlany', copies: 2, unit: 'egz.' });
    list = addDeliverableItem(list, { name: 'Mapa PZT', copies: 1, unit: 'kpl.' });
    expect(list).toHaveLength(2);

    const pbId = list[0].id;
    list = addDeliverableSubitem(list, pbId, { name: 'Wydruk kolor', copies: 4, unit: 'egz.' });
    list = addDeliverableSubitem(list, pbId, { name: 'Wydruk czarno-biały', copies: 2, unit: 'egz.' });
    expect(list[0].copies).toBe(6);
    expect(list[0].doneCopies).toBe(0);
    expect(countTotalDeliverableEntries(list)).toBe(4);

    // Częściowe wykonanie podkategorii 1 (3 z 4)
    const sub1Id = list[0].subitems![0].id;
    const sub2Id = list[0].subitems![1].id;
    list = applyLocalDeliverableDoneCopies(list, pbId, 3, 'Anna Projektant', sub1Id, '2026-06-01T10:00:00.000Z');
    expect(list[0].doneCopies).toBe(3);
    expect(list[0].isDone).toBe(false);
    expect(getDeliverablesSummary(list).copiesDone).toBe(3);
    expect(getDeliverablesSummary(list).copiesTotal).toBe(7);

    // Zwiększenie ilości egzemplarzy na podkategorii i zmiana kolejności
    list = updateDeliverableSubitemFields(list, pbId, sub1Id, { copies: 5 });
    expect(list[0].copies).toBe(7);
    list = moveDeliverableSubitem(list, pbId, 0, 1);
    expect(list[0].subitems![0].id).toBe(sub2Id);

    // Pełne wykonanie obu podkategorii -> rodzic oznaczony jako wykonany
    list = applyLocalDeliverableDoneCopies(list, pbId, 5, 'Anna Projektant', sub1Id, '2026-06-01T10:05:00.000Z');
    list = applyLocalDeliverableDoneCopies(list, pbId, 2, 'Anna Projektant', sub2Id, '2026-06-01T10:06:00.000Z');
    expect(list[0].isDone).toBe(true);
    expect(list[0].doneCopies).toBe(7);
    expect(list[0].doneBy).toBe('Anna Projektant');

    // Przesunięcie elementów głównych
    list = moveDeliverableItem(list, 0, 1);
    expect(list[1].id).toBe(pbId);

    // Aktualizacja pól na elemencie z podkategoriami zachowuje sumę podkategorii
    list = updateDeliverableItemFields(list, pbId, { name: 'Projekt budowlany (PB)', copies: 99 });
    expect(list[1].name).toBe('Projekt budowlany (PB)');
    expect(list[1].copies).toBe(7);

    // Usunięcie obu podkategorii przywraca czysty element liściasty bez błędnych doneCopies
    list = removeDeliverableSubitem(list, pbId, sub1Id);
    list = removeDeliverableSubitem(list, pbId, sub2Id);
    expect(list[1].subitems).toBeUndefined();
    expect(list[1].doneCopies).toBe(0);
    expect(list[1].isDone).toBe(false);

    list = removeDeliverableItem(list, pbId);
    expect(list).toHaveLength(1);
  });

  it('pomocniki szablonów obsługują podkategorie, wyliczają sumę copies i czyszczą dane przed zapisem', () => {
    let blueprints: TemplateDeliverableBlueprint[] = [
      { id: 'td-1', name: 'Projekt techniczny', copies: 3, unit: 'egz.' },
    ];
    blueprints = addTemplateDeliverableSubitem(blueprints, 'td-1', {
      name: 'Część architektoniczna',
      copies: 4,
      unit: 'egz.',
    });
    blueprints = addTemplateDeliverableSubitem(blueprints, 'td-1', {
      name: 'Część konstrukcyjna',
      copies: 2,
      unit: 'egz.',
    });
    expect(blueprints[0].copies).toBe(6);
    expect(countTotalTemplateDeliverableEntries(blueprints)).toBe(3);

    const firstSubId = blueprints[0].subitems![0].id;
    blueprints = updateTemplateDeliverableSubitem(blueprints, 'td-1', firstSubId, { copies: 5 });
    expect(blueprints[0].copies).toBe(7);

    blueprints = moveTemplateDeliverableSubitem(blueprints, 'td-1', 0, 1);
    expect(blueprints[0].subitems![1].id).toBe(firstSubId);

    const sanitized = sanitizeTemplateDeliverablesForSave([
      ...blueprints,
      { id: 'td-empty', name: '   ', copies: 2, unit: 'egz.' },
    ]);
    expect(sanitized).toHaveLength(1);
    expect(sanitized[0].copies).toBe(7);
    expect(sanitized[0].subitems).toHaveLength(2);

    blueprints = removeTemplateDeliverableSubitem(blueprints, 'td-1', firstSubId);
    expect(blueprints[0].copies).toBe(2);
    expect(blueprints[0].subitems).toHaveLength(1);
  });

  it('P114: buildNextSubitemDraft i updateDeliverableItemFields obsługują baseCopies oraz trancheId', () => {
    let list: ProjectDeliverable[] = addDeliverableItem([], {
      name: 'Projekt wykonawczy',
      copies: 5,
      unit: 'kpl.',
    });
    const itemId = list[0].id;

    // Pierwsza podkategoria dziedziczy copies elementu nadrzędnego
    const draft1 = buildNextSubitemDraft(list[0]);
    expect(draft1).toEqual({ name: 'Podkategoria 1', copies: 5, unit: 'kpl.' });
    list = addDeliverableSubitem(list, itemId, draft1);
    expect(list[0].baseCopies).toBe(5);
    expect(list[0].copies).toBe(5);

    // Kolejna podkategoria dostaje "Podkategoria 2" i baseCopies = 5
    const draft2 = buildNextSubitemDraft(list[0]);
    expect(draft2).toEqual({ name: 'Podkategoria 2', copies: 5, unit: 'kpl.' });

    // Zmiana baseCopies i trancheId
    list = updateDeliverableItemFields(list, itemId, { baseCopies: 8, trancheId: 'tr-1' });
    expect(list[0].baseCopies).toBe(8);
    expect(list[0].trancheId).toBe('tr-1');
    expect(buildNextSubitemDraft(list[0])).toEqual({
      name: 'Podkategoria 2',
      copies: 8,
      unit: 'kpl.',
    });

    // Wyczyszczenie baseCopies i trancheId
    list = updateDeliverableItemFields(list, itemId, { baseCopies: undefined, trancheId: '' });
    expect(list[0].baseCopies).toBeUndefined();
    expect(list[0].trancheId).toBeUndefined();
    expect(buildNextSubitemDraft(list[0])).toEqual({
      name: 'Podkategoria 2',
      copies: 5,
      unit: 'kpl.',
    });
  });
});
