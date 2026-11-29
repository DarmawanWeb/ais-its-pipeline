import { ForbiddenError } from '@darmawanweb/ais-its-nest';
import { ApiKeyPrincipal, UserPrincipal } from '@darmawanweb/ais-its-nest/auth';
import { describe, expect, it } from 'vitest';

import { assertMayIngest, PLATFORM_ADMIN_REQUIRED } from './ingest.service.js';

const user = (roles: UserPrincipal['roles']) =>
  new UserPrincipal({
    id: '01900000-0000-7000-8000-000000000001',
    sessionId: '01900000-0000-7000-8000-000000000002',
    orgId: '01900000-0000-7000-8000-000000000003',
    roles,
    email: 'someone@example.com',
    name: 'Someone',
  });

/**
 * Regression (central e2e suite, scenario 1): platform-administrator routes
 * answer `403 PLATFORM_ADMIN_REQUIRED` (spec §5) — the ingestor answered the
 * generic `FORBIDDEN`. `GET /ingest/status` uses the kit's
 * `@RequirePlatformAdmin()` (test/ingestor-rest.int.test.ts); users posting
 * reports get the same code from `assertMayIngest`.
 */
describe('assertMayIngest', () => {
  it('refuses tenant users with PLATFORM_ADMIN_REQUIRED', () => {
    for (const roles of [
      ['org_admin'],
      ['fleet_manager'],
      ['authority'],
      ['viewer'],
    ] as const) {
      let thrown: unknown;
      try {
        assertMayIngest(user(roles));
      } catch (error) {
        thrown = error;
      }
      expect(thrown, roles.join()).toBeInstanceOf(ForbiddenError);
      expect((thrown as ForbiddenError).code, roles.join()).toBe(
        PLATFORM_ADMIN_REQUIRED,
      );
    }
  });

  it('lets platform administrators and API keys through (the guard checks the key scope)', () => {
    expect(() => {
      assertMayIngest(user(['super_admin']));
    }).not.toThrow();
    const key = new ApiKeyPrincipal({
      id: '01900000-0000-7000-8000-000000000004',
      orgId: '01900000-0000-7000-8000-000000000003',
      scopes: ['ais:ingest'],
      name: 'feed',
    });
    expect(() => {
      assertMayIngest(key);
    }).not.toThrow();
  });
});
