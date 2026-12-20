import { describe, expect, it } from 'vitest';
import { computeHorizontalWheelDelta } from '../utils/ganttWheel.js';

describe('P131: computeHorizontalWheelDelta', () => {
  const base = {
    scrollLeft: 200,
    scrollWidth: 2000,
    clientWidth: 1000,
  };

  it('przesuwa poziomo w przód i w tył dla deltaX (touchpad / kółko poziome)', () => {
    const right = computeHorizontalWheelDelta({ ...base, deltaX: 120, deltaY: 0 });
    expect(right).toEqual({
      deltaLeft: 120,
      nextScrollLeft: 320,
      verticalDeltaPx: 0,
      shouldPreventDefault: true,
    });

    const left = computeHorizontalWheelDelta({ ...base, deltaX: -80, deltaY: 0 });
    expect(left).toEqual({
      deltaLeft: -80,
      nextScrollLeft: 120,
      verticalDeltaPx: 0,
      shouldPreventDefault: true,
    });
  });

  it('przekłada Shift + kółko (deltaY) na przewijanie poziome w obie strony', () => {
    const forward = computeHorizontalWheelDelta({
      ...base,
      deltaX: 0,
      deltaY: 150,
      shiftKey: true,
    });
    expect(forward).toEqual({
      deltaLeft: 150,
      nextScrollLeft: 350,
      verticalDeltaPx: 0,
      shouldPreventDefault: true,
    });

    const backward = computeHorizontalWheelDelta({
      ...base,
      deltaX: 0,
      deltaY: -100,
      shiftKey: true,
    });
    expect(backward).toEqual({
      deltaLeft: -100,
      nextScrollLeft: 100,
      verticalDeltaPx: 0,
      shouldPreventDefault: true,
    });
  });

  it('nie dubluje przesunięcia gdy system już zamienił Shift + kółko na deltaX', () => {
    const res = computeHorizontalWheelDelta({
      ...base,
      deltaX: 120,
      deltaY: 100,
      shiftKey: true,
    });
    expect(res.deltaLeft).toBe(120);
    expect(res.nextScrollLeft).toBe(320);
    expect(res.shouldPreventDefault).toBe(true);
  });

  it('zostawia zwykłe pionowe kółko (deltaX === 0 bez Shift) bez zmian i nie blokuje domyślnego przewijania', () => {
    const res = computeHorizontalWheelDelta({ ...base, deltaX: 0, deltaY: 180 });
    expect(res).toEqual({
      deltaLeft: 0,
      nextScrollLeft: 200,
      verticalDeltaPx: 0,
      shouldPreventDefault: false,
    });
  });

  it('zachowuje składową pionową przy ukośnym geście touchpada bez Shift', () => {
    const res = computeHorizontalWheelDelta({ ...base, deltaX: 90, deltaY: 45 });
    expect(res).toEqual({
      deltaLeft: 90,
      nextScrollLeft: 290,
      verticalDeltaPx: 45,
      shouldPreventDefault: true,
    });
  });

  it('blokuje preventDefault tylko gdy scrollLeft faktycznie się zmienia (brzegi i brak przepełnienia)', () => {
    // Na lewym brzegu przy ruchu w lewo
    expect(
      computeHorizontalWheelDelta({
        ...base,
        scrollLeft: 0,
        deltaX: -100,
        deltaY: 0,
      }).shouldPreventDefault
    ).toBe(false);

    // Na prawym brzegu przy ruchu w prawo
    expect(
      computeHorizontalWheelDelta({
        ...base,
        scrollLeft: 1000,
        deltaX: 100,
        deltaY: 0,
      }).shouldPreventDefault
    ).toBe(false);

    // Ograniczenie do maxScrollLeft gdy krok przekracza krawędź
    const clamped = computeHorizontalWheelDelta({
      ...base,
      scrollLeft: 960,
      deltaX: 100,
      deltaY: 0,
    });
    expect(clamped).toEqual({
      deltaLeft: 40,
      nextScrollLeft: 1000,
      verticalDeltaPx: 0,
      shouldPreventDefault: true,
    });

    // Brak przepełnienia poziomego
    expect(
      computeHorizontalWheelDelta({
        scrollLeft: 0,
        scrollWidth: 900,
        clientWidth: 1000,
        deltaX: 100,
        deltaY: 0,
      }).shouldPreventDefault
    ).toBe(false);
  });

  it('obsługuje deltaMode w liniach i stronach oraz ignoruje zoom (ctrlKey / metaKey)', () => {
    const lines = computeHorizontalWheelDelta({
      ...base,
      deltaX: 0,
      deltaY: 3,
      deltaMode: 1,
      lineHeightPx: 20,
      shiftKey: true,
    });
    expect(lines.deltaLeft).toBe(60);

    const pages = computeHorizontalWheelDelta({
      ...base,
      deltaX: 0.5,
      deltaY: 0,
      deltaMode: 2,
      pageSizePx: 800,
    });
    expect(pages.deltaLeft).toBe(400);

    expect(
      computeHorizontalWheelDelta({
        ...base,
        deltaX: 100,
        deltaY: 0,
        ctrlKey: true,
      }).shouldPreventDefault
    ).toBe(false);

    expect(
      computeHorizontalWheelDelta({
        ...base,
        deltaX: 0,
        deltaY: 100,
        shiftKey: true,
        metaKey: true,
      }).shouldPreventDefault
    ).toBe(false);
  });
});
