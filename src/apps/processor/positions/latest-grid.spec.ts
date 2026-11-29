import { describe, expect, it } from 'vitest';

import { defaultCellKm, GRID_MIN_CELL_KM, gridSteps } from './latest-grid.js';

describe('gridSteps', () => {
  it('makes square cells of cellKm around the centre latitude', () => {
    const equator = gridSteps([100, -5, 120, 5], 111.32);
    expect(equator.latStep).toBeCloseTo(1, 9);
    expect(equator.lonStep).toBeCloseTo(1, 9);
    // At 60° a degree of longitude is half as long: twice the degrees.
    const north = gridSteps([0, 59, 10, 61], 111.32);
    expect(north.latStep).toBeCloseTo(1, 9);
    expect(north.lonStep).toBeCloseTo(2, 6);
  });

  it('caps the steps and the longitude scale near the poles', () => {
    const polar = gridSteps([-180, 80, 180, 90], 1_000);
    expect(Number.isFinite(polar.lonStep)).toBe(true);
    expect(polar.lonStep).toBeLessThanOrEqual(360);
    expect(gridSteps(undefined, 1_000_000)).toMatchObject({
      latStep: 180,
      lonStep: 360,
    });
  });

  it('defaults to about 64 cells across the longer side of the area', () => {
    // The Java Sea viewport: 10° of longitude at -5° ≈ 1109 km.
    const java = gridSteps([105, -8, 115, -3], undefined);
    expect(java.cellKm).toBeCloseTo(17.3, 1);
    expect(defaultCellKm([105, -8, 115, -3])).toBe(java.cellKm);
    // The world (40 075 km at the equator); a harbour: at least GRID_MIN_CELL_KM.
    expect(defaultCellKm(undefined)).toBe(626.2);
    expect(defaultCellKm([112.7, -7.2, 112.7001, -7.1999])).toBe(
      GRID_MIN_CELL_KM,
    );
  });
});
