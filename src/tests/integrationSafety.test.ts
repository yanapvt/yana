import { describe, expect, it } from 'vitest';
import { integrationSafetyErrors } from '../../scripts/integration-safety.js';

const safe = {
  YANA_INTEGRATION_ISOLATED: 'true', POSTGRES_HOST: 'yana-candidate-phase03-postgres',
  POSTGRES_PORT: '5432', POSTGRES_USER: 'yana_candidate', POSTGRES_DB: 'yana_candidate_test',
  REDIS_HOST: 'yana-candidate-phase03-redis', REDIS_PORT: '6379', REDIS_DB: '1',
};

describe('integration target safety', () => {
  it('accepts the explicitly designated isolated endpoints', () => {
    expect(integrationSafetyErrors(safe)).toEqual([]);
  });
  it.each([
    { YANA_INTEGRATION_ISOLATED: undefined }, { POSTGRES_HOST: 'external.example' },
    { POSTGRES_PORT: '5433' }, { POSTGRES_DB: 'other_test' }, { POSTGRES_USER: 'postgres' },
    { REDIS_HOST: 'external.example' }, { REDIS_PORT: '6380' }, { REDIS_DB: '0' },
    { UPSTASH_REDIS_REST_URL: 'https://external.example' }, { UPSTASH_REDIS_REST_TOKEN: 'token' },
  ])('rejects unsafe or incomplete target %o', (override) => {
    expect(integrationSafetyErrors({ ...safe, ...override })).not.toEqual([]);
  });
  it('rejects absent settings', () => expect(integrationSafetyErrors({}).length).toBeGreaterThan(0));
});
