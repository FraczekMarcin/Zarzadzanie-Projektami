import { describe, expect, it } from 'vitest';
import {
  createKeyedWriteQueue,
  detectOrderConflict,
  extractOrderEditableValues,
  normalizeOrderFieldValue,
} from '../utils/projectWriteQueue';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('createKeyedWriteQueue', () => {
  it('wykonuje zadania dla tego samego projektu ściśle sekwencyjnie', async () => {
    const queue = createKeyedWriteQueue();
    const events: string[] = [];
    const gate1 = deferred<void>();
    const gate2 = deferred<void>();

    const p1 = queue.enqueue('proj-1', async () => {
      events.push('start-1');
      expect(queue.hasPending('proj-1')).toBe(true);
      expect(queue.getPendingCount('proj-1')).toBe(2);
      expect(queue.hasQueuedAfterCurrent('proj-1')).toBe(true);
      await gate1.promise;
      events.push('end-1');
      return 'r1';
    });

    const p2 = queue.enqueue('proj-1', async () => {
      events.push('start-2');
      expect(queue.getPendingCount('proj-1')).toBe(1);
      expect(queue.hasQueuedAfterCurrent('proj-1')).toBe(false);
      await gate2.promise;
      events.push('end-2');
      return 'r2';
    });

    await Promise.resolve();
    expect(events).toEqual(['start-1']);

    gate1.resolve();
    expect(await p1).toBe('r1');
    await Promise.resolve();
    expect(events).toEqual(['start-1', 'end-1', 'start-2']);

    gate2.resolve();
    expect(await p2).toBe('r2');
    expect(events).toEqual(['start-1', 'end-1', 'start-2', 'end-2']);
    expect(queue.hasPending('proj-1')).toBe(false);
    expect(queue.getPendingCount('proj-1')).toBe(0);
  });

  it('uruchamia kolejne zadanie po odrzuceniu poprzedniego i nie blokuje innych projektów', async () => {
    const queue = createKeyedWriteQueue();
    const order: string[] = [];
    const slowA = deferred<void>();

    const pa1 = queue.enqueue('proj-a', async () => {
      order.push('a1-start');
      await slowA.promise;
      throw new Error('boom');
    });

    const pa2 = queue.enqueue('proj-a', async () => {
      order.push('a2-run');
      return 42;
    });

    const pb1 = queue.enqueue('proj-b', async () => {
      order.push('b1-run');
      return 'ok-b';
    });

    expect(await pb1).toBe('ok-b');
    expect(order).toEqual(['a1-start', 'b1-run']);

    slowA.resolve();
    await expect(pa1).rejects.toThrow('boom');
    expect(await pa2).toBe(42);
    expect(order).toEqual(['a1-start', 'b1-run', 'a2-run']);
    expect(queue.hasPending('proj-a')).toBe(false);
    expect(queue.hasPending('proj-b')).toBe(false);
  });
});

describe('extractOrderEditableValues i detectOrderConflict', () => {
  it('wyciąga wyłącznie dozwolone pola zamówienia i pomija pola finansowe oraz nieznane klucze', () => {
    const extracted = extractOrderEditableValues(
      {
        orderStatus: 'in_progress',
        deliveryDueDate: '  2026-12-20  ',
        remindersMuted: undefined,
        amountNet: 5000,
        amountGross: 6150,
        invoiceNumber: 'FV/1/2026',
        unknownKey: 'secret',
      },
      ['orderStatus', 'deliveryDueDate', 'amountNet', 'unknownKey']
    );

    expect(extracted).toEqual({
      orderStatus: 'in_progress',
      deliveryDueDate: '2026-12-20',
    });
    expect(Object.prototype.hasOwnProperty.call(extracted, 'amountNet')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(extracted, 'unknownKey')).toBe(false);
  });

  it('zwraca brak konfliktu, gdy na serwerze zmieniło się inne pole projektu', () => {
    const res = detectOrderConflict(
      { orderStatus: 'ordered', deliveryDueDate: '2026-12-10', remindersMuted: false },
      { deliveryDueDate: '2026-12-18' },
      { deliveryDueDate: '2026-12-10' }
    );
    expect(res.hasRealConflict).toBe(false);
    expect(res.conflictingFields).toEqual([]);
  });

  it('wykrywa prawdziwy konflikt, gdy edytowane pole zmieniło się na serwerze lub brakuje go w odpowiedzi', () => {
    const changed = detectOrderConflict(
      { orderStatus: 'ordered', deliveryDueDate: '2026-12-10', remindersMuted: false },
      { orderStatus: 'in_progress' },
      { orderStatus: 'delivered' }
    );
    expect(changed.hasRealConflict).toBe(true);
    expect(changed.conflictingFields).toEqual([
      {
        field: 'orderStatus',
        baselineValue: 'ordered',
        clientValue: 'in_progress',
        serverValue: 'delivered',
      },
    ]);

    const missing = detectOrderConflict(
      { deliveryDueDate: '2026-12-10' },
      { deliveryDueDate: '2026-12-15' },
      {}
    );
    expect(missing.hasRealConflict).toBe(true);
    expect(missing.conflictingFields[0].field).toBe('deliveryDueDate');
  });

  it('normalizuje puste wartości tekstowe do null oraz remindersMuted do boolean', () => {
    expect(normalizeOrderFieldValue('deliveryDueDate', '')).toBeNull();
    expect(normalizeOrderFieldValue('deliveryDueDate', '   ')).toBeNull();
    expect(normalizeOrderFieldValue('deliveryDueDate', undefined)).toBeNull();
    expect(normalizeOrderFieldValue('remindersMuted', undefined)).toBe(false);
    expect(normalizeOrderFieldValue('remindersMuted', true)).toBe(true);
  });
});
