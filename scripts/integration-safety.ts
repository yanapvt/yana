/** Fail closed before the integration runner opens any network connection. */
export function integrationSafetyErrors(env: NodeJS.ProcessEnv): string[] {
  const errors: string[] = [];
  if (env.YANA_INTEGRATION_ISOLATED !== 'true') errors.push('Isolation attestation is required');
  // These names resolve only inside the deliberately provisioned candidate
  // network; the runner must also be placed on that internal Docker network.
  if (env.POSTGRES_HOST !== 'yana-candidate-phase03-postgres' || env.POSTGRES_PORT !== '5432' ||
      env.POSTGRES_USER !== 'yana_candidate' || env.POSTGRES_DB !== 'yana_candidate_test') {
    errors.push('PostgreSQL target does not match the isolated candidate');
  }
  if (env.REDIS_HOST !== 'yana-candidate-phase03-redis' || env.REDIS_PORT !== '6379' || env.REDIS_DB !== '1') {
    errors.push('Redis target does not match the isolated candidate');
  }
  if (env.UPSTASH_REDIS_REST_URL || env.UPSTASH_REDIS_REST_TOKEN) errors.push('Upstash is forbidden in integration tests');
  return errors;
}
