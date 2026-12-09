import crypto from 'node:crypto';
import { pool } from '../db/connection.js';
import { getStateStore, type StateStore } from './StateStore.js';

export type InboundEffectClass = 'read_only' | 'repeatable_external_effect';
export type IdempotencyDecision = 'new' | 'duplicate' | 'unavailable';

export interface DurableInboundClaimStore {
  claim(input: { provider: string; messageIdHash: string; sourceEventId: string; correlationId: string; effectClass: InboundEffectClass; expiresAt: Date }): Promise<boolean>;
}

export class PostgresInboundClaimStore implements DurableInboundClaimStore {
  async claim(input: { provider: string; messageIdHash: string; sourceEventId: string; correlationId: string; effectClass: InboundEffectClass; expiresAt: Date }): Promise<boolean> {
    const result = await pool.query(
      `INSERT INTO inbound_message_claims(provider, message_id_hash, correlation_id, effect_class, expires_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (provider, message_id_hash) DO UPDATE SET
         correlation_id=EXCLUDED.correlation_id, effect_class=EXCLUDED.effect_class,
         claimed_at=NOW(), expires_at=EXCLUDED.expires_at
       WHERE inbound_message_claims.expires_at <= NOW()
          OR EXISTS (
            SELECT 1 FROM journey_inbound_events e
            WHERE e.source_event_id=$6
              AND e.channel=CASE $1 WHEN 'twilio' THEN 'whatsapp_twilio'
                WHEN 'openwa' THEN 'whatsapp_openwa' WHEN 'meta' THEN 'whatsapp_meta' ELSE '' END
              AND e.processing_status='retryable'
          )
       RETURNING message_id_hash`,
      [input.provider, input.messageIdHash, input.correlationId, input.effectClass, input.expiresAt, input.sourceEventId]
    );
    return result.rowCount === 1;
  }
}

export class InboundIdempotencyService {
  constructor(
    private readonly stateStore: StateStore = getStateStore(),
    private readonly durableStore: DurableInboundClaimStore = new PostgresInboundClaimStore(),
    private readonly ttlSeconds = 24 * 60 * 60,
    private readonly clock: () => Date = () => new Date()
  ) {}

  async claim(provider: string, messageId: string, correlationId: string, effectClass: InboundEffectClass): Promise<IdempotencyDecision> {
    const hash = crypto.createHash('sha256').update(messageId).digest('hex');
    const cacheKey = `webhook:${provider}:message:${hash}`;
    let cacheDuplicate = false;
    try {
      await this.stateStore.connect();
      if (!this.stateStore.isConnected()) throw new Error('redis_unavailable');
      const result = await this.stateStore.getClient().set(cacheKey, correlationId, { NX: true, EX: this.ttlSeconds });
      cacheDuplicate = result === null;
    } catch { /* Postgres remains the authoritative shared claim. */ }
    try {
      const created = await this.durableStore.claim({
        provider, messageIdHash: hash, sourceEventId: messageId, correlationId, effectClass,
        expiresAt: new Date(this.clock().getTime() + this.ttlSeconds * 1000),
      });
      // A retryable canonical receipt is the only condition under which the
      // durable claim can be reacquired before its ordinary TTL. Remove the
      // stale hot-cache marker so the next delivery is decided by PostgreSQL.
      if (created && cacheDuplicate) await this.stateStore.getClient().del(cacheKey).catch(() => undefined);
      return created ? 'new' : 'duplicate';
    } catch (error) {
      console.error('inbound_idempotency_claim_failed', {
        provider,
        correlationId,
        effectClass,
        errorType: error instanceof Error ? 'Error' : typeof error,
        errorCode: getSafeInfrastructureErrorCode(error),
        redacted: true,
      });
      return effectClass === 'read_only' ? 'new' : 'unavailable';
    }
  }
}

function getSafeInfrastructureErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && /^(?:[0-9A-Z]{5}|E[A-Z0-9_]{2,31})$/.test(code)
    ? code
    : undefined;
}

let instance: InboundIdempotencyService | undefined;
export function getInboundIdempotencyService(): InboundIdempotencyService {
  return instance ??= new InboundIdempotencyService();
}
export function initInboundIdempotencyService(value: InboundIdempotencyService): void { instance = value; }
