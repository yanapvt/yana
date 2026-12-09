import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { pool } from '../db/connection.js';
import { ConversationControlPlane, initConversationControlPlane } from '../orchestration/ConversationControlPlane.js';
import { Orchestrator } from '../orchestration/Orchestrator.js';
import { initProfileGate } from '../services/profileGate.js';
import { initProfileService } from '../services/profileService.js';
import { HotelSearchSessionService, initHotelSearchSessionService } from '../services/hotelSearchSessionService.js';
import { StateStore } from '../services/StateStore.js';
import { FormTokenService } from '../services/formTokenService.js';
import { processCanonicalInboundMessage } from '../services/ConversationMessageService.js';
import { createMediaRouter } from '../routes/media.js';

const phone = '+94770000982';
const traveller = `whatsapp:${phone}`;
const cache = new StateStore();
const hotel = new HotelSearchSessionService(cache);
const tokens = new FormTokenService();

async function cleanup() {
  await pool.query('DELETE FROM journey_inbound_events WHERE user_key=$1', [traveller]);
  await pool.query('DELETE FROM journey_event_checkpoints WHERE user_key=$1', [traveller]);
  await pool.query('DELETE FROM journey_workflow_transitions WHERE user_key=$1', [traveller]);
  await pool.query('DELETE FROM users WHERE phone_number=$1', [phone]);
  await cache.deleteKey(`journey:conversation:${createHash('sha256').update(traveller).digest('hex')}`);
  await cache.deleteKey(`hotel-search:${traveller}`);
}

beforeAll(async () => { await cache.connect(); });
afterAll(async () => { await cleanup(); await cache.disconnect(); await pool.end(); });

describe('website result action HTTP route through canonical message processing', () => {
  it('uses durable action identity, processes once, and preserves the persisted workflow on duplicate retry', async () => {
    await cleanup();
    await pool.query('INSERT INTO users(phone_number,phone_hash) VALUES($1,$2)',
      [phone, createHash('sha256').update(phone).digest('hex')]);
    initHotelSearchSessionService(hotel);
    initProfileGate({ check: async () => ({ complete: true }) } as any);
    initProfileService({ getProfile: async () => ({ userId: traveller, form: { preferredName: 'Test' } }) } as any);

    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    let workflow = await hotel.getAuthoritative(traveller);
    if (!workflow) throw new Error('hotel fixture was not persisted');
    await hotel.saveResults(traveller, { location: 'Colombo' }, [{ id: 'result-website-route',
      placeId: 'place-website-route', name: 'Harbour Table', address: 'Colombo' } as any], 1,
      { id: workflow.id, revision: workflow.revision ?? 0 });
    workflow = await hotel.getAuthoritative(traveller);
    if (!workflow) throw new Error('hotel result fixture was not persisted');
    const beforeAudit = Number((await pool.query(
      'SELECT count(*)::int AS count FROM journey_workflow_transitions WHERE user_key=$1', [traveller])).rows[0].count);
    const beforeCriteria = structuredClone(workflow.criteria);
    const control = new ConversationControlPlane({ interpretingOrchestrator: new Orchestrator({
      llmInterpreter: { interpret: async () => ({ role: 'question_or_faq', intent: 'general_inquiry', entities: {}, confidence: .99,
        suggestedAction: 'none', responseText: 'Harbour Table is a restaurant in Colombo.' }) },
    }) });
    initConversationControlPlane(control);

    // This is a second service object, modeling another app instance resolving
    // the server-issued token from PostgreSQL rather than process memory.
    const token = await control.issueWebsiteResultActionToken(traveller, 'result-website-route', 'place-website-route');
    expect(token).toBeTruthy();
    const resolved = await new FormTokenService().resolveWebsiteResultActionToken(token!);
    expect(resolved).toMatchObject({ workflowId: workflow.id, workflowRevision: workflow.revision,
      resultId: 'result-website-route', resultPlaceId: 'place-website-route' });

    const nonce = await tokens.createWebsiteResultActionCsrf(token!);
    expect(nonce).toBeTruthy();
    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.use('/', createMediaRouter({ tokens, processCanonical: processCanonicalInboundMessage }));
    const server = app.listen(0);
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test HTTP listener unavailable');
    const url = `http://127.0.0.1:${address.port}/places/smart/place-website-route/ask`;
    try {
      const submit = (csrf: string) => fetch(url, { method: 'POST', redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ selectionToken: token!, _csrf: csrf }) });
      expect((await submit(nonce!)).status).toBe(303);
      const eventRows = await pool.query<{ processing_status: string; source_event_id: string }>(
        `SELECT processing_status,source_event_id FROM journey_inbound_events WHERE user_key=$1`, [traveller]);
      expect(eventRows.rowCount).toBe(1);
      expect(eventRows.rows[0].processing_status).toBe('accepted');
      expect((await pool.query('SELECT 1 FROM journey_event_checkpoints WHERE user_key=$1', [traveller])).rowCount).toBe(1);

      const retryNonce = await new FormTokenService().createWebsiteResultActionCsrf(token!);
      expect(retryNonce).toBeTruthy();
      expect((await submit(retryNonce!)).status).toBe(503);
      expect((await pool.query('SELECT count(*)::int AS count FROM journey_inbound_events WHERE user_key=$1', [traveller])).rows[0].count).toBe(1);
      const after = await hotel.getAuthoritative(traveller);
      expect(after).toMatchObject({ id: workflow.id, revision: workflow.revision, criteria: beforeCriteria });
      expect(Number((await pool.query('SELECT count(*)::int AS count FROM journey_workflow_transitions WHERE user_key=$1',
        [traveller])).rows[0].count)).toBe(beforeAudit);
      expect((await pool.query('SELECT cardinality(csrf_hashes)::int AS count FROM website_result_action_tokens WHERE token_hash=$1',
        [createHash('sha256').update(token!).digest('hex')])).rows[0].count).toBe(0);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      initConversationControlPlane();
      initHotelSearchSessionService();
      initProfileGate(); initProfileService();
    }
  });

  it('retries the same signed selection after a real PostgreSQL transition failure without duplicating effects', async () => {
    await cleanup();
    await pool.query('INSERT INTO users(phone_number,phone_hash) VALUES($1,$2)',
      [phone, createHash('sha256').update(phone).digest('hex')]);
    initHotelSearchSessionService(hotel);
    initProfileGate({ check: async () => ({ complete: true }) } as any);
    initProfileService({ getProfile: async () => ({ userId: traveller, form: { preferredName: 'Test' } }) } as any);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Ella' });
    let workflow = await hotel.getAuthoritative(traveller);
    if (!workflow) throw new Error('hotel fixture was not persisted');
    await hotel.saveResults(traveller, { location: 'Ella' }, [{ id: 'result-website-retry',
      placeId: 'place-website-retry', name: 'Hill View', address: 'Ella' } as any], 1,
      { id: workflow.id, revision: workflow.revision ?? 0 });
    workflow = await hotel.getAuthoritative(traveller);
    if (!workflow) throw new Error('hotel result fixture was not persisted');
    const beforeCriteria = structuredClone(workflow.criteria);
    const beforeTransitions = Number((await pool.query(
      'SELECT count(*)::int AS count FROM journey_workflow_transitions WHERE user_key=$1', [traveller])).rows[0].count);
    const control = new ConversationControlPlane({ interpretingOrchestrator: new Orchestrator({
      llmInterpreter: { interpret: async () => ({ role: 'question_or_faq', intent: 'general_inquiry', entities: {}, confidence: .99,
        suggestedAction: 'none', responseText: 'Hill View is in Ella.' }) },
    }) });
    initConversationControlPlane(control);
    const token = await control.issueWebsiteResultActionToken(traveller, 'result-website-retry', 'place-website-retry');
    expect(token).toBeTruthy();
    const nonceA = await tokens.createWebsiteResultActionCsrf(token!);
    expect(nonceA).toBeTruthy();

    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.use('/', createMediaRouter({ tokens, processCanonical: processCanonicalInboundMessage }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test HTTP listener unavailable');
    const url = `http://127.0.0.1:${address.port}/places/smart/place-website-retry/ask`;
    const trigger = 'test_fail_website_action_checkpoint';
    const functionName = 'test_fail_website_action_checkpoint_fn';
    try {
      await pool.query(`CREATE OR REPLACE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.user_key = '${traveller}' THEN RAISE EXCEPTION 'injected disposable transition failure'; END IF;
        RETURN NEW; END $$`);
      await pool.query(`CREATE TRIGGER ${trigger} BEFORE INSERT OR UPDATE ON journey_event_checkpoints
        FOR EACH ROW EXECUTE FUNCTION ${functionName}()`);
      const submit = (csrf: string) => fetch(url, { method: 'POST', redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ selectionToken: token!, _csrf: csrf }) });
      expect((await submit(nonceA!)).status).toBe(503);
      const failed = await pool.query<{ processing_status: string }>(
        `SELECT processing_status FROM journey_inbound_events WHERE user_key=$1`, [traveller]);
      expect(failed.rows).toEqual([{ processing_status: 'retryable' }]);
      expect((await pool.query('SELECT 1 FROM journey_event_checkpoints WHERE user_key=$1', [traveller])).rowCount).toBe(0);
      expect(await hotel.getAuthoritative(traveller)).toMatchObject({ id: workflow.id,
        revision: workflow.revision, criteria: beforeCriteria });
      expect(Number((await pool.query('SELECT count(*)::int AS count FROM journey_workflow_transitions WHERE user_key=$1',
        [traveller])).rows[0].count)).toBe(beforeTransitions);

      await pool.query(`DROP TRIGGER ${trigger} ON journey_event_checkpoints`);
      await pool.query(`DROP FUNCTION ${functionName}()`);
      const nonceB = await new FormTokenService().createWebsiteResultActionCsrf(token!);
      expect(nonceB).toBeTruthy();
      expect((await submit(nonceB!)).status).toBe(303);
      const recovered = await pool.query<{ processing_status: string; source_event_id: string }>(
        `SELECT processing_status,source_event_id FROM journey_inbound_events WHERE user_key=$1`, [traveller]);
      expect(recovered.rowCount).toBe(1);
      expect(recovered.rows[0].processing_status).toBe('accepted');
      expect((await pool.query('SELECT event_id FROM journey_event_checkpoints WHERE user_key=$1', [traveller])).rows[0].event_id)
        .toBe((await pool.query('SELECT event_id FROM journey_inbound_events WHERE user_key=$1', [traveller])).rows[0].event_id);
      expect(await hotel.getAuthoritative(traveller)).toMatchObject({ id: workflow.id,
        revision: workflow.revision, criteria: beforeCriteria });
      expect(Number((await pool.query('SELECT count(*)::int AS count FROM journey_workflow_transitions WHERE user_key=$1',
        [traveller])).rows[0].count)).toBe(beforeTransitions);
    } finally {
      await pool.query(`DROP TRIGGER IF EXISTS ${trigger} ON journey_event_checkpoints`);
      await pool.query(`DROP FUNCTION IF EXISTS ${functionName}()`);
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      initConversationControlPlane();
      initHotelSearchSessionService();
      initProfileGate(); initProfileService();
    }
  });

  it('rejects an expired, mismatched, cross-conversation, or stale website action before mutation', async () => {
    await cleanup();
    await pool.query('INSERT INTO users(phone_number,phone_hash) VALUES($1,$2)',
      [phone, createHash('sha256').update(phone).digest('hex')]);
    initHotelSearchSessionService(hotel);
    initProfileGate({ check: async () => ({ complete: true }) } as any);
    initProfileService({ getProfile: async () => ({ userId: traveller, form: { preferredName: 'Test' } }) } as any);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    let workflow = await hotel.getAuthoritative(traveller);
    if (!workflow) throw new Error('hotel fixture was not persisted');
    await hotel.saveResults(traveller, { location: 'Colombo' }, [{ id: 'result-website-bindings',
      placeId: 'place-website-bindings', name: 'Harbour Table', address: 'Colombo' } as any], 1,
      { id: workflow.id, revision: workflow.revision ?? 0 });
    workflow = await hotel.getAuthoritative(traveller);
    if (!workflow) throw new Error('hotel result fixture was not persisted');
    initConversationControlPlane(new ConversationControlPlane({ interpretingOrchestrator: new Orchestrator({
      llmInterpreter: { interpret: async () => ({ role: 'question_or_faq', intent: 'general_inquiry', entities: {}, confidence: .99,
        suggestedAction: 'none', responseText: 'A restaurant in Colombo.' }) },
    }) }));
    const token = await new ConversationControlPlane().issueWebsiteResultActionToken(traveller,
      'result-website-bindings', 'place-website-bindings');
    expect(token).toBeTruthy();
    const app = express(); app.use(express.urlencoded({ extended: false }));
    app.use('/', createMediaRouter({ tokens, processCanonical: processCanonicalInboundMessage }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test HTTP listener unavailable');
    try {
      const submit = (placeId: string, actionToken: string, csrf: string) => fetch(
        `http://127.0.0.1:${address.port}/places/smart/${placeId}/ask`, { method: 'POST', redirect: 'manual',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ selectionToken: actionToken, _csrf: csrf }) });
      const wrongPlaceNonce = await tokens.createWebsiteResultActionCsrf(token!);
      expect((await submit('another-place', token!, wrongPlaceNonce!)).status).toBe(410);
      const normalNonce = await tokens.createWebsiteResultActionCsrf(token!);
      await pool.query('UPDATE website_result_action_tokens SET conversation_id=$2 WHERE token_hash=$1',
        [createHash('sha256').update(token!).digest('hex'), 'conversation:other-user']);
      expect((await submit('place-website-bindings', token!, normalNonce!)).status).toBe(410);
      await pool.query('UPDATE website_result_action_tokens SET conversation_id=$2 WHERE token_hash=$1',
        [createHash('sha256').update(token!).digest('hex'), `conversation:${createHash('sha256').update(traveller).digest('hex')}`]);

      const staleNonce = await tokens.createWebsiteResultActionCsrf(token!);
      await hotel.saveAwaitingPreferences(traveller, { location: 'Galle' });
      workflow = await hotel.getAuthoritative(traveller);
      expect((await submit('place-website-bindings', token!, staleNonce!)).status).toBe(409);
      expect(await hotel.getAuthoritative(traveller)).toMatchObject({ id: workflow!.id,
        revision: workflow!.revision, criteria: { location: 'Galle' } });
      expect((await pool.query(`SELECT count(*)::int AS count FROM journey_inbound_events WHERE user_key=$1
        AND processing_status='accepted'`, [traveller])).rows[0].count).toBe(0);

      const expired = await tokens.createWebsiteResultActionToken(traveller, 'hotel', {
        conversationId: `conversation:${createHash('sha256').update(traveller).digest('hex')}`,
        workflowId: workflow!.id, workflowRevision: workflow!.revision ?? 0, resultId: 'expired-result',
        resultPlaceId: 'expired-place', action: 'ask_about_result', ttlMinutes: 0,
      });
      const expiredNonce = await tokens.createWebsiteResultActionCsrf(expired!);
      expect(expiredNonce).toBeNull();
      expect((await submit('expired-place', expired!, 'unused')).status).toBe(410);
      expect((await pool.query('SELECT count(*)::int AS count FROM journey_inbound_events WHERE user_key=$1',
        [traveller])).rows[0].count).toBe(1);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      initConversationControlPlane(); initHotelSearchSessionService(); initProfileGate(); initProfileService();
    }
  });
});
