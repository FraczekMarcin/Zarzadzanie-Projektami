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
    const px = computeHorizontalWheelDelta({
      ...base,
      deltaX: 90,
      deltaY: 0,
      deltaMode: 0,
    });
    expect(px.deltaLeft).toBe(90);

    const linesDefault = computeHorizontalWheelDelta({
      ...base,
      deltaX: 3,
      deltaY: 0,
      deltaMode: 1,
    });
    expect(linesDefault.deltaLeft).toBe(48);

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

    const pagesDefaultClientWidth = computeHorizontalWheelDelta({
      ...base,
      scrollLeft: 400,
      deltaX: -0.25,
      deltaY: 0,
      deltaMode: 2,
    });
    expect(pagesDefaultClientWidth.deltaLeft).toBe(-250);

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

  it('P134: przesuwa poziomo dla niezerowego deltaX nawet gdy |deltaX| < |deltaY| bez Shift', () => {
    const res = computeHorizontalWheelDelta({
      ...base,
      deltaX: -24,
      deltaY: 160,
      shiftKey: false,
    });
    expect(res).toEqual({
      deltaLeft: -24,
      nextScrollLeft: 176,
      verticalDeltaPx: 160,
      shouldPreventDefault: true,
    });
  });

  it('P134: obsługuje starsze pola wheelDeltaX i Firefox axis/detail gdy deltaX === 0', () => {
    // Blink/WebKit: znak wheelDeltaX jest odwrócony względem deltaX
    const legacyRight = computeHorizontalWheelDelta({
      ...base,
      deltaX: 0,
      deltaY: 0,
      wheelDeltaX: -120,
    });
    expect(legacyRight).toEqual({
      deltaLeft: 120,
      nextScrollLeft: 320,
      verticalDeltaPx: 0,
      shouldPreventDefault: true,
    });

    const legacyLeft = computeHorizontalWheelDelta({
      ...base,
      deltaX: 0,
      deltaY: 0,
      wheelDeltaX: 120,
    });
    expect(legacyLeft).toEqual({
      deltaLeft: -120,
      nextScrollLeft: 80,
      verticalDeltaPx: 0,
      shouldPreventDefault: true,
    });

    // Nie nadpisuje niezerowego deltaX
    const prefersDeltaX = computeHorizontalWheelDelta({
      ...base,
      deltaX: 60,
      deltaY: 0,
      wheelDeltaX: -120,
    });
    expect(prefersDeltaX.deltaLeft).toBe(60);

    // Firefox HORIZONTAL_AXIS (1) + detail (linie)
    const firefoxHorizontal = computeHorizontalWheelDelta({
      ...base,
      deltaX: 0,
      deltaY: 0,
      axis: 1,
      detail: 3,
      lineHeightPx: 16,
    });
    expect(firefoxHorizontal).toEqual({
      deltaLeft: 48,
      nextScrollLeft: 248,
      verticalDeltaPx: 0,
      shouldPreventDefault: true,
    });

    // Zwykła oś pionowa (axis === 2) pozostaje bez zmian
    const firefoxVertical = computeHorizontalWheelDelta({
      ...base,
      deltaX: 0,
      deltaY: 120,
      axis: 2,
      detail: 3,
    });
    expect(firefoxVertical).toEqual({
      deltaLeft: 0,
      nextScrollLeft: 200,
      verticalDeltaPx: 0,
      shouldPreventDefault: false,
    });
  });
});
