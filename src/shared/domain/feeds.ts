import type { AisSource } from '@darmawanweb/ais-its-contracts/domain';

/**
 * The AIS feeds this pipeline runs: the `primary` upstream (all of
 * Indonesia) and the pushers. The contracts' `AisSource` still lists
 * `batam`: positions recorded from the former Batam upstream (removed in
 * 0.2.2) stay readable with that source, but no feed produces it any more,
 * so the ingest status and the traffic counters only report these feeds.
 */
export const AIS_FEEDS = [
  'primary',
  'pusher',
] as const satisfies readonly AisSource[];

export type AisFeed = (typeof AIS_FEEDS)[number];
