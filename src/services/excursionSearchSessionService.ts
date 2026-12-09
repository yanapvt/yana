import { validateCriteria, canonicalField, WORKFLOW_SCHEMA_VERSION } from '../orchestration/WorkflowDefinitions.js';
import { PersistenceError } from '../storage/Persistence.js';
import crypto from 'node:crypto';
import type { PoolClient } from 'pg';
import { consumeWorkflowMutationPermit, type WorkflowMutationPermit } from '../orchestration/DecisionEngine.js';
import type { BasicProfileForm, ExcursionBookingForm } from '../types/forms.js';
import { getStateStore, type StateStore } from './StateStore.js';
import type { ExcursionBrowseResult } from './GooglePlacesExcursionBrowsingService.js';
import { mapExcursionBookingFormToRequest, type ExcursionBookingRequest, type ExcursionSearchCriteria } from './excursionRequestMapper.js';
import { logInfrastructureFallback } from './InfrastructureLog.js';
import { retryTransientDatabaseRead } from '../db/transientReadRetry.js';
import { defaultSearchFlowEngine } from './SearchFlowEngine.js';
import { excursionBookingFormSchema } from '../validation/formSchemas.js';
import {
  PostgresExcursionSearchSessionRepository,
  type ExcursionSearchSessionRepository,
} from '../storage/excursionSearchSessionRepository.js';

export type ExcursionSearchState =
  | 'profile_required'
  | 'excursion_form_sent'
  | 'excursion_form_completed'
  | 'awaiting_preferences'
  | 'searching_excursions'
  | 'showing_results'
  | 'awaiting_selection'
  | 'booking_form'
  | 'provider_pending'
  | 'reset';

export type ExcursionSearchStage =
  | 'awaiting_preferences'
  | 'searching'
  | 'results'
  | 'booking_form'
  | 'provider_pending'
  | 'reset';

export interface SelectedExperience {
  selectedExperienceId: string;
  selectedExperienceSnapshot: ExcursionBrowseResult;
  selectedFromBatchIndex: number;
  selectedDisplayNumber: number;
  selectedAt: string;
}

export interface ExcursionSearchSession {
  schemaVersion?: string;
  lifecycleStatus?: 'active' | 'paused';
  revision?: number;
  resultsRetrievedAt?: string;
  id: string;
  userId: string;
  whatsappUserId: string;
  profileContext?: Partial<BasicProfileForm>;
  originalMessage?: string;
  excursionFormResponseId?: string;
  normalizedCriteria: ExcursionSearchCriteria;
  criteria: ExcursionSearchCriteria;
  additionalPreferences?: string;
  resultBatches: ExcursionBrowseResult[][];
  latestDisplayedBatchIndex: number;
  selectedExperience?: SelectedExperience;
  bookingRequest?: ExcursionBookingRequest;
  state: ExcursionSearchState;
  stage: ExcursionSearchStage;
  results: ExcursionBrowseResult[];
  nextOffset: number;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

const EXCURSION_SEARCH_SESSION_TTL_SECONDS = 60 * 60 * 24;
const EXCURSION_SEARCH_SESSION_LIFETIME_MS = EXCURSION_SEARCH_SESSION_TTL_SECONDS * 1000;

export class ExcursionSearchSessionService {
  constructor(
    private readonly store: StateStore = getStateStore(),
    private readonly repository: ExcursionSearchSessionRepository =
      new PostgresExcursionSearchSessionRepository()
  ) {}

  async saveExcursionFormSent(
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
      state: 'excursion_form_sent',
      lifecycleStatus: 'active',
      stage: 'awaiting_preferences',
    });
  }

  async saveAwaitingPreferences(
    userId: string,
    criteria: ExcursionSearchCriteria,
    options: { originalMessage?: string; excursionFormResponseId?: string; profileContext?: Partial<BasicProfileForm> } = {}, transaction?: PoolClient
  ): Promise<import('../storage/Persistence.js').PersistenceOutcome> {
    const existing = transaction ? await this.repository.findLatestActiveByUserId(userId, transaction) : await this.get(userId);
    const now = new Date();
    return this.save({
      ...this.baseSession(userId, now, existing),
      profileContext: options.profileContext ?? existing?.profileContext,
      originalMessage: options.originalMessage ?? existing?.originalMessage,
      excursionFormResponseId: options.excursionFormResponseId ?? existing?.excursionFormResponseId,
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
      selectedExperience: undefined,
      bookingRequest: undefined,
    }, transaction);
  }

  async saveSearching(userId: string, criteria: ExcursionSearchCriteria): Promise<void> {
    const existing = await this.get(userId);
    const now = new Date();
    await this.save({
      ...this.baseSession(userId, now, existing),
      normalizedCriteria: criteria,
      criteria,
      additionalPreferences: criteria.additionalPreferences,
      state: 'searching_excursions',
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
    criteria: ExcursionSearchCriteria,
    results: ExcursionBrowseResult[],
    nextOffset: number,
    expected?: { id: string; revision: number }
  ): Promise<import('../storage/Persistence.js').PersistenceOutcome> {
    const existing = await this.get(userId);
    if (expected && (!existing || existing.id !== expected.id || (existing.revision ?? 0) !== expected.revision)) throw new PersistenceError('conflict');
    const now = new Date();
    const limitedResults = defaultSearchFlowEngine.limitResults(results);
    const resultBatches = defaultSearchFlowEngine.batchResults(limitedResults);
    const latestDisplayedBatchIndex = defaultSearchFlowEngine.latestBatchIndex(nextOffset, limitedResults.length);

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
      selectedExperience: existing?.selectedExperience,
    });
  }

  async selectExperience(userId: string, displayNumber: number): Promise<SelectedExperience | null> {
    const session = await this.get(userId);
    if (!session || session.latestDisplayedBatchIndex < 0) return null;

    const latestBatch = session.resultBatches[session.latestDisplayedBatchIndex] ?? [];
    const selectedExperienceSnapshot = latestBatch[displayNumber - 1];
    if (!selectedExperienceSnapshot) return null;

    const now = new Date().toISOString();
    const selectedExperience: SelectedExperience = {
      selectedExperienceId:
        selectedExperienceSnapshot.id ??
        selectedExperienceSnapshot.googleMapsUri ??
        `${session.id}:${session.latestDisplayedBatchIndex}:${displayNumber}`,
      selectedExperienceSnapshot,
      selectedFromBatchIndex: session.latestDisplayedBatchIndex,
      selectedDisplayNumber: displayNumber,
      selectedAt: now,
    };

    await this.save({
      ...session,
      selectedExperience,
      state: 'booking_form',
      stage: 'booking_form',
      updatedAt: now,
    });

    return selectedExperience;
  }

  async pause(userId: string): Promise<void> {
    void userId;
    throw new PersistenceError('conflict');
  }

  async pauseInTransaction(userId: string, id: string, revision: number, transaction: PoolClient, permit?: WorkflowMutationPermit): Promise<void> {
    consumeWorkflowMutationPermit(permit, { userId, workflow: 'excursion', operation: 'pause', workflowId: id, expectedRevision: revision, expectedLifecycleStatus: 'active' });
    if (!(this.repository instanceof PostgresExcursionSearchSessionRepository)) throw new PersistenceError();
    const session = await this.repository.findLatestActiveByUserId(userId, transaction);
    if (!session || session.id !== id || (session.revision ?? 0) !== revision || session.lifecycleStatus === 'paused') throw new PersistenceError('conflict');
    await this.save({ ...session, lifecycleStatus: 'paused', updatedAt: new Date().toISOString() }, transaction);
  }

  async resumeInTransaction(userId: string, id: string, revision: number, transaction: PoolClient, permit?: WorkflowMutationPermit): Promise<void> {
    consumeWorkflowMutationPermit(permit, { userId, workflow: 'excursion', operation: 'resume', workflowId: id, expectedRevision: revision, expectedLifecycleStatus: 'paused' });
    if (!(this.repository instanceof PostgresExcursionSearchSessionRepository)) throw new PersistenceError();
    const session = await this.repository.findLatestActiveByUserId(userId, transaction);
    if (!session || session.id !== id || (session.revision ?? 0) !== revision || session.lifecycleStatus !== 'paused') throw new PersistenceError('conflict');
    await this.save({ ...session, lifecycleStatus: 'active', updatedAt: new Date().toISOString() }, transaction);
  }

  async createDraftInTransaction(userId: string, criteria: ExcursionSearchCriteria, options: { originalMessage?: string },
    transaction: PoolClient, expected: { id: string; revision: number } | null, permit?: WorkflowMutationPermit): Promise<void> {
    if (!(this.repository instanceof PostgresExcursionSearchSessionRepository)) throw new PersistenceError();
    const current = await this.repository.findLatestActiveByUserId(userId, transaction);
    consumeWorkflowMutationPermit(permit, { userId, workflow: 'excursion', operation: 'create', workflowId: expected?.id ?? null,
      expectedRevision: expected?.revision ?? null, expectedLifecycleStatus: expected ? (current?.lifecycleStatus ?? 'active') : 'absent' });
    if (expected ? !current || current.id !== expected.id || (current.revision ?? 0) !== expected.revision : current !== null) throw new PersistenceError('conflict');
    await this.saveAwaitingPreferences(userId, criteria, options, transaction);
  }

  async resume(userId: string): Promise<void> {
    void userId;
    throw new PersistenceError('conflict');
  }

  async saveProviderPending(userId: string, bookingRequest: ExcursionBookingRequest): Promise<void> {
    const session = await this.get(userId);
    if (!session) return;

    await this.save({
      ...session,
      bookingRequest,
      state: 'provider_pending',
      stage: 'provider_pending',
      updatedAt: new Date().toISOString(),
    });
  }

  async submitBookingForm(userId: string, form: ExcursionBookingForm, transaction?: PoolClient): Promise<void> {
    const validatedForm = excursionBookingFormSchema.parse(form);
    if (transaction && !(this.repository instanceof PostgresExcursionSearchSessionRepository)) throw new PersistenceError();
    const session = transaction ? await this.repository.findLatestActiveByUserId(userId, transaction) : await this.get(userId);
    if (!session?.selectedExperience || session.stage !== 'booking_form' || session.lifecycleStatus === 'paused') {
      throw new PersistenceError('conflict');
    }
    const bookingRequest = mapExcursionBookingFormToRequest(userId,
      session.selectedExperience.selectedExperienceSnapshot, session.criteria.guests, validatedForm);
    await this.save({ ...session, bookingRequest,
      state: 'provider_pending', stage: 'provider_pending', updatedAt: new Date().toISOString() }, transaction);
  }

  async getAuthoritative(userId: string): Promise<ExcursionSearchSession | null> {
    try {
      return await retryTransientDatabaseRead(() => this.repository.findLatestActiveByUserId(userId));
    }
    catch { throw new PersistenceError(); }
  }

  async getAuthoritativeInTransaction(userId: string, transaction: PoolClient): Promise<ExcursionSearchSession | null> {
    if (!(this.repository instanceof PostgresExcursionSearchSessionRepository)) throw new PersistenceError();
    return this.repository.findLatestActiveByUserId(userId, transaction);
  }

  async applyCriteriaPatch(userId: string, expectedRevision: number, fields: Record<string, unknown>): Promise<import('../storage/Persistence.js').PersistenceOutcome> {
    return this.applyCriteriaPatchInternal(userId, expectedRevision, fields);
  }

  async applyCriteriaPatchInTransaction(userId: string, expectedRevision: number, fields: Record<string, unknown>, transaction: PoolClient, permit?: WorkflowMutationPermit): Promise<import('../storage/Persistence.js').PersistenceOutcome> {
    consumeWorkflowMutationPermit(permit, { userId, workflow: 'excursion', operation: 'update', workflowId: (await this.repository.findLatestActiveByUserId(userId, transaction))?.id ?? null,
      expectedRevision, expectedLifecycleStatus: 'active' });
    if (!(this.repository instanceof PostgresExcursionSearchSessionRepository)) throw new PersistenceError();
    return this.applyCriteriaPatchInternal(userId, expectedRevision, fields, transaction);
  }

  async clearDestinationInTransaction(userId: string, expectedRevision: number, transaction: PoolClient, permit?: WorkflowMutationPermit): Promise<void> {
    consumeWorkflowMutationPermit(permit, { userId, workflow: 'excursion', operation: 'update', workflowId: (await this.repository.findLatestActiveByUserId(userId, transaction))?.id ?? null,
      expectedRevision, expectedLifecycleStatus: 'active' });
    if (!(this.repository instanceof PostgresExcursionSearchSessionRepository)) throw new PersistenceError();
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
    const patch = validateCriteria('excursion', fields);
    const criteria = { ...current.criteria, ...patch };
    validateCriteria('excursion', Object.fromEntries(Object.entries(criteria).filter(([key]) => canonicalField('excursion', key))));
    if (Object.entries(patch).every(([key, value]) => JSON.stringify(current.criteria[key as keyof typeof current.criteria]) === JSON.stringify(value))) return { status: 'durable' };
    await this.save({ ...current, criteria, normalizedCriteria: criteria, state: 'awaiting_preferences', stage: 'awaiting_preferences', updatedAt: new Date().toISOString() }, transaction);
    return { status: 'durable' };
  }

  async get(userId: string): Promise<ExcursionSearchSession | null> {
    const redisSession = await this.store.getJson<ExcursionSearchSession>(this.getKey(userId));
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
      await this.store.setJson(this.getKey(userId), refreshed, EXCURSION_SEARCH_SESSION_TTL_SECONDS).catch(() => undefined);
      return refreshed;
    }

    const durableSession = await this.findDurableSession(userId);
    if (!durableSession) return null;

    const normalized = normalizeSession(durableSession);
    await this.store.setJson(this.getKey(userId), normalized, EXCURSION_SEARCH_SESSION_TTL_SECONDS).catch(() => undefined);
    return normalized;
  }

  async clear(userId: string): Promise<void> {
    await this.store.deleteKey(this.getKey(userId));
    try {
      await this.repository.clearActiveByUserId(userId);
    } catch (error) {
      logInfrastructureFallback('excursion_session', 'durable_clear', 'memory_only');
      throw new PersistenceError();
    }
  }

  private async save(session: ExcursionSearchSession, transaction?: PoolClient): Promise<import('../storage/Persistence.js').PersistenceOutcome> {
    const expectedRevision = session.revision ?? 0;
    const normalized = normalizeSession(session);
    normalized.revision = expectedRevision + 1;
    try {
      if (transaction) {
        if (!(this.repository instanceof PostgresExcursionSearchSessionRepository)) throw new PersistenceError();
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
    try { await this.store.setJson(this.getKey(normalized.whatsappUserId), normalized, EXCURSION_SEARCH_SESSION_TTL_SECONDS); }
    catch { return { status: 'degraded', reason: 'Saved durably; active cache unavailable' }; }
    return { status: this.store.isConnected?.() === false ? 'degraded' : 'durable', reason: this.store.isConnected?.() === false ? 'Saved durably; active cache uses memory fallback' : undefined };
  }

  private async findDurableSession(userId: string): Promise<ExcursionSearchSession | null> {
    try {
      return await this.repository.findLatestActiveByUserId(userId);
    } catch (error) {
      logInfrastructureFallback('excursion_session', 'durable_lookup', 'none');
      throw new PersistenceError();
    }
  }

  private baseSession(userId: string, now: Date, existing?: ExcursionSearchSession | null): ExcursionSearchSession {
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
      excursionFormResponseId: existing?.excursionFormResponseId,
      normalizedCriteria: existing?.normalizedCriteria ?? {},
      criteria: existing?.criteria ?? {},
      additionalPreferences: existing?.additionalPreferences,
      resultBatches: existing?.resultBatches ?? [],
      latestDisplayedBatchIndex: existing?.latestDisplayedBatchIndex ?? -1,
      selectedExperience: existing?.selectedExperience,
      bookingRequest: existing?.bookingRequest,
      state: existing?.state ?? 'excursion_form_sent',
      stage: existing?.stage ?? 'awaiting_preferences',
      results: existing?.results ?? [],
      nextOffset: existing?.nextOffset ?? 0,
      expiresAt:
        existing?.expiresAt ?? new Date(now.getTime() + EXCURSION_SEARCH_SESSION_LIFETIME_MS).toISOString(),
      createdAt: existing?.createdAt ?? now.toISOString(),
      updatedAt: now.toISOString(),
    };
  }

  private getKey(userId: string): string {
    return `excursion-search:${userId.replace(/[^a-zA-Z0-9:+-]/g, '_')}`;
  }
}

let excursionSearchSessionServiceInstance: ExcursionSearchSessionService | null = null;
export function initExcursionSearchSessionService(service: ExcursionSearchSessionService): ExcursionSearchSessionService {
  excursionSearchSessionServiceInstance = service;
  return service;
}

export function getExcursionSearchSessionService(): ExcursionSearchSessionService {
  if (!excursionSearchSessionServiceInstance) {
    excursionSearchSessionServiceInstance = new ExcursionSearchSessionService();
  }

  return excursionSearchSessionServiceInstance;
}

function normalizeSession(session: ExcursionSearchSession): ExcursionSearchSession {
  const criteria = session.normalizedCriteria ?? session.criteria ?? {};
  const results = defaultSearchFlowEngine.limitResults(session.results ?? session.resultBatches?.flat() ?? []);
  const resultBatches = session.resultBatches?.length
    ? session.resultBatches
    : defaultSearchFlowEngine.batchResults(results);

  return {
    ...session,
    schemaVersion: session.schemaVersion ?? WORKFLOW_SCHEMA_VERSION,
    userId: session.userId ?? session.whatsappUserId,
    whatsappUserId: session.whatsappUserId ?? session.userId,
    normalizedCriteria: criteria,
    criteria,
    resultBatches,
    results,
    latestDisplayedBatchIndex:
      typeof session.latestDisplayedBatchIndex === 'number'
        ? session.latestDisplayedBatchIndex
        : defaultSearchFlowEngine.latestBatchIndex(session.nextOffset ?? 0, results.length),
    nextOffset: session.nextOffset ?? 0,
  };
}
