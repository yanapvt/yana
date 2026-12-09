import crypto from 'node:crypto';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { pool } from '../db/connection.js';
import { ConversationControlPlane, initConversationControlPlane } from '../orchestration/ConversationControlPlane.js';
import { Orchestrator } from '../orchestration/Orchestrator.js';
import { initProfileGate } from '../services/profileGate.js';
import { initProfileService } from '../services/profileService.js';
import { HotelSearchSessionService, initHotelSearchSessionService } from '../services/hotelSearchSessionService.js';
import { StateStore } from '../services/StateStore.js';
import { PostgresHotelSearchSessionRepository } from './hotelSearchSessionRepository.js';
import { initInboundIdempotencyService, InboundIdempotencyService } from '../services/InboundIdempotencyService.js';
import { initMetaWhatsAppOutboundService } from '../services/MetaWhatsAppOutboundService.js';
import { UiActionIdentityService } from '../services/UiActionIdentityService.js';
import { initConversationOpeningService } from '../services/ConversationOpeningService.js';
import { createInboundConversationEvent } from '../orchestration/CanonicalConversationEvent.js';
import router from '../routes/metaWhatsAppWebhook.js';

const phone = '+94770000984';
const otherPhone = '+94770000985';
const traveller = `whatsapp:${phone}`;
const otherTraveller = `whatsapp:${otherPhone}`;
const webhookSecret = 'candidate-only-meta-webhook-secret';
const cache = new StateStore();
const hotel = new HotelSearchSessionService(cache, new PostgresHotelSearchSessionRepository());
const outboundReplies: string[] = [];

async function cleanup() {
  await pool.query('DELETE FROM journey_inbound_events WHERE user_key=ANY($1::text[])', [[traveller, otherTraveller]]);
  await pool.query('DELETE FROM journey_event_checkpoints WHERE user_key=ANY($1::text[])', [[traveller, otherTraveller]]);
  await pool.query('DELETE FROM journey_workflow_transitions WHERE user_key=ANY($1::text[])', [[traveller, otherTraveller]]);
  await pool.query("DELETE FROM inbound_message_claims WHERE provider='meta' AND message_id_hash = ANY($1::text[])",
    [[
      'wamid.meta-ui-valid', 'wamid.meta-ui-valid-replay', 'wamid.meta-ui-cross-user',
      'wamid.meta-ui-expired', 'wamid.meta-ui-stale', 'wamid.meta-ui-pending-changed', 'wamid.meta-ui-retry',
    ].map(id => createHash('sha256').update(id).digest('hex'))]);
  await pool.query('DELETE FROM users WHERE phone_number=ANY($1::text[])', [[phone, otherPhone]]);
  await cache.deleteKey(`journey:conversation:${createHash('sha256').update(traveller).digest('hex')}`);
  await cache.deleteKey(`journey:conversation:${createHash('sha256').update(otherTraveller).digest('hex')}`);
  await cache.deleteKey(`hotel-search:${traveller}`);
  await cache.deleteKey(`hotel-search:${otherTraveller}`);
}

function webhookPayload(messageId: string, buttonId: string, sender = phone) {
  return { object: 'whatsapp_business_account', entry: [{ changes: [{ value: {
    metadata: { display_phone_number: '15550000000' },
    messages: [{ id: messageId, from: sender.slice(1), type: 'interactive',
      interactive: { type: 'button_reply', button_reply: { id: buttonId, title: 'Details' } } }],
  } }] }] };
}

beforeAll(async () => {
  process.env.META_WHATSAPP_APP_SECRET = webhookSecret;
  await cache.connect();
});

afterAll(async () => {
  await cleanup();
  initConversationControlPlane();
  initHotelSearchSessionService();
  initInboundIdempotencyService(new InboundIdempotencyService(cache));
  await cache.disconnect();
  await pool.end();
});

describe('Meta signed result action webhook through canonical processing and disposable PostgreSQL', () => {
  it('accepts one valid signed button action, deduplicates the webhook and preserves workflow state', async () => {
    await cleanup();
    await pool.query('INSERT INTO users(phone_number,phone_hash) VALUES($1,$2)',
      [phone, createHash('sha256').update(phone).digest('hex')]);
    await pool.query('INSERT INTO users(phone_number,phone_hash) VALUES($1,$2)',
      [otherPhone, createHash('sha256').update(otherPhone).digest('hex')]);
    initHotelSearchSessionService(hotel);
    initProfileGate({ check: async () => ({ complete: true }) } as any);
    initProfileService({ getProfile: async () => ({ userId: traveller, form: { preferredName: 'Test' } }) } as any);
    initConversationOpeningService({ markTextActivity: async () => undefined, getNameState: async () => null,
      rememberExistingName: async () => undefined } as any);
    initInboundIdempotencyService(new InboundIdempotencyService(cache));
    outboundReplies.length = 0;
    initMetaWhatsAppOutboundService({ sendWhatsAppReply: async (_to: string, reply: string) => {
      outboundReplies.push(reply); return true;
    } } as any);

    const criteria = { location: 'Colombo', guests: 2 };
    await hotel.saveResults(traveller, criteria, [{ id: 'meta-ui-result', placeId: 'meta-ui-place',
      name: 'Harbour Table', address: 'Colombo' } as any], 1);
    const initial = (await hotel.getAuthoritative(traveller))!;
    const control = new ConversationControlPlane({
      uiActionIdentity: new UiActionIdentityService('candidate-only-ui-action-secret-at-least-32-bytes'),
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
        role: 'question_or_faq', intent: 'general_inquiry', entities: { selection: 1, resultId: 'meta-ui-result' },
        confidence: .99, suggestedAction: 'none', responseText: 'Harbour Table is a restaurant in Colombo.',
      }) } }),
    });
    initConversationControlPlane(control);
    const actions = await control.issueResultActionIdentities(traveller, 'meta-ui-result');
    expect(actions?.details).toBeTruthy();

    const app = express();
    app.use(express.json({ verify: (req: any, _res, body) => { req.rawBody = Buffer.from(body); } }));
    app.use(router);
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test HTTP listener unavailable');
    const url = `http://127.0.0.1:${address.port}/webhook/meta`;
    const send = async (messageId: string, sender = phone, actionId = actions!.details) => {
      const payload = webhookPayload(messageId, actionId, sender);
      const body = JSON.stringify(payload);
      const signature = crypto.createHmac('sha256', webhookSecret).update(body).digest('hex');
      return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json',
        'x-hub-signature-256': `sha256=${signature}` }, body });
    };
    try {
      const first = await send('wamid.meta-ui-valid');
      expect(first.status).toBe(200);
      await vi.waitFor(async () => {
        expect((await pool.query('SELECT 1 FROM journey_inbound_events WHERE user_key=$1', [traveller])).rowCount).toBe(1);
        expect(outboundReplies).toHaveLength(1);
      }, { timeout: 10000 });
      const accepted = await pool.query<{ event_id: string; processing_status: string; idempotency_key: string }>(
        'SELECT event_id,processing_status,idempotency_key FROM journey_inbound_events WHERE user_key=$1', [traveller]);
      expect(accepted.rows[0].processing_status).toBe('accepted');
      expect((await pool.query('SELECT 1 FROM journey_event_checkpoints WHERE user_key=$1', [traveller])).rowCount).toBe(1);
      expect((await hotel.getAuthoritative(traveller))).toMatchObject({ id: initial.id,
        revision: initial.revision, criteria });

      const duplicate = await send('wamid.meta-ui-valid');
      expect(await duplicate.json()).toMatchObject({ ok: true, duplicate: true });
      const replay = await send('wamid.meta-ui-valid-replay');
      expect(replay.status).toBe(200);
      await new Promise(resolve => setTimeout(resolve, 300));
      expect((await pool.query('SELECT count(*)::int AS count FROM journey_inbound_events WHERE user_key=$1',
        [traveller])).rows[0].count).toBe(1);
      expect((await hotel.getAuthoritative(traveller))).toMatchObject({ id: initial.id, revision: initial.revision, criteria });
      expect(outboundReplies).toHaveLength(1);

      const crossUserReplay = await send('wamid.meta-ui-cross-user', otherPhone);
      expect(crossUserReplay.status).toBe(200);
      await vi.waitFor(async () => {
        const row = await pool.query<{ processing_status: string }>(
          'SELECT processing_status FROM journey_inbound_events WHERE user_key=$1', [otherTraveller]);
        expect(row.rows[0]?.processing_status).toBe('rejected');
      }, { timeout: 10000 });
      expect(await hotel.getAuthoritative(otherTraveller)).toBeNull();
      expect((await pool.query(`SELECT count(*)::int AS count FROM journey_inbound_events
        WHERE user_key=$1 AND processing_status='accepted'`, [otherTraveller])).rows[0].count).toBe(0);
      expect(outboundReplies).toHaveLength(1);

      const expiredControl = new ConversationControlPlane({
        uiActionIdentity: new UiActionIdentityService(webhookSecret, 0),
      });
      const expiredActions = await expiredControl.issueResultActionIdentities(traveller, 'meta-ui-result');
      expect(expiredActions?.details).toBeTruthy();
      initConversationControlPlane(expiredControl);
      expect((await send('wamid.meta-ui-expired', phone, expiredActions!.details)).status).toBe(200);
      await vi.waitFor(async () => {
        const row = await pool.query<{ processing_status: string }>(
          `SELECT processing_status FROM journey_inbound_events WHERE user_key=$1 AND source_event_id=$2`,
          [traveller, 'wamid.meta-ui-expired']);
        expect(row.rows[0]?.processing_status).toBe('rejected');
      }, { timeout: 10000 });
      initConversationControlPlane(control);

      // The action token becomes stale when the authoritative workflow revision changes.
      await hotel.saveResults(traveller, criteria, [{ id: 'meta-ui-result', placeId: 'meta-ui-place',
        name: 'Harbour Table', address: 'Colombo' } as any], 1, { id: initial.id, revision: initial.revision });
      const revised = (await hotel.getAuthoritative(traveller))!;
      expect(revised.revision).toBeGreaterThan(initial.revision);
      expect((await send('wamid.meta-ui-stale', phone, actions!.request)).status).toBe(200);
      await vi.waitFor(async () => {
        const row = await pool.query<{ processing_status: string }>(
          `SELECT processing_status FROM journey_inbound_events WHERE user_key=$1 AND source_event_id=$2`,
          [traveller, 'wamid.meta-ui-stale']);
        expect(row.rows[0]?.processing_status).toBe('rejected');
      }, { timeout: 10000 });
      expect(await hotel.getAuthoritative(traveller)).toMatchObject({ id: revised.id,
        revision: revised.revision, criteria });
      expect(outboundReplies).toHaveLength(1);

      // Pending-switch buttons are bound to the exact pending text and transition.
      const conversationId = `conversation:${createHash('sha256').update(traveller).digest('hex')}`;
      const source = { workflow: 'hotel', id: revised.id, expectedRevision: revised.revision,
        expectedLifecycleStatus: 'active' as const };
      const transition = { action: 'workflow_transition' as const, operation: 'switch' as const,
        intent: 'restaurant_search', source, target: { workflow: 'restaurant' as const, id: null,
          expectedRevision: null, expectedLifecycleStatus: 'absent' as const }, criteria: {} };
      const pending = { text: 'Would you like to switch to restaurants?', expectedAnswerType: 'service',
        workflowId: revised.id, proposedTransition: transition };
      await pool.query(`UPDATE journey_event_checkpoints SET pending_question=$3::jsonb
        WHERE user_key=$1 AND conversation_id=$2`, [traveller, conversationId, JSON.stringify(pending)]);
      const pendingEvent = createInboundConversationEvent({ messageId: 'issue-pending-switch', from: traveller,
        to: 'channel:meta', timestamp: new Date(), type: 'interactive', inputType: 'interactive',
        content: { type: 'interactive', interactionType: 'button_reply', selectedId: 'temporary' },
        metadata: { provider: 'meta' } } as any, 'issue-pending-switch');
      const switchActions = await control.issuePendingSwitchActionIdentities(pendingEvent);
      expect(switchActions?.confirm).toBeTruthy();
      await pool.query(`UPDATE journey_event_checkpoints SET pending_question=jsonb_set(pending_question,'{text}',to_jsonb($3::text))
        WHERE user_key=$1 AND conversation_id=$2`, [traveller, conversationId, 'Would you like to keep the hotel?']);
      expect((await send('wamid.meta-ui-pending-changed', phone, switchActions!.confirm)).status).toBe(200);
      await vi.waitFor(async () => {
        const row = await pool.query<{ processing_status: string }>(
          `SELECT processing_status FROM journey_inbound_events WHERE user_key=$1 AND source_event_id=$2`,
          [traveller, 'wamid.meta-ui-pending-changed']);
        expect(row.rows[0]?.processing_status).toBe('rejected');
      }, { timeout: 10000 });
      expect(await hotel.getAuthoritative(traveller)).toMatchObject({ id: revised.id, revision: revised.revision, criteria });
      expect(outboundReplies).toHaveLength(1);

      // A real PostgreSQL failure leaves a retryable receipt; provider redelivery
      // with the same message ID reacquires the claim and completes once.
      const retryActions = await control.issueResultActionIdentities(traveller, 'meta-ui-result');
      expect(retryActions?.details).toBeTruthy();
      const repliesBeforeRetry = outboundReplies.length;
      const checkpointBeforeRetry = (await pool.query<{ event_id: string }>(
        'SELECT event_id FROM journey_event_checkpoints WHERE user_key=$1', [traveller])).rows[0].event_id;
      expect(checkpointBeforeRetry).toBe(accepted.rows[0].event_id);
      const trigger = 'test_fail_meta_ui_checkpoint';
      const functionName = 'test_fail_meta_ui_checkpoint_fn';
      await pool.query(`CREATE OR REPLACE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.user_key = '${traveller}' THEN RAISE EXCEPTION 'injected disposable transition failure'; END IF;
        RETURN NEW; END $$`);
      await pool.query(`CREATE TRIGGER ${trigger} BEFORE INSERT OR UPDATE ON journey_event_checkpoints
        FOR EACH ROW EXECUTE FUNCTION ${functionName}()`);
      try {
        expect((await send('wamid.meta-ui-retry', phone, retryActions!.details)).status).toBe(200);
        await vi.waitFor(async () => {
          const row = await pool.query<{ processing_status: string }>(
            `SELECT processing_status FROM journey_inbound_events WHERE user_key=$1 AND source_event_id=$2`,
            [traveller, 'wamid.meta-ui-retry']);
          expect(row.rows[0]?.processing_status).toBe('retryable');
        }, { timeout: 10000 });
        expect(outboundReplies).toHaveLength(repliesBeforeRetry + 1);
        expect(outboundReplies.at(-1)).toContain('I could not save this change safely');
        expect((await pool.query<{ event_id: string }>(
          'SELECT event_id FROM journey_event_checkpoints WHERE user_key=$1', [traveller])).rows[0].event_id)
          .toBe(checkpointBeforeRetry);
      } finally {
        await pool.query(`DROP TRIGGER IF EXISTS ${trigger} ON journey_event_checkpoints`);
        await pool.query(`DROP FUNCTION IF EXISTS ${functionName}()`);
      }
      expect((await send('wamid.meta-ui-retry', phone, retryActions!.details)).status).toBe(200);
      await vi.waitFor(async () => {
        const row = await pool.query<{ processing_status: string }>(
          `SELECT processing_status FROM journey_inbound_events WHERE user_key=$1 AND source_event_id=$2`,
          [traveller, 'wamid.meta-ui-retry']);
        expect(row.rows[0]?.processing_status).toBe('accepted');
        expect(outboundReplies).toHaveLength(repliesBeforeRetry + 2);
      }, { timeout: 10000 });
      expect((await pool.query(`SELECT count(*)::int AS count FROM journey_inbound_events
        WHERE user_key=$1 AND source_event_id=$2`, [traveller, 'wamid.meta-ui-retry'])).rows[0].count).toBe(1);
      expect((await pool.query<{ event_id: string }>(
        'SELECT event_id FROM journey_event_checkpoints WHERE user_key=$1', [traveller])).rows[0].event_id)
        .not.toBe(checkpointBeforeRetry);
      expect(await hotel.getAuthoritative(traveller)).toMatchObject({ id: revised.id,
        revision: revised.revision, criteria });
    } finally {
      await pool.query('DROP TRIGGER IF EXISTS test_fail_meta_ui_checkpoint ON journey_event_checkpoints');
      await pool.query('DROP FUNCTION IF EXISTS test_fail_meta_ui_checkpoint_fn()');
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }, 30000);
});
