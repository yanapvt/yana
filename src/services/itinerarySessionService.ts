import { validateCriteria, canonicalField, WORKFLOW_SCHEMA_VERSION } from '../orchestration/WorkflowDefinitions.js';
import { PersistenceError } from '../storage/Persistence.js';
import crypto from 'node:crypto';
import type { PoolClient } from 'pg';
import { consumeWorkflowMutationPermit, type WorkflowMutationPermit } from '../orchestration/DecisionEngine.js';
import type { BasicProfileForm } from '../types/forms.js';
import { getStateStore, type StateStore } from './StateStore.js';
import type { GeneratedItinerary } from './ItineraryPlannerService.js';
import type { ItineraryCriteria } from './itineraryRequestMapper.js';
import { logInfrastructureFallback } from './InfrastructureLog.js';
import { retryTransientDatabaseRead } from '../db/transientReadRetry.js';
import {
  PostgresItinerarySessionRepository,
  type ItinerarySessionRepository,
} from '../storage/itinerarySessionRepository.js';

export type ItineraryState =
  | 'itinerary_form_sent'
  | 'itinerary_form_completed'
  | 'awaiting_preferences'
  | 'planning'
  | 'showing_itinerary'
  | 'editing_itinerary'
  | 'awaiting_booking'
  | 'completed';

export interface ItinerarySession {
  schemaVersion?: string;
  lifecycleStatus?: 'active' | 'paused';
  workspaceAccess?: { tokenHash: string; createdAt: string };
  revision?: number;
  id: string;
  userId: string;
  whatsappUserId: string;
  profileContext?: Partial<BasicProfileForm>;
  originalMessage?: string;
  itineraryFormResponseId?: string;
  criteria: ItineraryCriteria;
  additionalPreferences?: string;
  itinerary?: GeneratedItinerary;
  currentDay?: number;
  state: ItineraryState;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

const ITINERARY_SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;
const ITINERARY_SESSION_LIFETIME_MS = ITINERARY_SESSION_TTL_SECONDS * 1000;

export class ItinerarySessionService {
  constructor(
    private readonly store: StateStore = getStateStore(),
    private readonly repository: ItinerarySessionRepository = new PostgresItinerarySessionRepository()
  ) {}

  async getAuthoritative(userId: string): Promise<ItinerarySession | null> {
    try {
      return await retryTransientDatabaseRead(() => this.repository.findLatestActiveByUserId(userId));
    } catch (error) {
      if (error instanceof PersistenceError) throw error;
      if (process.env.NODE_ENV !== 'production') {
        const value = error && typeof error === 'object'
          ? error as { name?: unknown; code?: unknown; message?: unknown; stack?: unknown }
          : undefined;
        const frames = typeof value?.stack === 'string'
          ? value.stack.split('\n').slice(1, 9).map((frame) => {
            const match = frame.match(/(?:[/\\])([^/\\()]+:\d+:\d+)\)?$/);
            return match?.[1];
          }).filter((frame): frame is string => Boolean(frame))
          : [];
        console.error('itinerary_session_authoritative_read_failed', {
          stage: 'postgres_authoritative_read',
          errorType: typeof value?.name === 'string' ? value.name : 'Error',
          code: typeof value?.code === 'string' && /^[A-Z0-9_]{1,32}$/.test(value.code) ? value.code : undefined,
          errorMessage: value?.name === 'TypeError' && typeof value.message === 'string'
            ? value.message.slice(0, 180).replace(/[+]?\d{8,}/g, '[number]')
            : undefined,
          stackFrames: frames,
        });
      }
      throw new PersistenceError();
    }
  }

  async getAuthoritativeInTransaction(userId: string, transaction: PoolClient): Promise<ItinerarySession | null> {
    if (!(this.repository instanceof PostgresItinerarySessionRepository)) throw new PersistenceError();
    return this.repository.findLatestActiveByUserId(userId, transaction);
  }

  async getByWorkspaceToken(token: string): Promise<ItinerarySession | null> {
    try { return await this.repository.findByWorkspaceTokenHash?.(crypto.createHash('sha256').update(token).digest('hex')) ?? null; }
    catch (error) {
      if (error instanceof PersistenceError) throw error;
      if (process.env.NODE_ENV !== 'production') {
        const value = error && typeof error === 'object'
          ? error as { name?: unknown; code?: unknown; message?: unknown; stack?: unknown }
          : undefined;
        const frames = typeof value?.stack === 'string'
          ? value.stack.split('\n').slice(1, 9).map((frame) => {
            const match = frame.match(/(?:[/\\])([^/\\()]+:\d+:\d+)\)?$/);
            return match?.[1];
          }).filter((frame): frame is string => Boolean(frame))
          : [];
        console.error('itinerary_workspace_token_read_failed', {
          stage: 'postgres_workspace_lookup',
          errorType: typeof value?.name === 'string' ? value.name : 'Error',
          code: typeof value?.code === 'string' && /^[A-Z0-9_]{1,32}$/.test(value.code) ? value.code : undefined,
          errorMessage: typeof value?.message === 'string'
            ? value.message.slice(0, 180).replace(/[+]?[0-9a-f]{32,}/gi, '[redacted]')
            : undefined,
          stackFrames: frames,
        });
      }
      throw new PersistenceError();
    }
  }

  async attachWorkspace(userId: string, token: string, transaction?: PoolClient): Promise<ItinerarySession> {
    if (transaction && !(this.repository instanceof PostgresItinerarySessionRepository)) throw new PersistenceError();
    const session = transaction ? await this.repository.findLatestActiveByUserId(userId, transaction) : await this.getAuthoritative(userId);
    if (!session?.itinerary) throw new PersistenceError();
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    if (session.workspaceAccess?.tokenHash === tokenHash && Date.parse(session.expiresAt) > Date.now()) return session;
    const now = new Date();
    const updated = { ...session, workspaceAccess: { tokenHash, createdAt: now.toISOString() },
      expiresAt: new Date(now.getTime() + ITINERARY_SESSION_LIFETIME_MS).toISOString(), updatedAt: now.toISOString() };
    await this.save(updated, transaction);
    return { ...updated, revision: (session.revision ?? 0) + 1 };
  }

  async commitEdit(userId: string, tripId: string, expectedRevision: number, itinerary: GeneratedItinerary, transaction?: PoolClient): Promise<ItinerarySession> {
    if (transaction && !(this.repository instanceof PostgresItinerarySessionRepository)) throw new PersistenceError();
    const session = transaction ? await this.repository.findLatestActiveByUserId(userId, transaction) : await this.getAuthoritative(userId);
    if (!session || session.id !== tripId || (session.revision ?? 0) !== expectedRevision) throw new PersistenceError('conflict');
    const updated = { ...session, itinerary, state: 'editing_itinerary' as const, updatedAt: new Date().toISOString() };
    await this.save(updated, transaction);
    return { ...updated, revision: expectedRevision + 1 };
  }

  async saveFormSent(
    userId: string,
    originalMessage: string,
    profileContext?: Partial<BasicProfileForm>
  ): Promise<void> {
    const now = new Date();
    const existing = await this.get(userId);
    await this.save({
      ...this.baseSession(userId, now, existing),
      originalMessage,
      profileContext: profileContext ?? existing?.profileContext,
      state: 'itinerary_form_sent',
      lifecycleStatus: 'active',
    });
  }

  async saveAwaitingPreferences(
    userId: string,
    criteria: ItineraryCriteria,
    options: { itineraryFormResponseId?: string; originalMessage?: string; profileContext?: Partial<BasicProfileForm> } = {}, transaction?: PoolClient
  ): Promise<import('../storage/Persistence.js').PersistenceOutcome> {
    const now = new Date();
    const existing = transaction ? await this.repository.findLatestActiveByUserId(userId, transaction) : await this.get(userId);
    return this.save({
      ...this.baseSession(userId, now, existing),
      criteria,
      itineraryFormResponseId: options.itineraryFormResponseId ?? existing?.itineraryFormResponseId,
      originalMessage: options.originalMessage ?? existing?.originalMessage,
      profileContext: options.profileContext ?? existing?.profileContext,
      additionalPreferences: undefined,
      itinerary: undefined,
      currentDay: undefined,
      state: 'awaiting_preferences',
      lifecycleStatus: 'active',
    }, transaction);
  }

  async savePlanning(userId: string, criteria: ItineraryCriteria): Promise<void> {
    const now = new Date();
    const existing = await this.get(userId);
    await this.save({
      ...this.baseSession(userId, now, existing),
      criteria,
      additionalPreferences: criteria.additionalPreferences,
      state: 'planning',
      lifecycleStatus: 'active',
    });
  }

  async saveItinerary(
    userId: string,
    criteria: ItineraryCriteria,
    itinerary: GeneratedItinerary, transaction?: PoolClient
  ): Promise<import('../storage/Persistence.js').PersistenceOutcome> {
    const now = new Date();
    if (transaction && !(this.repository instanceof PostgresItinerarySessionRepository)) throw new PersistenceError();
    const existing = transaction ? await this.repository.findLatestActiveByUserId(userId, transaction) : await this.get(userId);
    return this.save({
      ...this.baseSession(userId, now, existing),
      criteria,
      additionalPreferences: criteria.additionalPreferences,
      itinerary,
      currentDay: 1,
      state: 'showing_itinerary',
      lifecycleStatus: 'active',
    }, transaction);
  }

  async saveEditing(userId: string, criteria: ItineraryCriteria, itinerary: GeneratedItinerary): Promise<import('../storage/Persistence.js').PersistenceOutcome> {
    const now = new Date();
    const existing = await this.get(userId);
    return this.save({
      ...this.baseSession(userId, now, existing),
      criteria,
      itinerary,
      state: 'editing_itinerary',
    });
  }

  async setCurrentDay(userId: string, currentDay: number): Promise<void> {
    const session = await this.get(userId);
    if (!session) return;
    await this.save({ ...session, currentDay, updatedAt: new Date().toISOString() });
  }

  async pause(userId: string): Promise<void> {
    void userId;
    throw new PersistenceError('conflict');
  }

  async pauseInTransaction(userId: string, id: string, revision: number, transaction: PoolClient, permit?: WorkflowMutationPermit): Promise<void> {
    consumeWorkflowMutationPermit(permit, { userId, workflow: 'itinerary', operation: 'pause', workflowId: id, expectedRevision: revision, expectedLifecycleStatus: 'active' });
    if (!(this.repository instanceof PostgresItinerarySessionRepository)) throw new PersistenceError();
    const session = await this.repository.findLatestActiveByUserId(userId, transaction);
    if (!session || session.id !== id || (session.revision ?? 0) !== revision || session.lifecycleStatus === 'paused') throw new PersistenceError('conflict');
    await this.save({ ...session, lifecycleStatus: 'paused', updatedAt: new Date().toISOString() }, transaction);
  }

  async resumeInTransaction(userId: string, id: string, revision: number, transaction: PoolClient, permit?: WorkflowMutationPermit): Promise<void> {
    consumeWorkflowMutationPermit(permit, { userId, workflow: 'itinerary', operation: 'resume', workflowId: id, expectedRevision: revision, expectedLifecycleStatus: 'paused' });
    if (!(this.repository instanceof PostgresItinerarySessionRepository)) throw new PersistenceError();
    const session = await this.repository.findLatestActiveByUserId(userId, transaction);
    if (!session || session.id !== id || (session.revision ?? 0) !== revision || session.lifecycleStatus !== 'paused') throw new PersistenceError('conflict');
    await this.save({ ...session, lifecycleStatus: 'active', updatedAt: new Date().toISOString() }, transaction);
  }

  async createDraftInTransaction(userId: string, criteria: ItineraryCriteria, options: { originalMessage?: string },
    transaction: PoolClient, expected: { id: string; revision: number } | null, permit?: WorkflowMutationPermit): Promise<void> {
    if (!(this.repository instanceof PostgresItinerarySessionRepository)) throw new PersistenceError();
    const current = await this.repository.findLatestActiveByUserId(userId, transaction);
    consumeWorkflowMutationPermit(permit, { userId, workflow: 'itinerary', operation: 'create', workflowId: expected?.id ?? null,
      expectedRevision: expected?.revision ?? null, expectedLifecycleStatus: expected ? (current?.lifecycleStatus ?? 'active') : 'absent' });
    if (expected ? !current || current.id !== expected.id || (current.revision ?? 0) !== expected.revision : current !== null) throw new PersistenceError('conflict');
    await this.saveAwaitingPreferences(userId, criteria, options, transaction);
  }

  async invalidateAfterTransaction(userId: string): Promise<void> {
    await this.store.deleteKey(this.getKey(userId));
  }

  async resume(userId: string): Promise<void> {
    void userId;
    throw new PersistenceError('conflict');
  }

  async applyCriteriaPatch(userId: string, expectedRevision: number, fields: Record<string, unknown>): Promise<import('../storage/Persistence.js').PersistenceOutcome> {
    return this.applyCriteriaPatchInternal(userId, expectedRevision, fields);
  }

  async applyCriteriaPatchInTransaction(userId: string, expectedRevision: number, fields: Record<string, unknown>, transaction: PoolClient, permit?: WorkflowMutationPermit): Promise<import('../storage/Persistence.js').PersistenceOutcome> {
    consumeWorkflowMutationPermit(permit, { userId, workflow: 'itinerary', operation: 'update', workflowId: (await this.repository.findLatestActiveByUserId(userId, transaction))?.id ?? null,
      expectedRevision, expectedLifecycleStatus: 'active' });
    if (!(this.repository instanceof PostgresItinerarySessionRepository)) throw new PersistenceError();
    return this.applyCriteriaPatchInternal(userId, expectedRevision, fields, transaction);
  }

  private async applyCriteriaPatchInternal(userId: string, expectedRevision: number, fields: Record<string, unknown>, transaction?: PoolClient): Promise<import('../storage/Persistence.js').PersistenceOutcome> {
    const current = await this.repository.findLatestActiveByUserId(userId, transaction);
    if (!current || (current.revision ?? 0) !== expectedRevision) throw new PersistenceError('conflict');
    const patch = validateCriteria('itinerary', fields);
    const criteria = { ...current.criteria, ...patch };
    validateCriteria('itinerary', Object.fromEntries(Object.entries(criteria).filter(([key]) => canonicalField('itinerary', key))));
    if (Object.entries(patch).every(([key, value]) => JSON.stringify(current.criteria[key as keyof typeof current.criteria]) === JSON.stringify(value))) return { status: 'durable' };
    await this.save({ ...current, criteria, state: 'awaiting_preferences', itinerary: undefined, updatedAt: new Date().toISOString() }, transaction);
    return { status: 'durable' };
  }

  async get(userId: string): Promise<ItinerarySession | null> {
    const redisSession = await this.store.getJson<ItinerarySession>(this.getKey(userId));
    if (redisSession) {
      const cached = normalizeSession(redisSession);
      const durable = await this.findDurableSession(userId).catch(() => undefined);
      if (durable === undefined) return cached;
      if (durable === null) {
        await this.store.deleteKey(this.getKey(userId)).catch(() => false);
        return null;
      }
      if (durable.id === cached.id && (durable.revision ?? 0) === (cached.revision ?? 0)) return cached;
      const refreshed = normalizeSession(durable);
      await this.store.setJson(this.getKey(userId), refreshed, ITINERARY_SESSION_TTL_SECONDS).catch(() => undefined);
      return refreshed;
    }

    const durableSession = await this.findDurableSession(userId);
    if (!durableSession) return null;

    const normalized = normalizeSession(durableSession);
    await this.store.setJson(this.getKey(userId), normalized, ITINERARY_SESSION_TTL_SECONDS).catch(() => undefined);
    return normalized;
  }

  async clear(userId: string): Promise<void> {
    await this.store.deleteKey(this.getKey(userId));
    try {
      await this.repository.clearActiveByUserId(userId);
    } catch (error) {
      logInfrastructureFallback('itinerary_session', 'durable_clear', 'memory_only');
      throw new PersistenceError();
    }
  }

  private async save(session: ItinerarySession, transaction?: PoolClient): Promise<import('../storage/Persistence.js').PersistenceOutcome> {
    const expectedRevision = session.revision ?? 0;
    const normalized = normalizeSession(session);
    normalized.revision = expectedRevision + 1;
    try {
      if (transaction) {
        if (!(this.repository instanceof PostgresItinerarySessionRepository)) throw new PersistenceError();
        await this.repository.upsert(normalized, expectedRevision, transaction);
      } else await this.repository.upsert(normalized, expectedRevision);
    } catch (error) {
      if (error instanceof PersistenceError) {
        if (error.status === 'conflict' && !transaction) await this.store.deleteKey(this.getKey(session.whatsappUserId)).catch(() => false);
        throw error;
      }
      throw new PersistenceError();
    }
    if (transaction) return { status: 'durable' };
    try { await this.store.setJson(this.getKey(normalized.whatsappUserId), normalized, ITINERARY_SESSION_TTL_SECONDS); }
    catch { return { status: 'degraded', reason: 'Saved durably; active cache unavailable' }; }
    return { status: this.store.isConnected?.() === false ? 'degraded' : 'durable', reason: this.store.isConnected?.() === false ? 'Saved durably; active cache uses memory fallback' : undefined };
  }

  private async findDurableSession(userId: string): Promise<ItinerarySession | null> {
    try {
      return await this.repository.findLatestActiveByUserId(userId);
    } catch (error) {
      logInfrastructureFallback('itinerary_session', 'durable_lookup', 'none');
      throw new PersistenceError();
    }
  }

  private baseSession(
    userId: string,
    now: Date,
    existing?: ItinerarySession | null
  ): ItinerarySession {
    return {
      schemaVersion: existing?.schemaVersion ?? WORKFLOW_SCHEMA_VERSION,
      id: existing?.id ?? crypto.randomUUID(),
      lifecycleStatus: existing?.lifecycleStatus ?? 'active',
      revision: existing?.revision ?? 0,
      workspaceAccess: existing?.workspaceAccess,
      userId,
      whatsappUserId: userId,
      profileContext: existing?.profileContext,
      originalMessage: existing?.originalMessage,
      itineraryFormResponseId: existing?.itineraryFormResponseId,
      criteria: existing?.criteria ?? {},
      additionalPreferences: existing?.additionalPreferences,
      itinerary: existing?.itinerary,
      currentDay: existing?.currentDay,
      state: existing?.state ?? 'itinerary_form_sent',
      expiresAt:
        existing?.expiresAt ??
        new Date(now.getTime() + ITINERARY_SESSION_LIFETIME_MS).toISOString(),
      createdAt: existing?.createdAt ?? now.toISOString(),
      updatedAt: now.toISOString(),
    };
  }

  private getKey(userId: string): string {
    return `itinerary:${userId.replace(/[^a-zA-Z0-9:+-]/g, '_')}`;
  }
}

let itinerarySessionServiceInstance: ItinerarySessionService | null = null;

export function getItinerarySessionService(): ItinerarySessionService {
  if (!itinerarySessionServiceInstance) {
    itinerarySessionServiceInstance = new ItinerarySessionService();
  }
  return itinerarySessionServiceInstance;
}

export function initItinerarySessionService(service: ItinerarySessionService): ItinerarySessionService {
  itinerarySessionServiceInstance = service;
  return service;
}

function normalizeSession(session: ItinerarySession): ItinerarySession {
  return {
    ...session,
    schemaVersion: session.schemaVersion ?? WORKFLOW_SCHEMA_VERSION,
    criteria: session.criteria ?? {},
    currentDay: session.currentDay,
  };
}
