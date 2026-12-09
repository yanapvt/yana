import { existsSync, writeFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { pool } from '../db/connection.js';
import { ConversationControlPlane, initConversationControlPlane } from '../orchestration/ConversationControlPlane.js';
import { ConversationAnalyzer } from '../orchestration/ConversationAnalyzer.js';
import { DecisionEngine } from '../orchestration/DecisionEngine.js';
import { Orchestrator } from '../orchestration/Orchestrator.js';
import { processNormalizedInboundMessage } from '../services/ConversationMessageService.js';
import { HotelSearchSessionService } from '../services/hotelSearchSessionService.js';
import { RestaurantSearchSessionService } from '../services/restaurantSearchSessionService.js';
import { initProfileGate, ProfileGate } from '../services/profileGate.js';
import { initProfileService, ProfileService } from '../services/profileService.js';
import { StateStore } from '../services/StateStore.js';
import { PostgresJourneyEventCheckpointRepository } from './JourneyEventCheckpointRepository.js';
import { normalizeInboundMessage } from '../utils/messageNormalizer.js';

const enabled = process.env.YANA_REDIS_OUTAGE_DRILL === 'true';
const marker = '/outage-markers';
async function waitFor(name: string) {
  const deadline = Date.now() + 45_000;
  while (!existsSync(`${marker}/${name}`)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${name}`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

describe.skipIf(!enabled)('isolated Redis server outage drill', () => {
  afterAll(async () => { initConversationControlPlane(); initProfileGate(); initProfileService(); await pool.end(); });

  it('commits the canonical switch while Redis is stopped and reloads it after recovery', async () => {
    const phone = '+94770000888';
    const traveller = `whatsapp:${phone}`;
    const cache = new StateStore();
    await cache.connect();
    await pool.query('INSERT INTO users(phone_number,phone_hash) VALUES($1,$2)', [phone, 'outage-drill-only']);
    initProfileService({ getProfile: async () => ({ userId: traveller, form: { preferredName: 'Synthetic' },
      createdAt: new Date(), updatedAt: new Date() }) } as unknown as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    const hotel = new HotelSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    const initial = await hotel.getAuthoritative(traveller);
    expect(initial?.lifecycleStatus).toBe('active');
    expect(await cache.getJson(`hotel-search:${traveller}`)).toBeTruthy();
    initConversationControlPlane(new ConversationControlPlane({
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async (_prompt, context) => {
        const proposal = { role: 'new_intent' as const, intent: 'restaurant_search', entities: { location: 'Colombo' }, confidence: .99,
          taskTransition: 'switch' as const, suggestedAction: 'none' as const,
          responseText: 'Let us discuss restaurants.' };
        const analysis = new ConversationAnalyzer().analyze(context);
        const decision = new DecisionEngine().decide({ context, analysis, interpretation: proposal });
        return { ...proposal, structuredOperation: { action: 'workflow_transition' as const, operation: 'switch' as const,
          intent: proposal.intent,
          source: { workflow: 'hotel' as const, id: context.activeSession!.id!,
            expectedRevision: context.activeSession!.revision!,
            expectedLifecycleStatus: context.activeSession!.lifecycleStatus ?? 'active' as const },
          target: { workflow: 'restaurant' as const, id: null, expectedRevision: null, expectedLifecycleStatus: 'absent' as const },
          criteria: decision.sessionPatch?.collectedFields ?? decision.entities } };
      } } }),
    }));
    writeFileSync(`${marker}/ready`, 'cache populated', { flag: 'wx' });
    await waitFor('down');
    const eventId = 'SM-disposable-redis-outage-switch';
    const response = await processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: eventId, From: traveller, To: 'whatsapp:+15550000000', Body: 'Switch to restaurants in Colombo',
    }), 'corr-disposable-redis-outage', true);
    expect(response.reply).toContain('Let us discuss restaurants.');
    const restaurant = new RestaurantSearchSessionService(cache);
    const events = new PostgresJourneyEventCheckpointRepository();
    const savedHotel = await hotel.getAuthoritative(traveller);
    const savedRestaurant = await restaurant.getAuthoritative(traveller);
    expect(savedHotel?.id).toBe(initial?.id);
    expect(savedHotel?.lifecycleStatus).toBe('paused');
    expect(savedRestaurant?.lifecycleStatus).toBe('active');
    expect((await events.findByUserId(traveller))?.eventId).toBe(response.canonicalEvent!.eventId);
    expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', [eventId])).rows[0]?.processing_status).toBe('accepted');
    const audit = await pool.query('SELECT workflow_id,state_version FROM journey_workflow_transitions WHERE user_key=$1 ORDER BY workflow_id,state_version', [traveller]);
    writeFileSync(`${marker}/committed`, JSON.stringify({ eventId: response.canonicalEvent!.eventId,
      hotelId: savedHotel?.id, restaurantId: savedRestaurant?.id, auditCount: audit.rowCount }), { flag: 'wx' });
    await waitFor('up');
    const restored = new StateStore();
    await restored.connect();
    const recoveredHotel = new HotelSearchSessionService(restored);
    const recoveredRestaurant = new RestaurantSearchSessionService(restored);
    expect((await recoveredHotel.get(traveller))?.lifecycleStatus).toBe('paused');
    expect((await recoveredRestaurant.get(traveller))?.id).toBe(savedRestaurant?.id);
    expect((await recoveredRestaurant.get(traveller))?.lifecycleStatus).toBe('active');
    const rawCache = await (restored.getClient() as { get(key: string): Promise<string | null> }).get(`restaurant-search:${traveller}`);
    expect(rawCache).toBeTruthy();
    expect(JSON.parse(rawCache!).id).toBe(savedRestaurant?.id);
    expect((await pool.query('SELECT count(*)::int AS count FROM journey_inbound_events WHERE source_event_id=$1 AND processing_status=$2', [eventId, 'accepted'])).rows[0].count).toBe(1);
    expect((await pool.query('SELECT workflow_id,state_version FROM journey_workflow_transitions WHERE user_key=$1 ORDER BY workflow_id,state_version', [traveller])).rows).toEqual(audit.rows);
    console.log('outage_recovery_verified', { hotelId: savedHotel?.id, restaurantId: savedRestaurant?.id,
      eventId: response.canonicalEvent!.eventId, acceptedCount: 1, auditCount: audit.rowCount, redisCacheRestored: true });
    await restored.disconnect();
  }, 100_000);
});
