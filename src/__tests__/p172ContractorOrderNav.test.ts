import { describe, expect, it } from 'vitest';
import { hasContractorOrderScheduleDate } from '../utils/contractors.js';

describe('P172: hasContractorOrderScheduleDate', () => {
  it('zwraca false gdy zamówienie nie ma żadnej poprawnej daty harmonogramu', () => {
    expect(hasContractorOrderScheduleDate({})).toBe(false);
    expect(
      hasContractorOrderScheduleDate({
        orderedAt: '',
        deliveryDueDate: undefined,
        deliveredAt: 'nie-data',
        paidAt: undefined,
        dueDate: undefined,
      })
    ).toBe(false);
  });

  it('zwraca true gdy ustawiona jest dowolna poprawna data (orderedAt, deliveryDueDate, deliveredAt, paidAt, dueDate)', () => {
    expect(hasContractorOrderScheduleDate({ orderedAt: '2026-06-01' })).toBe(true);
    expect(hasContractorOrderScheduleDate({ deliveryDueDate: '2026-06-10' })).toBe(true);
    expect(hasContractorOrderScheduleDate({ deliveredAt: '2026-06-12' })).toBe(true);
    expect(hasContractorOrderScheduleDate({ paidAt: '2026-06-15' })).toBe(true);
    expect(hasContractorOrderScheduleDate({ dueDate: '2026-06-20' })).toBe(true);
  });
});
