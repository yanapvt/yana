import express from 'express';
import { createHash } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FormTokenService, initFormTokenService } from '../services/formTokenService.js';

const { processCanonicalInboundMessage } = vi.hoisted(() => ({ processCanonicalInboundMessage: vi.fn() }));
vi.mock('../services/ConversationMessageService.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/ConversationMessageService.js')>()),
  processCanonicalInboundMessage,
}));

import mediaRouter from './media.js';

describe('website smart-place result action route', () => {
  let server: Server;
  let origin: string;
  let tokens: FormTokenService;

  beforeAll(async () => {
    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.use('/', mediaRouter);
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => new Promise<void>((resolve, reject) =>
    server.close(error => error ? reject(error) : resolve())));

  beforeEach(() => {
    processCanonicalInboundMessage.mockReset().mockImplementation(async (_message: unknown, event: unknown) =>
      ({ reply: 'Here is more about the place.', canonicalEvent: event }));
    tokens = initFormTokenService(new FormTokenService());
    vi.spyOn(tokens, 'resolveWebsiteResultActionToken').mockImplementation(async token => tokens.resolveToken(token));
    vi.spyOn(tokens, 'createWebsiteResultActionCsrf').mockImplementation(async token => {
      const record = tokens.resolveToken(token);
      return record ? tokens.createCsrfToken(token, record.formType) : null;
    });
    vi.spyOn(tokens, 'verifyAndConsumeWebsiteResultActionCsrf').mockImplementation(async (token, csrf) => {
      const record = tokens.resolveToken(token);
      return record ? tokens.verifyAndConsumeCsrfToken(token, record.formType, csrf) : false;
    });
  });

  afterEach(() => vi.restoreAllMocks());

  function action(placeId = 'google-place-17', options: { userId?: string; revision?: number; ttl?: number } = {}) {
    const token = tokens.createToken(options.userId ?? 'website-user-1', 'restaurant', { ttlMinutes: options.ttl ?? 30 });
    const bound = tokens.bindResultAction(token, 'restaurant', {
      conversationId: `conversation:${createHash('sha256').update(options.userId ?? 'website-user-1').digest('hex')}`,
      workflowId: 'restaurant-workflow-4', workflowRevision: options.revision ?? 8,
      resultId: 'result-17', resultPlaceId: placeId, action: 'ask_about_result',
    });
    if (!bound) throw new Error('test action binding failed');
    const csrf = tokens.createCsrfToken(token, 'restaurant');
    if (!csrf) throw new Error('test CSRF creation failed');
    return { token, csrf };
  }

  async function post(placeId: string, token: string, csrf: string) {
    return fetch(`${origin}/places/smart/${encodeURIComponent(placeId)}/ask`, {
      method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ selectionToken: token, _csrf: csrf }),
    });
  }

  it('forwards a valid result action through the canonical website event and permits safe retry with a fresh CSRF nonce', async () => {
    const binding = action();
    const response = await post('google-place-17', binding.token, binding.csrf);
    expect(response.status).toBe(303);
    expect(processCanonicalInboundMessage).toHaveBeenCalledTimes(1);
    const [message, event] = processCanonicalInboundMessage.mock.calls[0];
    expect(message.from).toBe('website-user-1');
    expect(event).toMatchObject({ channel: 'website_ui', eventType: 'text', workflowId: 'restaurant-workflow-4',
      expectedStateVersion: 8, payload: { action: 'ask_about_result', resultId: 'result-17', resultPlaceId: 'google-place-17' } });
    expect(event.sourceEventId).toBe(message.messageId);

    const secondNonce = tokens.createCsrfToken(binding.token, 'restaurant')!;
    expect((await post('google-place-17', binding.token, secondNonce)).status).toBe(303);
    expect(processCanonicalInboundMessage).toHaveBeenCalledTimes(2);
    expect(processCanonicalInboundMessage.mock.calls[1][1].idempotencyKey).toBe(event.idempotencyKey);
  });

  it('rejects mismatched place, expired tokens, and invalid or replayed CSRF without canonical processing', async () => {
    const valid = action();
    expect((await post('different-place', valid.token, valid.csrf)).status).toBe(410);

    const expiredToken = tokens.createToken('website-user-1', 'restaurant', { ttlMinutes: 0 });
    expect((await post('expired-place', expiredToken, 'unused')).status).toBe(410);

    const invalidCsrf = action('csrf-place');
    expect((await post('csrf-place', invalidCsrf.token, 'forged-nonce')).status).toBe(403);
    expect((await post('csrf-place', invalidCsrf.token, invalidCsrf.csrf)).status).toBe(303);
    expect((await post('csrf-place', invalidCsrf.token, invalidCsrf.csrf)).status).toBe(403);
    expect(processCanonicalInboundMessage).toHaveBeenCalledTimes(1);
  });

  it('returns a stale-result response when canonical validation rejects the bound revision', async () => {
    processCanonicalInboundMessage.mockRejectedValueOnce(Object.assign(new Error('stale'), { code: 'STALE_WORKFLOW' }));
    const binding = action('google-place-17', { revision: 3 });
    expect((await post('google-place-17', binding.token, binding.csrf)).status).toBe(409);
    expect(processCanonicalInboundMessage).toHaveBeenCalledTimes(1);
  });

  it('does not report a safe persistence failure as a submitted action', async () => {
    processCanonicalInboundMessage.mockResolvedValueOnce({ reply: 'I could not save this change safely.' });
    const binding = action('persist-failure-place');
    const response = await post('persist-failure-place', binding.token, binding.csrf);
    expect(response.status).toBe(503);
    expect(response.headers.get('location')).toBeNull();
  });
});
