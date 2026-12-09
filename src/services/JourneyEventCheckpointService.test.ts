import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { normalizeInboundMessage } from '../utils/messageNormalizer.js';
import { createInboundConversationEvent } from '../orchestration/CanonicalConversationEvent.js';
import { FixtureStateStore } from '../tests/fixtures/sessionStorage.js';
import type { JourneyEventCheckpoint, JourneyEventCheckpointRepository } from '../storage/JourneyEventCheckpointRepository.js';
import { JourneyEventCheckpointService } from './JourneyEventCheckpointService.js';
import { PersistenceError } from '../storage/Persistence.js';

const userId = 'whatsapp:+94770000001';
const cacheKey = `journey:last-accepted:${createHash('sha256').update(userId).digest('hex')}`;
function event() {
  return { ...createInboundConversationEvent(normalizeInboundMessage({ MessageSid: 'SM-checkpoint',
    From: userId, To: 'whatsapp:+14155238886', Body: 'Continue' }), 'correlation-checkpoint'),
    sessionId: 'session:journey-1' };
}

describe('accepted event checkpoint', () => {
  it('records a received event without advancing the accepted checkpoint cache', async () => {
    const cache = new FixtureStateStore();
    const accepted = event();
    const checkpoint = new JourneyEventCheckpointService({
      receive: async (header) => ({ eventId: header.eventId, status: 'received', inserted: true }),
      saveAccepted: async () => { throw new Error('must not accept during receipt'); },
      findByUserId: async () => null,
    }, cache as any);
    await expect(checkpoint.receive(accepted)).resolves.toEqual({ eventId: accepted.eventId, status: 'received', inserted: true });
    expect(await cache.getJson(cacheKey)).toBeNull();
  });

  it('returns the existing receipt identity for duplicate delivery', async () => {
    const first = event();
    const duplicate = event();
    const checkpoint = new JourneyEventCheckpointService({
      receive: async () => ({ eventId: first.eventId, status: 'received', inserted: false }),
      saveAccepted: async () => { throw new Error('must not accept during receipt'); },
      findByUserId: async () => null,
    }, new FixtureStateStore() as any);
    await expect(checkpoint.receive(duplicate)).resolves.toEqual({ eventId: first.eventId, status: 'received', inserted: false });
  });

  it('logs only safe correlated receipt failure details while returning the same safe persistence error', async () => {
    const current = event();
    const error = Object.assign(new Error('secret connection string'), { code: '08006' });
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const checkpoint = new JourneyEventCheckpointService({
      receive: async () => { throw error; },
      saveAccepted: async () => undefined,
      findByUserId: async () => null,
    }, new FixtureStateStore() as any);
    try {
      await expect(checkpoint.receive(current)).rejects.toMatchObject({ status: 'failed',
        message: 'I could not save this change safely. Please try again.' });
      expect(log).toHaveBeenCalledWith('journey_event_receipt_failed', expect.objectContaining({
        operation: 'persist_receipt', correlationId: current.correlationId, eventId: current.eventId,
        errorType: 'Error', storageCode: '08006', redacted: true,
      }));
      expect(JSON.stringify(log.mock.calls)).not.toContain('secret connection string');
    } finally { log.mockRestore(); }
  });

  it('redacts signed Meta action bearer tokens from the persisted event audit payload', async () => {
    let storedPayload: Record<string, unknown> | undefined;
    const message = normalizeInboundMessage({ MessageSid: 'SM-signed-action', From: userId,
      To: 'whatsapp:+14155238886', Body: 'View selection' });
    const actionEvent = { ...createInboundConversationEvent({
      ...message, type: 'interactive', inputType: 'interactive', content: { type: 'interactive',
        interactionType: 'button_reply', selectedId: 'yana1.private-signed-bearer.signature' },
      metadata: { provider: 'meta' },
    }, 'correlation-signed-action'), sessionId: 'session:journey-1' };
    const checkpoint = new JourneyEventCheckpointService({
      receive: async (_header, payload) => { storedPayload = payload; return { eventId: actionEvent.eventId, status: 'received', inserted: true }; },
      saveAccepted: async () => undefined,
      findByUserId: async () => null,
    }, new FixtureStateStore() as any);
    await checkpoint.receive(actionEvent);
    expect((storedPayload?.content as Record<string, unknown>).selectedId).toBe('[redacted signed UI action]');
    expect(JSON.stringify(storedPayload)).not.toContain('private-signed-bearer');
  });

  it('rejects an outcome update when the received event was already finalized', async () => {
    const checkpoint = new JourneyEventCheckpointService({
      markOutcome: async () => false,
      saveAccepted: async () => true,
      findByUserId: async () => null,
    }, new FixtureStateStore() as any);
    await expect(checkpoint.markOutcome(event(), 'clarification')).rejects.toMatchObject({ status: 'conflict' });
  });

  it('recovers the last accepted header from durable storage after Redis loss', async () => {
    const records = new Map<string, JourneyEventCheckpoint>();
    const repository: JourneyEventCheckpointRepository = {
      saveAccepted: async (checkpoint) => { records.set(checkpoint.userId, structuredClone(checkpoint)); },
      findByUserId: async (id) => structuredClone(records.get(id) ?? null),
    };
    const firstCache = new FixtureStateStore();
    const checkpoint = new JourneyEventCheckpointService(repository, firstCache as any);
    const accepted = event();
    await checkpoint.accept(accepted);
    expect(records.get(userId)).toMatchObject({ eventId: accepted.eventId,
      workflowId: null, sourceEventId: 'SM-checkpoint', correlationId: 'correlation-checkpoint' });
    expect(JSON.stringify(records.get(userId))).not.toContain('Continue');
    expect(await firstCache.getJson(cacheKey)).toMatchObject({ lastProcessedEventId: accepted.eventId });
    firstCache.clear();
    const restartedCache = new FixtureStateStore();
    const restored = await new JourneyEventCheckpointService(repository, restartedCache as any).recover(userId);
    expect(restored?.eventId).toBe(accepted.eventId);
    expect(await restartedCache.getJson(cacheKey)).toMatchObject({ lastProcessedEventId: accepted.eventId });
    expect(JSON.stringify(restored)).not.toContain('rawPayload');
  });

  it('keeps PostgreSQL authoritative when Redis cannot accept a projection', async () => {
    let durable: JourneyEventCheckpoint | null = null;
    const repository: JourneyEventCheckpointRepository = {
      saveAccepted: async (checkpoint) => { durable = checkpoint; },
      findByUserId: async () => durable,
    };
    const unavailable = new FixtureStateStore();
    unavailable.setJson = async () => { throw new Error('Redis unavailable'); };
    const checkpoint = new JourneyEventCheckpointService(repository, unavailable as any);
    await checkpoint.accept(event());
    expect((await checkpoint.recover(userId))?.eventId).toBe(durable!.eventId);
  });

  it('does not publish a cache marker when the durable acceptance write fails', async () => {
    const cache = new FixtureStateStore();
    const checkpoint = new JourneyEventCheckpointService({
      saveAccepted: async () => { throw new Error('PostgreSQL unavailable'); },
      findByUserId: async () => null,
    }, cache as any);
    await expect(checkpoint.accept(event())).rejects.toMatchObject({ status: 'failed' });
    expect(await cache.getJson(cacheKey)).toBeNull();
  });

  it('preserves a stale-checkpoint conflict without publishing an accepted cache marker', async () => {
    const cache = new FixtureStateStore();
    const checkpoint = new JourneyEventCheckpointService({
      saveAccepted: async () => { throw new PersistenceError('conflict'); },
      findByUserId: async () => null,
    }, cache as any);
    await expect(checkpoint.accept(event())).rejects.toMatchObject({ status: 'conflict' });
    expect(await cache.getJson(cacheKey)).toBeNull();
  });

  it('passes a redacted original payload to durable audit while caching only event headers', async () => {
    const cache = new FixtureStateStore();
    let auditedPayload: Record<string, unknown> | undefined;
    let auditedMetadata: Record<string, unknown> | undefined;
    let durable: JourneyEventCheckpoint | null = null;
    const checkpoint = new JourneyEventCheckpointService({
      saveAccepted: async (header, payload, metadata) => {
        durable = header;
        auditedPayload = payload;
        auditedMetadata = metadata;
      },
      findByUserId: async () => durable,
    }, cache as any);
    const accepted = { ...event(), payload: { content: { type: 'audio',
      audioUrl: 'https://provider.example/private-audio', contentType: 'audio/ogg' } },
      metadata: { inputType: 'voice' } };
    await checkpoint.accept(accepted);
    expect(auditedPayload).toEqual({ content: { type: 'audio',
      audioUrl: '[redacted media URL]', contentType: 'audio/ogg' } });
    expect(auditedMetadata).toEqual({ inputType: 'voice' });
    expect(await cache.getJson(cacheKey)).toMatchObject({
      eventId: accepted.eventId, correlationId: accepted.correlationId,
    });
    expect(JSON.stringify(await cache.getJson(cacheKey))).not.toContain('private-audio');
  });

  it('rejects a second delivery with the same stable idempotency key', async () => {
    const acceptedKeys = new Set<string>();
    const checkpoint = new JourneyEventCheckpointService({
      saveAccepted: async (header) => {
        if (acceptedKeys.has(header.idempotencyKey)) return false;
        acceptedKeys.add(header.idempotencyKey);
        return true;
      },
      findByUserId: async () => null,
    }, new FixtureStateStore() as any);
    const first = event();
    const redelivery = event();
    expect(first.eventId).not.toBe(redelivery.eventId);
    expect(first.idempotencyKey).toBe(redelivery.idempotencyKey);
    expect(await checkpoint.accept(first)).toBe(true);
    expect(await checkpoint.accept(redelivery)).toBe(false);
    expect(acceptedKeys.size).toBe(1);
  });
});
