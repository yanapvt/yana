import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { pool } from '../db/connection.js';
import { FormTokenService } from '../services/formTokenService.js';

const phone = '+94770000983';
const user = `whatsapp:${phone}`;
const serviceA = new FormTokenService();
const serviceB = new FormTokenService();

beforeAll(async () => {
  await pool.query('DELETE FROM users WHERE phone_number=$1', [phone]);
  await pool.query('INSERT INTO users(phone_number,phone_hash) VALUES($1,$2)',
    [phone, createHash('sha256').update(phone).digest('hex')]);
});

afterAll(async () => {
  await pool.query('DELETE FROM users WHERE phone_number=$1', [phone]);
});

describe('website result action token persistence in disposable PostgreSQL', () => {
  it('resolves an action from a separate service instance and atomically consumes CSRF with retry-safe action identity', async () => {
    const token = await serviceA.createWebsiteResultActionToken(user, 'restaurant', {
      conversationId: `conversation:${createHash('sha256').update(user).digest('hex')}`,
      workflowId: 'restaurant-workflow-durable-token', workflowRevision: 12,
      resultId: 'result-durable-token', resultPlaceId: 'place-durable-token',
      action: 'ask_about_result', ttlMinutes: 5,
    });
    expect(token).toBeTruthy();

    const row = await pool.query<{ token_hash: string; csrf_hashes: string[]; workflow_revision: number }>(
      `SELECT token_hash,csrf_hashes,workflow_revision FROM website_result_action_tokens WHERE token_hash=$1`,
      [createHash('sha256').update(token!).digest('hex')]);
    expect(row.rows[0]).toMatchObject({ token_hash: createHash('sha256').update(token!).digest('hex'),
      csrf_hashes: [], workflow_revision: 12 });
    expect(JSON.stringify(row.rows[0])).not.toContain(token!);

    const binding = await serviceB.resolveWebsiteResultActionToken(token!);
    expect(binding).toMatchObject({ userId: user, formType: 'restaurant',
      conversationId: `conversation:${createHash('sha256').update(user).digest('hex')}`,
      workflowId: 'restaurant-workflow-durable-token',
      workflowRevision: 12, resultId: 'result-durable-token', resultPlaceId: 'place-durable-token',
      resultAction: 'ask_about_result' });

    const nonce = await serviceA.createWebsiteResultActionCsrf(token!);
    expect(nonce).toBeTruthy();
    const persistedHash = createHash('sha256').update(nonce!).digest('hex');
    expect((await pool.query(`SELECT 1 FROM website_result_action_tokens WHERE token_hash=$1 AND $2=ANY(csrf_hashes)`,
      [createHash('sha256').update(token!).digest('hex'), persistedHash])).rowCount).toBe(1);
    const competingConsumes = await Promise.all([
      serviceB.verifyAndConsumeWebsiteResultActionCsrf(token!, nonce!),
      serviceA.verifyAndConsumeWebsiteResultActionCsrf(token!, nonce!),
    ]);
    expect(competingConsumes.filter(Boolean)).toHaveLength(1);

    // A new nonce lets the same canonical idempotency identity be retried;
    // downstream event idempotency remains responsible for duplicate effects.
    const retryNonce = await serviceB.createWebsiteResultActionCsrf(token!);
    expect(retryNonce).toBeTruthy();
    expect(await serviceA.verifyAndConsumeWebsiteResultActionCsrf(token!, retryNonce!)).toBe(true);
    expect(await serviceA.resolveWebsiteResultActionToken(`${token}tampered`)).toBeNull();
    expect(await serviceA.revokeWebsiteResultActionToken(token!)).toBe(true);
    expect(await serviceB.resolveWebsiteResultActionToken(token!)).toBeNull();
    expect(await serviceB.createWebsiteResultActionCsrf(token!)).toBeNull();
  });

  it('expires the shared action and rejects csrf after expiry', async () => {
    const token = await serviceA.createWebsiteResultActionToken(user, 'hotel', {
      conversationId: `conversation:${createHash('sha256').update(user).digest('hex')}`,
      workflowId: 'hotel-expiring-token', workflowRevision: 2, resultId: 'expired-result',
      resultPlaceId: 'expired-place', action: 'ask_about_result', ttlMinutes: 0,
    });
    expect(token).toBeTruthy();
    expect(await serviceB.resolveWebsiteResultActionToken(token!)).toBeNull();
    expect(await serviceB.createWebsiteResultActionCsrf(token!)).toBeNull();
  });
});
