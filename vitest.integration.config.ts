import { defineConfig } from 'vitest/config';
import 'dotenv/config';
import { integrationSafetyErrors } from './scripts/integration-safety.js';

const safetyErrors = integrationSafetyErrors(process.env);
if (safetyErrors.length) throw new Error(`Unsafe integration target: ${safetyErrors.join('; ')}`);

export default defineConfig({
  test: {
    fileParallelism: false,
    include: ['src/**/*.integration.test.ts'],
  },
});
