import { createHash } from 'node:crypto';
import type { CanonicalConversationEvent } from '../types/core.js';
import { PersistenceError } from '../storage/Persistence.js';
import { PostgresJourneyEventCheckpointRepository,
  type JourneyEventCheckpoint, type JourneyEventCheckpointRepository } from '../storage/JourneyEventCheckpointRepository.js';
import { getStateStore, type StateStore } from './StateStore.js';
import type { PoolClient } from 'pg';

const CACHE_TTL_SECONDS = 24 * 60 * 60;

/** PostgreSQL is authoritative; Redis holds the latest event processed at ingress. */
export class JourneyEventCheckpointService {
  constructor(
    private readonly repository: JourneyEventCheckpointRepository = new PostgresJourneyEventCheckpointRepository(),
    private readonly store: StateStore = getStateStore()
  ) {}

  async receive(event: CanonicalConversationEvent): Promise<{ eventId: string; status: string; inserted: boolean; claimId?: string }> {
    if (!event.sessionId || !this.repository.receive) throw new PersistenceError();
    try { return await this.repository.receive(project(event), auditPayload(event.payload), event.metadata); }
    catch (error) {
      // A durable receipt failure happens before semantic interpretation. Keep
      // the traveller-facing response generic, but retain enough safe
      // infrastructure detail to distinguish a stale conflict from a database
      // failure in the correlated application logs.
      const detail = error && typeof error === 'object' ? error as { name?: unknown; code?: unknown } : {};
      const errorType = typeof detail.name === 'string' && /^[A-Za-z][A-Za-z0-9]{0,79}$/.test(detail.name)
        ? detail.name : error instanceof Error ? error.name : 'UnknownError';
      const storageCode = typeof detail.code === 'string' && /^[A-Z0-9]{5}$/.test(detail.code)
        ? detail.code : undefined;
      console.error('journey_event_receipt_failed', {
        operation: 'persist_receipt', correlationId: event.correlationId, eventId: event.eventId,
        errorType, storageCode,
        ...(error instanceof PersistenceError ? { outcome: error.status } : {}),
        redacted: true,
      });
      if (error instanceof PersistenceError) throw error;
      throw new PersistenceError();
    }
  }

  async markOutcome(event: CanonicalConversationEvent, outcome: 'clarification' | 'rejected' | 'retryable'): Promise<void> {
    if (!this.repository.markOutcome || !await this.repository.markOutcome(event.eventId, outcome,
      typeof event.metadata.processingClaimId === 'string' ? event.metadata.processingClaimId : undefined)) throw new PersistenceError('conflict');
  }

  async claimRetry(event: CanonicalConversationEvent): Promise<string | null> {
    if (!this.repository.claimRetry) throw new PersistenceError();
    try { return await this.repository.claimRetry(event.eventId, event.userId, event.idempotencyKey); }
    catch (error) { if (error instanceof PersistenceError) throw error; throw new PersistenceError(); }
  }

  async acceptInTransaction(event: CanonicalConversationEvent, client: PoolClient): Promise<boolean> {
    return (await this.repository.saveAccepted(project(event), auditPayload(event.payload), event.metadata, client)) !== false;
  }

  async accept(event: CanonicalConversationEvent): Promise<boolean> {
    if (!event.sessionId) throw new PersistenceError();
    const checkpoint = project(event);
    let accepted: boolean | void;
    try { accepted = await this.repository.saveAccepted(checkpoint, auditPayload(event.payload), event.metadata); }
    catch (error) {
      if (error instanceof PersistenceError) throw error;
      throw new PersistenceError();
    }
    if (accepted === false) return false;
    const latest = await this.repository.findByUserId(event.userId).catch(() => null);
    if (latest) await this.store.setJson(this.key(event.userId), { ...latest,
      lastProcessedEventId: latest.eventId }, CACHE_TTL_SECONDS).catch(() => undefined);
    return true;
  }

  async recover(userId: string): Promise<JourneyEventCheckpoint | null> {
    let checkpoint: JourneyEventCheckpoint | null;
    try { checkpoint = await this.repository.findByUserId(userId); }
    catch { throw new PersistenceError(); }
    if (checkpoint) await this.store.setJson(this.key(userId), { ...checkpoint,
      lastProcessedEventId: checkpoint.eventId }, CACHE_TTL_SECONDS).catch(() => undefined);
    return checkpoint;
  }

  private key(userId: string): string {
    return `journey:last-accepted:${createHash('sha256').update(userId).digest('hex')}`;
  }
}

function project(event: CanonicalConversationEvent): JourneyEventCheckpoint {
  const { eventId, sourceEventId, idempotencyKey, correlationId, userId, channel, eventType,
    conversationId, sessionId, workflowId, expectedStateVersion, stateVersion, contextId,
    occurredAt, receivedAt } = event;
  return { eventId, sourceEventId, idempotencyKey, correlationId, userId, channel, eventType,
    conversationId, sessionId, workflowId, expectedStateVersion, stateVersion, contextId,
    occurredAt, receivedAt };
}

function auditPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const content = payload.content;
  if (!content || typeof content !== 'object') return { ...payload };
  const safe = { ...(content as Record<string, unknown>) };
  if ('audioUrl' in safe) safe.audioUrl = '[redacted media URL]';
  if ('mediaUrl' in safe) safe.mediaUrl = '[redacted media URL]';
  if (safe.type === 'interactive' && typeof safe.selectedId === 'string' && safe.selectedId.startsWith('yana1.')) {
    safe.selectedId = '[redacted signed UI action]';
  }
  return { ...payload, content: safe };
}
