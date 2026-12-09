import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { claim, processInbound, buildReply, sendReply, sendMessages, recordQuestion } = vi.hoisted(() => ({
  claim: vi.fn(),
  processInbound: vi.fn(),
  buildReply: vi.fn(),
  sendReply: vi.fn(),
  sendMessages: vi.fn(),
  recordQuestion: vi.fn(),
}));
vi.mock('../orchestration/ConversationControlPlane.js', () => ({
  getConversationControlPlane: () => ({ recordOutboundQuestion: recordQuestion }),
}));
vi.mock('../services/InboundIdempotencyService.js', () => ({ getInboundIdempotencyService: () => ({ claim }) }));
vi.mock('./webhook.js', () => ({ processNormalizedInboundMessage: processInbound, buildWebhookReply: buildReply }));
vi.mock('../services/OpenWaOutboundService.js', () => ({
  getOpenWaOutboundService: () => ({ sendWhatsAppReply: sendReply, sendWhatsAppMessages: sendMessages }),
}));
import router from './openWaWebhook.js';

describe('OpenWA webhook reliability', () => {
  let server: ReturnType<ReturnType<typeof express>['listen']>; let baseUrl: string;
  beforeEach(async () => {
    vi.clearAllMocks();
    processInbound.mockResolvedValue({ reply: 'safe reply', inboundMessage: { inputType: 'text' } });
    buildReply.mockResolvedValue('safe reply');
    sendReply.mockResolvedValue(true);
    sendMessages.mockResolvedValue(true);
    const app = express(); app.use(express.json({ verify: (req: any, _res, buf) => { req.rawBody = Buffer.from(buf); } })); app.use(router);
    await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => { const address = server.address() as any; baseUrl = `http://127.0.0.1:${address.port}`; resolve(); }); });
  });
  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    vi.restoreAllMocks();
  });
  const payload = { event: 'message', data: { id: 'stable-message-1', from: 'test-user@c.us', body: 'hello', type: 'chat' } };
  async function post(body: unknown) { return fetch(`${baseUrl}/webhook/openwa`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); }

  it('accepts one stable delivery and dispatches one outbound reply', async () => {
    claim.mockResolvedValue('new'); const response = await post(payload); expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ accepted: true });
    await vi.waitFor(() => expect(sendReply).toHaveBeenCalledOnce());
  });
  it('records provider acceptance or failure for the outbound question', async () => {
    const event = { eventId: 'event-openwa', userId: 'openwa:test-user@c.us' };
    processInbound.mockResolvedValue({ reply: 'Which area?', inboundMessage: { inputType: 'text' },
      canonicalEvent: event });
    claim.mockResolvedValue('new');
    await post(payload);
    await vi.waitFor(() => expect(recordQuestion).toHaveBeenCalledWith(event, 'provider_accepted'));
    expect(recordQuestion).toHaveBeenCalledWith(event, 'sent');
    recordQuestion.mockClear();
    sendReply.mockResolvedValue(false);
    await post({ ...payload, data: { ...payload.data, id: 'stable-message-2' } });
    await vi.waitFor(() => expect(recordQuestion).toHaveBeenCalledWith(event, 'failed'));
  });
  it('requests audio delivery for a transcribed voice note', async () => {
    processInbound.mockResolvedValue({ reply: 'I heard you', inboundMessage: { inputType: 'voice' } });
    claim.mockResolvedValue('new');
    const response = await post(payload);
    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(sendReply).toHaveBeenCalledWith(
      'openwa:test-user@c.us', 'safe reply', { voice: true }
    ));
  });
  it('passes a button selection to the shared processor with its provider ID', async () => {
    claim.mockResolvedValue('new');
    const response = await post({ event: 'message', data: { id: 'stable-button-1',
      from: '94770000001@c.us', type: 'buttons_response', selectedButtonId: 'details 1', body: 'Details' } });
    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(processInbound).toHaveBeenCalledOnce());
    expect(processInbound.mock.calls[0][0]).toMatchObject({ messageId: 'stable-button-1',
      type: 'interactive', content: { type: 'interactive', selectedId: 'details 1' } });
  });
  it('enriches search results and dispatches image cards through OpenWA', async () => {
    buildReply.mockResolvedValue([
      { body: 'Hotel matches' },
      { body: 'Hotel 1 — reply book 1', mediaUrl: 'https://images.example/hotel-1.jpg' },
    ]);
    claim.mockResolvedValue('new');

    const response = await post(payload);
    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(sendMessages).toHaveBeenCalledWith(
      'openwa:test-user@c.us',
      expect.arrayContaining([expect.objectContaining({ mediaUrl: 'https://images.example/hotel-1.jpg' })]),
      { voice: false }
    ));
    expect(sendReply).not.toHaveBeenCalled();
  });
  it('acknowledges a duplicate without processing or replying', async () => {
    claim.mockResolvedValue('duplicate'); const response = await post(payload); expect(await response.json()).toMatchObject({ duplicate: true });
    expect(processInbound).not.toHaveBeenCalled(); expect(sendReply).not.toHaveBeenCalled();
  });
  it('ignores an outbound echo before claiming or processing it', async () => {
    const response = await post({ event: 'message', data: { id: 'sent-1',
      from: '94770000001@c.us', body: 'Sent by YANA', type: 'chat', fromMe: true } });
    expect(await response.json()).toMatchObject({ ignored: 'outbound_echo' });
    expect(claim).not.toHaveBeenCalled();
    expect(processInbound).not.toHaveBeenCalled();
  });
  it('returns 503 when shared idempotency is unavailable', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    claim.mockResolvedValue('unavailable'); const response = await post(payload);
    expect(response.status).toBe(503);
    expect(processInbound).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledWith('openwa_webhook_idempotency_unavailable', expect.objectContaining({
      reason: 'durable_claim_unavailable', identitySource: 'normalized_message_id', redacted: true,
    }));
  });
  it('returns 503 rather than inventing an id for a delivery without a stable id', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    claim.mockResolvedValue('unavailable'); const response = await post({ event: 'message', data: { from: 'test-user@c.us', body: 'hello' } }); expect(response.status).toBe(503);
    expect(claim).not.toHaveBeenCalled(); expect(processInbound).not.toHaveBeenCalled(); expect(sendReply).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledWith('openwa_webhook_idempotency_unavailable', expect.objectContaining({
      reason: 'missing_event_identity', identitySource: 'missing', redacted: true,
    }));
  });
  it('reports the identity source without logging the provider event ID', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    claim.mockResolvedValue('unavailable');
    await post({ event: 'message', data: { id: 'private-provider-id', from: '94770000001@c.us', body: 'hello' } });
    const diagnostic = warning.mock.calls.find(([event]) => event === 'openwa_webhook_idempotency_unavailable');
    expect(diagnostic?.[1]).toMatchObject({ identitySource: 'normalized_message_id', reason: 'durable_claim_unavailable' });
    expect(JSON.stringify(diagnostic)).not.toContain('private-provider-id');
    expect(JSON.stringify(diagnostic)).not.toContain('94770000001');
  });
});
