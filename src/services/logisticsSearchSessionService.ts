import { validateCriteria, canonicalField, WORKFLOW_SCHEMA_VERSION } from '../orchestration/WorkflowDefinitions.js';
import { PersistenceError } from '../storage/Persistence.js';
import crypto from 'node:crypto';
import type { PoolClient } from 'pg';
import { consumeWorkflowMutationPermit, type WorkflowMutationPermit } from '../orchestration/DecisionEngine.js';
import type { BasicProfileForm, LogisticsBookingForm } from '../types/forms.js';
import { getStateStore, type StateStore } from './StateStore.js';
import { defaultSearchFlowEngine } from './SearchFlowEngine.js';
import { logisticsBookingFormSchema } from '../validation/formSchemas.js';
import { mapLogisticsBookingFormToRequest, type LogisticsBookingRequest, type LogisticsSearchCriteria } from './logisticsRequestMapper.js';
import { logInfrastructureFallback } from './InfrastructureLog.js';
import { retryTransientDatabaseRead } from '../db/transientReadRetry.js';
import type { TransportOption } from './TransportProvider.js';
import {
  PostgresLogisticsSearchSessionRepository,
  type LogisticsSearchSessionRepository,
} from '../storage/logisticsSearchSessionRepository.js';

export type LogisticsSearchState =
  | 'profile_required'
  | 'transport_form_sent'
  | 'transport_form_completed'
  | 'awaiting_preferences'
  | 'searching_transport'
  | 'showing_results'
  | 'awaiting_selection'
  | 'booking_form'
  | 'provider_pending'
  | 'reset';

export type LogisticsSearchStage =
  | 'awaiting_preferences'
  | 'searching'
  | 'results'
  | 'booking_form'
  | 'provider_pending'
  | 'reset';

export interface SelectedTransportOption {
  selectedOptionId: string;
  selectedOptionSnapshot: TransportOption;
  selectedFromBatchIndex: number;
  selectedDisplayNumber: number;
  selectedAt: string;
}

export interface LogisticsSearchSession {
  schemaVersion?: string;
  lifecycleStatus?: 'active' | 'paused';
  revision?: number;
  resultsRetrievedAt?: string;
  id: string;
  userId: string;
  whatsappUserId: string;
  profileContext?: Partial<BasicProfileForm>;
  originalMessage?: string;
  logisticsFormResponseId?: string;
  normalizedCriteria: LogisticsSearchCriteria;
  criteria: LogisticsSearchCriteria;
  additionalPreferences?: string;
  resultBatches: TransportOption[][];
  latestDisplayedBatchIndex: number;
  selectedOption?: SelectedTransportOption;
  bookingRequest?: LogisticsBookingRequest;
  state: LogisticsSearchState;
  stage: LogisticsSearchStage;
  results: TransportOption[];
  nextOffset: number;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

const LOGISTICS_SEARCH_SESSION_TTL_SECONDS = 60 * 60 * 24;
const LOGISTICS_SEARCH_SESSION_LIFETIME_MS = LOGISTICS_SEARCH_SESSION_TTL_SECONDS * 1000;

export class LogisticsSearchSessionService {
  constructor(
    private readonly store: StateStore = getStateStore(),
    private readonly repository: LogisticsSearchSessionRepository =
      new PostgresLogisticsSearchSessionRepository()
  ) {}

  async saveTransportFormSent(
    userId: string,
    originalMessage: string,
    profileContext?: Partial<BasicProfileForm>,
    initialCriteria: LogisticsSearchCriteria = {}
  ): Promise<void> {
    const now = new Date();
    const existing = await this.get(userId);
    await this.save({
      ...this.baseSession(userId, now, existing),
      originalMessage,
      profileContext: profileContext ?? existing?.profileContext,
      normalizedCriteria: { ...(existing?.normalizedCriteria ?? {}), ...initialCriteria },
      criteria: { ...(existing?.criteria ?? {}), ...initialCriteria },
      state: 'transport_form_sent',
      lifecycleStatus: 'active',
      stage: 'awaiting_preferences',
    });
  }

  async saveAwaitingPreferences(
    userId: string,
    criteria: LogisticsSearchCriteria,
    options: { originalMessage?: string; logisticsFormResponseId?: string; profileContext?: Partial<BasicProfileForm> } = {}, transaction?: PoolClient
  ): Promise<import('../storage/Persistence.js').PersistenceOutcome> {
    const existing = transaction ? await this.repository.findLatestActiveByUserId(userId, transaction) : await this.get(userId);
    const now = new Date();
    return this.save({
      ...this.baseSession(userId, now, existing),
      profileContext: options.profileContext ?? existing?.profileContext,
      originalMessage: options.originalMessage ?? existing?.originalMessage,
      logisticsFormResponseId: options.logisticsFormResponseId ?? existing?.logisticsFormResponseId,
      normalizedCriteria: criteria,
      criteria,
      additionalPreferences: undefined,
      state: 'awaiting_preferences',
      lifecycleStatus: 'active',
      stage: 'awaiting_preferences',
      resultBatches: [],
      latestDisplayedBatchIndex: -1,
      results: [],
      nextOffset: 0,
      selectedOption: undefined,
      bookingRequest: undefined,
    }, transaction);
  }

  async saveSearching(userId: string, criteria: LogisticsSearchCriteria): Promise<void> {
    const existing = await this.get(userId);
    const now = new Date();
    await this.save({
      ...this.baseSession(userId, now, existing),
      normalizedCriteria: criteria,
      criteria,
      additionalPreferences: criteria.additionalPreferences,
      state: 'searching_transport',
      lifecycleStatus: 'active',
      stage: 'searching',
      resultBatches: [],
      latestDisplayedBatchIndex: -1,
      results: [],
      nextOffset: 0,
    });
  }

  async saveResults(
    userId: string,
    criteria: LogisticsSearchCriteria,
    results: TransportOption[],
    nextOffset: number,
    expected?: { id: string; revision: number }
  ): Promise<import('../storage/Persistence.js').PersistenceOutcome> {
    const existing = await this.get(userId);
    if (expected && (!existing || existing.id !== expected.id || (existing.revision ?? 0) !== expected.revision)) throw new PersistenceError('conflict');
    const now = new Date();
    const limitedResults = defaultSearchFlowEngine.limitResults(results);
    const resultBatches = defaultSearchFlowEngine.batchResults(limitedResults);
    const latestDisplayedBatchIndex = defaultSearchFlowEngine.latestBatchIndex(
      nextOffset,
      limitedResults.length
    );

    return this.save({
      ...this.baseSession(userId, now, existing),
      normalizedCriteria: criteria,
      criteria,
      resultsRetrievedAt: new Date().toISOString(),
      additionalPreferences: criteria.additionalPreferences,
      state: latestDisplayedBatchIndex >= 0 ? 'awaiting_selection' : 'showing_results',
      lifecycleStatus: 'active',
      stage: 'results',
      resultBatches,
      latestDisplayedBatchIndex,
      results: limitedResults,
      nextOffset,
      selectedOption: existing?.selectedOption,
    });
  }

  async selectOption(userId: string, displayNumber: number): Promise<SelectedTransportOption | null> {
    const session = await this.get(userId);
    if (!session || session.latestDisplayedBatchIndex < 0) return null;

    const latestBatch = session.resultBatches[session.latestDisplayedBatchIndex] ?? [];
    const selectedOptionSnapshot = latestBatch[displayNumber - 1];
    if (!selectedOptionSnapshot) return null;

    const now = new Date().toISOString();
    const selectedOption: SelectedTransportOption = {
      selectedOptionId: selectedOptionSnapshot.id,
      selectedOptionSnapshot,
      selectedFromBatchIndex: session.latestDisplayedBatchIndex,
      selectedDisplayNumber: displayNumber,
      selectedAt: now,
    };

    await this.save({
      ...session,
      selectedOption,
      state: 'booking_form',
      stage: 'booking_form',
      updatedAt: now,
    });

    return selectedOption;
  }

  async pause(userId: string): Promise<void> {
    void userId;
    throw new PersistenceError('conflict');
  }

  async pauseInTransaction(userId: string, id: string, revision: number, transaction: PoolClient, permit?: WorkflowMutationPermit): Promise<void> {
    consumeWorkflowMutationPermit(permit, { userId, workflow: 'logistics', operation: 'pause', workflowId: id, expectedRevision: revision, expectedLifecycleStatus: 'active' });
    if (!(this.repository instanceof PostgresLogisticsSearchSessionRepository)) throw new PersistenceError();
    const session = await this.repository.findLatestActiveByUserId(userId, transaction);
    if (!session || session.id !== id || (session.revision ?? 0) !== revision || session.lifecycleStatus === 'paused') throw new PersistenceError('conflict');
    await this.save({ ...session, lifecycleStatus: 'paused', updatedAt: new Date().toISOString() }, transaction);
  }

  async resumeInTransaction(userId: string, id: string, revision: number, transaction: PoolClient, permit?: WorkflowMutationPermit): Promise<void> {
    consumeWorkflowMutationPermit(permit, { userId, workflow: 'logistics', operation: 'resume', workflowId: id, expectedRevision: revision, expectedLifecycleStatus: 'paused' });
    if (!(this.repository instanceof PostgresLogisticsSearchSessionRepository)) throw new PersistenceError();
    const session = await this.repository.findLatestActiveByUserId(userId, transaction);
    if (!session || session.id !== id || (session.revision ?? 0) !== revision || session.lifecycleStatus !== 'paused') throw new PersistenceError('conflict');
    await this.save({ ...session, lifecycleStatus: 'active', updatedAt: new Date().toISOString() }, transaction);
  }

  async createDraftInTransaction(userId: string, criteria: LogisticsSearchCriteria, options: { originalMessage?: string },
    transaction: PoolClient, expected: { id: string; revision: number } | null, permit?: WorkflowMutationPermit): Promise<void> {
    if (!(this.repository instanceof PostgresLogisticsSearchSessionRepository)) throw new PersistenceError();
    const current = await this.repository.findLatestActiveByUserId(userId, transaction);
    consumeWorkflowMutationPermit(permit, { userId, workflow: 'logistics', operation: 'create', workflowId: expected?.id ?? null,
      expectedRevision: expected?.revision ?? null, expectedLifecycleStatus: expected ? (current?.lifecycleStatus ?? 'active') : 'absent' });
    if (expected ? !current || current.id !== expected.id || (current.revision ?? 0) !== expected.revision : current !== null) throw new PersistenceError('conflict');
    await this.saveAwaitingPreferences(userId, criteria, options, transaction);
  }

  async resume(userId: string): Promise<void> {
    void userId;
    throw new PersistenceError('conflict');
  }

  async saveProviderPending(userId: string, bookingRequest: LogisticsBookingRequest): Promise<void> {
    const existing = await this.get(userId);
    const now = new Date();
    await this.save({
      ...this.baseSession(userId, now, existing),
      bookingRequest,
      state: 'provider_pending',
      stage: 'provider_pending',
    });
  }

  async submitBookingForm(userId: string, form: LogisticsBookingForm, transaction?: PoolClient): Promise<void> {
    const validatedForm = logisticsBookingFormSchema.parse(form);
    if (transaction && !(this.repository instanceof PostgresLogisticsSearchSessionRepository)) throw new PersistenceError();
    const session = transaction ? await this.repository.findLatestActiveByUserId(userId, transaction) : await this.get(userId);
    if (!session?.selectedOption || session.stage !== 'booking_form' || session.lifecycleStatus === 'paused') {
      throw new PersistenceError('conflict');
    }
    const bookingRequest = mapLogisticsBookingFormToRequest(
      session.selectedOption.selectedOptionSnapshot, session.criteria, validatedForm);
    await this.save({ ...session, bookingRequest,
      state: 'provider_pending', stage: 'provider_pending', updatedAt: new Date().toISOString() }, transaction);
  }

  async getAuthoritative(userId: string): Promise<LogisticsSearchSession | null> {
    try {
      return await retryTransientDatabaseRead(() => this.repository.findLatestActiveByUserId(userId));
    }
    catch { throw new PersistenceError(); }
  }

  async getAuthoritativeInTransaction(userId: string, transaction: PoolClient): Promise<LogisticsSearchSession | null> {
    if (!(this.repository instanceof PostgresLogisticsSearchSessionRepository)) throw new PersistenceError();
    return this.repository.findLatestActiveByUserId(userId, transaction);
  }

  async applyCriteriaPatch(userId: string, expectedRevision: number, fields: Record<string, unknown>): Promise<import('../storage/Persistence.js').PersistenceOutcome> {
    return this.applyCriteriaPatchInternal(userId, expectedRevision, fields);
  }

  async applyCriteriaPatchInTransaction(userId: string, expectedRevision: number, fields: Record<string, unknown>, transaction: PoolClient, permit?: WorkflowMutationPermit): Promise<import('../storage/Persistence.js').PersistenceOutcome> {
    consumeWorkflowMutationPermit(permit, { userId, workflow: 'logistics', operation: 'update', workflowId: (await this.repository.findLatestActiveByUserId(userId, transaction))?.id ?? null,
      expectedRevision, expectedLifecycleStatus: 'active' });
    if (!(this.repository instanceof PostgresLogisticsSearchSessionRepository)) throw new PersistenceError();
    return this.applyCriteriaPatchInternal(userId, expectedRevision, fields, transaction);
  }

  async clearDestinationInTransaction(userId: string, expectedRevision: number, transaction: PoolClient, permit?: WorkflowMutationPermit): Promise<void> {
    consumeWorkflowMutationPermit(permit, { userId, workflow: 'logistics', operation: 'update', workflowId: (await this.repository.findLatestActiveByUserId(userId, transaction))?.id ?? null,
      expectedRevision, expectedLifecycleStatus: 'active' });
    if (!(this.repository instanceof PostgresLogisticsSearchSessionRepository)) throw new PersistenceError();
    const current = await this.repository.findLatestActiveByUserId(userId, transaction);
    if (!current || (current.revision ?? 0) !== expectedRevision) throw new PersistenceError('conflict');
    if (!Object.hasOwn(current.criteria, 'destination')) return;
    const { destination: _removed, ...criteria } = current.criteria;
    await this.save({ ...current, criteria, normalizedCriteria: criteria, state: 'awaiting_preferences',
      stage: 'awaiting_preferences', updatedAt: new Date().toISOString() }, transaction);
  }

  async invalidateAfterTransaction(userId: string): Promise<void> {
    await this.store.deleteKey(this.getKey(userId));
  }

  private async applyCriteriaPatchInternal(userId: string, expectedRevision: number, fields: Record<string, unknown>, transaction?: PoolClient): Promise<import('../storage/Persistence.js').PersistenceOutcome> {
    const current = await this.repository.findLatestActiveByUserId(userId, transaction);
    if (!current || (current.revision ?? 0) !== expectedRevision) throw new PersistenceError('conflict');
    const patch = validateCriteria('logistics', fields);
    const criteria = { ...current.criteria, ...patch };
    validateCriteria('logistics', Object.fromEntries(Object.entries(criteria).filter(([key]) => canonicalField('logistics', key))));
    if (Object.entries(patch).every(([key, value]) => JSON.stringify(current.criteria[key as keyof typeof current.criteria]) === JSON.stringify(value))) return { status: 'durable' };
    await this.save({ ...current, criteria, normalizedCriteria: criteria, state: 'awaiting_preferences', stage: 'awaiting_preferences', updatedAt: new Date().toISOString() }, transaction);
    return { status: 'durable' };
  }

  async get(userId: string): Promise<LogisticsSearchSession | null> {
    const redisSession = await this.store.getJson<LogisticsSearchSession>(this.getKey(userId));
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
      await this.store.setJson(this.getKey(userId), refreshed, LOGISTICS_SEARCH_SESSION_TTL_SECONDS).catch(() => undefined);
      return refreshed;
    }

    const durableSession = await this.findDurableSession(userId);
    if (!durableSession) return null;

    const normalized = normalizeSession(durableSession);
    await this.store.setJson(this.getKey(userId), normalized, LOGISTICS_SEARCH_SESSION_TTL_SECONDS).catch(() => undefined);
    return normalized;
  }

  async clear(userId: string): Promise<void> {
    await this.store.deleteKey(this.getKey(userId));
    try {
      await this.repository.clearActiveByUserId(userId);
    } catch (error) {
      logInfrastructureFallback('logistics_session', 'durable_clear', 'memory_only');
      throw new PersistenceError();
    }
  }

  private async save(session: LogisticsSearchSession, transaction?: PoolClient): Promise<import('../storage/Persistence.js').PersistenceOutcome> {
    const expectedRevision = session.revision ?? 0;
    const normalized = normalizeSession(session);
    normalized.revision = expectedRevision + 1;
    try {
      if (transaction) {
        if (!(this.repository instanceof PostgresLogisticsSearchSessionRepository)) throw new PersistenceError();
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
    try { await this.store.setJson(this.getKey(normalized.whatsappUserId), normalized, LOGISTICS_SEARCH_SESSION_TTL_SECONDS); }
    catch { return { status: 'degraded', reason: 'Saved durably; active cache unavailable' }; }
    return { status: this.store.isConnected?.() === false ? 'degraded' : 'durable', reason: this.store.isConnected?.() === false ? 'Saved durably; active cache uses memory fallback' : undefined };
  }

  private async findDurableSession(userId: string): Promise<LogisticsSearchSession | null> {
    try {
      return await this.repository.findLatestActiveByUserId(userId);
    } catch (error) {
      logInfrastructureFallback('logistics_session', 'durable_lookup', 'none');
      throw new PersistenceError();
    }
  }

  private baseSession(
    userId: string,
    now: Date,
    existing?: LogisticsSearchSession | null
  ): LogisticsSearchSession {
    return {
      schemaVersion: existing?.schemaVersion ?? WORKFLOW_SCHEMA_VERSION,
      id: existing?.id ?? crypto.randomUUID(),
      lifecycleStatus: existing?.lifecycleStatus ?? 'active',
      revision: existing?.revision ?? 0,
      resultsRetrievedAt: existing?.resultsRetrievedAt,
      userId,
      whatsappUserId: userId,
      profileContext: existing?.profileContext,
      originalMessage: existing?.originalMessage,
      logisticsFormResponseId: existing?.logisticsFormResponseId,
      normalizedCriteria: existing?.normalizedCriteria ?? {},
      criteria: existing?.criteria ?? {},
      additionalPreferences: existing?.additionalPreferences,
      resultBatches: existing?.resultBatches ?? [],
      latestDisplayedBatchIndex: existing?.latestDisplayedBatchIndex ?? -1,
      selectedOption: existing?.selectedOption,
      bookingRequest: existing?.bookingRequest,
      state: existing?.state ?? 'transport_form_sent',
      stage: existing?.stage ?? 'awaiting_preferences',
      results: existing?.results ?? [],
      nextOffset: existing?.nextOffset ?? 0,
      expiresAt:
        existing?.expiresAt ??
        new Date(now.getTime() + LOGISTICS_SEARCH_SESSION_LIFETIME_MS).toISOString(),
      createdAt: existing?.createdAt ?? now.toISOString(),
      updatedAt: now.toISOString(),
    };
  }

  private getKey(userId: string): string {
    return `logistics-search:${userId.replace(/[^a-zA-Z0-9:+-]/g, '_')}`;
  }
}

let logisticsSearchSessionServiceInstance: LogisticsSearchSessionService | null = null;
export function initLogisticsSearchSessionService(service: LogisticsSearchSessionService): LogisticsSearchSessionService {
  logisticsSearchSessionServiceInstance = service;
  return service;
}

export function getLogisticsSearchSessionService(): LogisticsSearchSessionService {
  if (!logisticsSearchSessionServiceInstance) {
    logisticsSearchSessionServiceInstance = new LogisticsSearchSessionService();
  }

  return logisticsSearchSessionServiceInstance;
}

function normalizeSession(session: LogisticsSearchSession): LogisticsSearchSession {
  return {
    ...session,
    schemaVersion: session.schemaVersion ?? WORKFLOW_SCHEMA_VERSION,
    normalizedCriteria: session.normalizedCriteria ?? {},
    criteria: session.criteria ?? {},
    resultBatches: session.resultBatches ?? [],
    latestDisplayedBatchIndex:
      typeof session.latestDisplayedBatchIndex === 'number' ? session.latestDisplayedBatchIndex : -1,
    results: session.results ?? [],
    nextOffset: typeof session.nextOffset === 'number' ? session.nextOffset : 0,
  };
}
