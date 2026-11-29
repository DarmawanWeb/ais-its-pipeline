import type { AisSource, BBox } from '@darmawanweb/ais-its-contracts/domain';
import {
  type Database,
  geographyIntersectsBBox,
  InjectDb,
} from '@darmawanweb/ais-its-nest/db';
import { Injectable } from '@nestjs/common';
import { and, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm';

import * as schema from '../db/schema.js';
import type {
  LatestGridCell,
  TrackPoint,
  VesselLatest,
} from './positions.model.js';

const { positions, positions1m, vesselLatest, vesselRefs } = schema;

/** Filters of the latest positions. */
export interface LatestFilter {
  /** Latest position at or after this time; `undefined` = any age. */
  readonly since: Date | undefined;
  readonly bbox: BBox | undefined;
  /** Only these vessels (`undefined` = all). */
  readonly mmsis?: readonly number[] | undefined;
  readonly limit: number;
}

/** Filters of {@link PositionsRepository.latestGrid}. */
export interface LatestGridFilter {
  readonly bbox: BBox | undefined;
  readonly since: Date;
  readonly latStep: number;
  readonly lonStep: number;
  /** Cells read beyond this one tell the answer is truncated: `maxCells + 1` are read. */
  readonly maxCells: number;
}

/** A time range of one vessel, with a row limit. */
export interface TrackRange {
  readonly mmsi: number;
  readonly from: Date;
  readonly to: Date;
  readonly limit: number;
}

const latestColumns = {
  mmsi: vesselLatest.mmsi,
  time: vesselLatest.time,
  lat: vesselLatest.lat,
  lon: vesselLatest.lon,
  sog: vesselLatest.sog,
  cog: vesselLatest.cog,
  hdg: vesselLatest.hdg,
  navstatus: vesselLatest.navstatus,
  predNavstatus: vesselLatest.predNavstatus,
  source: vesselLatest.source,
  vesselId: vesselRefs.vesselId,
  vesselName: vesselRefs.name,
  typeCode: vesselRefs.typeCode,
};

/** A row of {@link latestColumns} (the FLEET columns are null without a projection row). */
interface LatestRow {
  readonly mmsi: number;
  readonly time: Date;
  readonly lat: number;
  readonly lon: number;
  readonly sog: number;
  readonly cog: number;
  readonly hdg: number;
  readonly navstatus: number;
  readonly predNavstatus: number;
  readonly source: AisSource;
  readonly vesselId: string | null;
  readonly vesselName: string | null;
  readonly typeCode: string | null;
}

function toLatest(row: LatestRow): VesselLatest {
  return {
    mmsi: row.mmsi,
    time: row.time,
    lat: row.lat,
    lon: row.lon,
    sog: row.sog,
    cog: row.cog,
    hdg: row.hdg,
    navstatus: row.navstatus,
    predictedNavstatus: row.predNavstatus === 1 ? 1 : 0,
    source: row.source,
    vessel:
      row.vesselId === null || row.vesselName === null
        ? null
        : { id: row.vesselId, name: row.vesselName, typeCode: row.typeCode },
  };
}

/** Read side of the AIS data (shared across tenants, spec §8.5). */
@Injectable()
export class PositionsRepository {
  constructor(@InjectDb() private readonly db: Database<typeof schema>) {}

  /**
   * Latest positions, newest first (GiST index on `geom::geometry` for the
   * bbox, the primary key for `mmsis`).
   */
  async latest(filter: LatestFilter): Promise<VesselLatest[]> {
    const rows = await this.db
      .select(latestColumns)
      .from(vesselLatest)
      .leftJoin(vesselRefs, eq(vesselRefs.mmsi, vesselLatest.mmsi))
      .where(
        and(
          filter.since === undefined
            ? undefined
            : gte(vesselLatest.time, filter.since),
          filter.mmsis === undefined
            ? undefined
            : inArray(vesselLatest.mmsi, [...filter.mmsis]),
          filter.bbox === undefined
            ? undefined
            : geographyIntersectsBBox(vesselLatest.geom, filter.bbox),
        ),
      )
      .orderBy(desc(vesselLatest.time))
      .limit(filter.limit);
    return rows.map(toLatest);
  }

  /**
   * Latest positions counted per cell of a `latStep` × `lonStep` degree grid
   * (cell = `floor(lon / lonStep)`, `floor(lat / latStep)`): the mean
   * position of the cell's vessels and its most recently seen MMSI, the
   * fullest `maxCells + 1` cells first, and the number of vessels counted
   * over all cells.
   */
  async latestGrid(
    filter: LatestGridFilter,
  ): Promise<{ cells: LatestGridCell[]; total: number }> {
    const conditions = and(
      gte(vesselLatest.time, filter.since),
      filter.bbox === undefined
        ? undefined
        : geographyIntersectsBBox(vesselLatest.geom, filter.bbox),
    );
    // node-postgres hands bigint and numeric results over as strings.
    const { rows } = await this.db.execute<{
      count: number | string;
      lat: number | string;
      lon: number | string;
      mmsi: number | string;
      total: number | string;
    }>(sql`
      WITH cells AS (
        SELECT count(*)::integer AS count,
               avg(cell.lat)::float8 AS lat,
               avg(cell.lon)::float8 AS lon,
               (array_agg(cell.mmsi ORDER BY cell.time DESC, cell.mmsi))[1] AS mmsi
        FROM (
          SELECT ${vesselLatest.mmsi} AS mmsi, ${vesselLatest.time} AS time,
                 ${vesselLatest.lat} AS lat, ${vesselLatest.lon} AS lon,
                 floor(${vesselLatest.lon} / ${filter.lonStep}::float8) AS gx,
                 floor(${vesselLatest.lat} / ${filter.latStep}::float8) AS gy
          FROM ${vesselLatest}
          WHERE ${conditions ?? sql`true`}
        ) AS cell
        GROUP BY cell.gx, cell.gy
      )
      SELECT count, lat, lon, mmsi, sum(count) OVER ()::bigint AS total
      FROM cells
      ORDER BY count DESC, mmsi
      LIMIT ${filter.maxCells + 1}`);
    const total = rows[0] === undefined ? 0 : Number(rows[0].total);
    // The total of the cells read covers every cell: the window runs before LIMIT.
    return {
      total,
      cells: rows.map((row) => ({
        count: Number(row.count),
        lat: Number(row.lat),
        lon: Number(row.lon),
        mmsi: Number(row.mmsi),
      })),
    };
  }

  async latestOf(mmsi: number): Promise<VesselLatest | null> {
    const [row] = await this.db
      .select(latestColumns)
      .from(vesselLatest)
      .leftJoin(vesselRefs, eq(vesselRefs.mmsi, vesselLatest.mmsi))
      .where(eq(vesselLatest.mmsi, mmsi))
      .limit(1);
    return row === undefined ? null : toLatest(row);
  }

  /** The newest `limit` raw positions of the range, in time order. */
  async rawTrack(range: TrackRange): Promise<TrackPoint[]> {
    const rows = await this.db
      .select({
        time: positions.time,
        lat: sql<number>`ST_Y(${positions.geom}::geometry)`,
        lon: sql<number>`ST_X(${positions.geom}::geometry)`,
        sog: positions.sog,
        cog: positions.cog,
        hdg: positions.hdg,
        navstatus: positions.navstatus,
        predNavstatus: positions.predNavstatus,
        source: positions.source,
      })
      .from(positions)
      .where(
        and(
          eq(positions.mmsi, range.mmsi),
          gte(positions.time, range.from),
          lte(positions.time, range.to),
        ),
      )
      .orderBy(desc(positions.time))
      .limit(range.limit);
    return rows.reverse().map(({ predNavstatus, ...row }) => ({
      ...row,
      predictedNavstatus: predNavstatus === 1 ? 1 : 0,
    }));
  }

  /** The newest `limit` one-minute buckets of the range (continuous aggregate, real-time), in time order. */
  async minuteTrack(range: TrackRange): Promise<TrackPoint[]> {
    const rows = await this.db
      .select({
        time: positions1m.bucket,
        lat: sql<number>`ST_Y(${positions1m.geom}::geometry)`,
        lon: sql<number>`ST_X(${positions1m.geom}::geometry)`,
        sog: positions1m.sog,
        sogAvg: positions1m.sogAvg,
        sogMax: positions1m.sogMax,
        cog: positions1m.cog,
        hdg: positions1m.hdg,
        navstatus: positions1m.navstatus,
        predNavstatus: positions1m.predNavstatus,
        source: positions1m.source,
        samples: positions1m.samples,
      })
      .from(positions1m)
      .where(
        and(
          eq(positions1m.mmsi, range.mmsi),
          gte(positions1m.bucket, range.from),
          lte(positions1m.bucket, range.to),
        ),
      )
      .orderBy(desc(positions1m.bucket))
      .limit(range.limit);
    return rows
      .reverse()
      .map(({ predNavstatus, samples, sogAvg, sogMax, ...row }) => ({
        ...row,
        predictedNavstatus: predNavstatus === 1 ? 1 : 0,
        minute: { samples, sogAvg, sogMax },
      }));
  }
}
