import type { BBox } from '@darmawanweb/ais-its-contracts/domain';

/** Smallest and largest cell edge of `GET /ais/latest/grid` [km]. */
export const GRID_MIN_CELL_KM = 0.1;
export const GRID_MAX_CELL_KM = 1_000;

/** Cells across the longer side of the area when `cellKm` is not given. */
export const GRID_DEFAULT_CELLS_ACROSS = 64;

/**
 * Most cells one answer holds (the fullest): beyond, the answer says
 * `truncated` (`X-Truncated: true`) while `total` still counts every vessel.
 */
export const GRID_MAX_CELLS = 10_000;

/** Kilometres per degree of latitude (and of longitude at the equator). */
const KM_PER_DEGREE = 111.32;

/** Highest latitude whose longitude scale is used (closer to the poles the cells stop narrowing). */
const MAX_SCALE_LATITUDE = 85;

/** The whole world, the area of a request without `bbox`. */
const WORLD: BBox = [-180, -90, 180, 90];

/** Cell size of a grid in degrees, aligned to multiples of the steps from 0° / 0°. */
export interface GridSteps {
  /** The cell edge used [km] (the requested one, or the default for the area). */
  readonly cellKm: number;
  readonly latStep: number;
  readonly lonStep: number;
}

/** Longitude scale at the centre latitude of an area (`cos φ`, φ capped at 85°). */
function lonScale(minLat: number, maxLat: number): number {
  const centre = Math.min(Math.abs((minLat + maxLat) / 2), MAX_SCALE_LATITUDE);
  return Math.cos((centre * Math.PI) / 180);
}

/**
 * The default cell edge of an area: its longer side (at the centre
 * latitude) over {@link GRID_DEFAULT_CELLS_ACROSS}, within
 * [{@link GRID_MIN_CELL_KM}, {@link GRID_MAX_CELL_KM}], rounded to 0.1 km.
 */
export function defaultCellKm(bbox: BBox | undefined): number {
  const [minLon, minLat, maxLon, maxLat] = bbox ?? WORLD;
  const widthKm = (maxLon - minLon) * KM_PER_DEGREE * lonScale(minLat, maxLat);
  const heightKm = (maxLat - minLat) * KM_PER_DEGREE;
  const cellKm =
    Math.round((Math.max(widthKm, heightKm) / GRID_DEFAULT_CELLS_ACROSS) * 10) /
    10;
  return Math.min(Math.max(cellKm, GRID_MIN_CELL_KM), GRID_MAX_CELL_KM);
}

/**
 * The degree steps of square cells of `cellKm` (default
 * {@link defaultCellKm}) around the centre of `bbox` (the longitude step
 * widens with the cosine of the central latitude, capped at 85°), aligned to
 * a global grid so that a cell keeps its place when the map pans east or
 * west.
 */
export function gridSteps(
  bbox: BBox | undefined,
  cellKm: number | undefined,
): GridSteps {
  const [, minLat, , maxLat] = bbox ?? WORLD;
  const edgeKm = cellKm ?? defaultCellKm(bbox);
  return {
    cellKm: edgeKm,
    latStep: Math.min(edgeKm / KM_PER_DEGREE, 180),
    lonStep: Math.min(edgeKm / (KM_PER_DEGREE * lonScale(minLat, maxLat)), 360),
  };
}
