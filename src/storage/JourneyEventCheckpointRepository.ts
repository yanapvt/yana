import { pool } from '../db/connection.js';
import type { PoolClient } from 'pg';
import type { CanonicalConversationEvent, PendingWorkflowSwitch } from '../types/core.js';
import { PersistenceError } from './Persistence.js';
import { randomUUID } from 'node:crypto';
import { retryTransientDatabaseRead } from '../db/transientReadRetry.js';

export type JourneyEventCheckpoint = Pick<CanonicalConversationEvent,
  'eventId' | 'sourceEventId' | 'idempotencyKey' | 'correlationId' | 'userId' |
  'channel' | 'eventType' | 'conversationId' | 'sessionId' | 'workflowId' |
  'expectedStateVersion' | 'stateVersion' | 'contextId' |
  'occurredAt' | 'receivedAt'>;

export interface JourneyEventCheckpointRepository {
  receive?(event: JourneyEventCheckpoint, payload: Record<string, unknown>, metadata: CanonicalConversationEvent['metadata']): Promise<{ eventId: string; status: string; inserted: boolean; claimId?: string }>;
  markOutcome?(eventId: string, outcome: 'clarification' | 'rejected' | 'retryable', claimId?: string): Promise<boolean>;
  claimRetry?(eventId: string, userId: string, idempotencyKey: string): Promise<string | null>;
  saveAccepted(event: JourneyEventCheckpoint, payload?: Record<string, unknown>,
    metadata?: CanonicalConversationEvent['metadata'], transaction?: PoolClient): Promise<boolean | void>;
  findByUserId(userId: string): Promise<JourneyEventCheckpoint | null>;
}

export interface ConversationContinuation {
  acceptedEventId?: string | null;
  destinationContext?: { current: string | null; comparisons: string[]; sourceEventId: string } | null;
  topic: string | null;
  pendingQuestion: { text: string; expectedAnswerType?: string; workflowId?: string;
    proposedTransition?: PendingWorkflowSwitch;
    remaining?: Array<{ text: string; expectedAnswerType?: string }> } | null;
  outboundQuestion?: { eventId: string; question: NonNullable<ConversationContinuation['pendingQuestion']>;
    status: 'attempted' | 'provider_accepted' | 'sent' | 'delivered' | 'failed';
    providerMessageId?: string; priorQuestion?: ConversationContinuation['pendingQuestion'] } | null;
  revision: number;
  generation: number;
  eventId: string | null;
}

export interface ConversationContinuationRepository {
  find(userId: string, conversationId: string): Promise<ConversationContinuation | null>;
  save(userId: string, conversationId: string, acceptedEventId: string,
    state: Pick<ConversationContinuation, 'topic' | 'pendingQuestion' | 'outboundQuestion'>,
    advanceGeneration: boolean): Promise<ConversationContinuation | null>;
  saveUnaccepted?(userId: string, conversationId: string, eventId: string,
    expectedAcceptedEventId: string | null, expectedRevision: number,
    state: Pick<ConversationContinuation, 'topic' | 'pendingQuestion' | 'outboundQuestion'>,
    outcome: 'clarification' | 'rejected' | 'retryable', claimId?: string): Promise<ConversationContinuation | null>;
  updateOutbound(userId: string, conversationId: string, eventId: string,
    status: NonNullable<ConversationContinuation['outboundQuestion']>['status'],
    providerMessageId?: string): Promise<ConversationContinuation | null>;
  updateOutboundByProviderId(providerMessageId: string,
    status: 'sent' | 'delivered' | 'failed'): Promise<{ userId: string; state: ConversationContinuation } | null>;
  commitDestination?(userId: string, conversationId: string, eventId: string, expectedRevision: number,
    context: NonNullable<ConversationContinuation['destinationContext']>): Promise<ConversationContinuation | null>;
  resetInTransaction?(userId: string, conversationId: string, eventId: string, expectedRevision: number,
    transaction: PoolClient): Promise<ConversationContinuation | null>;
}

/** Extends the existing accepted-event checkpoint; no second session store. */
export class PostgresConversationContinuationRepository implements ConversationContinuationRepository {
  async find(userId: string, conversationId: string): Promise<ConversationContinuation | null> {
    const result = await pool.query<{
      conversation_topic: string | null; pending_question: ConversationContinuation['pendingQuestion'];
      outbound_question: ConversationContinuation['outboundQuestion'];
      conversation_revision: number; conversation_generation: number;
      conversation_state_event_id: string | null; conversation_destination_context: ConversationContinuation['destinationContext'];
      accepted_event_id: string | null;
    }>(`SELECT conversation_topic,pending_question,outbound_question,conversation_destination_context,conversation_revision,
        conversation_generation,conversation_state_event_id,event_id AS accepted_event_id
        FROM journey_event_checkpoints WHERE user_key=$1 AND conversation_id=$2`,
    [userId, conversationId]);
    return result.rows[0] ? continuationFromRow(result.rows[0]) : null;
  }

  /** Persist a clarification without changing which event was accepted. */
  async saveUnaccepted(userId: string, conversationId: string, eventId: string,
    expectedAcceptedEventId: string | null, expectedRevision: number,
    state: Pick<ConversationContinuation, 'topic' | 'pendingQuestion' | 'outboundQuestion'>,
    outcome: 'clarification' | 'rejected' | 'retryable', claimId?: string, transaction?: PoolClient): Promise<ConversationContinuation | null> {
    const client = transaction ?? await pool.connect();
    const owned = !transaction;
    try {
      if (owned) await client.query('BEGIN');
      const receipt = await client.query<{ event_sequence: string }>(`SELECT event_sequence FROM journey_inbound_events
        WHERE event_id=$1 AND user_key=$2 AND conversation_id=$3 AND processing_status='received'
          AND processing_claim_id=$4::uuid AND processing_lease_until>clock_timestamp() FOR UPDATE`,
      [eventId, userId, conversationId, claimId ?? null]);
      if (!receipt.rows[0]) { if (owned) await client.query('ROLLBACK'); return null; }
      const values = [userId, conversationId, eventId, expectedAcceptedEventId, expectedRevision,
        state.topic, state.pendingQuestion ? JSON.stringify(state.pendingQuestion) : null,
        state.outboundQuestion ? JSON.stringify(state.outboundQuestion) : null, receipt.rows[0].event_sequence];
      const updated = await client.query(`UPDATE journey_event_checkpoints SET conversation_topic=$6,
        pending_question=$7::jsonb,outbound_question=$8::jsonb,conversation_revision=conversation_revision+1,
        conversation_state_event_id=$3 WHERE user_key=$1 AND conversation_id=$2
        AND event_id IS NOT DISTINCT FROM $4::uuid AND conversation_revision=$5
        AND last_sequence < $9::bigint AND conversation_state_event_id IS DISTINCT FROM $3::uuid
        RETURNING conversation_topic,pending_question,outbound_question,conversation_destination_context,
          conversation_revision,conversation_generation,conversation_state_event_id,event_id AS accepted_event_id`, values);
      let row = updated.rows[0];
      if (!row && expectedAcceptedEventId === null && expectedRevision === 0) {
        const inserted = await client.query(`INSERT INTO journey_event_checkpoints
          (user_key,conversation_id,conversation_topic,pending_question,outbound_question,conversation_revision,conversation_state_event_id,accepted_at)
          VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,1,$6,NULL) ON CONFLICT (user_key) DO NOTHING
          RETURNING conversation_topic,pending_question,outbound_question,conversation_destination_context,
            conversation_revision,conversation_generation,conversation_state_event_id,event_id AS accepted_event_id`,
        [userId, conversationId, state.topic, state.pendingQuestion ? JSON.stringify(state.pendingQuestion) : null,
          state.outboundQuestion ? JSON.stringify(state.outboundQuestion) : null, eventId]);
        row = inserted.rows[0];
      }
      if (!row) { if (owned) await client.query('ROLLBACK'); return null; }
      const finalized = await client.query("UPDATE journey_inbound_events SET processing_status=$2,processing_claim_id=NULL,processing_lease_until=NULL WHERE event_id=$1 AND processing_status='received' AND processing_claim_id=$3::uuid AND processing_lease_until>clock_timestamp()", [eventId, outcome, claimId ?? null]);
      if (finalized.rowCount !== 1) throw new PersistenceError('conflict');
      if (owned) await client.query('COMMIT');
      return continuationFromRow(row);
    } catch (error) { if (owned) await client.query('ROLLBACK').catch(() => undefined); throw error; }
    finally { if (owned) client.release(); }
  }

  async save(userId: string, conversationId: string, acceptedEventId: string,
    state: Pick<ConversationContinuation, 'topic' | 'pendingQuestion' | 'outboundQuestion'>,
    advanceGeneration: boolean): Promise<ConversationContinuation | null> {
    const result = await pool.query<{
      conversation_topic: string | null; pending_question: ConversationContinuation['pendingQuestion'];
      outbound_question: ConversationContinuation['outboundQuestion'];
      conversation_revision: number; conversation_generation: number;
      conversation_state_event_id: string | null; conversation_destination_context: ConversationContinuation['destinationContext'];
    }>(`UPDATE journey_event_checkpoints SET conversation_topic=$4,pending_question=$5::jsonb,
        outbound_question=$7::jsonb,
        conversation_destination_context=CASE WHEN $6 THEN NULL ELSE conversation_destination_context END,
        conversation_revision=conversation_revision+1,
        conversation_generation=conversation_generation+CASE WHEN $6 THEN 1 ELSE 0 END,
        conversation_state_event_id=$3
        WHERE user_key=$1 AND conversation_id=$2 AND event_id=$3
         RETURNING conversation_topic,pending_question,outbound_question,conversation_destination_context,conversation_revision,
          conversation_generation,conversation_state_event_id`,
    [userId, conversationId, acceptedEventId, state.topic,
      state.pendingQuestion ? JSON.stringify(state.pendingQuestion) : null, advanceGeneration,
      state.outboundQuestion ? JSON.stringify(state.outboundQuestion) : null]);
    return result.rows[0] ? continuationFromRow(result.rows[0]) : null;
  }
  async commitDestination(userId: string, conversationId: string, eventId: string, expectedRevision: number,
    context: NonNullable<ConversationContinuation['destinationContext']>, transaction?: PoolClient): Promise<ConversationContinuation | null> {
    const result = await (transaction ?? pool).query<{
      conversation_topic: string | null; pending_question: ConversationContinuation['pendingQuestion'];
      outbound_question: ConversationContinuation['outboundQuestion']; conversation_revision: number;
      conversation_generation: number; conversation_state_event_id: string | null;
      conversation_destination_context: ConversationContinuation['destinationContext'];
    }>(`UPDATE journey_event_checkpoints SET conversation_destination_context=$5::jsonb,
        conversation_revision=conversation_revision+1, conversation_state_event_id=$3
        WHERE user_key=$1 AND conversation_id=$2 AND event_id=$3 AND conversation_revision=$4
        RETURNING conversation_topic,pending_question,outbound_question,conversation_destination_context,
          conversation_revision,conversation_generation,conversation_state_event_id`,
    [userId, conversationId, eventId, expectedRevision, JSON.stringify(context)]);
    return result.rows[0] ? continuationFromRow(result.rows[0]) : null;
  }
  async resetInTransaction(userId: string, conversationId: string, eventId: string, expectedRevision: number,
    transaction: PoolClient): Promise<ConversationContinuation | null> {
    const result = await transaction.query<{
      conversation_topic: string | null; pending_question: ConversationContinuation['pendingQuestion'];
      outbound_question: ConversationContinuation['outboundQuestion']; conversation_revision: number;
      conversation_generation: number; conversation_state_event_id: string | null;
      conversation_destination_context: ConversationContinuation['destinationContext'];
    }>(`UPDATE journey_event_checkpoints SET conversation_topic=NULL,pending_question=NULL,outbound_question=NULL,
        conversation_destination_context=NULL,conversation_revision=conversation_revision+1,
        conversation_generation=conversation_generation+1,conversation_state_event_id=$3
        WHERE user_key=$1 AND conversation_id=$2 AND event_id=$3 AND conversation_revision=$4
        RETURNING conversation_topic,pending_question,outbound_question,conversation_destination_context,
          conversation_revision,conversation_generation,conversation_state_event_id`,
    [userId, conversationId, eventId, expectedRevision]);
    return result.rows[0] ? continuationFromRow(result.rows[0]) : null;
  }
  async updateOutbound(userId: string, conversationId: string, eventId: string,
    status: NonNullable<ConversationContinuation['outboundQuestion']>['status'],
    providerMessageId?: string): Promise<ConversationContinuation | null> {
    const result = await pool.query<{
      conversation_topic: string | null; pending_question: ConversationContinuation['pendingQuestion'];
      outbound_question: ConversationContinuation['outboundQuestion']; conversation_revision: number;
      conversation_generation: number; conversation_state_event_id: string | null;
    }>(`UPDATE journey_event_checkpoints SET
      pending_question=CASE WHEN $4='failed' AND pending_question=outbound_question->'question'
        THEN outbound_question->'priorQuestion'
        WHEN (event_id=$3::uuid OR conversation_state_event_id=$3::uuid)
          AND $4 IN ('provider_accepted','sent','delivered')
        THEN outbound_question->'question' ELSE pending_question END,
      outbound_question=jsonb_set(jsonb_set(outbound_question,'{status}',to_jsonb($4::text)),
        '{providerMessageId}',to_jsonb(COALESCE($5::text,outbound_question->>'providerMessageId'))),
      conversation_revision=conversation_revision+1
      WHERE user_key=$1 AND conversation_id=$2 AND outbound_question->>'eventId'=$3
        AND (outbound_question->>'status'='attempted'
          OR outbound_question->>'status'='provider_accepted' AND $4 IN ('sent','delivered','failed')
          OR outbound_question->>'status'='sent' AND $4 IN ('delivered','failed'))
      RETURNING conversation_topic,pending_question,outbound_question,conversation_destination_context,conversation_revision,
        conversation_generation,conversation_state_event_id`,
    [userId, conversationId, eventId, status, providerMessageId ?? null]);
    return result.rows[0] ? continuationFromRow(result.rows[0]) : null;
  }
  async updateOutboundByProviderId(providerMessageId: string,
    status: 'sent' | 'delivered' | 'failed'): Promise<{ userId: string; state: ConversationContinuation } | null> {
    const result = await pool.query<{
      user_key: string; conversation_topic: string | null;
      pending_question: ConversationContinuation['pendingQuestion'];
      outbound_question: ConversationContinuation['outboundQuestion']; conversation_revision: number;
      conversation_generation: number; conversation_state_event_id: string | null;
    }>(`UPDATE journey_event_checkpoints SET
      pending_question=CASE WHEN $2='failed' AND pending_question=outbound_question->'question'
        THEN outbound_question->'priorQuestion' ELSE pending_question END,
      outbound_question=jsonb_set(outbound_question,'{status}',to_jsonb($2::text)),
      conversation_revision=conversation_revision+1
      WHERE outbound_question->>'providerMessageId'=$1
        AND (outbound_question->>'status'='provider_accepted' AND $2 IN ('sent','delivered','failed')
          OR outbound_question->>'status'='sent' AND $2 IN ('delivered','failed'))
      RETURNING user_key,conversation_topic,pending_question,outbound_question,conversation_destination_context,conversation_revision,
        conversation_generation,conversation_state_event_id`, [providerMessageId, status]);
    return result.rows[0] ? { userId: result.rows[0].user_key,
      state: continuationFromRow(result.rows[0]) } : null;
  }
}

function continuationFromRow(row: {
  conversation_topic: string | null; pending_question: ConversationContinuation['pendingQuestion'];
  outbound_question?: ConversationContinuation['outboundQuestion'];
  conversation_destination_context?: ConversationContinuation['destinationContext'];
  conversation_revision: number; conversation_generation: number;
  conversation_state_event_id: string | null;
  accepted_event_id?: string | null;
}): ConversationContinuation {
  return { topic: row.conversation_topic, pendingQuestion: row.pending_question,
    ...(row.accepted_event_id !== undefined ? { acceptedEventId: row.accepted_event_id } : {}),
    destinationContext: row.conversation_destination_context ?? null,
    outboundQuestion: row.outbound_question ?? null,
    revision: row.conversation_revision, generation: row.conversation_generation,
    eventId: row.conversation_state_event_id };
}

export class PostgresJourneyEventCheckpointRepository implements JourneyEventCheckpointRepository {
  async receive(event: JourneyEventCheckpoint, payload: Record<string, unknown>, metadata: CanonicalConversationEvent['metadata']): Promise<{ eventId: string; status: string; inserted: boolean; claimId?: string }> {
    const claimId = randomUUID();
    const result = await pool.query<{ event_id: string; processing_status: string }>(`INSERT INTO journey_inbound_events
      (event_id,user_key,source_event_id,idempotency_key,correlation_id,channel,event_type,conversation_id,session_id,workflow_id,
       expected_state_version,state_version,context_id,payload,metadata,occurred_at,received_at,processing_status,processing_claim_id,processing_lease_until)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'received',$18,clock_timestamp()+INTERVAL '5 minutes')
      ON CONFLICT DO NOTHING RETURNING event_id,processing_status`,
      [event.eventId,event.userId,event.sourceEventId,event.idempotencyKey,event.correlationId,event.channel,event.eventType,
        event.conversationId,event.sessionId,event.workflowId,event.expectedStateVersion,event.stateVersion,event.contextId,
        JSON.stringify(payload),JSON.stringify(metadata),event.occurredAt,event.receivedAt,claimId]);
    if (result.rows[0]) return { eventId: result.rows[0].event_id, status: result.rows[0].processing_status, inserted: true, claimId };
    const previous = await pool.query<{ event_id: string; processing_status: string; same_operation: boolean }>(
      `SELECT event_id,processing_status,
        (payload=$3::jsonb AND workflow_id IS NOT DISTINCT FROM $4 AND expected_state_version IS NOT DISTINCT FROM $5) AS same_operation
       FROM journey_inbound_events WHERE idempotency_key=$1 AND user_key=$2`,
      [event.idempotencyKey,event.userId,JSON.stringify(payload),event.workflowId,event.expectedStateVersion]);
    if (!previous.rows[0]) throw new PersistenceError('conflict');
    if (event.channel === 'website_ui' && payload.action === 'update_draft' && !previous.rows[0].same_operation) {
      throw new PersistenceError('conflict');
    }
    return { eventId: previous.rows[0].event_id, status: previous.rows[0].processing_status, inserted: false };
  }

  async markOutcome(eventId: string, outcome: 'clarification' | 'rejected' | 'retryable', claimId?: string): Promise<boolean> {
    const updated = await pool.query("UPDATE journey_inbound_events SET processing_status=$2,processing_claim_id=NULL,processing_lease_until=NULL WHERE event_id=$1 AND processing_status='received' AND processing_claim_id=$3::uuid AND processing_lease_until>clock_timestamp()", [eventId, outcome, claimId ?? null]);
    return updated.rowCount === 1;
  }

  async claimRetry(eventId: string, userId: string, idempotencyKey: string): Promise<string | null> {
    const claimId = randomUUID();
    const updated = await pool.query(`UPDATE journey_inbound_events SET processing_status='received',
      processing_claim_id=$4,processing_lease_until=clock_timestamp()+INTERVAL '5 minutes'
      WHERE event_id=$1 AND user_key=$2 AND idempotency_key=$3 AND
        (processing_status='retryable' OR (processing_status='received' AND
          (processing_lease_until IS NULL OR processing_lease_until<=clock_timestamp())))`,
    [eventId, userId, idempotencyKey, claimId]);
    return updated.rowCount === 1 ? claimId : null;
  }

  async saveAccepted(event: JourneyEventCheckpoint, payload: Record<string, unknown> = {},
    metadata: CanonicalConversationEvent['metadata'] = {}, transaction?: PoolClient): Promise<boolean> {
    const client = transaction ?? await pool.connect();
    const ownsTransaction = !transaction;
    try {
      if (ownsTransaction) await client.query('BEGIN');
      const inserted = await client.query<{ event_sequence: string }>(
        `INSERT INTO journey_inbound_events
         (event_id,user_key,source_event_id,idempotency_key,correlation_id,channel,event_type,
          conversation_id,session_id,workflow_id,expected_state_version,state_version,context_id,
          payload,metadata,occurred_at,received_at,processing_status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'accepted')
         ON CONFLICT (idempotency_key) DO UPDATE SET processing_status='accepted',processing_claim_id=NULL,processing_lease_until=NULL
           WHERE journey_inbound_events.event_id=EXCLUDED.event_id
             AND journey_inbound_events.user_key=EXCLUDED.user_key
             AND journey_inbound_events.processing_status='received'
             AND journey_inbound_events.processing_claim_id=$18::uuid
             AND journey_inbound_events.processing_lease_until>clock_timestamp()
         RETURNING event_sequence`,
        [event.eventId, event.userId, event.sourceEventId, event.idempotencyKey,
          event.correlationId, event.channel, event.eventType, event.conversationId,
          event.sessionId, event.workflowId, event.expectedStateVersion, event.stateVersion,
          event.contextId, JSON.stringify(payload), JSON.stringify(metadata),
          event.occurredAt, event.receivedAt, typeof metadata.processingClaimId === 'string' ? metadata.processingClaimId : null]
      );
      if (!inserted.rows[0]) {
        if (ownsTransaction) await client.query('ROLLBACK');
        return false;
      }
      const updated = await client.query(
      `INSERT INTO journey_event_checkpoints
       (user_key,event_id,source_event_id,idempotency_key,correlation_id,channel,event_type,
        conversation_id,session_id,workflow_id,expected_state_version,state_version,context_id,
        occurred_at,received_at,last_sequence,accepted_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,NOW())
       ON CONFLICT (user_key) DO UPDATE SET
         event_id=EXCLUDED.event_id, source_event_id=EXCLUDED.source_event_id,
         idempotency_key=EXCLUDED.idempotency_key, correlation_id=EXCLUDED.correlation_id,
         channel=EXCLUDED.channel, event_type=EXCLUDED.event_type,
         conversation_destination_context=CASE
           WHEN journey_event_checkpoints.conversation_id IS DISTINCT FROM EXCLUDED.conversation_id
           THEN NULL ELSE journey_event_checkpoints.conversation_destination_context END,
         conversation_id=EXCLUDED.conversation_id, session_id=EXCLUDED.session_id,
         workflow_id=EXCLUDED.workflow_id, expected_state_version=EXCLUDED.expected_state_version,
         state_version=EXCLUDED.state_version, context_id=EXCLUDED.context_id,
         occurred_at=EXCLUDED.occurred_at, received_at=EXCLUDED.received_at,
         last_sequence=EXCLUDED.last_sequence, accepted_at=NOW()
       WHERE journey_event_checkpoints.last_sequence < EXCLUDED.last_sequence`,
      [event.userId, event.eventId, event.sourceEventId, event.idempotencyKey,
        event.correlationId, event.channel, event.eventType, event.conversationId,
        event.sessionId, event.workflowId, event.expectedStateVersion, event.stateVersion,
        event.contextId, event.occurredAt, event.receivedAt, inserted.rows[0].event_sequence]
      );
      // Another transaction may have advanced the checkpoint after this event
      // obtained its sequence. Do not commit an event the checkpoint rejected.
      if (updated.rowCount !== 1) throw new PersistenceError('conflict');
      if (ownsTransaction) await client.query('COMMIT');
      return true;
    } catch (error) {
      if (ownsTransaction) await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally { if (ownsTransaction) client.release(); }
  }

  async findByUserId(userId: string): Promise<JourneyEventCheckpoint | null> {
    const result = await retryTransientDatabaseRead(() => pool.query<{
      event_id: string; source_event_id: string; idempotency_key: string; correlation_id: string;
      channel: JourneyEventCheckpoint['channel']; event_type: JourneyEventCheckpoint['eventType'];
      conversation_id: string; session_id: string; workflow_id: string | null;
      expected_state_version: number | null; state_version: number | null; context_id: string | null;
      occurred_at: Date; received_at: Date;
    }>(`SELECT event_id,source_event_id,idempotency_key,correlation_id,channel,event_type,
        conversation_id,session_id,workflow_id,expected_state_version,state_version,context_id,occurred_at,received_at
        FROM journey_event_checkpoints WHERE user_key=$1 AND event_id IS NOT NULL`, [userId]));
    const row = result.rows[0];
    return row ? { userId, eventId: row.event_id, sourceEventId: row.source_event_id,
      idempotencyKey: row.idempotency_key.trim(), correlationId: row.correlation_id,
      channel: row.channel, eventType: row.event_type, conversationId: row.conversation_id,
      sessionId: row.session_id, workflowId: row.workflow_id,
      expectedStateVersion: row.expected_state_version, stateVersion: row.state_version,
      contextId: row.context_id,
      occurredAt: row.occurred_at, receivedAt: row.received_at } : null;
  }
}
