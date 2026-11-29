import { setTimeout as sleep } from 'node:timers/promises';

import { EventConsumers } from '@darmawanweb/ais-its-nest/nats';
import {
  testInfra,
  uniqueName,
  waitFor,
} from '@darmawanweb/ais-its-nest/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  PROCESSOR_PINNED_TTL_MS,
  RAW_REPORT_CONSUMER,
} from '../src/apps/processor/pipeline/raw-report.consumer.js';
import { normalizedMessage } from './support/messages.js';
import { startTcpProxy, type TcpProxy } from './support/tcp-proxy.js';
import {
  purgeStreams,
  resetProcessorSchema,
  startIngestor,
  startProcessor,
  startTestAuth,
  type TestAuth,
  type TestIngestor,
  type TestProcessor,
} from './support/test-apps.js';

/** The kit's bound for the default TTL (`pinContactTimeoutMs(30 000)`) [ms]. */
const CONTACT_BOUND_MS = 15_000;

const MMSI = 525007001;

function consumerOf(processor: TestProcessor) {
  const name = `${processor.config.NATS_DURABLE_PREFIX}${RAW_REPORT_CONSUMER}`;
  const runner = processor.app
    .get(EventConsumers)
    .running.find((candidate) => candidate.name === name);
  if (runner === undefined || !('health' in runner))
    throw new Error(`${name} is not running`);
  return runner;
}

async function metricsOf(processor: TestProcessor): Promise<string> {
  return (await processor.app.inject({ url: '/metrics' })).body;
}

/** `aisits_ais_messages_total{outcome="recorded"}` of one instance, all feeds. */
function recordedBy(metrics: string): number {
  let total = 0;
  for (const match of metrics.matchAll(
    /^aisits_ais_messages_total\{[^}]*outcome="recorded"[^}]*\} (\d+)/gm,
  ))
    total += Number(match[1]);
  return total;
}

/**
 * kit 0.3.1 (K1): an active processor cut off from NATS — its TCP link held,
 * no FIN or RST — gives its pin up after `pinContactTimeoutMs` (15 s at the
 * 30 s TTL) with reason `contact_lost`; the standby is pinned once the
 * server's TTL lapses and records every report once; the cut-off instance
 * records nothing more, also after the link is back.
 */
describe('exclusive ais-processor consumer: an active instance cut off from NATS', () => {
  let auth: TestAuth;
  let ingestor: TestIngestor;
  let proxy: TcpProxy;
  let ingestKey: string;
  const prefix = uniqueName('c');
  const processors: TestProcessor[] = [];
  let sent = 0;

  async function ingest(): Promise<void> {
    sent += 1;
    const response = await ingestor.app.inject({
      method: 'POST',
      url: '/api/v2/ingest/ais',
      headers: { 'x-api-key': ingestKey },
      payload: normalizedMessage({
        mmsi: MMSI,
        lat: -7.25 + sent * 0.001,
        lon: 112.8 + sent * 0.001,
        sog: 8,
        cog: 45,
        hdg: 45,
        timestamp: new Date(Date.now() - 120_000 + sent * 10_000),
      }),
    });
    expect(response.statusCode).toBe(202);
  }

  async function positions(pool: TestProcessor['pool']): Promise<number> {
    const { rows } = await pool.query<{ count: string }>(
      'SELECT count(*) AS count FROM positions WHERE mmsi = $1',
      [MMSI],
    );
    return Number(rows[0]?.count ?? 0);
  }

  beforeAll(async () => {
    auth = await startTestAuth();
    ingestKey = auth.apiKey(['ais:ingest']);
    ingestor = await startIngestor(auth);
    await purgeStreams(ingestor.app, ['AIS_RAW', 'AIS_POSITION']);
    const databaseUrl = await resetProcessorSchema();
    proxy = await startTcpProxy(testInfra('nats').nats.url);
    // The first instance reaches NATS through the proxy and becomes active.
    processors.push(
      await startProcessor(auth, databaseUrl, {
        NATS_DURABLE_PREFIX: prefix,
        NATS_URL: proxy.url,
      }),
    );
    const [first] = processors;
    if (first === undefined) throw new Error('no processor');
    // The server pins an instance with its first delivery.
    await ingest();
    await waitFor(async () => (await positions(first.pool)) === 1, {
      timeoutMs: PROCESSOR_PINNED_TTL_MS + 10_000,
      intervalMs: 50,
    });
    expect(consumerOf(first).health().state).toBe('active');
    processors.push(
      await startProcessor(auth, databaseUrl, { NATS_DURABLE_PREFIX: prefix }),
    );
  });

  afterAll(async () => {
    proxy.release();
    for (const processor of processors) await processor.app.close();
    await proxy.close();
    await ingestor.app.close();
    await auth.close();
  });

  it(
    'deactivates with contact_lost, the standby takes over after the TTL, no report is recorded twice',
    async () => {
      const [cut, standby] = processors;
      if (cut === undefined || standby === undefined)
        throw new Error('two processors expected');
      // Let the standby's pull request reach the server.
      await sleep(1_000);
      expect(consumerOf(standby).health().state).not.toBe('active');

      const heldAt = Date.now();
      proxy.hold();
      await waitFor(() => consumerOf(cut).health().state !== 'active', {
        timeoutMs: CONTACT_BOUND_MS + 15_000,
        intervalMs: 100,
      });
      const gaveUpAfter = Date.now() - heldAt;
      process.stdout.write(`pin given up after ${gaveUpAfter} ms held\n`);
      expect(gaveUpAfter).toBeLessThan(CONTACT_BOUND_MS + 12_000);
      expect(await metricsOf(cut)).toMatch(
        /aisits_events_consumer_deactivations_total\{consumer="[^"]*ais-processor",reason="contact_lost"\} 1/,
      );

      // Reports while the link is held: the standby records them once the server moved the pin.
      for (let i = 0; i < 3; i += 1) await ingest();
      await waitFor(async () => (await positions(standby.pool)) === sent, {
        timeoutMs: PROCESSOR_PINNED_TTL_MS + 30_000,
        intervalMs: 100,
      });
      expect(consumerOf(standby).health()).toMatchObject({
        state: 'active',
        standby: false,
      });

      // The link comes back: the cut-off instance stays a standby and records nothing.
      proxy.release();
      await sleep(3_000);
      await ingest();
      await waitFor(async () => (await positions(standby.pool)) === sent, {
        timeoutMs: 15_000,
        intervalMs: 100,
      });
      await sleep(2_000);
      expect(await positions(standby.pool)).toBe(sent);
      expect(consumerOf(cut).health().state).not.toBe('active');
      expect(recordedBy(await metricsOf(cut))).toBe(1);
      expect(recordedBy(await metricsOf(standby))).toBe(sent - 1);
    },
    PROCESSOR_PINNED_TTL_MS * 3 + 60_000,
  );
});
