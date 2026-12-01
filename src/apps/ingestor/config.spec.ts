import { createTestConfig } from '@darmawanweb/ais-its-nest/testing';
import { describe, expect, it } from 'vitest';

import {
  ingestorConfigSchema,
  REMOVED_VARIABLES,
  removedVariableWarnings,
} from './config.js';

const BASE = {
  NATS_URL: 'nats://127.0.0.1:4222',
  AUTH_INTERNAL_URL: 'http://127.0.0.1:3001',
  INTERNAL_TOKEN: 'test-internal-token-0123456789',
};

describe('ingestor configuration', () => {
  it('knows the primary upstream only: the Batam upstream was removed (0.2.2)', () => {
    const config = createTestConfig(ingestorConfigSchema, {
      ...BASE,
      AIS_PRIMARY_URL: 'wss://ais.example.org',
      AIS_BATAM_URL: 'wss://batam.example.org',
    });
    expect(config.AIS_PRIMARY_URL).toBe('wss://ais.example.org');
    // A leftover variable neither fails the start nor configures anything.
    expect(config).not.toHaveProperty('AIS_BATAM_URL');
  });

  it('warns about removed variables that are still set', () => {
    expect(Object.keys(REMOVED_VARIABLES)).toEqual(['AIS_BATAM_URL']);
    expect(removedVariableWarnings({})).toEqual([]);
    expect(removedVariableWarnings({ AIS_BATAM_URL: '  ' })).toEqual([]);
    const [warning, ...rest] = removedVariableWarnings({
      AIS_BATAM_URL: 'wss://batam.example.org',
    });
    expect(rest).toEqual([]);
    expect(warning).toContain('AIS_BATAM_URL is set but no longer used');
    expect(warning).toContain('AIS_PRIMARY_URL');
    // The value (it may carry credentials) is never logged.
    expect(warning).not.toContain('batam.example.org');
  });
});
