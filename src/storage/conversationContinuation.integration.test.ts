import { createHash, createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pool } from '../db/connection.js';
import { createInboundConversationEvent, createWebsiteConversationEvent } from '../orchestration/CanonicalConversationEvent.js';
import { ActiveConversationStateLoader } from '../orchestration/ActiveConversationStateLoader.js';
import { Orchestrator as ProductionOrchestrator, type OrchestrationResult,
  type OrchestrationFlow, type OrchestratorDependencies } from '../orchestration/Orchestrator.js';
import { DecisionEngine, type WorkflowMutationPermit } from '../orchestration/DecisionEngine.js';
import { ConversationAnalyzer } from '../orchestration/ConversationAnalyzer.js';
import { LLMDecisionInterpreter } from '../orchestration/LLMDecisionInterpreter.js';
import { initLLMService, LLMServiceError } from '../services/LLMService.js';
import { ConversationControlPlane, initConversationControlPlane } from '../orchestration/ConversationControlPlane.js';
import { ConversationContinuationService } from '../services/ConversationContinuationService.js';
import { CanonicalMessageProcessor } from '../services/CanonicalMessageProcessor.js';
import { processCanonicalInboundMessage, processNormalizedInboundMessage } from '../services/ConversationMessageService.js';
import { initProfileGate, ProfileGate } from '../services/profileGate.js';
import { initProfileService, ProfileService } from '../services/profileService.js';
import { ExcursionSearchSessionService } from '../services/excursionSearchSessionService.js';
import { HotelSearchSessionService } from '../services/hotelSearchSessionService.js';
import { PostgresHotelSearchSessionRepository } from './hotelSearchSessionRepository.js';
import { PostgresLogisticsSearchSessionRepository } from './logisticsSearchSessionRepository.js';
import { PostgresExcursionSearchSessionRepository } from './excursionSearchSessionRepository.js';
import { ItinerarySessionService, initItinerarySessionService } from '../services/itinerarySessionService.js';
import { LogisticsSearchSessionService } from '../services/logisticsSearchSessionService.js';
import { RestaurantSearchSessionService } from '../services/restaurantSearchSessionService.js';
import { StateStore } from '../services/StateStore.js';
import { normalizeInboundMessage } from '../utils/messageNormalizer.js';
import { PostgresConversationContinuationRepository,
  PostgresJourneyEventCheckpointRepository } from './JourneyEventCheckpointRepository.js';
import { PostgresTravellerMemoryRepository } from './travellerMemoryRepository.js';
import { UserRepository } from '../db/repositories/UserRepository.js';
import { MessageRepository } from '../db/repositories/MessageRepository.js';
import type { BasicProfileForm, HotelRequestForm, ServiceRequestForm } from '../types/forms.js';
import { createApp } from '../app.js';
import { FormTokenService, initFormTokenService } from '../services/formTokenService.js';
import { getTwilioOutboundService, initTwilioOutboundService, type TwilioOutboundService } from '../services/twilioOutboundService.js';
import { env } from '../config/environment.js';
import { getMetaWhatsAppOutboundService, initMetaWhatsAppOutboundService, type MetaWhatsAppOutboundService } from '../services/MetaWhatsAppOutboundService.js';
import { normalizeMetaWhatsAppInboundMessage } from '../utils/metaWhatsAppMessageNormalizer.js';
import { handleMetaRestaurantFlowSubmission } from '../services/MetaRestaurantFlowSubmissionService.js';
import { ItineraryPlannerService } from '../services/ItineraryPlannerService.js';
import { ItineraryWorkspaceService, initItineraryWorkspaceService } from '../services/ItineraryWorkspaceService.js';
import { setWorkflowLifecycleFixture } from '../tests/fixtures/workflowLifecycle.js';

const phone = '+94770000984';
const traveller = `whatsapp:${phone}`;
const cacheKey = `journey:conversation:${createHash('sha256').update(traveller).digest('hex')}`;
const cache = new StateStore();
const events = new PostgresJourneyEventCheckpointRepository();
const fixtureProfile = { userId: traveller, form: { preferredName: 'Test Traveller' },
  createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;

function coreWorkflowPermit(flow: Exclude<OrchestrationFlow, 'none' | 'profile'>,
  operation: 'create' | 'pause' | 'resume' | 'update', options: { session?: any; criteria?: Record<string, unknown>;
    claimOperation?: 'create' | 'pause' | 'resume' | 'update'; claimRevision?: number; claimStatus?: 'active' | 'paused' | 'absent' } = {}): WorkflowMutationPermit {
  const intent = { hotel: 'hotel_search', restaurant: 'restaurant_search', excursion: 'excursion_search',
    logistics: 'logistics_request', itinerary: 'itinerary_plan' }[flow] as any;
  const criteria = options.criteria ?? {};
  const targetSession = options.session ? { flow, ...options.session } : undefined;
  const activeSession = operation === 'create' || operation === 'resume' ? undefined : targetSession;
  const pausedSessions = operation === 'resume' && targetSession ? [targetSession] : [];
  const context: any = { userId: traveller, profileComplete: true,
    message: { messageId: `fixture-${operation}`, from: traveller, inputType: 'text', text: 'explicit workflow operation' },
    metadata: {}, activeSession, pausedSessions };
  const decision: any = operation === 'pause'
    ? { action: 'pause_flow', intent, targetFlow: flow, entities: {}, missingFields: [], reason: 'Fixture pause.' }
    : operation === 'resume'
      ? { action: 'switch_flow', transitionMode: 'resume', intent, targetFlow: flow, entities: criteria,
        sessionPatch: { ...targetSession, collectedFields: { ...(targetSession?.collectedFields ?? {}), ...criteria } },
        missingFields: [], reason: 'Fixture resume.' }
      : operation === 'update'
        ? { action: 'continue_flow', intent, targetFlow: flow, entities: criteria,
          sessionPatch: { ...targetSession, collectedFields: { ...(targetSession?.collectedFields ?? {}), ...criteria } },
          missingFields: [], reason: 'Fixture update.' }
        : { action: 'continue_flow', intent, targetFlow: flow, entities: criteria,
          sessionPatch: { flow, id: 'new-draft', revision: 0, lifecycleStatus: 'active', collectedFields: criteria },
          missingFields: [], reason: 'Save a location answer before starting discovery.' };
  const snapshot = (item: any) => item ? ({ workflow: flow, id: item.id, expectedRevision: item.revision ?? 0,
    expectedLifecycleStatus: item.lifecycleStatus ?? 'active' }) : null;
  const lifecycle = operation === 'create'
    ? { action: 'workflow_transition', operation: 'create', intent, source: null,
      target: { workflow: flow, id: null, expectedRevision: null, expectedLifecycleStatus: 'absent' }, criteria }
    : operation === 'pause'
      ? { action: 'workflow_transition', operation: 'pause', intent, source: snapshot(activeSession), target: null, criteria: {} }
      : operation === 'resume'
        ? { action: 'workflow_transition', operation: 'resume', intent, source: null, target: snapshot(targetSession), criteria }
        : { action: 'workflow_transition', operation: 'update', intent, source: snapshot(activeSession),
          target: snapshot(activeSession), criteria: { ...(targetSession?.collectedFields ?? {}), ...criteria } };
  const interpretation: any = { role: operation === 'update' ? 'change_existing_criteria' : 'new_intent', intent,
    entities: criteria, confidence: .99, taskTransition: ({ create: 'continue', pause: 'pause', resume: 'resume', update: 'continue' } as const)[operation],
    proposedAction: { name: 'none', arguments: {} }, structuredOperation: lifecycle };
  const engine = new DecisionEngine();
  const authorized = engine.decideWorkflowLifecycle({ context, analysis: {} as any, interpretation, decision } as any);
  if (authorized.outcome !== 'authorized') throw new Error(`Test fixture CORE grant was not authorized: ${authorized.outcome}`);
  const claim = { userId: traveller, workflow: flow, operation,
    workflowId: operation === 'create' ? null : targetSession?.id ?? null,
    expectedRevision: operation === 'create' ? null : options.claimRevision ?? targetSession?.revision ?? null,
    expectedLifecycleStatus: operation === 'create' ? 'absent' as const : options.claimStatus ?? (operation === 'resume' ? 'paused' as const
      : targetSession?.lifecycleStatus ?? 'active' as const),
    ...(options.claimOperation ? { operation: options.claimOperation } : {}) };
  return engine.issueWorkflowMutationPermit(authorized, claim);
}

// Legacy persistence scenarios use controlled semantic outputs written before
// the operation-bound lifecycle contract. This test-only adapter models the
// explicit structured proposal that a current LLM response must supply; CORE,
// ControlPlane, PostgreSQL authorization and mutations remain production code.
class Orchestrator extends ProductionOrchestrator {
  constructor(dependencies: OrchestratorDependencies = {}) {
    const interpreter = dependencies.llmInterpreter;
    super({ ...dependencies, llmInterpreter: interpreter ? { interpret: async (prompt, context) => {
      const proposal = await interpreter.interpret(prompt, context);
      if (proposal.structuredOperation || proposal.clarificationRequired) return proposal;
      const analysis = new ConversationAnalyzer().analyze(context);
      const decision = new DecisionEngine().decide({ context, analysis, interpretation: proposal });
      const active = context.activeSession;
      const flow = decision.targetFlow;
      const target = [active, ...(context.pausedSessions ?? [])].find(item => item?.flow === flow);
      let operation: 'create' | 'switch' | 'pause' | 'resume' | undefined;
      if (decision.action === 'pause_flow' && proposal.taskTransition === 'pause') operation = 'pause';
      else if (decision.action === 'switch_flow' && decision.transitionMode === 'resume' && proposal.taskTransition === 'resume') operation = 'resume';
      else if (decision.action === 'switch_flow' && active && proposal.taskTransition === 'switch') operation = 'switch';
      else if (decision.action === 'switch_flow' && !active && proposal.taskTransition === 'switch') operation = 'create';
      else if (decision.action === 'continue_flow' && !active && flow !== 'none' && flow !== 'profile' &&
        Object.keys(decision.entities).length > 0 &&
        ['Save a location answer before starting discovery.', 'Save a preference before starting discovery.',
          'Create or update a discovery draft without executing a provider search.'].includes(decision.reason) ||
        decision.action === 'continue_flow' && !active && flow !== 'none' && flow !== 'profile' &&
          decision.missingFields.length > 0 && (proposal.proposedAction?.name === 'search' ||
            (!proposal.proposedAction && ['ask_missing', 'execute_tool'].includes(proposal.suggestedAction ?? ''))) ||
        decision.action === 'continue_flow' && !active && flow !== 'none' && flow !== 'profile' &&
          Boolean(decision.sessionPatch && proposal.proposedAction && proposal.proposedAction.name !== 'none')) operation = 'create';
      if (!operation || flow === 'none' || flow === 'profile') return proposal;
      const workflowSnapshot = (item: NonNullable<typeof active>) => item?.id && item.revision !== undefined ? ({
        workflow: item.flow as Exclude<OrchestrationFlow, 'none' | 'profile'>, id: item.id,
        expectedRevision: item.revision, expectedLifecycleStatus: item.lifecycleStatus ?? 'active' as const,
      }) : null;
      const source = operation === 'create' ? null : workflowSnapshot(active);
      if (operation !== 'create' && operation !== 'resume' && !source) return proposal;
      const lifecycleTarget = operation === 'pause' ? null : target?.id && target.revision !== undefined
        ? workflowSnapshot(target)
        : { workflow: flow as Exclude<OrchestrationFlow, 'none' | 'profile'>, id: null, expectedRevision: null,
          expectedLifecycleStatus: 'absent' as const };
      const criteria = operation === 'pause' ? {} : operation === 'resume' ? decision.entities
        : decision.sessionPatch?.collectedFields ?? decision.entities;
      const authorizedProposal = { ...proposal,
        taskTransition: proposal.taskTransition ?? (operation === 'create' ? 'continue' : operation),
        structuredOperation: { action: 'workflow_transition', operation, intent: proposal.intent,
        source, target: lifecycleTarget, criteria: { ...criteria },
        ...(proposal.destinationUpdate ? { destinationUpdate: proposal.destinationUpdate } : {}) } };
      return authorizedProposal;
    } } : undefined });
  }
}

function inbound(sourceEventId: string, text: string) {
  const event = createInboundConversationEvent(normalizeInboundMessage({
    MessageSid: sourceEventId, From: traveller, To: 'whatsapp:+15550000000', Body: text,
  }), `corr-${sourceEventId}`);
  return { ...event, sessionId: event.conversationId.replace('conversation:', 'session:') };
}

async function saveFixtureProfile(service: ProfileService): Promise<void> {
  await service.saveProfile(traveller, { fullName: 'Synthetic Traveller', preferredName: 'Test',
    email: 'test@example.invalid', phone, preferredLanguage: 'English', nationality: 'LKA',
    countryOfResidence: 'Sri Lanka', dateOfBirth: '1990-01-01', preferredCurrency: 'LKR',
    travelStyle: 'Independent', consent: true } as BasicProfileForm, 0);
}

function plan(intent: 'hotel_search' | 'excursion_search', question?: string): OrchestrationResult {
  const flow = intent === 'hotel_search' ? 'hotel' : 'excursion';
  return { analysis: { role: 'new_intent' },
    interpretation: { role: 'new_intent', intent, entities: {}, confidence: 0.9,
      ...(question ? { responseText: question,
        followUpQuestion: { text: question, expectedAnswerType: 'location' } } : {}) },
    decision: { action: 'answer_general_question', intent, targetFlow: question ? flow : 'none',
      entities: {}, confidence: 0.9, missingFields: [], reason: 'integration fixture' },
    context: { activeSession: undefined } } as OrchestrationResult;
}

function structuredPlan(event: ReturnType<typeof createWebsiteConversationEvent>): OrchestrationResult {
    if (event.eventType === 'form_submission') {
      const formType = String(event.payload.formType);
      const flow = formType.replace(/_booking$/, '') as 'hotel' | 'restaurant' | 'excursion' | 'logistics' | 'itinerary';
      const intent = formType === 'profile' ? 'profile_update' : flow === 'itinerary' ? 'itinerary_plan'
        : flow === 'hotel' ? 'hotel_search' : flow === 'restaurant' ? 'restaurant_search'
        : flow === 'excursion' ? 'excursion_search' : 'logistics_request';
      return { context: { activeSession: event.workflowId ? { id: event.workflowId,
        revision: event.expectedStateVersion, flow } : undefined, pausedSessions: [] },
      interpretation: { role: 'new_intent', intent, entities: {}, confidence: .99, suggestedAction: 'none',
        structuredOperation: { action: 'submit_form', formType: formType as 'profile' | 'hotel' | 'restaurant' | 'excursion' | 'logistics' | 'itinerary' | 'excursion_booking' | 'logistics_booking',
          workflowId: event.workflowId, expectedRevision: event.expectedStateVersion,
          payloadDigest: createHash('sha256').update(JSON.stringify(event.payload.fields)).digest('hex') } },
      decision: { action: formType === 'profile' ? 'send_form' : 'continue_flow', targetFlow: flow } } as never;
    }
    const command = event.payload.command as Record<string, unknown>;
    return { context: { activeSession: { id: event.workflowId, revision: event.expectedStateVersion, flow: 'itinerary' } },
      interpretation: { role: 'change_existing_criteria', intent: 'itinerary_plan', entities: {}, confidence: .99,
        structuredOperation: { action: 'edit_itinerary', workflowId: event.workflowId!,
          expectedRevision: event.expectedStateVersion!, command } },
      decision: { action: 'continue_flow', targetFlow: 'itinerary' } } as never;
}

function authorizeStructuredEvent(control: ConversationControlPlane, event: ReturnType<typeof createWebsiteConversationEvent>): void {
  vi.spyOn(control, 'interpret').mockImplementation(async () => structuredPlan(event));
}

function authorizeMetaRestaurantFlow(): ConversationControlPlane {
  return initConversationControlPlane(new ConversationControlPlane({ interpretingOrchestrator: new Orchestrator({
    llmInterpreter: { interpret: async (_prompt, context) => {
      const uiEvent = context.metadata.uiEvent as Record<string, any>;
      return { role: 'change_existing_criteria', intent: 'restaurant_search', entities: {}, confidence: .99,
        suggestedAction: 'none', structuredOperation: { action: 'submit_form', formType: 'restaurant',
          workflowId: uiEvent.workflowId, expectedRevision: uiEvent.expectedRevision,
          payloadDigest: uiEvent.payloadDigest } };
    } },
  }) }));
}

async function clearFixture() {
  // Keep the shared synthetic traveller fixture all-or-nothing. If a
  // disposable database connection drops during cleanup, a later test must
  // not inherit a half-deleted user and fail with a misleading duplicate key.
  const client = await pool.connect();
  let releaseError: Error | undefined;
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM journey_inbound_events WHERE user_key=$1', [traveller]);
    await client.query('DELETE FROM journey_event_checkpoints WHERE user_key=$1', [traveller]);
    await client.query('DELETE FROM journey_workflow_transitions WHERE user_key=$1', [traveller]);
    await client.query('DELETE FROM users WHERE phone_number=$1', [phone]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch((rollbackError: unknown) => {
      releaseError = rollbackError instanceof Error ? rollbackError : new Error('Fixture transaction rollback failed');
    });
    throw error;
  } finally {
    client.release(releaseError);
  }
  await Promise.all([
    cache.deleteKey(cacheKey),
    cache.deleteKey(`hotel-search:${traveller}`),
    cache.deleteKey(`excursion-search:${traveller}`),
    cache.deleteKey(`restaurant-search:${traveller}`),
    cache.deleteKey(`logistics-search:${traveller}`),
    cache.deleteKey(`itinerary:${traveller}`),
  ]);
}

beforeAll(async () => {
  // Redis uses a 1s client connect timeout. On a busy but healthy disposable
  // Docker host, one refused/timed-out handshake must not silently turn this
  // persistence suite into an in-memory-cache test. Retry the idempotent
  // connection check a few times, then fail closed if Redis remains offline.
  for (let attempt = 1; attempt <= 4 && !cache.isConnected(); attempt += 1) {
    await cache.connect();
    if (!cache.isConnected() && attempt < 4) {
      await new Promise(resolve => setTimeout(resolve, attempt * 250));
    }
  }
  if (!cache.isConnected()) throw new Error('Disposable Redis must be connected for persistence integration tests.');
});
beforeEach(async () => {
  await clearFixture();
  await pool.query('INSERT INTO users(phone_number,phone_hash) VALUES($1,$2)',
    [phone, 'phase8-continuation-fixture']);
  // Every case exercises post-profile conversation behavior. Individual cases
  // may replace these dependencies, but must not depend on a prior case's
  // singleton setup surviving its cleanup.
  initProfileService({ getProfile: async () => fixtureProfile } as ProfileService);
  initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
});
afterEach(() => { vi.restoreAllMocks(); initConversationControlPlane(); initProfileGate(); initProfileService(); });
afterAll(async () => { await clearFixture(); await cache.disconnect(); await pool.end(); });

describe('Phase 8 continuation against isolated PostgreSQL and Redis', () => {
  for (const outcome of ['authorized', 'clarification', 'missing', 'mismatched', 'tampered'] as const) {
    it(`enforces the ${outcome} structured editor decision on real PostgreSQL`, async () => {
      const prior = inbound(`SM-editor-decision-${outcome}`, 'Hotel');
      await events.saveAccepted(prior, prior.payload, prior.metadata);
      const hotel = new HotelSearchSessionService(cache);
      await hotel.saveAwaitingPreferences(traveller, { location: 'Galle' });
      const before = (await hotel.getAuthoritative(traveller))!;
      const control = new ConversationControlPlane();
      const proposal = { action: 'update_draft', workflow: 'hotel', workflowId: before.id,
        expectedRevision: before.revision ?? 0, fields: { location: outcome === 'mismatched' ? 'Kandy' : 'Ella' } };
      vi.spyOn(control, 'interpret').mockResolvedValue({ context: { activeSession: { id: before.id, revision: before.revision, flow: 'hotel' } },
        interpretation: { role: 'change_existing_criteria', intent: 'hotel_search', confidence: .99, entities: {},
          ...(outcome === 'missing' ? {} : { structuredOperation: proposal }) },
        decision: { action: outcome === 'clarification' ? 'ask_clarifying_question' : 'continue_flow', targetFlow: 'hotel' } } as never);
      const event = createWebsiteConversationEvent({ sourceEventId: `UI-editor-decision-${outcome}`,
        correlationId: `corr-editor-decision-${outcome}`, userId: traveller, channel: 'website_ui', eventType: 'ui_action',
        workflowId: before.id, expectedStateVersion: before.revision ?? 0,
        payload: { action: 'update_draft', schemaId: 'search_hotels', fields: { location: 'Ella' } } });
      let received: typeof event | undefined;
      const operation = new CanonicalMessageProcessor(control).process(event, accepted => {
        received = accepted;
        if (outcome === 'tampered') accepted.payload.fields = { location: 'Kandy' };
        return control.applyWebsiteDraftPatch(accepted, 'hotel');
      });
      if (outcome === 'authorized') {
        await expect(operation).resolves.toBeUndefined();
        await expect(control.applyWebsiteDraftPatch(received!, 'hotel')).rejects.toMatchObject({ code: 'INVALID_WORKFLOW_OUTPUT' });
      } else await expect(operation).rejects.toThrow();
      expect((await hotel.getAuthoritative(traveller))?.criteria.location).toBe(outcome === 'authorized' ? 'Ella' : 'Galle');
      expect((await events.findByUserId(traveller))?.eventId).toBe(outcome === 'authorized' ? event.eventId : prior.eventId);
      const status = await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', [event.sourceEventId]);
      expect(status.rows[0]?.processing_status).toBe(outcome === 'authorized' ? 'accepted' : outcome === 'clarification' ? 'clarification' : 'rejected');
    });
  }
  for (const type of ['profile', 'hotel', 'restaurant', 'excursion_booking', 'itinerary'] as const) {
    it(`rejects a direct ${type} mutation when its form differs from the canonical event`, async () => {
      const prior = inbound(`SM-m5-payload-${type}`, 'Previous');
      await events.saveAccepted(prior, prior.payload, prior.metadata);
      const control = new ConversationControlPlane();
      const event = createWebsiteConversationEvent({ sourceEventId: `UI-m5-payload-${type}`, correlationId: `corr-m5-payload-${type}`,
        userId: traveller, channel: 'website_form', eventType: 'form_submission',
        ...(type === 'excursion_booking' ? { workflowId: 'synthetic-workflow', expectedStateVersion: 1 } : {}),
        payload: { formType: type, fields: { marker: 'original' } } });
      const changed = { marker: 'different' } as unknown as ServiceRequestForm;
      const operation = type === 'profile' ? control.commitProfileForm(event, changed as BasicProfileForm)
        : type === 'itinerary' ? control.commitItineraryForm(event, changed, {}, 'test')
        : type === 'excursion_booking' ? control.commitBookingForm(event, 'excursion', changed, 'test')
        : control.commitSearchForm(event, type, changed, {}, 'test');
      await expect(operation).rejects.toMatchObject({ code: 'INVALID_WORKFLOW_OUTPUT' });
      expect((await events.findByUserId(traveller))?.eventId).toBe(prior.eventId);
      expect((await pool.query('SELECT count(*)::int AS count FROM journey_workflow_transitions WHERE user_key=$1', [traveller])).rows[0].count).toBe(0);
    });
  }
  it('uses the itinerary HTTP route for cache-only selection and an atomic workflow edit', async () => {
    const prior = inbound('SM-m5-workspace-http-prior', 'Plan my trip');
    await events.saveAccepted(prior, prior.payload, prior.metadata);
    const sessions = initItinerarySessionService(new ItinerarySessionService(cache));
    const itinerary = await new ItineraryPlannerService().plan({});
    await sessions.saveItinerary(traveller, {}, itinerary);
    const workspaceService = initItineraryWorkspaceService(new ItineraryWorkspaceService(cache, sessions));
    const workspace = await workspaceService.createWorkspace(traveller, itinerary, {});
    const before = (await sessions.getAuthoritative(traveller))!;
    const itineraryRows = await pool.query<{ count: number }>(`SELECT jsonb_array_length(
      COALESCE(notification_preferences->'yanaItinerarySessions', '[]'::jsonb))::int AS count
      FROM user_preferences WHERE user_id=(SELECT user_id FROM users WHERE phone_number=$1)`, [phone]);
    expect(itineraryRows.rows[0]?.count).toBe(1);
    const auditBefore = (await pool.query('SELECT count(*)::int AS count FROM journey_workflow_transitions WHERE user_key=$1', [traveller])).rows[0].count;
    initProfileService(new ProfileService());
    initProfileGate({ check: async () => ({ complete: false }) } as ProfileGate);
    let itinerarySeenByConversation: { days?: Array<{ morning?: string }> } | undefined;
    initConversationControlPlane(new ConversationControlPlane({ interpretingOrchestrator: new Orchestrator({
      llmInterpreter: { interpret: async (_prompt, context) => {
        const uiEvent = (context.metadata.uiEvent ?? {}) as Record<string, any>;
        const command = uiEvent.command;
        if (context.message.text === 'What was planned for the morning?') itinerarySeenByConversation = context.activeSession?.itinerary;
        return { role: 'change_existing_criteria', intent: 'itinerary_plan', entities: {}, confidence: .99,
          suggestedAction: 'none', responseText: 'I can help.',
          ...(command ? { structuredOperation: { action: 'edit_itinerary', workflowId: command.tripId,
            expectedRevision: command.expectedRevision, command } } : {}) };
      } },
    }) }));
    initFormTokenService(new FormTokenService());
    const server = createApp().listen(0);
    await new Promise<void>(resolve => server.once('listening', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('HTTP listener unavailable');
      const url = `http://127.0.0.1:${address.port}/itinerary/${workspace.shareToken}`;
      const readTokens = async () => { const html = await (await fetch(url)).text(); return {
        token: html.match(/_formToken: "([^"]+)"/)?.[1], csrf: html.match(/_csrf: "([^"]+)"/)?.[1],
        revision: Number(html.match(/expectedRevision: (\d+)/)?.[1]) }; };
      const selection = await readTokens();
      expect(selection.token && selection.csrf).toBeTruthy();
      const selected = await fetch(`${url}/state`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ selectedDay: 1, expectedRevision: selection.revision, _formToken: selection.token, _csrf: selection.csrf }) });
      expect(selected.status, await selected.clone().text()).toBe(200);
      expect((await sessions.getAuthoritative(traveller))?.revision).toBe(before.revision);
      expect((await pool.query('SELECT count(*)::int AS count FROM journey_workflow_transitions WHERE user_key=$1', [traveller])).rows[0].count).toBe(auditBefore);
      const edit = await readTokens();
      const command = { version: '1.0', tripId: before.id, expectedRevision: edit.revision, day: 1,
        operation: 'replace', target: 'morning', value: 'A quiet morning walk' };
      const edited = await fetch(`${url}/edit`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command, expectedRevision: edit.revision, _formToken: edit.token, _csrf: edit.csrf }) });
      expect(edited.status, await edited.clone().text()).toBe(200);
      const after = (await sessions.getAuthoritative(traveller))!;
      expect(after.revision).toBe((before.revision ?? 0) + 1);
      expect(after.itinerary?.days[0].morning).toBe(command.value);
      expect((await pool.query('SELECT 1 FROM journey_workflow_transitions WHERE user_key=$1 AND workflow_id=$2 AND state_version=$3', [traveller, after.id, after.revision])).rowCount).toBe(1);
      const reloadedWorkspace = await workspaceService.getWorkspace(workspace.shareToken);
      expect(reloadedWorkspace?.itinerary.days[0].morning).toBe(command.value);
      initProfileService({ getProfile: async () => fixtureProfile } as ProfileService);
      initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
      await processNormalizedInboundMessage(normalizeInboundMessage({ MessageSid: 'SM-m5-itinerary-followup',
        From: traveller, To: 'whatsapp:+15550000000', Body: 'What was planned for the morning?' }),
      'corr-m5-itinerary-followup', true);
      expect(itinerarySeenByConversation?.days?.[0]?.morning).toBe(command.value);
      expect((await sessions.getAuthoritative(traveller))?.revision).toBe(after.revision);
    } finally {
      initItinerarySessionService(); initItineraryWorkspaceService();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }, 15000);
  for (const flow of ['hotel', 'restaurant', 'excursion', 'logistics'] as const) {
    it(`updates the ${flow} editor through HTTP with revision and token checks`, async () => {
      const prior = inbound(`SM-m5-editor-http-${flow}`, 'Planning');
      await events.saveAccepted(prior, prior.payload, prior.metadata);
      const service = flow === 'hotel' ? new HotelSearchSessionService(cache)
        : flow === 'restaurant' ? new RestaurantSearchSessionService(cache)
        : flow === 'excursion' ? new ExcursionSearchSessionService(cache) : new LogisticsSearchSessionService(cache);
      const field = flow === 'hotel' || flow === 'restaurant' ? 'location' : 'destination';
      await service.saveAwaitingPreferences(traveller, { [field]: 'Galle' });
      const before = (await service.getAuthoritative(traveller))!;
      const editorDecision = vi.spyOn(DecisionEngine.prototype, 'decideStructuredEditor');
      initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
      initConversationControlPlane(new ConversationControlPlane({ interpretingOrchestrator: new Orchestrator({
        llmInterpreter: { interpret: async (_prompt, context) => ({ role: 'change_existing_criteria',
          intent: ({ hotel: 'hotel_search', restaurant: 'restaurant_search', excursion: 'excursion_search', logistics: 'logistics_request' } as const)[flow],
          entities: {}, confidence: .99, suggestedAction: 'none', responseText: 'I can help.',
          structuredOperation: { action: 'update_draft', workflow: flow, workflowId: before.id, expectedRevision: before.revision ?? 0,
            fields: (context.metadata.uiEvent as { fields: Record<string, unknown> }).fields } }) },
      }) }));
      const tokens = initFormTokenService(new FormTokenService());
      const server = createApp().listen(0);
      await new Promise<void>(resolve => server.once('listening', resolve));
      try {
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('HTTP listener unavailable');
        const token = tokens.createToken(traveller, flow);
        const base = `http://127.0.0.1:${address.port}/forms/${flow}/${token}`;
        await fetch(base);
        const editor = await (await fetch(`${base}/editor`, { headers: { Accept: 'application/json' } })).json() as { csrf: string; expectedRevision: number };
        const send = (csrf: string, value = 'Ella') => fetch(`${base}/editor`, { method: 'POST', headers: { 'content-type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ action: 'update_draft', _csrf: csrf, expectedRevision: editor.expectedRevision, fields: { [field]: value } }) });
        expect((await send('invalid-test-csrf')).status).toBe(403);
        expect((await service.getAuthoritative(traveller))?.revision).toBe(before.revision);
        expect((await events.findByUserId(traveller))?.eventId).toBe(prior.eventId);
        const auditBefore = (await pool.query('SELECT count(*)::int AS count FROM journey_workflow_transitions WHERE user_key=$1', [traveller])).rows[0].count;
        await pool.query(`CREATE OR REPLACE FUNCTION m5_http_reject_editor() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'synthetic editor failure'; END; $$ LANGUAGE plpgsql`);
        await pool.query('CREATE TRIGGER m5_http_reject_editor BEFORE INSERT ON journey_workflow_transitions FOR EACH ROW EXECUTE FUNCTION m5_http_reject_editor()');
        try {
          expect((await send(editor.csrf)).status).toBe(503);
          const editorOutcome = editorDecision.mock.results.at(-1)?.value;
          expect(editorOutcome?.outcome, JSON.stringify(editorOutcome)).toBe('authorized');
          expect((await service.getAuthoritative(traveller))?.revision).toBe(before.revision);
          expect((await events.findByUserId(traveller))?.eventId).toBe(prior.eventId);
          expect((await pool.query('SELECT count(*)::int AS count FROM journey_workflow_transitions WHERE user_key=$1', [traveller])).rows[0].count).toBe(auditBefore);
        } finally {
          await pool.query('DROP TRIGGER IF EXISTS m5_http_reject_editor ON journey_workflow_transitions');
          await pool.query('DROP FUNCTION IF EXISTS m5_http_reject_editor()');
        }
        const receipt = await pool.query('SELECT event_id,processing_status FROM journey_inbound_events WHERE user_key=$1 AND channel=$2', [traveller, 'website_ui']);
        expect(receipt.rows).toHaveLength(1);
        expect(receipt.rows[0].processing_status).toBe('retryable');
        const retry = await (await fetch(`${base}/editor`, { headers: { Accept: 'application/json' } })).json() as { csrf: string };
        expect((await send(retry.csrf, 'Kandy')).status).toBe(409);
        const matchingRetry = await (await fetch(`${base}/editor`, { headers: { Accept: 'application/json' } })).json() as { csrf: string };
        expect((await send(matchingRetry.csrf)).status).toBe(200);
        const accepted = await pool.query('SELECT event_id,processing_status FROM journey_inbound_events WHERE user_key=$1 AND channel=$2', [traveller, 'website_ui']);
        expect(accepted.rows).toHaveLength(1);
        expect(accepted.rows[0]).toMatchObject({ event_id: receipt.rows[0].event_id, processing_status: 'accepted' });
        const after = (await service.getAuthoritative(traveller))!;
        expect(after.id).toBe(before.id);
        expect(after.revision).toBe((before.revision ?? 0) + 1);
        expect(after.criteria[field]).toBe('Ella');
        expect((await events.findByUserId(traveller))?.eventId).not.toBe(prior.eventId);
        expect([403, 409]).toContain((await send(editor.csrf)).status);
        expect((await service.getAuthoritative(traveller))?.revision).toBe(after.revision);
      } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
    });
  }
  it('accepts a signed Meta Flow webhook through the real route and commits the restaurant transition once', async () => {
    const prior = inbound('SM-m5-meta-http-prior', 'Restaurants');
    await events.saveAccepted(prior, prior.payload, prior.metadata);
    const sessions = new RestaurantSearchSessionService(cache);
    await sessions.saveAwaitingPreferences(traveller, { location: 'Galle' });
    const before = (await sessions.getAuthoritative(traveller))!;
    const profiles = initProfileService(new ProfileService());
    await saveFixtureProfile(profiles);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    authorizeMetaRestaurantFlow();
    const tokens = initFormTokenService(new FormTokenService());
    const token = tokens.createToken(traveller, 'restaurant');
    tokens.bindRevision(token, 'restaurant', before.revision!, before.id);
    const previousOutbound = getMetaWhatsAppOutboundService();
    const sendReply = vi.fn().mockResolvedValue(true);
    initMetaWhatsAppOutboundService({ sendWhatsAppReply: sendReply } as unknown as MetaWhatsAppOutboundService);
    const oldSecret = env.meta.appSecret; env.meta.appSecret = 'synthetic-m5-secret';
    const messageId = `wamid.m5.webhook.${Date.now()}`;
    const body = JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ id: messageId,
      from: phone.replace('+', ''), type: 'interactive', interactive: { type: 'nfm_reply', nfm_reply: {
        response_json: JSON.stringify({ flow_token: token, location: 'Ella', diningDate: '2026-12-01', diningTime: '19:00', guests: '2', priceRange: '$$' }),
      } } }] } }] }] });
    const signature = createHmac('sha256', env.meta.appSecret).update(body).digest('hex');
    const server = createApp().listen(0);
    await new Promise<void>(resolve => server.once('listening', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('HTTP listener unavailable');
      const url = `http://127.0.0.1:${address.port}/webhook/meta`;
      const request = () => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${signature}` }, body });
      expect(await (await request()).json()).toMatchObject({ accepted: true });
      await vi.waitFor(async () => {
        expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', [messageId])).rows[0]?.processing_status).toBe('accepted');
        expect(sendReply).toHaveBeenCalledOnce();
      }, { timeout: 10000 });
      expect((await sessions.getAuthoritative(traveller))?.criteria.location).toBe('Ella');
      expect(await profiles.getServiceRequests(traveller, 'restaurant')).toHaveLength(1);
      expect(await (await request()).json()).toMatchObject({ duplicate: true });
      expect(await profiles.getServiceRequests(traveller, 'restaurant')).toHaveLength(1);
    } finally {
      env.meta.appSecret = oldSecret; initMetaWhatsAppOutboundService(previousOutbound);
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
  const httpFormCases = [
    { type: 'profile', fields: { fullName: 'Synthetic Traveller', email: 'test@example.invalid', preferredLanguage: 'English', nationality: 'Sri Lankan', dateOfBirth: '1990-01-01', travelStyle: 'Independent', consent: 'on' } },
    { type: 'hotel', fields: { destination: 'Ella', checkIn: '2026-12-01', checkOut: '2026-12-03', adults: '2', children: '0', rooms: '1', budget: 'USD 100' } },
    { type: 'restaurant', fields: { location: 'Ella', diningDate: '2026-12-01', diningTime: '19:00', guests: '2', priceRange: '$$' } },
    { type: 'excursion', fields: { destination: 'Ella', preferredDate: '2026-12-01', preferredTime: '09:00', guests: '2', budget: '$$' } },
    { type: 'logistics', fields: { pickupLocation: 'Airport', destination: 'Ella', pickupDate: '2026-12-01', pickupTime: '09:00', passengers: '2' } },
    { type: 'itinerary', fields: { arrivalDate: '2026-12-01', arrivalTime: '09:00', departureDate: '2026-12-03', departureTime: '21:00', adults: '2', children: '0', budget: 'Comfort', travelStyle: 'Mixed' } },
    { type: 'excursion_booking', fields: { preferredDate: '2026-12-01', preferredTime: '09:00', pickupLocation: 'Galle', guests: '2', guestNames: 'Alex and Sam', contactNumber: '+94770000000' } },
    { type: 'logistics_booking', fields: { passengerName: 'Alex', phoneNumber: '+94770000000', pickupContact: 'Sam' } },
  ] as const;
  for (const testCase of httpFormCases) {
    it(`accepts and deduplicates ${testCase.type} through the real HTTP route and PostgreSQL`, async () => {
      const prior = inbound(`SM-m5-http-${testCase.type}-prior`, 'Starting');
      await events.saveAccepted(prior, prior.payload, prior.metadata);
      if (testCase.type === 'excursion_booking') {
        const service = new ExcursionSearchSessionService(cache);
        await service.saveResults(traveller, { destination: 'Galle', guests: 2 }, [{ id: 'experience-1', name: 'Coastal walk' }], 1);
        await service.selectExperience(traveller, 1);
      }
      if (testCase.type === 'logistics_booking') {
        const service = new LogisticsSearchSessionService(cache);
        await service.saveResults(traveller, { pickupLocation: 'Airport', destination: 'Galle' }, [{ id: 'driver-1', provider: 'Driver request', vehicle: 'Car', estimatedPrice: 'Quote required', vehicleType: 'Car', capacity: 3, luggageCapacity: '2 bags', estimatedDuration: '2 hours' }], 1);
        await service.selectOption(traveller, 1);
      }
      const profiles = initProfileService(new ProfileService());
      if (testCase.type === 'profile') initProfileGate({ check: async () => ({ complete: false }) } as ProfileGate);
      else {
        await saveFixtureProfile(profiles);
        initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
      }
      const coreDecision = vi.spyOn(DecisionEngine.prototype, 'decide');
      const structuredCoreDecision = vi.spyOn(DecisionEngine.prototype, 'decideStructuredForm');
      const semanticInterpretation = vi.fn(async (_prompt: string, context: any) => {
        const uiEvent = context.metadata.uiEvent;
        const formType = testCase.type;
        const intent = formType === 'profile' ? 'profile_update' : formType === 'itinerary' ? 'itinerary_plan'
          : formType.startsWith('hotel') ? 'hotel_search' : formType.startsWith('restaurant') ? 'restaurant_search'
          : formType.startsWith('excursion') ? 'excursion_search' : 'logistics_request';
        return { role: 'new_intent', intent, entities: {}, confidence: .99, suggestedAction: 'none', responseText: 'Received.',
          structuredOperation: { action: 'submit_form', formType, workflowId: uiEvent.workflowId,
            expectedRevision: uiEvent.expectedRevision, payloadDigest: uiEvent.payloadDigest } } as any;
      });
      initConversationControlPlane(new ConversationControlPlane({ interpretingOrchestrator: new Orchestrator({
        llmInterpreter: { interpret: semanticInterpretation },
      }) }));
      const previousOutbound = getTwilioOutboundService();
      initTwilioOutboundService({ sendWhatsAppText: async () => true, isConfigured: () => true } as unknown as TwilioOutboundService);
      const previousProvider = env.whatsapp.provider; env.whatsapp.provider = 'twilio';
      const tokens = initFormTokenService(new FormTokenService());
      const server = createApp().listen(0);
      await new Promise<void>(resolve => server.once('listening', resolve));
      try {
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('HTTP listener unavailable');
        const token = tokens.createToken(traveller, testCase.type);
        const url = `http://127.0.0.1:${address.port}/forms/${testCase.type}/${token}`;
        const page = await (await fetch(url)).text();
        const csrf = page.match(/name="_csrf" value="([^"]+)"/)?.[1];
        expect(csrf).toBeTruthy();
        const requestId = tokens.resolveToken(token, testCase.type)?.requestId;
        const unauthorized = await fetch(url, { method: 'POST', body: new URLSearchParams({ ...testCase.fields, _csrf: 'invalid-test-token' }) });
        expect(unauthorized.status).toBe(403);
        expect((await events.findByUserId(traveller))?.eventId).toBe(prior.eventId);
        expect((await pool.query('SELECT 1 FROM journey_inbound_events WHERE source_event_id=$1', [requestId])).rowCount).toBe(0);
        const auditBefore = (await pool.query('SELECT count(*)::int AS count FROM journey_workflow_transitions WHERE user_key=$1', [traveller])).rows[0].count;
        const failureTable = testCase.type === 'profile' ? 'user_profiles' : 'journey_workflow_transitions';
        await pool.query(`CREATE OR REPLACE FUNCTION m5_http_reject_write() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'synthetic HTTP failure'; END; $$ LANGUAGE plpgsql`);
        await pool.query(`CREATE TRIGGER m5_http_reject_write BEFORE INSERT ON ${failureTable} FOR EACH ROW EXECUTE FUNCTION m5_http_reject_write()`);
        try {
          const failed = await fetch(url, { method: 'POST', body: new URLSearchParams({ ...testCase.fields, _csrf: csrf! }) });
          expect(failed.status).toBe(503);
          expect(structuredCoreDecision.mock.results.at(-1)?.value, JSON.stringify({ structured: structuredCoreDecision.mock.results.at(-1)?.value, decision: coreDecision.mock.results.at(-1)?.value })).toMatchObject({ outcome: 'authorized' });
          expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', [requestId])).rows[0]?.processing_status).toBe('retryable');
          expect((await events.findByUserId(traveller))?.eventId).toBe(prior.eventId);
          expect((await pool.query('SELECT count(*)::int AS count FROM journey_workflow_transitions WHERE user_key=$1', [traveller])).rows[0].count).toBe(auditBefore);
          if (testCase.type === 'profile') expect(await profiles.getProfile(traveller)).toBeNull();
          else expect(await profiles.getServiceRequests(traveller, testCase.type)).toHaveLength(0);
        } finally {
          await pool.query(`DROP TRIGGER IF EXISTS m5_http_reject_write ON ${failureTable}`);
          await pool.query('DROP FUNCTION IF EXISTS m5_http_reject_write()');
        }
        const retryPage = await (await fetch(url)).text();
        const retryCsrf = retryPage.match(/name="_csrf" value="([^"]+)"/)?.[1];
        expect(retryCsrf).toBeTruthy();
        const body = new URLSearchParams({ ...testCase.fields, _csrf: retryCsrf! });
        const response = await fetch(url, { method: 'POST', body });
        expect(response.status, `${testCase.type} retry response: ${await response.clone().text()}`).toBe(200);
        expect(semanticInterpretation).toHaveBeenCalled();
        expect(coreDecision).toHaveBeenCalled();
        expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', [requestId])).rows[0]?.processing_status).toBe('accepted');
        expect((await events.findByUserId(traveller))?.eventId).not.toBe(prior.eventId);
        if (testCase.type === 'profile') expect((await profiles.getProfile(traveller))?.form.fullName).toBe('Synthetic Traveller');
        else {
          expect(await profiles.getServiceRequests(traveller, testCase.type)).toHaveLength(1);
          expect((await pool.query('SELECT count(*)::int AS count FROM journey_workflow_transitions WHERE user_key=$1', [traveller])).rows[0].count).toBeGreaterThan(auditBefore);
          const service = testCase.type === 'hotel' ? new HotelSearchSessionService(cache)
            : testCase.type === 'restaurant' ? new RestaurantSearchSessionService(cache)
            : testCase.type === 'itinerary' ? new ItinerarySessionService(cache)
            : testCase.type.startsWith('excursion') ? new ExcursionSearchSessionService(cache)
            : new LogisticsSearchSessionService(cache);
          const workflow = await service.getAuthoritative(traveller);
          expect(workflow?.id).toBeTruthy();
          const audit = await pool.query('SELECT 1 FROM journey_workflow_transitions WHERE user_key=$1 AND workflow_id=$2 AND state_version=$3',
            [traveller, workflow!.id, workflow!.revision]);
          expect(audit.rowCount).toBe(1);
        }
        const duplicate = await fetch(url, { method: 'POST', body: new URLSearchParams({ ...testCase.fields, _csrf: csrf! }) });
        expect([403, 410]).toContain(duplicate.status);
        if (testCase.type !== 'profile') expect(await profiles.getServiceRequests(traveller, testCase.type)).toHaveLength(1);
      } finally {
        env.whatsapp.provider = previousProvider; initTwilioOutboundService(previousOutbound);
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      }
    }, 15_000);
  }
  it('rejects an unauthorized Meta form without advancing the accepted checkpoint', async () => {
    const prior = inbound('SM-m5-meta-invalid-prior', 'Restaurants');
    await events.saveAccepted(prior, prior.payload, prior.metadata);
    await new MessageRepository().appendConversationTurn({ traveller, peer: 'whatsapp:+15550000000',
      requestId: prior.sourceEventId, role: 'user', text: 'Restaurants' });
    authorizeMetaRestaurantFlow();
    initFormTokenService(new FormTokenService());
    const message = normalizeMetaWhatsAppInboundMessage({ entry: [{ changes: [{ value: { messages: [{
      id: 'wamid.m5.meta.invalid', from: phone.replace('+', ''), type: 'interactive',
      interactive: { type: 'nfm_reply', nfm_reply: { response_json: JSON.stringify({ flow_token: 'invalid-test-token' }) } },
    }] } }] }] });
    const outcome = await handleMetaRestaurantFlowSubmission(message, 'corr-m5-meta-invalid');
    expect(outcome.reply).toContain('expired');
    expect((await events.findByUserId(traveller))?.eventId).toBe(prior.eventId);
    expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', [message.messageId])).rows[0]?.processing_status).toBe('rejected');
  });
  for (const fail of [false, true]) {
    it(`commits itinerary form, workspace and event together${fail ? ' or rolls back a workflow failure' : ''}`, async () => {
      const prior = inbound(`SM-m5-itinerary-form-${fail}`, 'Plan a trip');
      await events.saveAccepted(prior, prior.payload, prior.metadata);
      const sessions = new ItinerarySessionService(cache);
      await sessions.saveAwaitingPreferences(traveller, { arrivalDate: '2026-12-01' });
      const before = (await sessions.getAuthoritative(traveller))!;
      const profiles = initProfileService(new ProfileService());
      const control = new ConversationControlPlane();
      const form = { arrivalDate: '2026-12-02' } as unknown as ServiceRequestForm;
      const event = createWebsiteConversationEvent({ sourceEventId: `UI-m5-itinerary-form-${fail}`,
        correlationId: `corr-m5-itinerary-form-${fail}`, userId: traveller, channel: 'website_form', eventType: 'form_submission',
        workflowId: before.id, expectedStateVersion: before.revision ?? 0, payload: { formType: 'itinerary', fields: form } });
      authorizeStructuredEvent(control, event);
      if (fail) {
        await pool.query(`CREATE OR REPLACE FUNCTION m5_reject_itinerary_form() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'synthetic workflow failure'; END; $$ LANGUAGE plpgsql`);
        await pool.query(`CREATE TRIGGER m5_reject_itinerary_form BEFORE INSERT ON journey_workflow_transitions FOR EACH ROW EXECUTE FUNCTION m5_reject_itinerary_form()`);
      }
      try {
        const operation = new CanonicalMessageProcessor(control).process(event, received =>
          control.commitItineraryForm(received, form, { arrivalDate: '2026-12-02' }, `m5-itinerary-${fail}`));
        if (fail) await expect(operation).rejects.toThrow();
        else {
          const result = await operation;
          expect((await sessions.getByWorkspaceToken(result.shareToken))?.itinerary?.days.length).toBeGreaterThan(0);
        }
        expect(await profiles.getServiceRequests(traveller, 'itinerary')).toHaveLength(fail ? 0 : 1);
        expect((await sessions.getAuthoritative(traveller))?.criteria.arrivalDate).toBe(fail ? '2026-12-01' : '2026-12-02');
        expect((await events.findByUserId(traveller))?.eventId).toBe(fail ? prior.eventId : event.eventId);
      } finally {
        if (fail) {
          await pool.query('DROP TRIGGER IF EXISTS m5_reject_itinerary_form ON journey_workflow_transitions');
          await pool.query('DROP FUNCTION IF EXISTS m5_reject_itinerary_form()');
        }
      }
    });
  }
  for (const fail of [false, true]) {
    it(`commits an itinerary edit and its event together${fail ? ' or rolls back on workflow failure' : ''}`, async () => {
      const prior = inbound(`SM-m5-itinerary-edit-${fail}`, 'Edit my trip');
      await events.saveAccepted(prior, prior.payload, prior.metadata);
      const sessions = new ItinerarySessionService(cache);
      const itinerary = await new ItineraryPlannerService().plan({});
      await sessions.saveItinerary(traveller, {}, itinerary);
      const before = (await sessions.getAuthoritative(traveller))!;
      const oldMorning = before.itinerary!.days[0].morning;
      const control = new ConversationControlPlane();
      const command = { version: '1.0', tripId: before.id, expectedRevision: before.revision ?? 0,
        day: 1, operation: 'replace', target: 'morning', value: 'A quiet morning walk' };
      const event = createWebsiteConversationEvent({ sourceEventId: `UI-m5-itinerary-${fail}`,
        correlationId: `corr-m5-itinerary-${fail}`, userId: traveller, channel: 'website_ui', eventType: 'ui_action',
        workflowId: before.id, expectedStateVersion: before.revision ?? 0,
        payload: { action: 'edit_itinerary', command } });
      authorizeStructuredEvent(control, event);
      if (fail) {
        await pool.query(`CREATE OR REPLACE FUNCTION m5_reject_itinerary_edit() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'synthetic workflow failure'; END; $$ LANGUAGE plpgsql`);
        await pool.query(`CREATE TRIGGER m5_reject_itinerary_edit BEFORE INSERT ON journey_workflow_transitions FOR EACH ROW EXECUTE FUNCTION m5_reject_itinerary_edit()`);
      }
      try {
        const operation = new CanonicalMessageProcessor(control).process(event, received => control.commitItineraryEdit(received));
        if (fail) await expect(operation).rejects.toThrow(); else await expect(operation).resolves.toMatchObject({ revision: (before.revision ?? 0) + 1 });
        expect((await sessions.getAuthoritative(traveller))?.itinerary?.days[0].morning).toBe(fail ? oldMorning : command.value);
        expect((await events.findByUserId(traveller))?.eventId).toBe(fail ? prior.eventId : event.eventId);
      } finally {
        if (fail) {
          await pool.query('DROP TRIGGER IF EXISTS m5_reject_itinerary_edit ON journey_workflow_transitions');
          await pool.query('DROP FUNCTION IF EXISTS m5_reject_itinerary_edit()');
        }
      }
    });
  }
  for (const flow of ['excursion', 'logistics'] as const) {
    for (const fail of [false, true]) {
      it(`commits ${flow} booking request and event together${fail ? ' or rolls back on workflow failure' : ''}`, async () => {
        const prior = inbound(`SM-m5-booking-${flow}-${fail}`, 'Booking');
        await events.saveAccepted(prior, prior.payload, prior.metadata);
        const excursion = new ExcursionSearchSessionService(cache);
        const logistics = new LogisticsSearchSessionService(cache);
        if (flow === 'excursion') {
          await excursion.saveResults(traveller, { destination: 'Galle', guests: 2 }, [{ id: 'experience-1', name: 'Coastal walk' }], 1);
          await excursion.selectExperience(traveller, 1);
        } else {
          await logistics.saveResults(traveller, { pickupLocation: 'Airport', destination: 'Galle' }, [{ id: 'driver-1', provider: 'Driver request', vehicle: 'Car', estimatedPrice: 'Quote required', vehicleType: 'Car', capacity: 3, luggageCapacity: '2 bags', estimatedDuration: '2 hours' }], 1);
          await logistics.selectOption(traveller, 1);
        }
        const service = flow === 'excursion' ? excursion : logistics;
        const before = (await service.getAuthoritative(traveller))!;
        const profiles = initProfileService(new ProfileService());
        const control = new ConversationControlPlane();
        const type = `${flow}_booking` as const;
        const form = (flow === 'excursion' ? { preferredDate: '2026-12-01', preferredTime: '09:00', pickupLocation: 'Galle', guests: 2, guestNames: 'Alex and Sam', contactNumber: '+94770000000' }
          : { passengerName: 'Alex', phoneNumber: '+94770000000', pickupContact: 'Sam' }) as ServiceRequestForm;
        const event = createWebsiteConversationEvent({ sourceEventId: `UI-m5-booking-${flow}-${fail}`,
          correlationId: `corr-m5-booking-${flow}-${fail}`, userId: traveller, channel: 'website_form', eventType: 'form_submission',
          workflowId: before.id, expectedStateVersion: before.revision ?? 0, payload: { formType: type, fields: form } });
        authorizeStructuredEvent(control, event);
        if (fail) {
          await pool.query(`CREATE OR REPLACE FUNCTION m5_reject_booking_form() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'synthetic workflow failure'; END; $$ LANGUAGE plpgsql`);
          await pool.query(`CREATE TRIGGER m5_reject_booking_form BEFORE INSERT ON journey_workflow_transitions FOR EACH ROW EXECUTE FUNCTION m5_reject_booking_form()`);
        }
        try {
          const operation = new CanonicalMessageProcessor(control).process(event, received => control.commitBookingForm(received, flow, form, `m5-booking-${flow}-${fail}`));
          if (fail) await expect(operation).rejects.toThrow(); else await expect(operation).resolves.toBeUndefined();
          expect(await profiles.getServiceRequests(traveller, type)).toHaveLength(fail ? 0 : 1);
          expect((await service.getAuthoritative(traveller))?.stage).toBe(fail ? 'booking_form' : 'provider_pending');
          expect((await events.findByUserId(traveller))?.eventId).toBe(fail ? prior.eventId : event.eventId);
        } finally {
          if (fail) {
            await pool.query('DROP TRIGGER IF EXISTS m5_reject_booking_form ON journey_workflow_transitions');
            await pool.query('DROP FUNCTION IF EXISTS m5_reject_booking_form()');
          }
        }
      });
    }
  }
  for (const fail of [false, true]) {
    it(`commits a profile form and event together${fail ? ' or rolls back on a profile write failure' : ''}`, async () => {
      const prior = inbound(`SM-m5-profile-prior-${fail}`, 'Profile');
      await events.saveAccepted(prior, prior.payload, prior.metadata);
      const profiles = initProfileService(new ProfileService());
      const control = new ConversationControlPlane();
      const form = { fullName: 'Synthetic Traveller', preferredName: 'Test', email: 'test@example.invalid', phone,
        preferredLanguage: 'English', nationality: 'LKA', countryOfResidence: 'Sri Lanka', city: 'Galle',
        dateOfBirth: '1990-01-01', preferredCurrency: 'LKR', travelStyle: 'Independent', consent: true } as BasicProfileForm;
      const event = createWebsiteConversationEvent({ sourceEventId: `UI-m5-profile-${fail}`,
        correlationId: `corr-m5-profile-${fail}`, userId: traveller, channel: 'website_form', eventType: 'form_submission',
        expectedStateVersion: 0, payload: { formType: 'profile', fields: form } });
      authorizeStructuredEvent(control, event);
      if (fail) {
        await pool.query(`CREATE OR REPLACE FUNCTION m5_reject_profile_form() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'synthetic profile failure'; END; $$ LANGUAGE plpgsql`);
        await pool.query(`CREATE TRIGGER m5_reject_profile_form BEFORE INSERT ON user_profiles FOR EACH ROW EXECUTE FUNCTION m5_reject_profile_form()`);
      }
      try {
        const operation = new CanonicalMessageProcessor(control).process(event, received => control.commitProfileForm(received, form, 0));
        if (fail) await expect(operation).rejects.toThrow();
        else await expect(operation).resolves.toBeUndefined();
        expect((await profiles.getProfile(traveller))?.form.fullName ?? null).toBe(fail ? null : form.fullName);
        expect((await events.findByUserId(traveller))?.eventId).toBe(fail ? prior.eventId : event.eventId);
        expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', [event.sourceEventId])).rows[0]?.processing_status)
          .toBe(fail ? 'retryable' : 'accepted');
      } finally {
        if (fail) {
          await pool.query('DROP TRIGGER IF EXISTS m5_reject_profile_form ON user_profiles');
          await pool.query('DROP FUNCTION IF EXISTS m5_reject_profile_form()');
        }
      }
    });
  }
  for (const fail of [false, true]) {
    it(`commits a Meta restaurant reply with its event${fail ? ' or rolls back when the workflow write fails' : ''}`, async () => {
      const prior = inbound(`SM-m5-meta-prior-${fail}`, 'Restaurants');
      await events.saveAccepted(prior, prior.payload, prior.metadata);
      await new MessageRepository().appendConversationTurn({ traveller, peer: 'whatsapp:+15550000000',
        requestId: prior.sourceEventId, role: 'user', text: 'Restaurants' });
      const sessions = new RestaurantSearchSessionService(cache);
      await sessions.saveAwaitingPreferences(traveller, { location: 'Galle' });
      const before = (await sessions.getAuthoritative(traveller))!;
      const profiles = initProfileService(new ProfileService());
      await profiles.saveProfile(traveller, { fullName: 'Synthetic Traveller', preferredName: 'Test', email: 'meta@example.invalid', phone,
        preferredLanguage: 'English', nationality: 'LKA', countryOfResidence: 'Sri Lanka', dateOfBirth: '1990-01-01',
        preferredCurrency: 'LKR', travelStyle: 'Independent', consent: true } as BasicProfileForm, 0);
      authorizeMetaRestaurantFlow();
      const tokens = initFormTokenService(new FormTokenService());
      const token = tokens.createToken(traveller, 'restaurant');
      tokens.bindRevision(token, 'restaurant', before.revision!, before.id);
      const message = normalizeMetaWhatsAppInboundMessage({ entry: [{ changes: [{ value: { messages: [{
        id: `wamid.m5.meta.${fail}`, from: phone.replace('+', ''), type: 'interactive',
        interactive: { type: 'nfm_reply', nfm_reply: { response_json: JSON.stringify({ flow_token: token,
          location: 'Ella', diningDate: '2026-12-01', diningTime: '19:00', guests: '2', priceRange: '$$' }) } },
      }] } }] }] });
      if (fail) {
        await pool.query(`CREATE OR REPLACE FUNCTION m5_reject_meta_form() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'synthetic workflow failure'; END; $$ LANGUAGE plpgsql`);
        await pool.query(`CREATE TRIGGER m5_reject_meta_form BEFORE INSERT ON journey_workflow_transitions FOR EACH ROW EXECUTE FUNCTION m5_reject_meta_form()`);
      }
      try {
        const operation = handleMetaRestaurantFlowSubmission(message, `corr-m5-meta-${fail}`);
        if (fail) await expect(operation).rejects.toThrow();
        else expect((await operation).handled).toBe(true);
        expect(await profiles.getServiceRequests(traveller, 'restaurant')).toHaveLength(fail ? 0 : 1);
        expect((await sessions.getAuthoritative(traveller))?.criteria.location).toBe(fail ? 'Galle' : 'Ella');
        const event = await pool.query('SELECT processing_status,event_id FROM journey_inbound_events WHERE source_event_id=$1', [message.messageId]);
        expect(event.rows[0]?.processing_status).toBe(fail ? 'retryable' : 'accepted');
        expect((await events.findByUserId(traveller))?.eventId).toBe(fail ? prior.eventId : event.rows[0].event_id);
      } finally {
        if (fail) {
          await pool.query('DROP TRIGGER IF EXISTS m5_reject_meta_form ON journey_workflow_transitions');
          await pool.query('DROP FUNCTION IF EXISTS m5_reject_meta_form()');
        }
      }
    });
  }
  for (const flow of ['restaurant', 'excursion', 'logistics'] as const) {
    for (const fail of [false, true]) {
      it(`commits ${flow} form and event together${fail ? ' and rolls back on a workflow failure' : ''}`, async () => {
        const prior = inbound(`SM-m5-${flow}-prior-${fail}`, `Planning ${flow}`);
        await events.saveAccepted(prior, prior.payload, prior.metadata);
        const services = { restaurant: new RestaurantSearchSessionService(cache),
          excursion: new ExcursionSearchSessionService(cache), logistics: new LogisticsSearchSessionService(cache) };
        const service = services[flow];
        const field = flow === 'restaurant' ? 'location' : 'destination';
        await service.saveAwaitingPreferences(traveller, { [field]: 'Galle' });
        const before = (await service.getAuthoritative(traveller))!;
        const profiles = initProfileService(new ProfileService());
        const control = new ConversationControlPlane();
        if (fail) {
          await pool.query(`CREATE OR REPLACE FUNCTION m5_reject_search_form() RETURNS trigger AS $$
            BEGIN RAISE EXCEPTION 'synthetic workflow failure'; END; $$ LANGUAGE plpgsql`);
          await pool.query(`CREATE TRIGGER m5_reject_search_form BEFORE INSERT ON journey_workflow_transitions
            FOR EACH ROW EXECUTE FUNCTION m5_reject_search_form()`);
        }
        const form = { destination: 'Ella' } as unknown as ServiceRequestForm;
        const event = createWebsiteConversationEvent({ sourceEventId: `UI-m5-${flow}-${fail}`,
          correlationId: `corr-m5-${flow}-${fail}`, userId: traveller, channel: 'website_form', eventType: 'form_submission',
          workflowId: before.id, expectedStateVersion: before.revision ?? 0, payload: { formType: flow, fields: form } });
        authorizeStructuredEvent(control, event);
        try {
          const operation = new CanonicalMessageProcessor(control).process(event, received =>
            control.commitSearchForm(received, flow, form, { [field]: 'Ella' }, `m5-${flow}-${fail}`));
          if (fail) await expect(operation).rejects.toThrow();
          else await expect(operation).resolves.toMatchObject({ [field]: 'Ella' });
          expect(await profiles.getServiceRequests(traveller, flow)).toHaveLength(fail ? 0 : 1);
          expect((await service.getAuthoritative(traveller))?.criteria[field]).toBe(fail ? 'Galle' : 'Ella');
          expect((await events.findByUserId(traveller))?.eventId).toBe(fail ? prior.eventId : event.eventId);
          expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', [event.sourceEventId])).rows[0]?.processing_status)
            .toBe(fail ? 'retryable' : 'accepted');
        } finally {
          if (fail) {
            await pool.query('DROP TRIGGER IF EXISTS m5_reject_search_form ON journey_workflow_transitions');
            await pool.query('DROP FUNCTION IF EXISTS m5_reject_search_form()');
          }
        }
      });
    }
  }
  it('submits an authenticated hotel form through the HTTP route into the atomic control plane', async () => {
    const prior = inbound('SM-m5-http-form-prior', 'Hotel in Galle');
    await events.saveAccepted(prior, prior.payload, prior.metadata);
    const hotel = new HotelSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Galle' });
    const before = (await hotel.getAuthoritative(traveller))!;
    const profiles = initProfileService(new ProfileService());
    const control = initConversationControlPlane(new ConversationControlPlane());
    vi.spyOn(control, 'interpret').mockImplementation(async input => structuredPlan(input.event!));
    const previousOutbound = getTwilioOutboundService();
    initTwilioOutboundService({ sendWhatsAppText: async () => true, isConfigured: () => true } as unknown as TwilioOutboundService);
    const previousProvider = env.whatsapp.provider;
    env.whatsapp.provider = 'twilio';
    const tokens = initFormTokenService(new FormTokenService());
    const server = createApp().listen(0);
    await new Promise<void>(resolve => server.once('listening', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('HTTP listener unavailable');
      const token = tokens.createToken(traveller, 'hotel');
      const url = `http://127.0.0.1:${address.port}/forms/hotel/${token}`;
      const page = await (await fetch(url)).text();
      const csrf = page.match(/name="_csrf" value="([^"]+)"/)?.[1];
      expect(csrf).toBeTruthy();
      const response = await fetch(url, { method: 'POST', body: new URLSearchParams({ _csrf: csrf!,
        destination: 'Ella', checkIn: '2026-12-01', checkOut: '2026-12-03', adults: '2', children: '0', rooms: '1', budget: 'USD 100' }) });
      expect(response.status).toBe(200);
      expect((await hotel.getAuthoritative(traveller))?.criteria.location).toBe('Ella');
      expect((await hotel.getAuthoritative(traveller))?.id).toBe(before.id);
      expect(await profiles.getServiceRequests(traveller, 'hotel')).toHaveLength(1);
      expect((await events.findByUserId(traveller))?.eventId).not.toBe(prior.eventId);
    } finally {
      env.whatsapp.provider = previousProvider;
      initTwilioOutboundService(previousOutbound);
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
  for (const fail of [false, true]) {
    it(`commits the hotel form request and workflow atomically${fail ? ' and rolls back a workflow failure' : ''}`, async () => {
      const prior = inbound(`SM-m5-form-prior-${fail}`, 'Hotel in Galle');
      await events.saveAccepted(prior, prior.payload, prior.metadata);
      const hotel = new HotelSearchSessionService(cache);
      await hotel.saveAwaitingPreferences(traveller, { location: 'Galle' });
      const before = (await hotel.getAuthoritative(traveller))!;
      const profiles = initProfileService(new ProfileService());
      const control = new ConversationControlPlane();
      if (fail) {
        await pool.query(`CREATE OR REPLACE FUNCTION m5_reject_hotel_form() RETURNS trigger AS $$
          BEGIN RAISE EXCEPTION 'synthetic workflow failure'; END; $$ LANGUAGE plpgsql`);
        await pool.query(`CREATE TRIGGER m5_reject_hotel_form BEFORE INSERT ON journey_workflow_transitions
          FOR EACH ROW EXECUTE FUNCTION m5_reject_hotel_form()`);
      }
      const form = { destination: 'Ella', checkIn: '2026-12-01', checkOut: '2026-12-03', adults: 2, children: 0, rooms: 1, budget: '100' } as unknown as HotelRequestForm;
      const event = createWebsiteConversationEvent({ sourceEventId: `UI-m5-hotel-form-${fail}`,
        correlationId: `corr-m5-hotel-form-${fail}`, userId: traveller, channel: 'website_form', eventType: 'form_submission',
        workflowId: before.id, expectedStateVersion: before.revision ?? 0,
        payload: { formType: 'hotel', fields: form } });
      authorizeStructuredEvent(control, event);
      try {
        const operation = new CanonicalMessageProcessor(control).process(event, received =>
          control.commitHotelForm(received, form, { location: 'Ella' }, `m5-form-${fail}`));
        if (fail) await expect(operation).rejects.toThrow();
        else await expect(operation).resolves.toMatchObject({ location: 'Ella' });
        expect((await profiles.getServiceRequests(traveller, 'hotel')).length).toBe(fail ? 0 : 1);
        expect((await hotel.getAuthoritative(traveller))?.criteria.location).toBe(fail ? 'Galle' : 'Ella');
        expect((await events.findByUserId(traveller))?.eventId).toBe(fail ? prior.eventId : event.eventId);
        const status = await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', [event.sourceEventId]);
        expect(status.rows[0]?.processing_status).toBe(fail ? 'retryable' : 'accepted');
      } finally {
        if (fail) {
          await pool.query('DROP TRIGGER IF EXISTS m5_reject_hotel_form ON journey_workflow_transitions');
          await pool.query('DROP FUNCTION IF EXISTS m5_reject_hotel_form()');
        }
      }
    });
  }
  for (const fail of [false, true]) {
    it(`commits editor acceptance and hotel criteria together${fail ? ' or rolls back a failed workflow write' : ''}`, async () => {
      const prior = inbound(`SM-m5-editor-prior-${fail}`, 'Hotel in Galle');
      await events.saveAccepted(prior, prior.payload, prior.metadata);
      const hotel = new HotelSearchSessionService(cache);
      await hotel.saveAwaitingPreferences(traveller, { location: 'Galle' });
      const before = (await hotel.getAuthoritative(traveller))!;
      const control = new ConversationControlPlane();
      // The CORE decision is controlled here; persistence and the grant are real.
      vi.spyOn(control, 'interpret').mockResolvedValue({ context: { activeSession: { id: before.id, revision: before.revision, flow: 'hotel' } },
        interpretation: { role: 'change_existing_criteria', intent: 'hotel_search', confidence: .99, entities: {}, structuredOperation: {
          action: 'update_draft', workflow: 'hotel', workflowId: before.id, expectedRevision: before.revision ?? 0, fields: { location: 'Ella' } } },
        decision: { action: 'continue_flow', targetFlow: 'hotel' } } as never);
      if (fail) {
        await pool.query(`CREATE OR REPLACE FUNCTION m5_reject_editor_transition() RETURNS trigger AS $$
          BEGIN RAISE EXCEPTION 'synthetic editor write failure'; END; $$ LANGUAGE plpgsql`);
        await pool.query(`CREATE TRIGGER m5_reject_editor_transition BEFORE INSERT ON journey_workflow_transitions
          FOR EACH ROW EXECUTE FUNCTION m5_reject_editor_transition()`);
      }
      const event = createWebsiteConversationEvent({ sourceEventId: `UI-m5-editor-${fail}`,
        correlationId: `corr-m5-editor-${fail}`, userId: traveller, channel: 'website_ui', eventType: 'ui_action',
        workflowId: before.id, expectedStateVersion: before.revision ?? 0,
        payload: { action: 'update_draft', schemaId: 'search_hotels', fields: { location: 'Ella' } } });
      try {
        const operation = new CanonicalMessageProcessor(control).process(event, received =>
          control.applyWebsiteDraftPatch(received, 'hotel'));
        if (fail) await expect(operation).rejects.toThrow();
        else await expect(operation).resolves.toBeUndefined();
        const persisted = await hotel.getAuthoritative(traveller);
        const status = await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', [event.sourceEventId]);
        expect(status.rows[0]?.processing_status).toBe(fail ? 'retryable' : 'accepted');
        expect(persisted?.criteria.location).toBe(fail ? 'Galle' : 'Ella');
        expect((await events.findByUserId(traveller))?.eventId).toBe(fail ? prior.eventId : event.eventId);
      } finally {
        if (fail) {
          await pool.query('DROP TRIGGER IF EXISTS m5_reject_editor_transition ON journey_workflow_transitions');
          await pool.query('DROP FUNCTION IF EXISTS m5_reject_editor_transition()');
        }
      }
    });
  }
  for (const flow of ['hotel', 'restaurant', 'excursion', 'logistics', 'itinerary'] as const) {
    for (const mode of ['create', 'resume'] as const) {
      for (const operation of ['retain', 'set', 'clear'] as const) {
        it(`${operation}s destination while ${mode === 'create' ? 'creating' : 'resuming'} ${flow} through canonical processing`, async () => {
          const id = `SM-m4-${mode}-${operation}-${flow}`;
          const prior = inbound(`${id}-prior`, 'I am considering Galle');
          await events.saveAccepted(prior, prior.payload, prior.metadata);
          const continuation = new PostgresConversationContinuationRepository();
          const checkpoint = await continuation.find(traveller, prior.conversationId);
          await continuation.commitDestination(traveller, prior.conversationId, prior.eventId, checkpoint!.revision,
            { current: 'Galle', comparisons: [], sourceEventId: prior.eventId });
          const beforeContext = await continuation.find(traveller, prior.conversationId);
          const services = { hotel: new HotelSearchSessionService(cache), restaurant: new RestaurantSearchSessionService(cache),
            excursion: new ExcursionSearchSessionService(cache), logistics: new LogisticsSearchSessionService(cache),
            itinerary: new ItinerarySessionService(cache) };
          const savedCriteria = flow === 'hotel' || flow === 'restaurant' ? { location: 'Galle' }
            : flow === 'excursion' || flow === 'logistics' ? { destination: 'Galle' } : { arrivalDate: '2026-12-03' };
          if (mode === 'resume') { await services[flow].saveAwaitingPreferences(traveller, savedCriteria); await setWorkflowLifecycleFixture(services[flow], traveller, 'paused'); }
          const before = await services[flow].getAuthoritative(traveller);
          const intents = { hotel: 'hotel_search', restaurant: 'restaurant_search', excursion: 'excursion_search',
            logistics: 'logistics_request', itinerary: 'itinerary_plan' } as const;
          const base = mode === 'create' ? (flow === 'hotel' || flow === 'restaurant' ? { location: 'Colombo' }
            : flow === 'excursion' ? { destination: 'Colombo' } : flow === 'logistics' ? { pickupLocation: 'Colombo', destination: 'Kandy' }
            : { arrivalDate: '2026-12-03' }) : {};
          const locationField = flow === 'hotel' || flow === 'restaurant' ? 'location'
            : flow === 'excursion' || flow === 'logistics' ? 'destination' : undefined;
          const entities = { ...base, ...(operation === 'set' && locationField ? { [locationField]: 'Ella' } : {}) };
          const place = operation === 'set' ? 'Ella' : 'Colombo';
          const details = flow === 'hotel' || flow === 'restaurant' || flow === 'excursion' ? `in ${place}`
            : flow === 'logistics' ? `from Colombo to ${operation === 'set' ? 'Ella' : 'Kandy'}` : 'on 2026-12-03';
          const service = flow === 'logistics' ? 'transport' : flow;
          const action = mode === 'resume' ? `resume ${service}` : `${flow === 'itinerary' ? 'plan an' : 'find'} ${service} ${details}`;
          const text = operation === 'clear' ? `Clear the destination and ${action}` : operation === 'set' && mode === 'resume' ? `${action} in Ella` : operation === 'set' && flow === 'itinerary' ? `${action} in Ella` : action;
          initConversationControlPlane(new ConversationControlPlane({ interpretingOrchestrator: new Orchestrator({
            llmInterpreter: { interpret: async () => ({ role: 'new_intent', intent: intents[flow], entities, confidence: .99,
              taskTransition: mode === 'resume' ? 'resume' : 'none', suggestedAction: 'none', responseText: 'The request is ready.',
              ...(operation === 'clear' ? { destinationUpdate: { action: 'clear' as const, destinations: [] } }
                : operation === 'set' ? { destinationUpdate: { action: 'set' as const, destinations: ['Ella'] } } : {}) }) },
          }) }));
          const response = await processNormalizedInboundMessage(normalizeInboundMessage({ MessageSid: id, From: traveller,
            To: 'whatsapp:+15550000000', Body: text }), `corr-${id}`, true);
          expect(response.reply).toContain('The request is ready.');
          const after = await services[flow].getAuthoritative(traveller);
          expect(after?.lifecycleStatus).toBe('active');
          expect(after?.id).toBeTruthy();
          if (before) { expect(after?.id).toBe(before.id); expect(after!.revision).toBeGreaterThan(before.revision!); }
          if (locationField && operation === 'clear' && mode === 'resume') expect((after!.criteria as Record<string, unknown>)[locationField]).toBeUndefined();
          if (locationField && operation === 'set') expect((after!.criteria as Record<string, unknown>)[locationField]).toBe('Ella');
          const afterContext = await continuation.find(traveller, response.canonicalEvent!.conversationId);
          expect(afterContext?.destinationContext?.current).toBe(operation === 'clear' ? null : operation === 'set' ? 'Ella' : 'Galle');
          expect(afterContext!.revision).toBeGreaterThan(beforeContext!.revision);
          expect((await events.findByUserId(traveller))?.eventId).toBe(response.canonicalEvent!.eventId);
          expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', [id])).rows[0]?.processing_status).toBe('accepted');
          expect((await pool.query('SELECT count(*)::int AS count FROM journey_workflow_transitions WHERE user_key=$1 AND workflow_id=$2 AND state_version=$3', [traveller, after!.id, after!.revision])).rows[0].count).toBe(1);
        });
      }
    }
  }

  for (const target of ['hotel', 'restaurant', 'excursion', 'logistics', 'itinerary'] as const) {
    for (const operation of ['retain', 'clear'] as const) {
      it(`atomically ${operation}s destination while switching to ${target}`, async () => {
        const prior = inbound(`SM-m4-${operation}-${target}-prior`, 'I am considering Galle');
        await events.saveAccepted(prior, prior.payload, prior.metadata);
        const continuation = new PostgresConversationContinuationRepository();
        const initial = await continuation.find(traveller, prior.conversationId);
        await continuation.commitDestination(traveller, prior.conversationId, prior.eventId, initial!.revision,
          { current: 'Galle', comparisons: [], sourceEventId: prior.eventId });
        const beforeContext = await continuation.find(traveller, prior.conversationId);
        const services = { hotel: new HotelSearchSessionService(cache), restaurant: new RestaurantSearchSessionService(cache),
          excursion: new ExcursionSearchSessionService(cache), logistics: new LogisticsSearchSessionService(cache),
          itinerary: new ItinerarySessionService(cache) };
        const source = target === 'hotel' ? 'restaurant' : 'hotel';
        await services[source].saveAwaitingPreferences(traveller, { location: 'Colombo' });
        const sourceBefore = await services[source].getAuthoritative(traveller);
        const intents = { hotel: 'hotel_search', restaurant: 'restaurant_search', excursion: 'excursion_search',
          logistics: 'logistics_request', itinerary: 'itinerary_plan' } as const;
        initConversationControlPlane(new ConversationControlPlane({ interpretingOrchestrator: new Orchestrator({
          llmInterpreter: { interpret: async () => ({ role: 'new_intent', intent: intents[target], entities: {}, confidence: .99,
            taskTransition: 'switch', suggestedAction: 'none', responseText: 'Let us continue.',
            ...(operation === 'clear' ? { destinationUpdate: { action: 'clear' as const, destinations: [] } } : {}) }) },
        }) }));
        const id = `SM-m4-${operation}-${target}`;
        const service = target === 'logistics' ? 'transport' : target;
        const response = await processNormalizedInboundMessage(normalizeInboundMessage({ MessageSid: id, From: traveller,
          To: 'whatsapp:+15550000000', Body: `${operation === 'clear' ? 'Clear the destination and switch' : 'Switch'} to ${service}` }), `corr-${id}`, true);
        const sourceAfter = await services[source].getAuthoritative(traveller);
        const targetAfter = await services[target].getAuthoritative(traveller);
        expect(sourceAfter?.id).toBe(sourceBefore?.id);
        expect(sourceAfter?.lifecycleStatus).toBe('paused');
        expect(sourceAfter!.revision).toBeGreaterThan(sourceBefore!.revision!);
        expect(targetAfter?.lifecycleStatus).toBe('active');
        expect(targetAfter?.id).toBeTruthy();
        expect(targetAfter!.revision).toBeGreaterThan(0);
        const afterContext = await continuation.find(traveller, response.canonicalEvent!.conversationId);
        expect(afterContext?.destinationContext?.current).toBe(operation === 'clear' ? null : 'Galle');
        expect(afterContext!.revision).toBeGreaterThan(beforeContext!.revision);
        expect((await events.findByUserId(traveller))?.eventId).toBe(response.canonicalEvent!.eventId);
        expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', [id])).rows[0]?.processing_status).toBe('accepted');
        const audit = await pool.query('SELECT flow,lifecycle_status,workflow_id,state_version FROM journey_workflow_transitions WHERE user_key=$1', [traveller]);
        expect(audit.rows).toEqual(expect.arrayContaining([
          expect.objectContaining({ flow: source, lifecycle_status: 'paused', workflow_id: sourceAfter!.id, state_version: sourceAfter!.revision }),
          expect.objectContaining({ flow: target, lifecycle_status: 'active', workflow_id: targetAfter!.id, state_version: targetAfter!.revision }),
        ]));
      });
    }
  }

  for (const target of ['hotel', 'restaurant', 'excursion', 'logistics', 'itinerary'] as const) {
    it(`atomically sets an explicit destination while switching to ${target}`, async () => {
      const prior = inbound(`SM-m4-set-${target}-prior`, 'I am considering Galle');
      await events.saveAccepted(prior, prior.payload, prior.metadata);
      const continuation = new PostgresConversationContinuationRepository();
      const initial = await continuation.find(traveller, prior.conversationId);
      await continuation.commitDestination(traveller, prior.conversationId, prior.eventId, initial!.revision,
        { current: 'Galle', comparisons: [], sourceEventId: prior.eventId });
      const beforeContext = await continuation.find(traveller, prior.conversationId);
      const services = { hotel: new HotelSearchSessionService(cache), restaurant: new RestaurantSearchSessionService(cache),
        excursion: new ExcursionSearchSessionService(cache), logistics: new LogisticsSearchSessionService(cache),
        itinerary: new ItinerarySessionService(cache) };
      const source = target === 'hotel' ? 'restaurant' : 'hotel';
      await services[source].saveAwaitingPreferences(traveller, { location: 'Colombo' });
      const sourceBefore = await services[source].getAuthoritative(traveller);
      const intents = { hotel: 'hotel_search', restaurant: 'restaurant_search', excursion: 'excursion_search',
        logistics: 'logistics_request', itinerary: 'itinerary_plan' } as const;
      const entities = target === 'hotel' || target === 'restaurant' ? { location: 'Ella' }
        : target === 'excursion' || target === 'logistics' ? { destination: 'Ella' } : {};
      initConversationControlPlane(new ConversationControlPlane({ interpretingOrchestrator: new Orchestrator({
        llmInterpreter: { interpret: async () => ({ role: 'new_intent', intent: intents[target], entities, confidence: .99,
          taskTransition: 'switch', suggestedAction: 'none', responseText: 'Let us continue in Ella.',
          destinationUpdate: { action: 'set', destinations: ['Ella'] } }) },
      }) }));
      const id = `SM-m4-set-${target}`;
      const response = await processNormalizedInboundMessage(normalizeInboundMessage({ MessageSid: id, From: traveller,
        To: 'whatsapp:+15550000000', Body: `Switch to ${target === 'logistics' ? 'transport' : target} in Ella` }), `corr-${id}`, true);
      const sourceAfter = await services[source].getAuthoritative(traveller);
      const targetAfter = await services[target].getAuthoritative(traveller);
      expect(sourceAfter?.id).toBe(sourceBefore?.id);
      expect(sourceAfter?.lifecycleStatus).toBe('paused');
      expect(sourceAfter!.revision).toBeGreaterThan(sourceBefore!.revision!);
      expect(targetAfter?.lifecycleStatus).toBe('active');
      expect(targetAfter?.id).toBeTruthy();
      expect(targetAfter!.revision).toBeGreaterThan(0);
      if (Object.keys(entities).length) expect(targetAfter?.criteria).toMatchObject(entities);
      const afterContext = await continuation.find(traveller, response.canonicalEvent!.conversationId);
      expect(afterContext?.destinationContext?.current).toBe('Ella');
      expect(afterContext!.revision).toBeGreaterThan(beforeContext!.revision);
      expect((await events.findByUserId(traveller))?.eventId).toBe(response.canonicalEvent!.eventId);
      expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', [id])).rows[0]?.processing_status).toBe('accepted');
      const audit = await pool.query('SELECT flow,lifecycle_status,workflow_id,state_version FROM journey_workflow_transitions WHERE user_key=$1', [traveller]);
      expect(audit.rows).toEqual(expect.arrayContaining([
        expect.objectContaining({ flow: source, lifecycle_status: 'paused', workflow_id: sourceAfter!.id, state_version: sourceAfter!.revision }),
        expect.objectContaining({ flow: target, lifecycle_status: 'active', workflow_id: targetAfter!.id, state_version: targetAfter!.revision }),
      ]));
    });
  }

  for (const mode of ['missing', 'uncommitted', 'no_semantic'] as const) {
    it(`rejects a ${mode} canonical switch plan without calling event-less compatibility`, async () => {
      const prior = inbound(`SM-m3-${mode}-prior`, 'I am considering a hotel');
      await events.saveAccepted(prior, prior.payload, prior.metadata);
      const hotel = new HotelSearchSessionService(cache);
      const restaurant = new RestaurantSearchSessionService(cache);
      await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
      const before = await hotel.getAuthoritative(traveller);
      const continuation = new PostgresConversationContinuationRepository();
      const checkpointBefore = await continuation.find(traveller, prior.conversationId);
      const control = new ConversationControlPlane();
      const compatibility = vi.spyOn(control, 'transitionToDraftForEventlessCompatibility');
      const snapshot = (await new ActiveConversationStateLoader().load(traveller))!;
      const proposed = {
        analysis: { role: 'new_intent' },
        interpretation: { role: 'new_intent', intent: 'restaurant_search', entities: {}, confidence: .99,
          responseText: 'Switch completed.' },
        decision: { action: 'switch_flow', intent: 'restaurant_search', targetFlow: 'restaurant',
          entities: {}, confidence: .99, missingFields: [], reason: 'uncommitted test plan' },
        context: { activeSession: snapshot },
      } as OrchestrationResult;
      if (mode === 'no_semantic') {
        vi.spyOn(control, 'interpret').mockResolvedValue({ ...proposed, interpretation: undefined });
      } else {
        vi.spyOn(control, 'interpretCanonicalEvent').mockResolvedValue(mode === 'missing' ? undefined : proposed);
      }
      initConversationControlPlane(control);
      const id = `SM-m3-${mode}`;
      const response = await processNormalizedInboundMessage(normalizeInboundMessage({
        MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: 'Switch to restaurants',
      }), `corr-${id}`, true);
      expect(response.reply).not.toContain('Switch completed.');
      expect(compatibility).not.toHaveBeenCalled();
      expect((await hotel.getAuthoritative(traveller))?.revision).toBe(before?.revision);
      expect((await hotel.getAuthoritative(traveller))?.lifecycleStatus).toBe('active');
      expect(await restaurant.getAuthoritative(traveller)).toBeNull();
      expect((await events.findByUserId(traveller))?.eventId).toBe(prior.eventId);
      // Failure continuation may record this receipt as its state event while
      // the accepted checkpoint remains the prior event (asserted above).
      const failureContinuation = await continuation.find(traveller, prior.conversationId);
      expect(failureContinuation?.eventId).toBe(response.canonicalEvent?.eventId);
      expect(failureContinuation!.revision).toBeGreaterThanOrEqual(checkpointBefore!.revision);
      expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', [id])).rows[0]?.processing_status)
        .toBe(mode === 'no_semantic' ? 'rejected' : 'retryable');
    });
  }

  for (const mode of ['create', 'resume'] as const) {
    it(`commits an explicit destination change when ${mode === 'create' ? 'creating a hotel draft' : 'resuming a paused excursion'}`, async () => {
      const prior = inbound(`SM-destination-${mode}-prior`, 'I am considering Galle');
      await events.saveAccepted(prior, prior.payload, prior.metadata);
      const continuation = new PostgresConversationContinuationRepository();
      const checkpoint = await continuation.find(traveller, prior.conversationId);
      await continuation.commitDestination(traveller, prior.conversationId, prior.eventId, checkpoint!.revision,
        { current: 'Galle', comparisons: [], sourceEventId: prior.eventId });
      const hotel = new HotelSearchSessionService(cache);
      const excursion = new ExcursionSearchSessionService(cache);
      if (mode === 'resume') {
        await excursion.saveAwaitingPreferences(traveller, { destination: 'Galle' });
        await setWorkflowLifecycleFixture(excursion, traveller, 'paused');
      }
      const before = mode === 'resume' ? await excursion.getAuthoritative(traveller) : null;
      initConversationControlPlane(new ConversationControlPlane({
        interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
          role: 'new_intent', intent: mode === 'create' ? 'hotel_search' : 'excursion_search',
          entities: mode === 'create' ? { location: 'Ella' } : { destination: 'Ella' }, confidence: .99,
          taskTransition: mode === 'create' ? 'none' : 'resume', suggestedAction: 'none',
          responseText: 'Let us continue in Ella.', destinationUpdate: { action: 'set', destinations: ['Ella'] },
        }) } }),
      }));
      const id = `SM-destination-${mode}`;
      const response = await processNormalizedInboundMessage(normalizeInboundMessage({
        MessageSid: id, From: traveller, To: 'whatsapp:+15550000000',
        Body: mode === 'create' ? 'Find a hotel in Ella' : 'Resume excursions and change the destination to Ella',
      }), `corr-${id}`, true);
      const workflow = mode === 'create' ? await hotel.getAuthoritative(traveller) : await excursion.getAuthoritative(traveller);
      expect(workflow?.lifecycleStatus).toBe('active');
      expect(workflow?.criteria).toMatchObject(mode === 'create' ? { location: 'Ella' } : { destination: 'Ella' });
      if (before) expect(workflow?.id).toBe(before.id);
      expect((await continuation.find(traveller, response.canonicalEvent!.conversationId))?.destinationContext?.current).toBe('Ella');
      expect((await events.findByUserId(traveller))?.eventId).toBe(response.canonicalEvent!.eventId);
    });
  }

  for (const intent of ['general_inquiry', 'profile_update'] as const) {
    it(`handles ${intent} without creating a service workflow`, async () => {
      initConversationControlPlane(new ConversationControlPlane({
        interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
          role: intent === 'general_inquiry' ? 'question_or_faq' : 'new_intent', intent,
          entities: {}, confidence: .99, taskTransition: 'none', suggestedAction: 'none',
          responseText: intent === 'general_inquiry' ? 'Sri Lanka has varied landscapes.' : 'You can update your profile.',
        }) } }),
      }));
      const id = `SM-non-service-${intent}`;
      const response = await processNormalizedInboundMessage(normalizeInboundMessage({
        MessageSid: id, From: traveller, To: 'whatsapp:+15550000000',
        Body: intent === 'general_inquiry' ? 'Tell me about Sri Lanka.' : 'I want to update my profile.',
      }), `corr-${id}`, true);
      expect(response.reply).toBeTruthy();
      for (const service of [new HotelSearchSessionService(cache), new RestaurantSearchSessionService(cache),
        new ExcursionSearchSessionService(cache), new LogisticsSearchSessionService(cache), new ItinerarySessionService(cache)]) {
        expect(await service.getAuthoritative(traveller)).toBeNull();
      }
      expect((await pool.query('SELECT count(*)::int AS count FROM journey_workflow_transitions WHERE user_key=$1', [traveller])).rows[0].count).toBe(0);
      expect((await events.findByUserId(traveller))?.eventId).toBe(response.canonicalEvent!.eventId);
    });
  }

  it('retains the committed destination context when a switch proposes no destination change', async () => {
    const prior = inbound('SM-retain-destination-prior', 'I am considering Galle');
    await events.saveAccepted(prior, prior.payload, prior.metadata);
    const continuation = new PostgresConversationContinuationRepository();
    const checkpoint = await continuation.find(traveller, prior.conversationId);
    await continuation.commitDestination(traveller, prior.conversationId, prior.eventId, checkpoint!.revision,
      { current: 'Galle', comparisons: [], sourceEventId: prior.eventId });
    const hotel = new HotelSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    initConversationControlPlane(new ConversationControlPlane({
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
        role: 'new_intent', intent: 'restaurant_search', entities: {}, confidence: .99,
        taskTransition: 'switch', suggestedAction: 'none', responseText: 'Let us discuss restaurants.',
      }) } }),
    }));
    const response = await processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: 'SM-retain-destination-switch', From: traveller, To: 'whatsapp:+15550000000',
      Body: 'Switch to restaurants',
    }), 'corr-retain-destination-switch', true);
    expect((await continuation.find(traveller, response.canonicalEvent!.conversationId))?.destinationContext?.current).toBe('Galle');
    expect((await events.findByUserId(traveller))?.eventId).toBe(response.canonicalEvent!.eventId);
  });

  it('rejects a canonical switch when destination context changes after interpretation began', async () => {
    const prior = inbound('SM-m4-destination-conflict-prior', 'I am considering Galle');
    await events.saveAccepted(prior, prior.payload, prior.metadata);
    const continuation = new PostgresConversationContinuationRepository();
    const initial = await continuation.find(traveller, prior.conversationId);
    await continuation.commitDestination(traveller, prior.conversationId, prior.eventId, initial!.revision,
      { current: 'Galle', comparisons: [], sourceEventId: prior.eventId });
    const hotel = new HotelSearchSessionService(cache);
    const excursion = new ExcursionSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    const before = await hotel.getAuthoritative(traveller);
    const audit = await pool.query('SELECT workflow_id,state_version FROM journey_workflow_transitions WHERE user_key=$1 ORDER BY workflow_id,state_version', [traveller]);
    let newerRevision = -1;
    initConversationControlPlane(new ConversationControlPlane({ interpretingOrchestrator: new Orchestrator({
      llmInterpreter: { interpret: async () => {
        const checkpoint = await continuation.find(traveller, prior.conversationId);
        await continuation.commitDestination(traveller, prior.conversationId, prior.eventId, checkpoint!.revision,
          { current: 'Kandy', comparisons: [], sourceEventId: prior.eventId });
        newerRevision = (await continuation.find(traveller, prior.conversationId))!.revision;
        return { role: 'new_intent', intent: 'excursion_search', entities: { destination: 'Ella' }, confidence: .99,
          taskTransition: 'switch', suggestedAction: 'none', responseText: 'Let us explore Ella.',
          destinationUpdate: { action: 'set', destinations: ['Ella'] } };
      } },
    }) }));
    const id = 'SM-m4-destination-conflict';
    const response = await processNormalizedInboundMessage(normalizeInboundMessage({ MessageSid: id, From: traveller,
      To: 'whatsapp:+15550000000', Body: 'Switch to excursions in Ella' }), `corr-${id}`, true);
    expect(response.reply).not.toContain('Let us explore Ella.');
    expect((await hotel.getAuthoritative(traveller))?.revision).toBe(before?.revision);
    expect((await hotel.getAuthoritative(traveller))?.lifecycleStatus).toBe('active');
    expect(await excursion.getAuthoritative(traveller)).toBeNull();
    expect((await events.findByUserId(traveller))?.eventId).toBe(prior.eventId);
    const after = await continuation.find(traveller, prior.conversationId);
    expect(after?.destinationContext?.current).toBe('Kandy');
    expect(after!.revision).toBeGreaterThanOrEqual(newerRevision);
    expect((await pool.query('SELECT workflow_id,state_version FROM journey_workflow_transitions WHERE user_key=$1 ORDER BY workflow_id,state_version', [traveller])).rows).toEqual(audit.rows);
    expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', [id])).rows[0]?.processing_status).toBe('rejected');
    initConversationControlPlane(new ConversationControlPlane({ interpretingOrchestrator: new Orchestrator({
      llmInterpreter: { interpret: async () => ({ role: 'new_intent', intent: 'excursion_search',
        entities: { destination: 'Ella' }, confidence: .99, taskTransition: 'switch', suggestedAction: 'none',
        responseText: 'Let us explore Ella.', destinationUpdate: { action: 'set', destinations: ['Ella'] } }) },
    }) }));
    const retryId = 'SM-m4-destination-conflict-new-event';
    const retry = await processNormalizedInboundMessage(normalizeInboundMessage({ MessageSid: retryId, From: traveller,
      To: 'whatsapp:+15550000000', Body: 'Switch to excursions in Ella' }), `corr-${retryId}`, true);
    expect(retry.reply).toContain('Let us explore Ella.');
    expect((await excursion.getAuthoritative(traveller))?.criteria.destination).toBe('Ella');
    expect((await continuation.find(traveller, prior.conversationId))?.destinationContext?.current).toBe('Ella');
    expect((await events.findByUserId(traveller))?.eventId).toBe(retry.canonicalEvent!.eventId);
  });

  it('rejects a competing canonical UI event bound to the pre-switch workflow revision', async () => {
    const prior = inbound('SM-ui-competition-prior', 'I am considering a hotel');
    await events.saveAccepted(prior, prior.payload, prior.metadata);
    const hotel = new HotelSearchSessionService(cache);
    const restaurant = new RestaurantSearchSessionService(cache);
    const excursion = new ExcursionSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    const original = await hotel.getAuthoritative(traveller);
    const checkpoint = await new PostgresConversationContinuationRepository().find(traveller, prior.conversationId);
    const makeEvent = (id: string, target: string) => createWebsiteConversationEvent({
      sourceEventId: id, correlationId: `corr-${id}`, userId: traveller, channel: 'website_ui', eventType: 'ui_action',
      workflowId: original!.id, expectedStateVersion: original!.revision, payload: { action: `switch to ${target}` },
    });
    const winner = makeEvent('UI-competing-winner', 'restaurant');
    const stale = makeEvent('UI-competing-stale', 'excursion');
    expect(winner.workflowId).toBe(stale.workflowId);
    expect(winner.expectedStateVersion).toBe(stale.expectedStateVersion);
    expect(checkpoint?.revision).toBeDefined();
    initConversationControlPlane(new ConversationControlPlane({
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
        role: 'new_intent', intent: 'restaurant_search', entities: {}, confidence: .99,
        taskTransition: 'switch', suggestedAction: 'none', responseText: 'Let us discuss restaurants.',
      }) } }),
    }));
    const message = (id: string, body: string) => normalizeInboundMessage({
      MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: body,
    });
    await processCanonicalInboundMessage(message(winner.sourceEventId, 'Switch to restaurants'), winner);
    const committed = await new PostgresConversationContinuationRepository().find(traveller, prior.conversationId);
    const audit = await pool.query('SELECT workflow_id,state_version FROM journey_workflow_transitions WHERE user_key=$1', [traveller]);
    await expect(processCanonicalInboundMessage(message(stale.sourceEventId, 'Switch to excursions'), stale))
      .rejects.toMatchObject({ code: 'STALE_WORKFLOW' });
    expect((await hotel.getAuthoritative(traveller))?.lifecycleStatus).toBe('paused');
    expect((await restaurant.getAuthoritative(traveller))?.lifecycleStatus).toBe('active');
    expect(await excursion.getAuthoritative(traveller)).toBeNull();
    expect((await events.findByUserId(traveller))?.eventId).toBe(winner.eventId);
    expect((await new PostgresConversationContinuationRepository().find(traveller, prior.conversationId))?.revision).toBe(committed?.revision);
    expect((await pool.query('SELECT workflow_id,state_version FROM journey_workflow_transitions WHERE user_key=$1', [traveller])).rowCount).toBe(audit.rowCount);
    expect((await pool.query('SELECT 1 FROM journey_inbound_events WHERE source_event_id=$1', [stale.sourceEventId])).rowCount).toBe(0);
  });

  it('does not resume a target replaced after the canonical interpretation snapshot', async () => {
    const prior = inbound('SM-m4-target-identity-prior', 'I am considering a hotel');
    await events.saveAccepted(prior, prior.payload, prior.metadata);
    const hotel = new HotelSearchSessionService(cache);
    const excursion = new ExcursionSearchSessionService(cache);
    await excursion.saveAwaitingPreferences(traveller, { destination: 'Galle' });
    await setWorkflowLifecycleFixture(excursion, traveller, 'paused');
    const oldTarget = await excursion.getAuthoritative(traveller);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    const source = await hotel.getAuthoritative(traveller);
    let replacementId: string | undefined;
    let auditAfterReplacement: unknown[] = [];
    initConversationControlPlane(new ConversationControlPlane({ interpretingOrchestrator: new Orchestrator({
      llmInterpreter: { interpret: async () => {
        await excursion.clear(traveller);
        await excursion.saveAwaitingPreferences(traveller, { destination: 'Kandy' });
        await setWorkflowLifecycleFixture(excursion, traveller, 'paused');
        replacementId = (await excursion.getAuthoritative(traveller))?.id;
        auditAfterReplacement = (await pool.query('SELECT workflow_id,state_version FROM journey_workflow_transitions WHERE user_key=$1 ORDER BY workflow_id,state_version', [traveller])).rows;
        return { role: 'new_intent', intent: 'excursion_search', entities: {}, confidence: .99,
          taskTransition: 'resume', suggestedAction: 'none', responseText: 'Let us resume excursions.' };
      } },
    }) }));
    const id = 'SM-m4-target-identity';
    const response = await processNormalizedInboundMessage(normalizeInboundMessage({ MessageSid: id, From: traveller,
      To: 'whatsapp:+15550000000', Body: 'Resume excursions' }), `corr-${id}`, true);
    expect(replacementId).toBeTruthy();
    expect(replacementId).not.toBe(oldTarget?.id);
    expect(response.reply).not.toContain('Let us resume excursions.');
    expect((await hotel.getAuthoritative(traveller))?.revision).toBe(source?.revision);
    expect((await hotel.getAuthoritative(traveller))?.lifecycleStatus).toBe('active');
    const after = await excursion.getAuthoritative(traveller);
    expect(after?.id).toBe(replacementId);
    expect(after?.lifecycleStatus).toBe('paused');
    expect(after?.criteria.destination).toBe('Kandy');
    expect((await events.findByUserId(traveller))?.eventId).toBe(prior.eventId);
    expect((await pool.query('SELECT workflow_id,state_version FROM journey_workflow_transitions WHERE user_key=$1 ORDER BY workflow_id,state_version', [traveller])).rows).toEqual(auditAfterReplacement);
    expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', [id])).rows[0]?.processing_status).not.toBe('accepted');
  });

  for (const source of ['hotel', 'restaurant', 'excursion', 'logistics', 'itinerary'] as const) {
    for (const target of ['hotel', 'restaurant', 'excursion', 'logistics', 'itinerary'] as const) {
      if (source === target) continue;
    it(`rejects a replaced ${target} identity while resuming from ${source}`, async () => {
      const prior = inbound(`SM-m4-target-replacement-${source}-${target}-prior`, 'I am planning a trip');
      await events.saveAccepted(prior, prior.payload, prior.metadata);
      const services = { hotel: new HotelSearchSessionService(cache), restaurant: new RestaurantSearchSessionService(cache),
        excursion: new ExcursionSearchSessionService(cache), logistics: new LogisticsSearchSessionService(cache), itinerary: new ItinerarySessionService(cache) };
      const oldCriteria = target === 'hotel' || target === 'restaurant' ? { location: 'Galle' }
        : target === 'logistics' || target === 'excursion' ? { destination: 'Galle' } : { arrivalDate: '2026-12-03' };
      const newCriteria = target === 'hotel' || target === 'restaurant' ? { location: 'Kandy' }
        : target === 'logistics' || target === 'excursion' ? { destination: 'Kandy' } : { arrivalDate: '2026-12-05' };
      await services[target].saveAwaitingPreferences(traveller, oldCriteria);
      await setWorkflowLifecycleFixture(services[target], traveller, 'paused');
      const oldTarget = await services[target].getAuthoritative(traveller);
      await services[source].saveAwaitingPreferences(traveller, {});
      const sourceBefore = await services[source].getAuthoritative(traveller);
      const intents = { hotel: 'hotel_search', restaurant: 'restaurant_search', excursion: 'excursion_search', logistics: 'logistics_request', itinerary: 'itinerary_plan' } as const;
      let replacementId: string | undefined;
      let auditAfterReplacement: unknown[] = [];
      initConversationControlPlane(new ConversationControlPlane({ interpretingOrchestrator: new Orchestrator({
        llmInterpreter: { interpret: async () => {
          await services[target].clear(traveller);
          await services[target].saveAwaitingPreferences(traveller, newCriteria);
          await setWorkflowLifecycleFixture(services[target], traveller, 'paused');
          replacementId = (await services[target].getAuthoritative(traveller))?.id;
          auditAfterReplacement = (await pool.query('SELECT workflow_id,state_version FROM journey_workflow_transitions WHERE user_key=$1 ORDER BY workflow_id,state_version', [traveller])).rows;
          return { role: 'new_intent', intent: intents[target], entities: {}, confidence: .99,
            taskTransition: 'resume', suggestedAction: 'none', responseText: 'Resuming the saved request.' };
        } },
      }) }));
      const id = `SM-m4-target-replacement-${source}-${target}`;
      const response = await processNormalizedInboundMessage(normalizeInboundMessage({ MessageSid: id, From: traveller,
        To: 'whatsapp:+15550000000', Body: `Resume ${target === 'logistics' ? 'transport' : target}` }), `corr-${id}`, true);
      expect(replacementId).toBeTruthy();
      expect(replacementId).not.toBe(oldTarget?.id);
      expect(response.reply).not.toContain('Resuming the saved request.');
      expect((await services[source].getAuthoritative(traveller))?.revision).toBe(sourceBefore?.revision);
      expect((await services[source].getAuthoritative(traveller))?.lifecycleStatus).toBe('active');
      const after = await services[target].getAuthoritative(traveller);
      expect(after?.id).toBe(replacementId);
      expect(after?.lifecycleStatus).toBe('paused');
      expect(after?.criteria).toMatchObject(newCriteria);
      expect((await events.findByUserId(traveller))?.eventId).toBe(prior.eventId);
      expect((await pool.query('SELECT workflow_id,state_version FROM journey_workflow_transitions WHERE user_key=$1 ORDER BY workflow_id,state_version', [traveller])).rows).toEqual(auditAfterReplacement);
      expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', [id])).rows[0]?.processing_status).not.toBe('accepted');
    });
    }
  }

  it('keeps one same-type candidate after repeated canonical draft creation', async () => {
    const hotel = new HotelSearchSessionService(cache);
    const restaurant = new RestaurantSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    initConversationControlPlane(new ConversationControlPlane({ interpretingOrchestrator: new Orchestrator({
      llmInterpreter: { interpret: async (_prompt, context) => ({ role: 'new_intent',
        intent: context.message.text.includes('restaurants') ? 'restaurant_search' : 'hotel_search',
        entities: {}, confidence: .99, taskTransition: 'switch', suggestedAction: 'none', responseText: 'Switch complete.' }) },
    }) }));
    const send = (id: string, body: string) => processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: body,
    }), `corr-${id}`, true);
    await send('SM-m4-same-type-1', 'Switch to restaurants');
    const first = await restaurant.getAuthoritative(traveller);
    await send('SM-m4-same-type-2', 'Switch to hotels');
    const final = await send('SM-m4-same-type-3', 'Switch to restaurants');
    const second = await restaurant.getAuthoritative(traveller);
    expect(second?.id).toBe(first?.id);
    expect(second!.revision).toBeGreaterThan(first!.revision!);
    expect(second?.lifecycleStatus).toBe('active');
    expect((await hotel.getAuthoritative(traveller))?.lifecycleStatus).toBe('paused');
    const preferences = await pool.query(`SELECT notification_preferences->'yanaRestaurantSearchSessions' AS sessions
      FROM user_preferences WHERE user_id=(SELECT user_id FROM users WHERE phone_number=$1)`, [phone]);
    const records = preferences.rows[0].sessions.filter((item: { whatsappUserId: string }) => item.whatsappUserId === traveller);
    expect(records).toHaveLength(1);
    expect(records[0].id).toBe(second?.id);
    expect((await events.findByUserId(traveller))?.eventId).toBe(final.canonicalEvent!.eventId);
  });

  it('clears destination context only on an explicit switch request', async () => {
    const prior = inbound('SM-clear-destination-prior', 'I am considering Galle');
    await events.saveAccepted(prior, prior.payload, prior.metadata);
    const continuation = new PostgresConversationContinuationRepository();
    const checkpoint = await continuation.find(traveller, prior.conversationId);
    await continuation.commitDestination(traveller, prior.conversationId, prior.eventId, checkpoint!.revision,
      { current: 'Galle', comparisons: [], sourceEventId: prior.eventId });
    const hotel = new HotelSearchSessionService(cache);
    const excursion = new ExcursionSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    initConversationControlPlane(new ConversationControlPlane({
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
        role: 'new_intent', intent: 'excursion_search', entities: {}, confidence: .99,
        taskTransition: 'switch', suggestedAction: 'none', responseText: 'Let us switch to excursions.',
        destinationUpdate: { action: 'clear', destinations: [] },
      }) } }),
    }));
    const response = await processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: 'SM-switch-clear-destination', From: traveller, To: 'whatsapp:+15550000000',
      Body: 'Clear the destination and switch to excursions',
    }), 'corr-switch-clear-destination', true);
    expect((await hotel.getAuthoritative(traveller))?.lifecycleStatus).toBe('paused');
    expect((await excursion.getAuthoritative(traveller))?.lifecycleStatus).toBe('active');
    expect((await excursion.getAuthoritative(traveller))?.criteria.destination).toBeUndefined();
    expect((await continuation.find(traveller, response.canonicalEvent!.conversationId))?.destinationContext?.current).toBeNull();
    expect((await events.findByUserId(traveller))?.eventId).toBe(response.canonicalEvent!.eventId);
  });

  for (const action of ['set', 'clear'] as const) {
    it(`does not apply an unstated destination ${action} during a switch`, async () => {
      const prior = inbound(`SM-unstated-${action}-prior`, 'I am considering a hotel');
      await events.saveAccepted(prior, prior.payload, prior.metadata);
      const hotel = new HotelSearchSessionService(cache);
      const excursion = new ExcursionSearchSessionService(cache);
      await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
      const before = await hotel.getAuthoritative(traveller);
      initConversationControlPlane(new ConversationControlPlane({
        interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
          role: 'new_intent', intent: 'excursion_search', entities: action === 'set' ? { destination: 'Galle' } : {},
          confidence: .99, taskTransition: 'switch', suggestedAction: 'none', responseText: 'Let us discuss excursions.',
          destinationUpdate: action === 'set' ? { action: 'set', destinations: ['Galle'] } : { action: 'clear', destinations: [] },
        }) } }),
      }));
      const id = `SM-unstated-${action}`;
      let response: Awaited<ReturnType<typeof processNormalizedInboundMessage>> | undefined;
      try { response = await processNormalizedInboundMessage(normalizeInboundMessage({
        MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: 'Switch to excursions',
      }), `corr-${id}`, true); } catch { /* Rejection may propagate safely. */ }
      if (response) expect(response.reply).not.toContain('Let us discuss excursions.');
      expect((await hotel.getAuthoritative(traveller))?.revision).toBe(before?.revision);
      expect((await hotel.getAuthoritative(traveller))?.lifecycleStatus).toBe('active');
      expect(await excursion.getAuthoritative(traveller)).toBeNull();
      expect((await events.findByUserId(traveller))?.eventId).toBe(prior.eventId);
      expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', [id])).rows[0]?.processing_status).not.toBe('accepted');
    });
  }

  it('uses the most recently updated active workflow and pauses all competing active workflows', async () => {
    const hotel = new HotelSearchSessionService(cache);
    const restaurant = new RestaurantSearchSessionService(cache);
    const excursion = new ExcursionSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    await pool.query('SELECT pg_sleep(0.02)');
    await restaurant.saveAwaitingPreferences(traveller, { location: 'Galle' });
    const source = await restaurant.getAuthoritative(traveller);
    initConversationControlPlane(new ConversationControlPlane({
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
        role: 'new_intent', intent: 'excursion_search', entities: {}, confidence: .99,
        taskTransition: 'switch', suggestedAction: 'none', responseText: 'Let us discuss excursions.',
      }) } }),
    }));
    const response = await processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: 'SM-multiple-active-switch', From: traveller, To: 'whatsapp:+15550000000', Body: 'Switch to excursions',
    }), 'corr-multiple-active-switch', true);
    expect(response.canonicalEvent?.workflowId).toBe(source?.id);
    expect((await hotel.getAuthoritative(traveller))?.lifecycleStatus).toBe('paused');
    expect((await restaurant.getAuthoritative(traveller))?.lifecycleStatus).toBe('paused');
    expect((await excursion.getAuthoritative(traveller))?.lifecycleStatus).toBe('active');
    expect((await events.findByUserId(traveller))?.eventId).toBe(response.canonicalEvent!.eventId);
  });

  it('rejects an ambiguous equal-time active source before any canonical switch mutation', async () => {
    const prior = inbound('SM-m4-ambiguous-prior', 'I am planning a trip');
    await events.saveAccepted(prior, prior.payload, prior.metadata);
    const hotel = new HotelSearchSessionService(cache);
    const restaurant = new RestaurantSearchSessionService(cache);
    const excursion = new ExcursionSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    await restaurant.saveAwaitingPreferences(traveller, { location: 'Galle' });
    await pool.query(`UPDATE user_preferences SET notification_preferences =
      jsonb_set(jsonb_set(notification_preferences, '{yanaHotelSearchSessions,0,updatedAt}', to_jsonb($2::text)),
        '{yanaRestaurantSearchSessions,0,updatedAt}', to_jsonb($2::text))
      WHERE user_id=(SELECT user_id FROM users WHERE phone_number=$1)`, [phone, '2026-11-20T12:00:00.000Z']);
    await cache.deleteKey(`hotel-search:${traveller}`);
    await cache.deleteKey(`restaurant-search:${traveller}`);
    const hotelBefore = await hotel.getAuthoritative(traveller);
    const restaurantBefore = await restaurant.getAuthoritative(traveller);
    const audit = await pool.query('SELECT workflow_id,state_version FROM journey_workflow_transitions WHERE user_key=$1 ORDER BY workflow_id,state_version', [traveller]);
    initConversationControlPlane(new ConversationControlPlane({ interpretingOrchestrator: new Orchestrator({
      llmInterpreter: { interpret: async () => ({ role: 'new_intent', intent: 'excursion_search', entities: {}, confidence: .99,
        taskTransition: 'switch', suggestedAction: 'none', responseText: 'Let us discuss excursions.' }) },
    }) }));
    const response = await processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: 'SM-m4-ambiguous', From: traveller, To: 'whatsapp:+15550000000', Body: 'Switch to excursions',
    }), 'corr-m4-ambiguous', true);
    expect(response.reply).not.toContain('Let us discuss excursions.');
    expect((await hotel.getAuthoritative(traveller))?.revision).toBe(hotelBefore?.revision);
    expect((await restaurant.getAuthoritative(traveller))?.revision).toBe(restaurantBefore?.revision);
    expect((await hotel.getAuthoritative(traveller))?.lifecycleStatus).toBe('active');
    expect((await restaurant.getAuthoritative(traveller))?.lifecycleStatus).toBe('active');
    expect(await excursion.getAuthoritative(traveller)).toBeNull();
    expect((await events.findByUserId(traveller))?.eventId).toBe(prior.eventId);
    expect((await pool.query('SELECT workflow_id,state_version FROM journey_workflow_transitions WHERE user_key=$1 ORDER BY workflow_id,state_version', [traveller])).rows).toEqual(audit.rows);
    expect((await pool.query('SELECT count(*)::int AS count FROM journey_inbound_events WHERE source_event_id=$1 AND processing_status=$2', ['SM-m4-ambiguous', 'accepted'])).rows[0].count).toBe(0);
  });

  it.each(['hotel', 'restaurant', 'excursion', 'logistics', 'itinerary'] as const)('rejects externally introduced duplicate %s candidates without mutation', async flow => {
    const prior = inbound(`SM-m4-same-type-${flow}-prior`, 'I am planning a trip');
    await events.saveAccepted(prior, prior.payload, prior.metadata);
    const services = { hotel: new HotelSearchSessionService(cache), restaurant: new RestaurantSearchSessionService(cache),
      excursion: new ExcursionSearchSessionService(cache), logistics: new LogisticsSearchSessionService(cache), itinerary: new ItinerarySessionService(cache) };
    const keys = { hotel: 'yanaHotelSearchSessions', restaurant: 'yanaRestaurantSearchSessions', excursion: 'yanaExcursionSearchSessions',
      logistics: 'yanaLogisticsSearchSessions', itinerary: 'yanaItinerarySessions' } as const;
    const target = flow === 'hotel' ? 'restaurant' : 'hotel';
    await services[flow].saveAwaitingPreferences(traveller, {});
    const before = await pool.query(`UPDATE user_preferences SET notification_preferences=jsonb_set(notification_preferences,
      ARRAY[$2]::text[], (notification_preferences->$2) ||
        jsonb_build_array(jsonb_set(notification_preferences->$2->0,'{id}',to_jsonb($3::text))))
      WHERE user_id=(SELECT user_id FROM users WHERE phone_number=$1) RETURNING notification_preferences->$2 AS sessions`, [phone, keys[flow], `external-duplicate-${flow}`]);
    expect(before.rows[0].sessions).toHaveLength(2);
    const audit = await pool.query('SELECT workflow_id,state_version FROM journey_workflow_transitions WHERE user_key=$1 ORDER BY workflow_id,state_version', [traveller]);
    initConversationControlPlane(new ConversationControlPlane({ interpretingOrchestrator: new Orchestrator({
      llmInterpreter: { interpret: async () => ({ role: 'new_intent', intent: target === 'hotel' ? 'hotel_search' : 'restaurant_search', entities: {}, confidence: .99,
        taskTransition: 'switch', suggestedAction: 'none', responseText: 'Let us switch.' }) },
    }) }));
    const id = `SM-m4-same-type-duplicate-${flow}`;
    const response = await processNormalizedInboundMessage(normalizeInboundMessage({ MessageSid: id, From: traveller,
      To: 'whatsapp:+15550000000', Body: `Switch to ${target}` }), `corr-${id}`, true);
    expect(response.reply).not.toContain('Let us switch.');
    const after = await pool.query(`SELECT notification_preferences->$2 AS sessions FROM user_preferences
      WHERE user_id=(SELECT user_id FROM users WHERE phone_number=$1)`, [phone, keys[flow]]);
    expect(after.rows[0].sessions).toEqual(before.rows[0].sessions);
    expect(await services[target].getAuthoritative(traveller)).toBeNull();
    expect((await events.findByUserId(traveller))?.eventId).toBe(prior.eventId);
    expect((await pool.query('SELECT workflow_id,state_version FROM journey_workflow_transitions WHERE user_key=$1 ORDER BY workflow_id,state_version', [traveller])).rows).toEqual(audit.rows);
    expect((await pool.query('SELECT count(*)::int AS count FROM journey_inbound_events WHERE source_event_id=$1 AND processing_status=$2', [id, 'accepted'])).rows[0].count).toBe(0);
  });

  it('replaces stale Redis workflow data with committed PostgreSQL state after a canonical switch', async () => {
    const hotel = new HotelSearchSessionService(cache);
    const restaurant = new RestaurantSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    const stale = await hotel.getAuthoritative(traveller);
    initConversationControlPlane(new ConversationControlPlane({ interpretingOrchestrator: new Orchestrator({
      llmInterpreter: { interpret: async () => ({ role: 'new_intent', intent: 'restaurant_search', entities: {}, confidence: .99,
        taskTransition: 'switch', suggestedAction: 'none', responseText: 'Let us discuss restaurants.' }) },
    }) }));
    const response = await processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: 'SM-m4-stale-cache', From: traveller, To: 'whatsapp:+15550000000', Body: 'Switch to restaurants',
    }), 'corr-m4-stale-cache', true);
    const committed = await hotel.getAuthoritative(traveller);
    const audit = await pool.query('SELECT workflow_id,state_version FROM journey_workflow_transitions WHERE user_key=$1 ORDER BY workflow_id,state_version', [traveller]);
    expect(committed?.lifecycleStatus).toBe('paused');
    expect((await restaurant.getAuthoritative(traveller))?.lifecycleStatus).toBe('active');
    await cache.setJson(`hotel-search:${traveller}`, stale);
    const recovered = await new HotelSearchSessionService(cache).get(traveller);
    expect(recovered?.id).toBe(committed?.id);
    expect(recovered?.revision).toBe(committed?.revision);
    expect(recovered?.lifecycleStatus).toBe('paused');
    expect(await cache.getJson(`hotel-search:${traveller}`)).toMatchObject({ id: committed?.id, revision: committed?.revision, lifecycleStatus: 'paused' });
    expect((await events.findByUserId(traveller))?.eventId).toBe(response.canonicalEvent!.eventId);
    expect((await pool.query('SELECT workflow_id,state_version FROM journey_workflow_transitions WHERE user_key=$1 ORDER BY workflow_id,state_version', [traveller])).rows).toEqual(audit.rows);
  });

  for (const flow of ['hotel', 'restaurant', 'excursion', 'logistics', 'itinerary'] as const) {
    it(`rolls back an initial ${flow} draft when its audit write fails`, async () => {
      const services = {
        hotel: new HotelSearchSessionService(cache), restaurant: new RestaurantSearchSessionService(cache),
        excursion: new ExcursionSearchSessionService(cache), logistics: new LogisticsSearchSessionService(cache),
        itinerary: new ItinerarySessionService(cache),
      };
      const intents = { hotel: 'hotel_search', restaurant: 'restaurant_search', excursion: 'excursion_search',
        logistics: 'logistics_request', itinerary: 'itinerary_plan' } as const;
      const entities = flow === 'hotel' || flow === 'restaurant' ? { location: 'Kandy' }
        : flow === 'excursion' ? { destination: 'Kandy' }
        : flow === 'logistics' ? { pickupLocation: 'Colombo', destination: 'Kandy' } : { arrivalDate: '2026-12-03' };
      const body = flow === 'logistics' ? 'Find transport from Colombo to Kandy'
        : flow === 'itinerary' ? 'Plan an itinerary on 2026-12-03' : `Find ${flow} in Kandy`;
      await pool.query(`CREATE FUNCTION yana_test_initial_draft_failure() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.user_key='whatsapp:+94770000984' AND NEW.flow='${flow}' THEN RAISE EXCEPTION 'synthetic initial draft failure'; END IF; RETURN NEW; END $$`);
      try {
        await pool.query('CREATE TRIGGER yana_test_initial_draft_failure BEFORE INSERT ON journey_workflow_transitions FOR EACH ROW EXECUTE FUNCTION yana_test_initial_draft_failure()');
        initConversationControlPlane(new ConversationControlPlane({
          interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
            role: 'new_intent', intent: intents[flow], entities, confidence: .99,
            taskTransition: 'none', suggestedAction: 'none', responseText: 'I have started the request.',
          }) } }),
        }));
        const id = `SM-initial-draft-failure-${flow}`;
        let response: Awaited<ReturnType<typeof processNormalizedInboundMessage>> | undefined;
        try { response = await processNormalizedInboundMessage(normalizeInboundMessage({
          MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: body,
        }), `corr-${id}`, true); } catch { /* Failure may propagate safely. */ }
        if (response) expect(response.reply).not.toContain('I have started the request.');
        expect(await services[flow].getAuthoritative(traveller)).toBeNull();
        expect(await events.findByUserId(traveller)).toBeNull();
        expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', [id])).rows[0]?.processing_status).toBe('retryable');
        expect(Number((await pool.query('SELECT count(*) AS count FROM journey_workflow_transitions WHERE user_key=$1', [traveller])).rows[0].count)).toBe(0);
      } finally {
        await pool.query('DROP TRIGGER IF EXISTS yana_test_initial_draft_failure ON journey_workflow_transitions');
        await pool.query('DROP FUNCTION IF EXISTS yana_test_initial_draft_failure()');
      }
    });

    it(`creates an authorized ${flow} draft with no active source atomically`, async () => {
      const services = {
        hotel: new HotelSearchSessionService(cache), restaurant: new RestaurantSearchSessionService(cache),
        excursion: new ExcursionSearchSessionService(cache), logistics: new LogisticsSearchSessionService(cache),
        itinerary: new ItinerarySessionService(cache),
      };
      const intents = { hotel: 'hotel_search', restaurant: 'restaurant_search', excursion: 'excursion_search',
        logistics: 'logistics_request', itinerary: 'itinerary_plan' } as const;
      const entities = flow === 'hotel' || flow === 'restaurant' ? { location: 'Kandy' }
        : flow === 'excursion' ? { destination: 'Kandy' }
        : flow === 'logistics' ? { pickupLocation: 'Colombo', destination: 'Kandy' } : { arrivalDate: '2026-12-03' };
      const body = flow === 'logistics' ? 'Find transport from Colombo to Kandy'
        : flow === 'itinerary' ? 'Plan an itinerary on 2026-12-03' : `Find ${flow} in Kandy`;
      initConversationControlPlane(new ConversationControlPlane({
        interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
          role: 'new_intent', intent: intents[flow], entities, confidence: .99,
          taskTransition: 'none', suggestedAction: 'none', responseText: 'I have started the request.',
        }) } }),
      }));
      const id = `SM-initial-draft-${flow}`;
      const response = await processNormalizedInboundMessage(normalizeInboundMessage({
        MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: body,
      }), `corr-${id}`, true);
      const draft = await services[flow].getAuthoritative(traveller);
      expect(draft?.lifecycleStatus).toBe('active');
      expect(draft?.criteria).toMatchObject(entities);
      expect((await events.findByUserId(traveller))?.eventId).toBe(response.canonicalEvent!.eventId);
      expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', [id])).rows[0]?.processing_status).toBe('accepted');
      expect(Number((await pool.query('SELECT count(*) AS count FROM journey_workflow_transitions WHERE user_key=$1 AND flow=$2', [traveller, flow])).rows[0].count)).toBe(1);
    });
  }

  for (const flow of ['hotel', 'restaurant', 'excursion', 'logistics', 'itinerary'] as const) {
    for (const initiallyPaused of [false, true]) {
      it(`rolls back ${flow} resume from ${initiallyPaused ? 'paused' : 'active'} when checkpoint persistence fails`, async () => {
        const prior = inbound(`SM-resume-fail-prior-${flow}-${initiallyPaused}`, 'I am planning a trip');
        await events.saveAccepted(prior, prior.payload, prior.metadata);
        const services = {
          hotel: new HotelSearchSessionService(cache), restaurant: new RestaurantSearchSessionService(cache),
          excursion: new ExcursionSearchSessionService(cache), logistics: new LogisticsSearchSessionService(cache),
          itinerary: new ItinerarySessionService(cache),
        };
        const intents = { hotel: 'hotel_search', restaurant: 'restaurant_search', excursion: 'excursion_search',
          logistics: 'logistics_request', itinerary: 'itinerary_plan' } as const;
        const criteria = flow === 'hotel' || flow === 'restaurant' ? { location: 'Kandy' }
          : flow === 'excursion' || flow === 'logistics' ? { destination: 'Kandy' } : {};
        await services[flow].saveAwaitingPreferences(traveller, criteria);
        if (initiallyPaused) await setWorkflowLifecycleFixture(services[flow], traveller, 'paused');
        const before = await services[flow].getAuthoritative(traveller);
        const continuation = new PostgresConversationContinuationRepository();
        const checkpointBefore = await continuation.find(traveller, prior.conversationId);
        const auditBefore = await pool.query('SELECT workflow_id,state_version FROM journey_workflow_transitions WHERE user_key=$1 ORDER BY workflow_id,state_version', [traveller]);
        await pool.query(`CREATE FUNCTION yana_test_resume_checkpoint_failure() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN IF NEW.user_key='whatsapp:+94770000984' THEN RAISE EXCEPTION 'synthetic resume checkpoint failure'; END IF; RETURN NEW; END $$`);
        try {
          await pool.query('CREATE TRIGGER yana_test_resume_checkpoint_failure BEFORE UPDATE ON journey_event_checkpoints FOR EACH ROW EXECUTE FUNCTION yana_test_resume_checkpoint_failure()');
          initConversationControlPlane(new ConversationControlPlane({
            interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
              role: 'new_intent', intent: intents[flow], entities: {}, confidence: .99,
              taskTransition: 'resume', suggestedAction: 'none', responseText: 'Let us continue the saved request.',
            }) } }),
          }));
          const id = `SM-resume-fail-${flow}-${initiallyPaused}`;
          try { await processNormalizedInboundMessage(normalizeInboundMessage({
            MessageSid: id, From: traveller, To: 'whatsapp:+15550000000',
            Body: `Resume ${flow === 'logistics' ? 'transport' : flow}`,
          }), `corr-${id}`, true); } catch { /* The durable failure may propagate. */ }
          const after = await services[flow].getAuthoritative(traveller);
          expect(after?.id).toBe(before?.id);
          expect(after?.revision).toBe(before?.revision);
          expect(after?.lifecycleStatus).toBe(before?.lifecycleStatus);
          expect(after?.criteria).toEqual(before?.criteria);
          expect((await events.findByUserId(traveller))?.eventId).toBe(prior.eventId);
          expect((await continuation.find(traveller, prior.conversationId))?.revision).toBe(checkpointBefore?.revision);
          expect((await pool.query('SELECT workflow_id,state_version FROM journey_workflow_transitions WHERE user_key=$1 ORDER BY workflow_id,state_version', [traveller])).rows).toEqual(auditBefore.rows);
          expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', [id])).rows[0]?.processing_status).not.toBe('accepted');
        } finally {
          await pool.query('DROP TRIGGER IF EXISTS yana_test_resume_checkpoint_failure ON journey_event_checkpoints');
          await pool.query('DROP FUNCTION IF EXISTS yana_test_resume_checkpoint_failure()');
        }
      });

      it(`resumes ${flow} with ${initiallyPaused ? 'no active source' : 'the same active workflow'}`, async () => {
        const services = {
          hotel: new HotelSearchSessionService(cache), restaurant: new RestaurantSearchSessionService(cache),
          excursion: new ExcursionSearchSessionService(cache), logistics: new LogisticsSearchSessionService(cache),
          itinerary: new ItinerarySessionService(cache),
        };
        const intents = { hotel: 'hotel_search', restaurant: 'restaurant_search', excursion: 'excursion_search',
          logistics: 'logistics_request', itinerary: 'itinerary_plan' } as const;
        const criteria = flow === 'hotel' || flow === 'restaurant' ? { location: 'Kandy' }
          : flow === 'excursion' || flow === 'logistics' ? { destination: 'Kandy' } : {};
        await services[flow].saveAwaitingPreferences(traveller, criteria);
        if (initiallyPaused) await setWorkflowLifecycleFixture(services[flow], traveller, 'paused');
        const before = await services[flow].getAuthoritative(traveller);
        initConversationControlPlane(new ConversationControlPlane({
          interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
            role: 'new_intent', intent: intents[flow], entities: {}, confidence: .99,
            taskTransition: 'resume', suggestedAction: 'none', responseText: 'Let us continue the saved request.',
          }) } }),
        }));
        const id = `SM-self-resume-${flow}-${initiallyPaused}`;
        const response = await processNormalizedInboundMessage(normalizeInboundMessage({
          MessageSid: id, From: traveller, To: 'whatsapp:+15550000000',
          Body: `Resume ${flow === 'logistics' ? 'transport' : flow}`,
        }), `corr-${id}`, true);
        const after = await services[flow].getAuthoritative(traveller);
        expect(response.reply).toContain('Let us continue');
        expect(after?.id).toBe(before?.id);
        expect(after?.criteria).toEqual(before?.criteria);
        expect(after?.lifecycleStatus).toBe('active');
        expect(after?.revision).toBe((before!.revision ?? 0) + (initiallyPaused ? 1 : 0));
        expect((await events.findByUserId(traveller))?.eventId).toBe(response.canonicalEvent!.eventId);
        expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', [id])).rows[0]?.processing_status).toBe('accepted');
        const rows = await pool.query('SELECT DISTINCT workflow_id FROM journey_workflow_transitions WHERE user_key=$1 AND flow=$2', [traveller, flow]);
        expect(rows.rows.map(row => row.workflow_id)).toEqual([before!.id]);
      });
    }
  }

  it('rejects a competing request under the real advisory lock and fences its stale retry', async () => {
    const prior = inbound('SM-lock-race-prior', 'I am considering a hotel');
    await events.saveAccepted(prior, prior.payload, prior.metadata);
    const hotel = new HotelSearchSessionService(cache);
    const restaurant = new RestaurantSearchSessionService(cache);
    const excursion = new ExcursionSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    const source = await hotel.getAuthoritative(traveller);
    const checkpoint = await new PostgresConversationContinuationRepository().find(traveller, prior.conversationId);
    const competing = createWebsiteConversationEvent({ sourceEventId: 'UI-lock-race-loser', correlationId: 'corr-lock-race-loser',
      userId: traveller, channel: 'website_ui', eventType: 'ui_action', workflowId: source!.id,
      expectedStateVersion: source!.revision, payload: { action: 'switch to excursions' } });
    let staged!: () => void;
    let release!: () => void;
    const reached = new Promise<void>(resolve => { staged = resolve; });
    const proceed = new Promise<void>(resolve => { release = resolve; });
    const pause = hotel.pauseInTransaction.bind(hotel);
    hotel.pauseInTransaction = async (...args) => { await pause(...args); staged(); await proceed; };
    initConversationControlPlane(new ConversationControlPlane({
      workflowSessions: { hotel, restaurant, excursion, logistics: new LogisticsSearchSessionService(cache),
        itinerary: new ItinerarySessionService(cache) } as any,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
        role: 'new_intent', intent: 'restaurant_search', entities: {}, confidence: .99,
        taskTransition: 'switch', suggestedAction: 'none', responseText: 'Let us discuss restaurants.',
      }) } }),
    }));
    const message = (id: string, body: string) => normalizeInboundMessage({ MessageSid: id, From: traveller,
      To: 'whatsapp:+15550000000', Body: body });
    try {
      const winner = processNormalizedInboundMessage(message('SM-lock-race-winner', 'Switch to restaurants'), 'corr-lock-race-winner', true);
      await Promise.race([reached, winner.then(() => { throw new Error('Switch ended before barrier'); }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Switch did not reach barrier')), 3000))]);
      const held = await pool.query("SELECT count(*)::int AS count FROM pg_locks WHERE locktype='advisory' AND granted AND classid=0 AND objid=(hashtext($1)::bigint & 4294967295)::oid", [traveller]);
      expect(held.rows[0].count).toBeGreaterThan(0);
      const blocked = await processCanonicalInboundMessage(message(competing.sourceEventId, 'Switch to excursions'), competing);
      expect(blocked.reply).toContain('out of date');
      release();
      const accepted = await winner;
      const after = await new PostgresConversationContinuationRepository().find(traveller, prior.conversationId);
      const audit = await pool.query('SELECT workflow_id,state_version FROM journey_workflow_transitions WHERE user_key=$1 ORDER BY workflow_id,state_version', [traveller]);
      await expect(processCanonicalInboundMessage(message(competing.sourceEventId, 'Switch to excursions'), competing))
        .rejects.toMatchObject({ code: 'STALE_WORKFLOW' });
      expect((await hotel.getAuthoritative(traveller))?.lifecycleStatus).toBe('paused');
      expect((await restaurant.getAuthoritative(traveller))?.lifecycleStatus).toBe('active');
      expect(await excursion.getAuthoritative(traveller)).toBeNull();
      expect((await events.findByUserId(traveller))?.eventId).toBe(accepted.canonicalEvent!.eventId);
      expect(after!.revision).toBeGreaterThan(checkpoint!.revision);
      expect((await new PostgresConversationContinuationRepository().find(traveller, prior.conversationId))?.revision).toBe(after?.revision);
      expect((await pool.query('SELECT workflow_id,state_version FROM journey_workflow_transitions WHERE user_key=$1 ORDER BY workflow_id,state_version', [traveller])).rows).toEqual(audit.rows);
    } finally { release(); }
  });

  it('preserves a concurrent notification update during a canonical switch', async () => {
    const hotel = new HotelSearchSessionService(cache);
    const restaurant = new RestaurantSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    const user = await pool.query('SELECT user_id FROM users WHERE phone_number=$1', [phone]);
    let locked!: () => void;
    let release!: () => void;
    const pauseStaged = new Promise<void>((resolve) => { locked = resolve; });
    const resume = new Promise<void>((resolve) => { release = resolve; });
    const pause = hotel.pauseInTransaction.bind(hotel);
    hotel.pauseInTransaction = async (...args) => { await pause(...args); locked(); await resume; };
    initConversationControlPlane(new ConversationControlPlane({
      workflowSessions: { hotel, restaurant, excursion: new ExcursionSearchSessionService(cache),
        logistics: new LogisticsSearchSessionService(cache), itinerary: new ItinerarySessionService(cache) } as any,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
        role: 'new_intent', intent: 'restaurant_search', entities: {}, confidence: .99,
        taskTransition: 'switch', suggestedAction: 'none', responseText: 'Let us discuss restaurants.',
      }) } }),
    }));
    try {
      const switching = processNormalizedInboundMessage(normalizeInboundMessage({
        MessageSid: 'SM-switch-preferences', From: traveller, To: 'whatsapp:+15550000000', Body: 'Switch to restaurants',
      }), 'corr-switch-preferences', true);
      await Promise.race([pauseStaged, switching.then(() => { throw new Error('Switch ended before pause was staged'); }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Pause was not staged')), 2000))]);
      const update = new UserRepository().updatePreferences(user.rows[0].user_id, { notificationPreferences: { booking: true } });
      expect(await Promise.race([update.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100))])).toBe(false);
      release();
      const response = await switching;
      await update;
      expect((await hotel.getAuthoritative(traveller))?.lifecycleStatus).toBe('paused');
      expect((await restaurant.getAuthoritative(traveller))?.lifecycleStatus).toBe('active');
      expect((await events.findByUserId(traveller))?.eventId).toBe(response.canonicalEvent!.eventId);
      const saved = await pool.query('SELECT notification_preferences FROM user_preferences WHERE user_id=$1', [user.rows[0].user_id]);
      expect(saved.rows[0].notification_preferences).toMatchObject({ booking: true });
      expect(saved.rows[0].notification_preferences.yanaHotelSearchSessions).toBeDefined();
      expect(saved.rows[0].notification_preferences.yanaRestaurantSearchSessions).toBeDefined();
    } finally { release(); }
  });

  for (const stale of ['source', 'target', 'conversation'] as const) {
    it(`rejects a canonical switch with a stale ${stale} revision`, async () => {
      const prior = inbound(`SM-switch-stale-${stale}-prior`, 'I am considering a hotel');
      await events.saveAccepted(prior, prior.payload, prior.metadata);
      const hotel = new HotelSearchSessionService(cache);
      const restaurant = new RestaurantSearchSessionService(cache);
      await restaurant.saveAwaitingPreferences(traveller, { location: 'Kandy' });
      await setWorkflowLifecycleFixture(restaurant, traveller, 'paused');
      const target = await restaurant.getAuthoritative(traveller);
      await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
      const source = await hotel.getAuthoritative(traveller);
      initConversationControlPlane(new ConversationControlPlane({
        interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => {
          if (stale === 'source') await hotel.applyCriteriaPatch(traveller, source!.revision ?? 0, { location: 'Galle' });
          if (stale === 'target') await restaurant.applyCriteriaPatch(traveller, target!.revision ?? 0, { location: 'Galle' });
          if (stale === 'conversation') await pool.query('UPDATE journey_event_checkpoints SET conversation_revision=conversation_revision+1 WHERE user_key=$1', [traveller]);
          return { role: 'new_intent', intent: 'restaurant_search', entities: {}, confidence: .99,
            taskTransition: 'resume', suggestedAction: 'none', responseText: 'Let us resume dining.' };
        } } }),
      }));
      const id = `SM-switch-stale-${stale}`;
      const response = await processNormalizedInboundMessage(normalizeInboundMessage({
        MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: 'Resume restaurants',
      }), `corr-${id}`, true);
      expect(response.reply).not.toContain('Let us resume dining.');
      expect((await hotel.getAuthoritative(traveller))?.lifecycleStatus).toBe('active');
      expect((await restaurant.getAuthoritative(traveller))?.lifecycleStatus).toBe('paused');
      expect((await events.findByUserId(traveller))?.eventId).toBe(prior.eventId);
      expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', [id])).rows[0]?.processing_status).not.toBe('accepted');
    });
  }

  it('fences a reclaimed switch claim before workflow writes can commit', async () => {
    const prior = inbound('SM-switch-claim-prior', 'I am considering a hotel');
    await events.saveAccepted(prior, prior.payload, prior.metadata);
    const hotel = new HotelSearchSessionService(cache);
    const restaurant = new RestaurantSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    const before = await hotel.getAuthoritative(traveller);
    let replacementClaim: string | null = null;
    initConversationControlPlane(new ConversationControlPlane({
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => {
        const row = await pool.query('SELECT event_id,idempotency_key FROM journey_inbound_events WHERE source_event_id=$1', ['SM-switch-claim-fenced']);
        await pool.query("UPDATE journey_inbound_events SET processing_lease_until=clock_timestamp()-interval '1 second' WHERE event_id=$1", [row.rows[0].event_id]);
        replacementClaim = await events.claimRetry(row.rows[0].event_id, traveller, row.rows[0].idempotency_key.trim());
        return { role: 'new_intent', intent: 'restaurant_search', entities: {}, confidence: .99,
          taskTransition: 'switch', suggestedAction: 'none', responseText: 'Let us discuss restaurants.' };
      } } }),
    }));
    const response = await processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: 'SM-switch-claim-fenced', From: traveller, To: 'whatsapp:+15550000000', Body: 'Switch to restaurants',
    }), 'corr-switch-claim-fenced', true);
    expect(replacementClaim).toBeTruthy();
    expect(response.reply).not.toContain('Let us discuss restaurants.');
    expect((await hotel.getAuthoritative(traveller))?.revision).toBe(before?.revision);
    expect((await hotel.getAuthoritative(traveller))?.lifecycleStatus).toBe('active');
    expect(await restaurant.getAuthoritative(traveller)).toBeNull();
    expect((await events.findByUserId(traveller))?.eventId).toBe(prior.eventId);
    const receipt = await pool.query('SELECT processing_status,processing_claim_id FROM journey_inbound_events WHERE source_event_id=$1', ['SM-switch-claim-fenced']);
    expect(receipt.rows[0]).toMatchObject({ processing_status: 'received', processing_claim_id: replacementClaim });
  });

  it('rejects a competing canonical switch while the first owns the workflow lock', async () => {
    const hotel = new HotelSearchSessionService(cache);
    const restaurant = new RestaurantSearchSessionService(cache);
    const excursion = new ExcursionSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    let release!: () => void;
    const processing = new Promise<void>((resolve) => { release = resolve; });
    initConversationControlPlane(new ConversationControlPlane({
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async (_prompt, context) => {
        await processing;
        return { role: 'new_intent', intent: context.message.text.includes('restaurants') ? 'restaurant_search' : 'excursion_search',
          entities: {}, confidence: .99, taskTransition: 'switch', suggestedAction: 'none', responseText: 'Let us discuss the new request.' };
      } } }),
    }));
    const send = (id: string, body: string) => processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: body,
    }), `corr-${id}`, true).catch(() => undefined);
    const first = send('SM-switch-race-restaurant', 'Switch to restaurants');
    const second = send('SM-switch-race-excursion', 'Switch to excursions');
    const timer = setTimeout(release, 200);
    try { await Promise.all([first, second]); } finally { clearTimeout(timer); release(); }
    const receipts = await pool.query("SELECT processing_status FROM journey_inbound_events WHERE source_event_id LIKE 'SM-switch-race-%'");
    expect(receipts.rows.filter(row => row.processing_status === 'accepted')).toHaveLength(1);
    expect(receipts.rows).toHaveLength(1);
    expect((await hotel.getAuthoritative(traveller))?.lifecycleStatus).toBe('paused');
    const targets = [await restaurant.getAuthoritative(traveller), await excursion.getAuthoritative(traveller)].filter(Boolean);
    expect(targets).toHaveLength(1);
    expect(targets[0]?.lifecycleStatus).toBe('active');
  });

  it('keeps a committed switch authoritative when post-commit cache invalidation fails', async () => {
    const hotel = new HotelSearchSessionService(cache);
    const restaurant = new RestaurantSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    hotel.invalidateAfterTransaction = async () => { throw new Error('synthetic cache failure'); };
    restaurant.invalidateAfterTransaction = async () => { throw new Error('synthetic cache failure'); };
    initConversationControlPlane(new ConversationControlPlane({
      workflowSessions: { hotel, restaurant, excursion: new ExcursionSearchSessionService(cache),
        logistics: new LogisticsSearchSessionService(cache), itinerary: new ItinerarySessionService(cache) } as any,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
        role: 'new_intent', intent: 'restaurant_search', entities: {}, confidence: .99,
        taskTransition: 'switch', suggestedAction: 'none', responseText: 'Let us discuss restaurants.',
      }) } }),
    }));
    const id = 'SM-switch-cache-failure';
    const response = await processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: 'Switch to restaurants',
    }), `corr-${id}`, true);
    expect(response.reply).toContain('Let us discuss restaurants.');
    expect((await hotel.getAuthoritative(traveller))?.lifecycleStatus).toBe('paused');
    expect((await restaurant.getAuthoritative(traveller))?.lifecycleStatus).toBe('active');
    expect((await events.findByUserId(traveller))?.eventId).toBe(response.canonicalEvent!.eventId);
    expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', [id])).rows[0]?.processing_status).toBe('accepted');
    expect((await new HotelSearchSessionService(cache).get(traveller))?.lifecycleStatus).toBe('paused');
    expect((await new RestaurantSearchSessionService(cache).get(traveller))?.lifecycleStatus).toBe('active');
  });

  it('rolls back a workflow switch when the associated destination write fails', async () => {
    const prior = inbound('SM-switch-destination-prior', 'I am considering a hotel');
    await events.saveAccepted(prior, prior.payload, prior.metadata);
    const hotel = new HotelSearchSessionService(cache);
    const excursion = new ExcursionSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    const before = await hotel.getAuthoritative(traveller);
    await pool.query(`CREATE FUNCTION yana_test_switch_destination_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.user_key='whatsapp:+94770000984' AND NEW.conversation_destination_context IS DISTINCT FROM OLD.conversation_destination_context
        THEN RAISE EXCEPTION 'synthetic destination failure'; END IF; RETURN NEW; END $$`);
    try {
      await pool.query('CREATE TRIGGER yana_test_switch_destination_failure BEFORE UPDATE ON journey_event_checkpoints FOR EACH ROW EXECUTE FUNCTION yana_test_switch_destination_failure()');
      initConversationControlPlane(new ConversationControlPlane({
        interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
          role: 'new_intent', intent: 'excursion_search', entities: { destination: 'Ella' }, confidence: .99,
          taskTransition: 'switch', suggestedAction: 'none', responseText: 'Let us discuss excursions in Ella.',
          destinationUpdate: { action: 'set', destinations: ['Ella'] },
        }) } }),
      }));
      const id = 'SM-switch-destination-failure';
      let response: Awaited<ReturnType<typeof processNormalizedInboundMessage>> | undefined;
      try { response = await processNormalizedInboundMessage(normalizeInboundMessage({
        MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: 'Switch to excursions in Ella',
      }), `corr-${id}`, true); } catch { /* Failure may also propagate safely. */ }
      if (response) expect(response.reply).not.toContain('Let us discuss excursions in Ella.');
      const after = await hotel.getAuthoritative(traveller);
      expect(after?.revision).toBe(before?.revision);
      expect(after?.lifecycleStatus).toBe(before?.lifecycleStatus);
      expect(await excursion.getAuthoritative(traveller)).toBeNull();
      expect((await events.findByUserId(traveller))?.eventId).toBe(prior.eventId);
      expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', [id])).rows[0]?.processing_status).toBe('retryable');
    } finally {
      await pool.query('DROP TRIGGER IF EXISTS yana_test_switch_destination_failure ON journey_event_checkpoints');
      await pool.query('DROP FUNCTION IF EXISTS yana_test_switch_destination_failure()');
    }
  });

  for (const failure of ['resume', 'resume-criteria', 'clear-destination'] as const) {
    it(`rolls back source and target when ${failure} persistence fails`, async () => {
      const prior = inbound(`SM-${failure}-prior`, 'I am considering a hotel');
      await events.saveAccepted(prior, prior.payload, prior.metadata);
      const hotel = new HotelSearchSessionService(cache);
      const excursion = new ExcursionSearchSessionService(cache);
      await excursion.saveAwaitingPreferences(traveller, { destination: 'Kandy' });
      await setWorkflowLifecycleFixture(excursion, traveller, 'paused');
      const targetBefore = await excursion.getAuthoritative(traveller);
      await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
      const sourceBefore = await hotel.getAuthoritative(traveller);
      const threshold = (targetBefore!.revision ?? 0) + (failure === 'resume' ? 1 : 2);
      await pool.query(`CREATE FUNCTION yana_test_resume_boundary_failure() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.user_key='whatsapp:+94770000984' AND NEW.flow='excursion' AND NEW.state_version>=${threshold}
          THEN RAISE EXCEPTION 'synthetic resume boundary failure'; END IF; RETURN NEW; END $$`);
      try {
        await pool.query('CREATE TRIGGER yana_test_resume_boundary_failure BEFORE INSERT ON journey_workflow_transitions FOR EACH ROW EXECUTE FUNCTION yana_test_resume_boundary_failure()');
        initConversationControlPlane(new ConversationControlPlane({
          interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
            role: 'new_intent', intent: 'excursion_search', entities: failure === 'resume-criteria' ? { destination: 'Ella' } : {},
            confidence: .99, taskTransition: 'resume', suggestedAction: 'none', responseText: 'Let us resume excursions.',
            ...(failure === 'clear-destination' ? { destinationUpdate: { action: 'clear' as const, destinations: [] } } : {}),
          }) } }),
        }));
        const id = `SM-${failure}-failure`;
        let response: Awaited<ReturnType<typeof processNormalizedInboundMessage>> | undefined;
        try { response = await processNormalizedInboundMessage(normalizeInboundMessage({
          MessageSid: id, From: traveller, To: 'whatsapp:+15550000000',
          Body: failure === 'resume' ? 'Resume excursions' : failure === 'clear-destination' ? 'Clear the destination and resume excursions' : 'Resume excursions in Ella',
        }), `corr-${id}`, true); } catch { /* Failure may also propagate safely. */ }
        if (response) expect(response.reply).not.toContain('Let us resume excursions.');
        const sourceAfter = await hotel.getAuthoritative(traveller);
        const targetAfter = await excursion.getAuthoritative(traveller);
        expect(sourceAfter?.revision).toBe(sourceBefore?.revision);
        expect(sourceAfter?.lifecycleStatus).toBe(sourceBefore?.lifecycleStatus);
        expect(targetAfter?.id).toBe(targetBefore?.id);
        expect(targetAfter?.revision).toBe(targetBefore?.revision);
        expect(targetAfter?.lifecycleStatus).toBe('paused');
        expect(targetAfter?.criteria).toEqual(targetBefore?.criteria);
        expect((await events.findByUserId(traveller))?.eventId).toBe(prior.eventId);
        expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', [id])).rows[0]?.processing_status).toBe('retryable');
      } finally {
        await pool.query('DROP TRIGGER IF EXISTS yana_test_resume_boundary_failure ON journey_workflow_transitions');
        await pool.query('DROP FUNCTION IF EXISTS yana_test_resume_boundary_failure()');
      }
    });
  }

  it('resumes saved excursions with an explicit revised destination atomically', async () => {
    const hotel = new HotelSearchSessionService(cache);
    const excursion = new ExcursionSearchSessionService(cache);
    await excursion.saveAwaitingPreferences(traveller, { destination: 'Kandy' });
    await setWorkflowLifecycleFixture(excursion, traveller, 'paused');
    const saved = await excursion.getAuthoritative(traveller);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    initConversationControlPlane(new ConversationControlPlane({
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
        role: 'new_intent', intent: 'excursion_search', entities: { destination: 'Ella' }, confidence: .99,
        taskTransition: 'resume', suggestedAction: 'none', responseText: 'Let us resume excursions in Ella.',
      }) } }),
    }));
    const response = await processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: 'SM-resume-criteria', From: traveller, To: 'whatsapp:+15550000000', Body: 'Resume excursions in Ella',
    }), 'corr-resume-criteria', true);
    const restored = await excursion.getAuthoritative(traveller);
    expect(restored?.id).toBe(saved?.id);
    expect(restored?.lifecycleStatus).toBe('active');
    expect(restored?.criteria.destination).toBe('Ella');
    expect((await hotel.getAuthoritative(traveller))?.lifecycleStatus).toBe('paused');
    expect((await events.findByUserId(traveller))?.eventId).toBe(response.canonicalEvent!.eventId);
  });

  it('clears the saved excursion destination when explicitly clearing and resuming', async () => {
    const prior = inbound('SM-resume-clear-prior', 'I am considering Kandy');
    await events.saveAccepted(prior, prior.payload, prior.metadata);
    const continuation = new PostgresConversationContinuationRepository();
    const checkpoint = await continuation.find(traveller, prior.conversationId);
    await continuation.commitDestination(traveller, prior.conversationId, prior.eventId, checkpoint!.revision,
      { current: 'Kandy', comparisons: [], sourceEventId: prior.eventId });
    const hotel = new HotelSearchSessionService(cache);
    const excursion = new ExcursionSearchSessionService(cache);
    await excursion.saveAwaitingPreferences(traveller, { destination: 'Kandy', additionalPreferences: 'quiet' });
    await setWorkflowLifecycleFixture(excursion, traveller, 'paused');
    const saved = await excursion.getAuthoritative(traveller);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    initConversationControlPlane(new ConversationControlPlane({ interpretingOrchestrator: new Orchestrator({
      llmInterpreter: { interpret: async () => ({ role: 'new_intent', intent: 'excursion_search', entities: {}, confidence: .99,
        taskTransition: 'resume', suggestedAction: 'none', responseText: 'I have cleared the destination.',
        destinationUpdate: { action: 'clear', destinations: [] } }) },
    }) }));
    const id = 'SM-resume-clear';
    const response = await processNormalizedInboundMessage(normalizeInboundMessage({ MessageSid: id, From: traveller,
      To: 'whatsapp:+15550000000', Body: 'Clear the destination and resume excursions' }), `corr-${id}`, true);
    expect(response.reply).toContain('cleared the destination');
    const after = await excursion.getAuthoritative(traveller);
    expect(after?.id).toBe(saved?.id);
    expect(after?.criteria.destination).toBeUndefined();
    expect(after?.criteria.additionalPreferences).toBe('quiet');
    expect((await continuation.find(traveller, prior.conversationId))?.destinationContext?.current).toBeNull();
    expect((await events.findByUserId(traveller))?.eventId).toBe(response.canonicalEvent!.eventId);
  });

  for (const failure of ['source', 'target', 'acceptance', 'checkpoint', 'revision'] as const) {
    it(`rolls back a canonical switch when ${failure} persistence fails`, async () => {
      const compatibility = vi.spyOn(ConversationControlPlane.prototype, 'transitionToDraftForEventlessCompatibility');
      const prior = inbound(`SM-switch-rollback-prior-${failure}`, 'I am considering a hotel');
      await events.saveAccepted(prior, prior.payload, prior.metadata);
      const hotel = new HotelSearchSessionService(cache);
      const restaurant = new RestaurantSearchSessionService(cache);
      await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
      const before = await hotel.getAuthoritative(traveller);
      const checkpointBefore = await new PostgresConversationContinuationRepository().find(traveller, prior.conversationId);
      const table = failure === 'source' || failure === 'target' ? 'journey_workflow_transitions'
        : failure === 'acceptance' ? 'journey_inbound_events' : 'journey_event_checkpoints';
      const timing = failure === 'source' || failure === 'target' ? 'INSERT' : 'UPDATE';
      const condition = failure === 'source' ? "NEW.user_key='whatsapp:+94770000984' AND NEW.flow='hotel' AND NEW.lifecycle_status='paused'"
        : failure === 'target' ? "NEW.user_key='whatsapp:+94770000984' AND NEW.flow='restaurant'"
        : failure === 'acceptance' ? "NEW.user_key='whatsapp:+94770000984' AND NEW.processing_status='accepted'"
        : failure === 'checkpoint' ? "NEW.user_key='whatsapp:+94770000984' AND NEW.event_id IS DISTINCT FROM OLD.event_id"
        : "NEW.user_key='whatsapp:+94770000984' AND NEW.event_id=OLD.event_id AND NEW.conversation_revision>OLD.conversation_revision";
      await pool.query(`CREATE FUNCTION yana_test_switch_boundary_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF ${condition} THEN RAISE EXCEPTION 'synthetic switch boundary failure'; END IF; RETURN NEW; END $$`);
      try {
        await pool.query(`CREATE TRIGGER yana_test_switch_boundary_failure BEFORE ${timing} ON ${table} FOR EACH ROW EXECUTE FUNCTION yana_test_switch_boundary_failure()`);
        initConversationControlPlane(new ConversationControlPlane({
          interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
            role: 'new_intent', intent: 'restaurant_search', entities: {}, confidence: .99,
            taskTransition: 'switch', suggestedAction: 'none', responseText: 'Let us discuss restaurants.',
          }) } }),
        }));
        const id = `SM-switch-rollback-${failure}`;
        let response: Awaited<ReturnType<typeof processNormalizedInboundMessage>> | undefined;
        try { response = await processNormalizedInboundMessage(normalizeInboundMessage({
          MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: 'Switch to restaurants',
        }), `corr-${id}`, true); } catch { /* Failure is also allowed to propagate safely. */ }
        if (response) expect(response.reply).not.toContain('Let us discuss restaurants.');
        const after = await hotel.getAuthoritative(traveller);
        expect(after?.id).toBe(before?.id);
        expect(after?.revision).toBe(before?.revision);
        expect(after?.lifecycleStatus).toBe(before?.lifecycleStatus);
        expect(await restaurant.getAuthoritative(traveller)).toBeNull();
        expect((await events.findByUserId(traveller))?.eventId).toBe(prior.eventId);
        expect((await new PostgresConversationContinuationRepository().find(traveller, prior.conversationId))?.revision).toBe(checkpointBefore?.revision);
        expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', [id])).rows[0]?.processing_status).toBe('retryable');
        expect(compatibility).not.toHaveBeenCalled();
      } finally {
        await pool.query(`DROP TRIGGER IF EXISTS yana_test_switch_boundary_failure ON ${table}`);
        await pool.query('DROP FUNCTION IF EXISTS yana_test_switch_boundary_failure()');
      }
      if (failure === 'target') {
        const id = `SM-switch-rollback-${failure}`;
        const receipt = await pool.query('SELECT event_id FROM journey_inbound_events WHERE source_event_id=$1', [id]);
        const retried = await processNormalizedInboundMessage(normalizeInboundMessage({
          MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: 'Switch to restaurants',
        }), `corr-${id}`, true);
        expect(retried.canonicalEvent?.eventId).toBe(receipt.rows[0]?.event_id);
        expect((await hotel.getAuthoritative(traveller))?.lifecycleStatus).toBe('paused');
        expect((await restaurant.getAuthoritative(traveller))?.lifecycleStatus).toBe('active');
        expect((await events.findByUserId(traveller))?.eventId).toBe(receipt.rows[0]?.event_id);
        expect(compatibility).not.toHaveBeenCalled();
      }
    });
  }

  it('commits a validated destination change with a canonical workflow switch', async () => {
    const hotel = new HotelSearchSessionService(cache);
    const excursion = new ExcursionSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    initConversationControlPlane(new ConversationControlPlane({
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
        role: 'new_intent', intent: 'excursion_search', entities: { destination: 'Ella' }, confidence: .99,
        taskTransition: 'switch', suggestedAction: 'none', responseText: 'Let us discuss excursions in Ella.',
        destinationUpdate: { action: 'set', destinations: ['Ella'] },
      }) } }),
    }));
    const response = await processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: 'SM-switch-destination', From: traveller, To: 'whatsapp:+15550000000',
      Body: 'Switch to excursions in Ella',
    }), 'corr-switch-destination', true);
    expect((await hotel.getAuthoritative(traveller))?.lifecycleStatus).toBe('paused');
    expect((await excursion.getAuthoritative(traveller))?.criteria.destination).toBe('Ella');
    expect((await new PostgresConversationContinuationRepository().find(traveller, response.canonicalEvent!.conversationId))?.destinationContext?.current).toBe('Ella');
    expect((await events.findByUserId(traveller))?.eventId).toBe(response.canonicalEvent!.eventId);
  });

  for (const source of ['hotel', 'restaurant', 'excursion', 'logistics', 'itinerary'] as const) {
    for (const target of ['hotel', 'restaurant', 'excursion', 'logistics', 'itinerary'] as const) {
      if (source === target) continue;
      it(`atomically switches ${source} to a new ${target} draft through canonical processing`, async () => {
        const compatibility = vi.spyOn(ConversationControlPlane.prototype, 'transitionToDraftForEventlessCompatibility');
        const services = {
          hotel: new HotelSearchSessionService(cache), restaurant: new RestaurantSearchSessionService(cache),
          excursion: new ExcursionSearchSessionService(cache), logistics: new LogisticsSearchSessionService(cache),
          itinerary: new ItinerarySessionService(cache),
        };
        const intents = { hotel: 'hotel_search', restaurant: 'restaurant_search', excursion: 'excursion_search',
          logistics: 'logistics_request', itinerary: 'itinerary_plan' } as const;
        await services[source].saveAwaitingPreferences(traveller, {});
        const before = await services[source].getAuthoritative(traveller);
        initConversationControlPlane(new ConversationControlPlane({
          interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
            role: 'new_intent', intent: intents[target], entities: {}, confidence: .99,
            taskTransition: 'switch', suggestedAction: 'none', responseText: 'Let us discuss the new request.',
          }) } }),
        }));
        const id = `SM-matrix-${source}-${target}`;
        const response = await processNormalizedInboundMessage(normalizeInboundMessage({
          MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: `Switch to ${target === 'logistics' ? 'transport' : target}`,
        }), `corr-${id}`, true);
        expect(response.canonicalEvent).toBeDefined();
        const after = await services[source].getAuthoritative(traveller);
        const created = await services[target].getAuthoritative(traveller);
        expect(after?.id).toBe(before?.id);
        expect(after?.lifecycleStatus).toBe('paused');
        expect(created?.lifecycleStatus).toBe('active');
        expect((await events.findByUserId(traveller))?.eventId).toBe(response.canonicalEvent!.eventId);
        expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', [id])).rows[0]?.processing_status).toBe('accepted');
        expect(Number((await pool.query('SELECT conversation_revision FROM journey_event_checkpoints WHERE user_key=$1', [traveller])).rows[0]?.conversation_revision)).toBeGreaterThan(0);
        const audit = await pool.query('SELECT flow,lifecycle_status FROM journey_workflow_transitions WHERE user_key=$1', [traveller]);
        expect(audit.rows).toEqual(expect.arrayContaining([{ flow: source, lifecycle_status: 'paused' }, { flow: target, lifecycle_status: 'active' }]));
        expect(compatibility).not.toHaveBeenCalled();
        if (source === 'hotel' && target === 'restaurant') {
          const checkpointBeforeReplay = await new PostgresConversationContinuationRepository().find(traveller, response.canonicalEvent!.conversationId);
          const sourceRevisionBeforeReplay = after?.revision;
          await expect(processNormalizedInboundMessage(normalizeInboundMessage({
            MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: 'Switch to restaurant',
          }), `corr-${id}`, true)).rejects.toMatchObject({ code: 'DUPLICATE_EVENT' });
          expect((await services[target].getAuthoritative(traveller))?.revision).toBe(created?.revision);
          expect((await services[source].getAuthoritative(traveller))?.revision).toBe(sourceRevisionBeforeReplay);
          expect((await events.findByUserId(traveller))?.eventId).toBe(response.canonicalEvent!.eventId);
          expect((await new PostgresConversationContinuationRepository().find(traveller, response.canonicalEvent!.conversationId))?.revision).toBe(checkpointBeforeReplay?.revision);
          expect((await pool.query('SELECT count(*)::int AS count FROM journey_inbound_events WHERE source_event_id=$1 AND processing_status=$2', [id, 'accepted'])).rows[0].count).toBe(1);
          expect((await pool.query('SELECT flow,lifecycle_status FROM journey_workflow_transitions WHERE user_key=$1', [traveller])).rowCount).toBe(audit.rowCount);
          expect(compatibility).not.toHaveBeenCalled();
        }
      });
      it(`atomically resumes an existing ${target} workflow from ${source}`, async () => {
        const services = {
          hotel: new HotelSearchSessionService(cache), restaurant: new RestaurantSearchSessionService(cache),
          excursion: new ExcursionSearchSessionService(cache), logistics: new LogisticsSearchSessionService(cache),
          itinerary: new ItinerarySessionService(cache),
        };
        const intents = { hotel: 'hotel_search', restaurant: 'restaurant_search', excursion: 'excursion_search',
          logistics: 'logistics_request', itinerary: 'itinerary_plan' } as const;
        const savedCriteria = target === 'hotel' || target === 'restaurant' ? { location: 'Kandy' }
          : target === 'excursion' || target === 'logistics' ? { destination: 'Kandy' } : {};
        await services[target].saveAwaitingPreferences(traveller, savedCriteria);
        await setWorkflowLifecycleFixture(services[target], traveller, 'paused');
        const saved = await services[target].getAuthoritative(traveller);
        await services[source].saveAwaitingPreferences(traveller, {});
        const before = await services[source].getAuthoritative(traveller);
        initConversationControlPlane(new ConversationControlPlane({
          interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
            role: 'new_intent', intent: intents[target], entities: {}, confidence: .99,
            taskTransition: 'resume', suggestedAction: 'none', responseText: 'Let us resume the saved request.',
          }) } }),
        }));
        const id = `SM-resume-matrix-${source}-${target}`;
        const response = await processNormalizedInboundMessage(normalizeInboundMessage({
          MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: `Resume ${target === 'logistics' ? 'transport' : target}`,
        }), `corr-${id}`, true);
        expect((await services[source].getAuthoritative(traveller))?.lifecycleStatus).toBe('paused');
        expect((await services[source].getAuthoritative(traveller))?.id).toBe(before?.id);
        const restored = await services[target].getAuthoritative(traveller);
        expect(restored?.id).toBe(saved?.id);
        expect(restored?.lifecycleStatus).toBe('active');
        expect(restored?.criteria).toEqual(saved?.criteria);
        expect((await events.findByUserId(traveller))?.eventId).toBe(response.canonicalEvent!.eventId);
        expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', [id])).rows[0]?.processing_status).toBe('accepted');
        expect(Number((await pool.query('SELECT conversation_revision FROM journey_event_checkpoints WHERE user_key=$1', [traveller])).rows[0]?.conversation_revision)).toBeGreaterThan(0);
      });
    }
  }

  for (const flow of ['hotel', 'restaurant', 'excursion', 'logistics', 'itinerary'] as const) {
    it(`keeps ${flow} draft, pause, resume and audit in the caller transaction`, async () => {
      const service = flow === 'hotel' ? new HotelSearchSessionService(cache)
        : flow === 'restaurant' ? new RestaurantSearchSessionService(cache)
        : flow === 'excursion' ? new ExcursionSearchSessionService(cache)
        : flow === 'logistics' ? new LogisticsSearchSessionService(cache) : new ItinerarySessionService(cache);
      const criteria = flow === 'hotel' || flow === 'restaurant' ? { location: 'Colombo' }
        : flow === 'excursion' || flow === 'logistics' ? { destination: 'Galle' } : {};
      const cacheName = `${flow === 'itinerary' ? 'itinerary' : `${flow}-search`}:${traveller}`;
      await cache.setJson(cacheName, { marker: 'unchanged-before-commit' }, 60);
      const cacheBefore = await cache.getJson(cacheName);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await service.createDraftInTransaction(traveller, criteria, {}, client, null, coreWorkflowPermit(flow, 'create', { criteria }));
        expect(await service.getAuthoritative(traveller)).toBeNull();
        expect(await cache.getJson(cacheName)).toEqual(cacheBefore);
        expect(Number((await client.query('SELECT count(*) AS count FROM journey_workflow_transitions WHERE user_key=$1 AND flow=$2', [traveller, flow])).rows[0].count)).toBe(1);
        await expect(client.query('SELECT 1/0')).rejects.toThrow();
        await client.query('ROLLBACK');
        expect(await service.getAuthoritative(traveller)).toBeNull();
        expect(Number((await pool.query('SELECT count(*) AS count FROM journey_workflow_transitions WHERE user_key=$1 AND flow=$2', [traveller, flow])).rows[0].count)).toBe(0);
        await client.query('BEGIN');
        await service.createDraftInTransaction(traveller, criteria, {}, client, null, coreWorkflowPermit(flow, 'create', { criteria }));
        await client.query('COMMIT');
        const active = await service.getAuthoritative(traveller);
        expect(active?.lifecycleStatus).toBe('active');
        await client.query('BEGIN');
        await service.pauseInTransaction(traveller, active!.id, active!.revision ?? 0, client,
          coreWorkflowPermit(flow, 'pause', { session: active }));
        await expect(client.query('SELECT 1/0')).rejects.toThrow();
        await client.query('ROLLBACK');
        expect((await service.getAuthoritative(traveller))?.revision).toBe(active?.revision);
        expect(await cache.getJson(cacheName)).toEqual(cacheBefore);
        await client.query('BEGIN');
        const stale = { ...active, revision: (active!.revision ?? 0) + 1 };
        await expect(service.pauseInTransaction(traveller, active!.id, stale.revision, client,
          coreWorkflowPermit(flow, 'pause', { session: stale }))).rejects.toThrow();
        await service.pauseInTransaction(traveller, active!.id, active!.revision ?? 0, client,
          coreWorkflowPermit(flow, 'pause', { session: active }));
        const pausedAfterStage = { ...active, revision: (active!.revision ?? 0) + 1, lifecycleStatus: 'paused' };
        await service.resumeInTransaction(traveller, active!.id, pausedAfterStage.revision, client,
          coreWorkflowPermit(flow, 'resume', { session: pausedAfterStage }));
        expect((await service.getAuthoritative(traveller))?.revision).toBe(active?.revision);
        expect(await cache.getJson(cacheName)).toEqual(cacheBefore);
        expect(Number((await client.query('SELECT count(*) AS count FROM journey_workflow_transitions WHERE user_key=$1 AND flow=$2', [traveller, flow])).rows[0].count)).toBe(3);
        await expect(client.query('SELECT 1/0')).rejects.toThrow();
        await client.query('ROLLBACK');
        expect(Number((await pool.query('SELECT count(*) AS count FROM journey_workflow_transitions WHERE user_key=$1 AND flow=$2', [traveller, flow])).rows[0].count)).toBe(1);
        expect((await service.getAuthoritative(traveller))?.revision).toBe(active?.revision);
        expect((await service.getAuthoritative(traveller))?.lifecycleStatus).toBe('active');
        await client.query('BEGIN');
        await service.pauseInTransaction(traveller, active!.id, active!.revision ?? 0, client,
          coreWorkflowPermit(flow, 'pause', { session: active }));
        await client.query('COMMIT');
        const paused = await service.getAuthoritative(traveller);
        expect(paused?.id).toBe(active?.id);
        expect(paused?.lifecycleStatus).toBe('paused');
        await client.query('BEGIN');
        await service.resumeInTransaction(traveller, paused!.id, paused!.revision ?? 0, client,
          coreWorkflowPermit(flow, 'resume', { session: paused }));
        await expect(client.query('SELECT 1/0')).rejects.toThrow();
        await client.query('ROLLBACK');
        expect((await service.getAuthoritative(traveller))?.revision).toBe(paused?.revision);
        expect((await service.getAuthoritative(traveller))?.lifecycleStatus).toBe('paused');
        await client.query('BEGIN');
        await service.resumeInTransaction(traveller, paused!.id, paused!.revision ?? 0, client,
          coreWorkflowPermit(flow, 'resume', { session: paused }));
        await client.query('COMMIT');
        await service.invalidateAfterTransaction(traveller);
        const resumed = await service.getAuthoritative(traveller);
        expect(resumed?.id).toBe(active?.id);
        expect(resumed?.lifecycleStatus).toBe('active');
        expect(resumed!.revision).toBe((active!.revision ?? 0) + 2);
        expect(Number((await pool.query('SELECT count(*) AS count FROM journey_workflow_transitions WHERE user_key=$1 AND flow=$2', [traveller, flow])).rows[0].count)).toBe(3);
        const failingCache = { deleteKey: async () => { throw new Error('synthetic cache failure'); } } as unknown as StateStore;
        const failingService = flow === 'hotel' ? new HotelSearchSessionService(failingCache)
          : flow === 'restaurant' ? new RestaurantSearchSessionService(failingCache)
          : flow === 'excursion' ? new ExcursionSearchSessionService(failingCache)
          : flow === 'logistics' ? new LogisticsSearchSessionService(failingCache) : new ItinerarySessionService(failingCache);
        await expect(failingService.invalidateAfterTransaction(traveller)).rejects.toThrow('synthetic cache failure');
        expect((await service.getAuthoritative(traveller))?.revision).toBe(resumed?.revision);
      } finally { await client.query('ROLLBACK').catch(() => undefined); client.release(); }
    });
  }

  it('stages restaurant resume criteria and lifecycle on one caller transaction', async () => {
    const restaurant = new RestaurantSearchSessionService(cache);
    await restaurant.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    await setWorkflowLifecycleFixture(restaurant, traveller, 'paused');
    const before = await restaurant.getAuthoritative(traveller);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await restaurant.applyResumeCriteriaInTransaction(traveller, before!.id, before!.revision ?? 0, { location: 'Galle' }, client,
        coreWorkflowPermit('restaurant', 'resume', { session: before, criteria: { location: 'Galle' }, claimOperation: 'update' }));
      const afterCriteriaRollback = { ...before, revision: (before!.revision ?? 0) + 1 };
      await restaurant.resumeInTransaction(traveller, before!.id, afterCriteriaRollback.revision, client,
        coreWorkflowPermit('restaurant', 'resume', { session: afterCriteriaRollback }));
      expect((await restaurant.getAuthoritative(traveller))?.criteria.location).toBe('Colombo');
      await client.query('ROLLBACK');
      expect((await restaurant.getAuthoritative(traveller))?.lifecycleStatus).toBe('paused');
      await client.query('BEGIN');
      await restaurant.applyResumeCriteriaInTransaction(traveller, before!.id, before!.revision ?? 0, { location: 'Galle' }, client,
        coreWorkflowPermit('restaurant', 'resume', { session: before, criteria: { location: 'Galle' }, claimOperation: 'update' }));
      const afterCriteriaCommit = { ...before, revision: (before!.revision ?? 0) + 1 };
      await restaurant.resumeInTransaction(traveller, before!.id, afterCriteriaCommit.revision, client,
        coreWorkflowPermit('restaurant', 'resume', { session: afterCriteriaCommit }));
      await client.query('COMMIT');
      await restaurant.invalidateAfterTransaction(traveller);
      const after = await restaurant.getAuthoritative(traveller);
      expect(after?.criteria.location).toBe('Galle');
      expect(after?.lifecycleStatus).toBe('active');
      expect(after?.id).toBe(before?.id);
    } finally { await client.query('ROLLBACK').catch(() => undefined); client.release(); }
  });

  it('reclaims an expired production receipt and fences its former worker', async () => {
    const prior = inbound('SM-expired-claim-prior', 'I am considering Colombo');
    await events.saveAccepted(prior, prior.payload, prior.metadata);
    const hotel = new HotelSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    const original = inbound('SM-expired-claim-hotel', 'Change the hotel destination to Ella');
    const oldClaim = await events.receive(original, original.payload, original.metadata);
    expect(oldClaim.claimId).toBeTruthy();
    await pool.query("UPDATE journey_inbound_events SET processing_lease_until=NOW()-INTERVAL '1 second' WHERE event_id=$1", [original.eventId]);
    let formerFenced = false;
    initConversationControlPlane(new ConversationControlPlane({
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => {
        const stale = await events.saveAccepted(original, original.payload,
          { ...original.metadata, processingClaimId: oldClaim.claimId! });
        expect(stale).toBe(false);
        expect((await events.findByUserId(traveller))?.eventId).toBe(prior.eventId);
        formerFenced = true;
        return { role: 'change_existing_criteria', intent: 'hotel_search', entities: { location: 'Ella' }, confidence: .95,
          taskTransition: 'continue', suggestedAction: 'none', responseText: 'I will change the hotel destination.',
          destinationUpdate: { action: 'set', destinations: ['Ella'] } };
      } } }),
    }));
    const response = await processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: 'SM-expired-claim-hotel', From: traveller, To: 'whatsapp:+15550000000',
      Body: 'Change the hotel destination to Ella',
    }), 'corr-expired-claim-hotel', true);
    expect(formerFenced).toBe(true);
    expect(response.reply).toContain('change the hotel destination');
    expect((await hotel.getAuthoritative(traveller))?.criteria.location).toBe('Ella');
    const rows = await pool.query('SELECT event_id,processing_status,processing_claim_id FROM journey_inbound_events WHERE source_event_id=$1', ['SM-expired-claim-hotel']);
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]).toMatchObject({ event_id: original.eventId, processing_status: 'accepted', processing_claim_id: null });
  });

  it('records an invalid semantic proposal as rejected without accepting the event', async () => {
    initConversationControlPlane(new ConversationControlPlane({
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => {
        throw new LLMServiceError('synthetic invalid output', 'INVALID_WORKFLOW_OUTPUT', false);
      } } }),
    }));
    const message = normalizeInboundMessage({ MessageSid: 'SM-production-invalid-proposal',
      From: traveller, To: 'whatsapp:+15550000000', Body: 'Find a hotel' });
    const response = await processNormalizedInboundMessage(message, 'corr-production-invalid-proposal', true);
    expect(response.reply).toBeTruthy();
    expect(await events.findByUserId(traveller)).toBeNull();
    const saved = await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1',
      ['SM-production-invalid-proposal']);
    expect(saved.rows[0]?.processing_status).toBe('rejected');
  });

  it('persists a subsequent clarification without advancing its prior accepted checkpoint', async () => {
    const prior = inbound('SM-production-prior-clarification', 'I am exploring Sri Lanka');
    await events.saveAccepted(prior, prior.payload, prior.metadata);
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
        role: 'new_intent', intent: 'restaurant_search', entities: {}, confidence: .95,
        suggestedAction: 'clarify', clarificationRequired: true,
        responseText: 'Which dining area would you prefer?',
        followUpQuestion: { text: 'Which dining area would you prefer?', expectedAnswerType: 'location' },
      }) } }),
    }));
    const response = await processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: 'SM-production-later-clarification', From: traveller, To: 'whatsapp:+15550000000', Body: 'Restaurants',
    }), 'corr-production-later-clarification', true);
    expect(response.reply).toContain('?');
    expect((await events.findByUserId(traveller))?.eventId).toBe(prior.eventId);
    expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1',
      ['SM-production-later-clarification'])).rows[0]?.processing_status).toBe('clarification');
    expect(await continuation.load(response.canonicalEvent!)).toMatchObject({ acceptedEventId: prior.eventId, revision: 1 });
  });

  it('retains a retryable receipt on a model timeout and reuses it on retry', async () => {
    let calls = 0;
    initConversationControlPlane(new ConversationControlPlane({
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => {
        calls += 1;
        if (calls === 1) throw new LLMServiceError('synthetic timeout', 'PROVIDER_TIMEOUT', true);
        return { role: 'question_or_faq', intent: 'general_inquiry', entities: {}, confidence: .95,
          suggestedAction: 'none', responseText: 'I can help you explore.' };
      } } }),
    }));
    const message = normalizeInboundMessage({ MessageSid: 'SM-production-timeout-retry',
      From: traveller, To: 'whatsapp:+15550000000', Body: 'What can I explore?' });
    const first = await processNormalizedInboundMessage(message, 'corr-production-timeout', true);
    expect(first.reply).toBeTruthy();
    expect(await events.findByUserId(traveller)).toBeNull();
    const receipt = await pool.query('SELECT event_id,processing_status FROM journey_inbound_events WHERE source_event_id=$1', ['SM-production-timeout-retry']);
    expect(receipt.rows[0]?.processing_status).toBe('retryable');
    const second = await processNormalizedInboundMessage(message, 'corr-production-retry', true);
    expect(second.reply).toContain('explore');
    const after = await pool.query('SELECT event_id,processing_status FROM journey_inbound_events WHERE source_event_id=$1', ['SM-production-timeout-retry']);
    expect(after.rows).toHaveLength(1);
    expect(after.rows[0]).toEqual({ event_id: receipt.rows[0].event_id, processing_status: 'accepted' });
    expect((await events.findByUserId(traveller))?.eventId).toBe(receipt.rows[0].event_id);
  });

  it('persists a first-turn clarification without accepting the receipt', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
        role: 'new_intent', intent: 'restaurant_search', entities: {}, confidence: .95,
        suggestedAction: 'clarify', clarificationRequired: true,
        responseText: 'Which dining area would you prefer?',
        followUpQuestion: { text: 'Which dining area would you prefer?', expectedAnswerType: 'location' },
      }) } }),
    }));
    const message = normalizeInboundMessage({ MessageSid: 'SM-first-production-clarification',
      From: traveller, To: 'whatsapp:+15550000000', Body: 'Restaurants' });
    const response = await processNormalizedInboundMessage(message, 'corr-first-production-clarification', true);
    expect(response.reply).toContain('?');
    expect(await events.findByUserId(traveller)).toBeNull();
    expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1',
      ['SM-first-production-clarification'])).rows[0]?.processing_status).toBe('clarification');
    expect(await continuation.load(response.canonicalEvent!)).toMatchObject({ acceptedEventId: null, revision: 1 });
    await expect(processNormalizedInboundMessage(message, 'corr-first-production-duplicate', true)).rejects.toMatchObject({ code: 'DUPLICATE_EVENT' });
    expect((await pool.query('SELECT count(*)::int AS total FROM journey_inbound_events WHERE source_event_id=$1',
      ['SM-first-production-clarification'])).rows[0].total).toBe(1);
  });

  it('receives before interpretation and atomically accepts a hotel correction', async () => {
    const prior = inbound('SM-production-atomic-prior', 'I am considering Colombo');
    await events.saveAccepted(prior, prior.payload, prior.metadata);
    const hotel = new HotelSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    const before = await hotel.getAuthoritative(traveller);
    let inspected = false;
    initConversationControlPlane(new ConversationControlPlane({
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => {
        const receipt = await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', ['SM-production-atomic-hotel']);
        expect(receipt.rows[0]?.processing_status).toBe('received');
        expect((await events.findByUserId(traveller))?.eventId).toBe(prior.eventId);
        inspected = true;
        return { role: 'change_existing_criteria', intent: 'hotel_search', entities: { location: 'Ella' }, confidence: .95,
          taskTransition: 'continue', suggestedAction: 'none', responseText: 'I will change the hotel destination.',
          destinationUpdate: { action: 'set', destinations: ['Ella'] } };
      } } }),
    }));
    const message = normalizeInboundMessage({
      MessageSid: 'SM-production-atomic-hotel', From: traveller, To: 'whatsapp:+15550000000',
      Body: 'Change the hotel destination to Ella',
    });
    const response = await processNormalizedInboundMessage(message, 'corr-production-atomic-hotel', true);
    expect(inspected).toBe(true);
    expect(response.reply).toContain('change the hotel destination');
    expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', ['SM-production-atomic-hotel'])).rows[0]?.processing_status).toBe('accepted');
    expect((await events.findByUserId(traveller))?.sourceEventId).toBe('SM-production-atomic-hotel');
    const after = await hotel.getAuthoritative(traveller);
    expect(after?.id).toBe(before?.id);
    expect(after?.criteria.location).toBe('Ella');
    expect(after!.revision).toBeGreaterThan(before!.revision!);
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    expect((await continuation.load(response.canonicalEvent!))?.destinationContext?.current).toBe('Ella');
    await expect(processNormalizedInboundMessage(message, 'corr-production-atomic-duplicate', true))
      .rejects.toMatchObject({ code: 'DUPLICATE_EVENT' });
    expect((await hotel.getAuthoritative(traveller))?.revision).toBe(after?.revision);
    expect((await pool.query('SELECT count(*)::int AS total FROM journey_inbound_events WHERE source_event_id=$1',
      ['SM-production-atomic-hotel'])).rows[0].total).toBe(1);
  });

  it('keeps historical accepted checkpoint rows valid when adding the first-turn anchor', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`CREATE TEMP TABLE journey_event_checkpoints (
        user_key text primary key, event_id uuid not null, source_event_id text not null,
        idempotency_key text not null, correlation_id text not null, channel text not null,
        event_type text not null, session_id text not null, occurred_at timestamptz not null,
        received_at timestamptz not null, accepted_at timestamptz not null default now()
      ) ON COMMIT DROP`);
      await client.query(`INSERT INTO journey_event_checkpoints
        (user_key,event_id,source_event_id,idempotency_key,correlation_id,channel,event_type,session_id,occurred_at,received_at)
        VALUES ('legacy','00000000-0000-4000-8000-000000000001','old','key','corr','whatsapp','text','session',now(),now())`);
      await client.query(readFileSync(new URL('../db/migrations/034_conversation_without_accepted_event.sql', import.meta.url), 'utf8'));
      expect((await client.query("SELECT event_id,accepted_at FROM journey_event_checkpoints WHERE user_key='legacy'")).rows[0])
        .toMatchObject({ event_id: '00000000-0000-4000-8000-000000000001' });
      await client.query("INSERT INTO journey_event_checkpoints (user_key,accepted_at) VALUES ('first-turn',NULL)");
      await expect(client.query("INSERT INTO journey_event_checkpoints (user_key) VALUES ('invalid')")).rejects.toThrow();
    } finally { await client.query('ROLLBACK'); client.release(); }
  });

  it('fences first and subsequent clarification without advancing the accepted event', async () => {
    const checkpoint = new PostgresConversationContinuationRepository();
    const first = inbound('SM-first-unaccepted-question', 'Where can I explore?');
    const firstReceipt = await events.receive(first, first.payload, first.metadata);
    const question = { topic: 'excursion', pendingQuestion: { text: 'Which area?', expectedAnswerType: 'location' }, outboundQuestion: null };
    const continuation = new ConversationContinuationService(checkpoint, cache);
    const saved = await continuation.recordUnaccepted({ ...first, metadata: { ...first.metadata, processingClaimId: firstReceipt.claimId! } }, null, 0, question, 'clarification');
    expect(saved).toMatchObject({ acceptedEventId: null, revision: 1, pendingQuestion: question.pendingQuestion });
    expect(await cache.getJson(cacheKey)).toMatchObject({ revision: 1, pendingQuestion: question.pendingQuestion });
    expect(await events.findByUserId(traveller)).toBeNull();
    expect(await checkpoint.saveUnaccepted(traveller, first.conversationId, first.eventId, null, 0, question, 'clarification')).toBeNull();
    const accepted = inbound('SM-first-accepted-event', 'Colombo');
    await events.saveAccepted(accepted, accepted.payload, accepted.metadata);
    expect((await events.findByUserId(traveller))?.eventId).toBe(accepted.eventId);
    const second = inbound('SM-subsequent-unaccepted-question', 'Which one?');
    const secondReceipt = await events.receive(second, second.payload, second.metadata);
    expect(await checkpoint.saveUnaccepted(traveller, second.conversationId, second.eventId, accepted.eventId, 0, question, 'clarification', secondReceipt.claimId)).toBeNull();
    const revised = await checkpoint.saveUnaccepted(traveller, second.conversationId, second.eventId, accepted.eventId, 1, question, 'clarification', secondReceipt.claimId);
    expect(revised).toMatchObject({ acceptedEventId: accepted.eventId, revision: 2 });
    expect((await events.findByUserId(traveller))?.eventId).toBe(accepted.eventId);
    const third = inbound('SM-rollback-unaccepted-question', 'Another question');
    const thirdReceipt = await events.receive(third, third.payload, third.metadata);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      expect(await checkpoint.saveUnaccepted(traveller, third.conversationId, third.eventId, accepted.eventId, 2, question, 'clarification', thirdReceipt.claimId, client)).not.toBeNull();
      await client.query('ROLLBACK');
    } finally { client.release(); }
    expect((await checkpoint.find(traveller, third.conversationId))?.revision).toBe(2);
    expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE event_id=$1', [third.eventId])).rows[0]?.processing_status).toBe('received');
  });

  it('preserves the accepted destination while persisting a retryable continuation on a later receipt', async () => {
    const checkpoint = new PostgresConversationContinuationRepository();
    const accepted = inbound('SM-context-before-model-failure', 'We are going to Mirissa');
    await events.saveAccepted(accepted, accepted.payload, accepted.metadata);
    const destination = { current: 'Mirissa', comparisons: [], sourceEventId: accepted.eventId };
    expect(await checkpoint.commitDestination(traveller, accepted.conversationId, accepted.eventId, 0, destination))
      .toMatchObject({ destinationContext: destination, revision: 1 });

    const failed = inbound('SM-context-model-failure', 'Can you make a day plan?');
    const receipt = await events.receive(failed, failed.payload, failed.metadata);
    const retryable = await checkpoint.saveUnaccepted(traveller, failed.conversationId, failed.eventId,
      accepted.eventId, 1, { topic: 'explore', pendingQuestion: {
        text: 'What day would you like the plan for?', expectedAnswerType: 'date',
      }, outboundQuestion: null }, 'retryable', receipt.claimId);

    expect(retryable).toMatchObject({ acceptedEventId: accepted.eventId, revision: 2,
      destinationContext: destination, topic: 'explore', pendingQuestion: {
        expectedAnswerType: 'date',
      } });
    expect((await events.findByUserId(traveller))?.eventId).toBe(accepted.eventId);
    expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE event_id=$1',
      [failed.eventId])).rows[0]?.processing_status).toBe('retryable');
  });

  it('retains one receipt and rolls back transactional acceptance on PostgreSQL', async () => {
    const received = inbound('SM-lifecycle-receipt', 'Change my hotel destination to Ella');
    const first = await events.receive(received, received.payload, received.metadata);
    expect(first).toMatchObject({ eventId: received.eventId, status: 'received', inserted: true, claimId: expect.any(String) });
    expect(await events.findByUserId(traveller)).toBeNull();
    const duplicate = inbound('SM-lifecycle-receipt', 'Change my hotel destination to Ella');
    expect(await events.receive(duplicate, duplicate.payload, duplicate.metadata))
      .toEqual({ eventId: received.eventId, status: 'received', inserted: false });
    expect(await events.markOutcome(received.eventId, 'retryable', first.claimId)).toBe(true);
    const claims = await Promise.all([
      events.claimRetry(received.eventId, received.userId, received.idempotencyKey),
      events.claimRetry(received.eventId, received.userId, received.idempotencyKey),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await events.markOutcome(received.eventId, 'rejected', first.claimId)).toBe(false);
    expect(await events.saveAccepted(received, received.payload,
      { ...received.metadata, processingClaimId: first.claimId! })).toBe(false);
    const claimedMetadata = { ...received.metadata, processingClaimId: claims.find(Boolean)! };
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      expect(await events.saveAccepted(received, received.payload, claimedMetadata, client)).toBe(true);
      await client.query('ROLLBACK');
      expect(await events.findByUserId(traveller)).toBeNull();
      const status = await pool.query('SELECT processing_status FROM journey_inbound_events WHERE event_id=$1', [received.eventId]);
      expect(status.rows[0]?.processing_status).toBe('received');
      await client.query('BEGIN');
      expect(await events.saveAccepted(received, received.payload, claimedMetadata, client)).toBe(true);
      await client.query('COMMIT');
      expect((await events.findByUserId(traveller))?.eventId).toBe(received.eventId);
      const accepted = await pool.query('SELECT processing_status FROM journey_inbound_events WHERE event_id=$1', [received.eventId]);
      expect(accepted.rows[0]?.processing_status).toBe('accepted');
    } finally { await client.query('ROLLBACK').catch(() => undefined); client.release(); }
  });

  it('rejects an expired claim even when its transaction began before expiry', async () => {
    const received = inbound('SM-lease-expired-in-transaction', 'Change my hotel destination to Ella');
    const receipt = await events.receive(received, received.payload, received.metadata);
    await pool.query("UPDATE journey_inbound_events SET processing_lease_until=clock_timestamp()+interval '200 milliseconds' WHERE event_id=$1", [received.eventId]);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT now(), pg_sleep(0.4)');
      expect(await events.saveAccepted(received, received.payload,
        { ...received.metadata, processingClaimId: receipt.claimId! }, client)).toBe(false);
      await client.query('ROLLBACK');
      expect(await events.findByUserId(traveller)).toBeNull();
      expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE event_id=$1',
        [received.eventId])).rows[0]?.processing_status).toBe('received');
    } finally { await client.query('ROLLBACK').catch(() => undefined); client.release(); }
  });

  it('preserves historical accepted events when adding lifecycle status', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('CREATE TEMP TABLE journey_inbound_events (event_id integer PRIMARY KEY) ON COMMIT DROP');
      await client.query('INSERT INTO journey_inbound_events (event_id) VALUES (1)');
      const migration = readFileSync(new URL('../db/migrations/033_journey_event_lifecycle.sql', import.meta.url), 'utf8');
      await client.query(migration);
      const legacy = await client.query('SELECT processing_status FROM journey_inbound_events WHERE event_id=1');
      expect(legacy.rows[0].processing_status).toBe('accepted');
      await client.query("INSERT INTO journey_inbound_events (event_id, processing_status) VALUES (2, 'received')");
      const receipt = await client.query('SELECT processing_status FROM journey_inbound_events WHERE event_id=2');
      expect(receipt.rows[0].processing_status).toBe('received');
      await expect(client.query("UPDATE journey_inbound_events SET processing_status='unknown' WHERE event_id=2"))
        .rejects.toThrow();
    } finally { await client.query('ROLLBACK'); client.release(); }
  });

  it('allows the caller to commit or roll back event acceptance with hotel and destination writes', async () => {
    const hotel = new HotelSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    const original = (await hotel.getAuthoritative(traveller))!;
    const previous = inbound('SM-accept-transaction-previous', 'I am staying in Colombo');
    await events.saveAccepted(previous, previous.payload, previous.metadata);
    const event = inbound('SM-accept-transaction-new', 'Change my hotel destination to Ella');
    const checkpoint = new PostgresConversationContinuationRepository();
    const prior = (await checkpoint.find(traveller, event.conversationId))!;
    const hotels = new PostgresHotelSearchSessionRepository();
    const client = await pool.connect();
    const write = async () => {
      expect(await events.saveAccepted(event, event.payload, event.metadata, client)).toBe(true);
      await hotels.upsert({ ...original, criteria: { ...original.criteria, location: 'Ella' },
        normalizedCriteria: { ...original.normalizedCriteria, location: 'Ella' } }, original.revision ?? 0, client);
      expect(await checkpoint.commitDestination(traveller, event.conversationId, event.eventId, prior.revision,
        { current: 'Ella', comparisons: [], sourceEventId: event.eventId }, client)).not.toBeNull();
    };
    try {
      await client.query('BEGIN');
      await write();
      await client.query('ROLLBACK');
      expect((await events.findByUserId(traveller))?.eventId).toBe(previous.eventId);
      expect((await hotel.getAuthoritative(traveller))?.criteria.location).toBe('Colombo');
      expect((await checkpoint.find(traveller, event.conversationId))?.destinationContext).toBeNull();
      expect((await pool.query('SELECT event_id FROM journey_inbound_events WHERE event_id=$1', [event.eventId])).rowCount).toBe(0);
      await client.query('BEGIN');
      await write();
      await client.query('COMMIT');
      expect((await events.findByUserId(traveller))?.eventId).toBe(event.eventId);
      expect((await hotel.getAuthoritative(traveller))?.criteria.location).toBe('Ella');
      expect((await checkpoint.find(traveller, event.conversationId))?.destinationContext?.current).toBe('Ella');
    } finally { await client.query('ROLLBACK').catch(() => undefined); client.release(); }
  });

  it('rejects an older event without persisting it when a newer checkpoint wins', async () => {
    const previous = inbound('SM-checkpoint-newer', 'A previous request');
    await events.saveAccepted(previous, previous.payload, previous.metadata);
    await pool.query('UPDATE journey_event_checkpoints SET last_sequence=$2 WHERE user_key=$1',
      [traveller, '9223372036854775807']);
    initConversationControlPlane(new ConversationControlPlane({
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
        role: 'question_or_faq', intent: 'general_inquiry', entities: {}, confidence: .95,
        suggestedAction: 'none', responseText: 'I can help with that.',
      }) } }),
    }));
    const response = await processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: 'SM-checkpoint-stale', From: traveller, To: 'whatsapp:+15550000000',
      Body: 'Change the hotel destination to Ella',
    }), 'corr-checkpoint-stale', true);
    expect(response.reply).toContain('out of date');
    const inserted = await pool.query('SELECT processing_status FROM journey_inbound_events WHERE user_key=$1 AND source_event_id=$2',
      [traveller, 'SM-checkpoint-stale']);
    expect(inserted.rows[0]?.processing_status).toBe('rejected');
    expect((await events.findByUserId(traveller))?.eventId).toBe(previous.eventId);
  });

  it('can roll back or commit a hotel-to-excursion lifecycle and destination in one database transaction', async () => {
    const hotel = new HotelSearchSessionService(cache);
    const excursion = new ExcursionSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    await excursion.saveAwaitingPreferences(traveller, { destination: 'Sigiriya' });
    await setWorkflowLifecycleFixture(excursion, traveller, 'paused');
    const oldHotel = await hotel.getAuthoritative(traveller);
    const oldExcursion = await excursion.getAuthoritative(traveller);
    expect(oldHotel?.lifecycleStatus).toBe('active');
    expect(oldExcursion?.lifecycleStatus).toBe('paused');
    const event = inbound('SM-shared-switch-transaction', 'Switch to excursions in Ella');
    await events.saveAccepted(event, event.payload, event.metadata);
    const checkpoints = new PostgresConversationContinuationRepository();
    const prior = await checkpoints.find(traveller, event.conversationId);
    const hotels = new PostgresHotelSearchSessionRepository();
    const excursions = new PostgresExcursionSearchSessionRepository();
    const client = await pool.connect();
    const write = async () => {
      await hotels.upsert({ ...oldHotel!, lifecycleStatus: 'paused' }, oldHotel!.revision ?? 0, client);
      await excursions.upsert({ ...oldExcursion!, lifecycleStatus: 'active',
        criteria: { ...oldExcursion!.criteria, destination: 'Ella' },
        normalizedCriteria: { ...oldExcursion!.normalizedCriteria, destination: 'Ella' } }, oldExcursion!.revision ?? 0, client);
      expect(await checkpoints.commitDestination(traveller, event.conversationId, event.eventId, prior!.revision,
        { current: 'Ella', comparisons: [], sourceEventId: event.eventId }, client)).not.toBeNull();
    };
    try {
      await client.query('BEGIN');
      await write();
      await client.query('ROLLBACK');
      expect((await hotel.getAuthoritative(traveller))?.lifecycleStatus).toBe('active');
      expect((await excursion.getAuthoritative(traveller))?.lifecycleStatus).toBe('paused');
      expect((await checkpoints.find(traveller, event.conversationId))?.destinationContext).toBeNull();
      await client.query('BEGIN');
      await write();
      await client.query('COMMIT');
      expect((await hotel.getAuthoritative(traveller))?.lifecycleStatus).toBe('paused');
      expect((await excursion.getAuthoritative(traveller))?.lifecycleStatus).toBe('active');
      expect((await excursion.getAuthoritative(traveller))?.criteria.destination).toBe('Ella');
      expect((await checkpoints.find(traveller, event.conversationId))?.destinationContext?.current).toBe('Ella');
    } finally { await client.query('ROLLBACK').catch(() => undefined); client.release(); }
  });
  it('commits only one competing hotel and destination transaction at the same revisions', async () => {
    const hotel = new HotelSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    const original = await hotel.getAuthoritative(traveller);
    const event = inbound('SM-concurrent-shared-transaction', 'Change the hotel destination');
    await events.saveAccepted(event, event.payload, event.metadata);
    const checkpoints = new PostgresConversationContinuationRepository();
    const prior = await checkpoints.find(traveller, event.conversationId);
    expect(original).not.toBeNull();
    expect(prior).not.toBeNull();
    const repository = new PostgresHotelSearchSessionRepository();
    const attempt = async (location: string) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const replacement = { ...original!, criteria: { ...original!.criteria, location },
          normalizedCriteria: { ...original!.normalizedCriteria, location }, updatedAt: new Date().toISOString() };
        await repository.upsert(replacement, original!.revision ?? 0, client);
        const saved = await checkpoints.commitDestination(traveller, event.conversationId, event.eventId,
          prior!.revision, { current: location, comparisons: [], sourceEventId: event.eventId }, client);
        if (!saved) throw new Error('Stale checkpoint');
        await client.query('COMMIT');
        return { location, status: 'committed' };
      } catch (error) {
        await client.query('ROLLBACK');
        return { location, status: error instanceof Error ? error.name : 'unknown' };
      } finally { client.release(); }
    };
    const outcomes = await Promise.all([attempt('Ella'), attempt('Galle')]);
    const winners = outcomes.filter((value) => value.status === 'committed');
    expect(winners).toHaveLength(1);
    expect(outcomes.filter((value) => value.status === 'PersistenceError')).toHaveLength(1);
    expect((await hotel.getAuthoritative(traveller))?.criteria.location).toBe(winners[0].location);
    expect((await checkpoints.find(traveller, event.conversationId))?.destinationContext?.current).toBe(winners[0].location);
  });
  it('preserves a concurrent workflow update when notification settings change', async () => {
    const hotel = new HotelSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    const before = await hotel.getAuthoritative(traveller);
    const user = await pool.query('SELECT user_id FROM users WHERE phone_number=$1', [phone]);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await hotel.applyCriteriaPatchInTransaction(traveller, before!.revision ?? 0, { location: 'Ella' }, client,
        coreWorkflowPermit('hotel', 'update', { session: before, criteria: { location: 'Ella' } }));
      const settings = new UserRepository().updatePreferences(user.rows[0].user_id,
        { notificationPreferences: { booking: true } });
      expect(await Promise.race([settings.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100))])).toBe(false);
      await client.query('COMMIT');
      await settings;
      expect((await hotel.getAuthoritative(traveller))?.criteria.location).toBe('Ella');
      const preferences = await pool.query('SELECT notification_preferences FROM user_preferences WHERE user_id=$1', [user.rows[0].user_id]);
      expect(preferences.rows[0].notification_preferences.booking).toBe(true);
      expect(preferences.rows[0].notification_preferences.yanaHotelSearchSessions).toBeDefined();
      await expect(new UserRepository().updatePreferences(user.rows[0].user_id,
        { notificationPreferences: { yanaHotelSearchSessions: true } })).rejects.toThrow('Reserved notification preference key');
      expect((await hotel.getAuthoritative(traveller))?.criteria.location).toBe('Ella');
    } finally { await client.query('ROLLBACK').catch(() => undefined); client.release(); }
  });

  for (const kind of ['hotel', 'logistics', 'excursion'] as const) {
    it(`reads staged ${kind} criteria through the caller-owned transaction`, async () => {
      const service = kind === 'hotel' ? new HotelSearchSessionService(cache)
        : kind === 'logistics' ? new LogisticsSearchSessionService(cache) : new ExcursionSearchSessionService(cache);
      const key = kind === 'hotel' ? 'location' : 'destination';
      await service.saveAwaitingPreferences(traveller, { [key]: 'Colombo' });
      const original = await service.getAuthoritative(traveller);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await service.applyCriteriaPatchInTransaction(traveller, original!.revision ?? 0, { [key]: 'Galle' }, client,
          coreWorkflowPermit(kind, 'update', { session: original, criteria: { [key]: 'Galle' } }));
        const updated = { ...original, revision: (original!.revision ?? 0) + 1,
          criteria: { ...original!.criteria, [key]: 'Galle' }, collectedFields: { ...original!.criteria, [key]: 'Galle' } };
        await service.applyCriteriaPatchInTransaction(traveller, updated.revision, { [key]: 'Ella' }, client,
          coreWorkflowPermit(kind, 'update', { session: updated, criteria: { [key]: 'Ella' } }));
        await client.query('ROLLBACK');
        expect((await service.getAuthoritative(traveller))?.criteria[key]).toBe('Colombo');
      } finally { await client.query('ROLLBACK').catch(() => undefined); client.release(); }
    });
  }

  it('can commit or roll back transport criteria and destination on one PostgreSQL transaction', async () => {
    const logistics = new LogisticsSearchSessionService(cache);
    await logistics.saveAwaitingPreferences(traveller, { pickupLocation: 'Colombo', destination: 'Galle' });
    const original = await logistics.getAuthoritative(traveller);
    expect(original).not.toBeNull();
    const event = inbound('SM-shared-transport-transaction', 'Change my transport destination to Ella');
    await events.saveAccepted(event, event.payload, event.metadata);
    const checkpoints = new PostgresConversationContinuationRepository();
    const prior = await checkpoints.find(traveller, event.conversationId);
    expect(prior).not.toBeNull();
    const repository = new PostgresLogisticsSearchSessionRepository();
    const replacement = { ...original!, criteria: { ...original!.criteria, destination: 'Ella' },
      normalizedCriteria: { ...original!.normalizedCriteria, destination: 'Ella' }, updatedAt: new Date().toISOString() };
    const destination = { current: 'Ella', comparisons: [], sourceEventId: event.eventId };
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await repository.upsert(replacement, original!.revision ?? 0, client);
      expect(await checkpoints.commitDestination(traveller, event.conversationId, event.eventId,
        prior!.revision, destination, client)).not.toBeNull();
      await client.query('ROLLBACK');
      expect((await logistics.getAuthoritative(traveller))?.criteria.destination).toBe('Galle');
      expect((await checkpoints.find(traveller, event.conversationId))?.destinationContext).toBeNull();

      await client.query('BEGIN');
      await repository.upsert(replacement, original!.revision ?? 0, client);
      expect(await checkpoints.commitDestination(traveller, event.conversationId, event.eventId,
        prior!.revision, destination, client)).not.toBeNull();
      await client.query('COMMIT');
      expect((await logistics.getAuthoritative(traveller))?.criteria.destination).toBe('Ella');
      expect((await checkpoints.find(traveller, event.conversationId))?.destinationContext?.current).toBe('Ella');
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });
  it('can commit or roll back a hotel session and destination on one PostgreSQL transaction', async () => {
    const hotel = new HotelSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    const original = await hotel.getAuthoritative(traveller);
    expect(original).not.toBeNull();
    const event = inbound('SM-shared-transaction', 'Change the hotel destination to Ella');
    await events.saveAccepted(event, event.payload, event.metadata);
    const checkpoints = new PostgresConversationContinuationRepository();
    const prior = await checkpoints.find(traveller, event.conversationId);
    expect(prior).not.toBeNull();
    const repository = new PostgresHotelSearchSessionRepository();
    const replacement = { ...original!, criteria: { ...original!.criteria, location: 'Ella' },
      normalizedCriteria: { ...original!.normalizedCriteria, location: 'Ella' }, updatedAt: new Date().toISOString() };
    const destination = { current: 'Ella', comparisons: [], sourceEventId: event.eventId };
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await repository.upsert(replacement, original!.revision ?? 0, client);
      expect(await checkpoints.commitDestination(traveller, event.conversationId, event.eventId,
        prior!.revision, destination, client)).not.toBeNull();
      await client.query('ROLLBACK');
      expect((await hotel.getAuthoritative(traveller))?.criteria.location).toBe('Colombo');
      expect((await checkpoints.find(traveller, event.conversationId))?.destinationContext).toBeNull();

      // A rejected checkpoint revision must roll back the already-staged
      // workflow change rather than leaving either half committed.
      await client.query('BEGIN');
      await repository.upsert(replacement, original!.revision ?? 0, client);
      expect(await checkpoints.commitDestination(traveller, event.conversationId, event.eventId,
        prior!.revision + 1, destination, client)).toBeNull();
      await client.query('ROLLBACK');
      expect((await hotel.getAuthoritative(traveller))?.criteria.location).toBe('Colombo');
      expect((await checkpoints.find(traveller, event.conversationId))?.destinationContext).toBeNull();

      // A stale workflow revision must leave the checkpoint untouched.
      await client.query('BEGIN');
      await expect(repository.upsert(replacement, (original!.revision ?? 0) + 1, client)).rejects.toThrow();
      await client.query('ROLLBACK');
      expect((await checkpoints.find(traveller, event.conversationId))?.destinationContext).toBeNull();

      await client.query('BEGIN');
      await repository.upsert(replacement, original!.revision ?? 0, client);
      expect(await checkpoints.commitDestination(traveller, event.conversationId, event.eventId,
        prior!.revision, destination, client)).not.toBeNull();
      await client.query('COMMIT');
      expect((await hotel.getAuthoritative(traveller))?.criteria.location).toBe('Ella');
      expect((await checkpoints.find(traveller, event.conversationId))?.destinationContext?.current).toBe('Ella');
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });
  it('stages WhatsApp questions until provider acceptance and revokes them on failure', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
        role: 'new_intent', intent: 'restaurant_search', entities: {}, confidence: .95,
        suggestedAction: 'clarify', clarificationRequired: true,
        responseText: 'Which dining area would you prefer?',
        followUpQuestion: { text: 'Which dining area would you prefer?', expectedAnswerType: 'location' },
      }) } }),
    }));
    try {
      const processed = await processNormalizedInboundMessage(normalizeInboundMessage({
        MessageSid: 'SM-delivery-stage', From: traveller, To: 'whatsapp:+15550000000',
        Body: 'Restaurants',
      }), 'corr-delivery-stage', true);
      const event = processed.canonicalEvent!;
      const staged = await continuation.load(event);
      expect(staged).toMatchObject({ pendingQuestion: null,
        outboundQuestion: { eventId: event.eventId, status: 'attempted',
          question: { expectedAnswerType: 'service' } } });
      const row = () => pool.query(`SELECT pending_question,outbound_question FROM journey_event_checkpoints
        WHERE user_key=$1`, [traveller]);
      expect((await row()).rows[0].pending_question).toBeNull();
      const history = () => pool.query(`SELECT m.metadata->>'delivery' AS status FROM messages m
        JOIN users u ON u.user_id=m.user_id WHERE u.phone_number=$1 AND m.role='assistant'
        ORDER BY m.created_at DESC LIMIT 1`, [phone]);
      expect((await history()).rows[0].status).toBe('generated');
      await continuation.recordOutbound(event, 'provider_accepted', 'wamid.test-delivery');
      expect((await continuation.load(event))?.pendingQuestion?.expectedAnswerType).toBe('service');
      expect((await history()).rows[0].status).toBe('provider_accepted');
      await continuation.recordProviderStatus('wamid.test-delivery', 'sent');
      await continuation.recordProviderStatus('wamid.test-delivery', 'failed');
      await continuation.recordProviderStatus('wamid.test-delivery', 'delivered');
      expect((await row()).rows[0]).toMatchObject({ pending_question: null,
        outbound_question: { status: 'failed' } });
      expect(await cache.getJson(cacheKey)).toMatchObject({ pendingQuestion: null,
        outboundQuestion: { status: 'failed' } });
      expect((await history()).rows[0].status).toBe('failed');
    } finally { initConversationControlPlane(); initProfileGate(); initProfileService(); }
  });

  it('interprets a fast answer against a staged question before a delivery callback', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    const hotel = new HotelSearchSessionService(cache);
    let answerPending: string | undefined;
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async (_prompt, context) => {
        if (context.message.text === '2') answerPending = context.pendingQuestion?.expectedAnswerType;
        return context.message.text === 'Hotels'
          ? { role: 'new_intent', intent: 'hotel_search', entities: {}, confidence: .95,
            suggestedAction: 'clarify', clarificationRequired: true,
            responseText: 'How many guests?',
            followUpQuestion: { text: 'How many guests?', expectedAnswerType: 'guests' } }
          : { role: 'answer_to_current_question', intent: 'hotel_search', entities: { guests: 2 },
            confidence: .95, suggestedAction: 'none', responseText: 'I have noted two guests.' };
      } } }),
    }));
    const send = (id: string, body: string) => processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: body,
    }), `corr-${id}`, true);
    try {
      await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
      const firstEvent = inbound('SM-fast-question', 'Hotels');
      await events.saveAccepted(firstEvent);
      const active = await hotel.getAuthoritative(traveller);
      await continuation.record({ ...firstEvent,
        metadata: { ...firstEvent.metadata, outboundDeliveryManaged: true } },
      { analysis: { role: 'new_intent' },
        interpretation: { role: 'new_intent', intent: 'hotel_search', entities: {}, confidence: .95,
          responseText: 'How many guests?',
          followUpQuestion: { text: 'How many guests?', expectedAnswerType: 'guests' } },
        decision: { action: 'ask_clarifying_question', intent: 'hotel_search', targetFlow: 'hotel',
          entities: {}, confidence: .95, missingFields: [], reason: 'Ask for guest count' } } as OrchestrationResult,
      { reply: 'How many guests?', activeSession: { flow: 'hotel', id: active!.id,
        collectedFields: active!.criteria, requiredFields: [], missingFields: [] }, pausedSessions: [] });
      const staged = await continuation.load(firstEvent);
      expect(staged?.pendingQuestion).toBeNull();
      expect(staged?.topic).toBe('hotel');
      expect(staged?.outboundQuestion).toMatchObject({ status: 'attempted',
        question: { expectedAnswerType: 'guests' } });
      await send('SM-fast-answer', '2');
      expect(answerPending).toBe('guests');
      expect((await hotel.getAuthoritative(traveller))?.criteria.guests).toBe(2);
    } finally { initConversationControlPlane(); initProfileGate(); initProfileService(); }
  });

  it('uses the delivered guest question rather than conflicting model location metadata', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const hotel = new HotelSearchSessionService(cache);
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async (_prompt, context) =>
        context.message.text === 'Hotels'
          ? { role: 'new_intent', intent: 'hotel_search', entities: {}, confidence: 0.95,
              suggestedAction: 'clarify', clarificationRequired: true,
              responseText: 'How many guests?', question: 'How many guests?',
              followUpQuestion: { text: 'How many guests?', expectedAnswerType: 'location' } }
          : { role: 'change_existing_criteria', intent: 'hotel_search', confidence: 0.95,
              entities: context.message.text === 'Galle' ? { location: 'Galle' } : { guests: 8 },
              suggestedAction: 'none', responseText: 'I have kept your request.' } } }),
    }));
    const send = (id: string, body: string) => processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: body,
    }), `corr-${id}`);
    try {
      await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
      expect((await send('SM-phase8-conflicting-question', 'Hotels')).reply).toContain('How many guests?');
      for (const state of [await continuation.load(inbound('SM-phase8-conflicting-question', 'Hotels')),
        await cache.getJson<{ topic: string; pendingQuestion: { expectedAnswerType: string } }>(cacheKey)])
        expect(state).toMatchObject({ topic: 'hotel', pendingQuestion: { expectedAnswerType: 'guests' } });
      const invalid = await send('SM-phase8-conflicting-location', 'Galle');
      expect(invalid.reply).toMatch(/guests|how many|detail/i);
      expect((await hotel.getAuthoritative(traveller))?.criteria).toMatchObject({ location: 'Colombo' });
      expect((await cache.getJson<{ criteria: Record<string, unknown> }>(`hotel-search:${traveller}`))?.criteria)
        .toMatchObject({ location: 'Colombo' });
      expect(await continuation.load(inbound('SM-phase8-conflicting-location', 'Galle')))
        .toMatchObject({ pendingQuestion: { expectedAnswerType: 'guests' } });
      expect((await cache.getJson<{ pendingQuestion: { expectedAnswerType: string } }>(cacheKey))?.pendingQuestion)
        .toMatchObject({ expectedAnswerType: 'guests' });
      await send('SM-phase8-conflicting-valid-count', '2');
      expect((await hotel.getAuthoritative(traveller))?.criteria).toMatchObject({ location: 'Colombo', guests: 2 });
      expect((await cache.getJson<{ criteria: Record<string, unknown> }>(`hotel-search:${traveller}`))?.criteria)
        .toMatchObject({ location: 'Colombo', guests: 2 });
    } finally { initConversationControlPlane(); initProfileGate(); initProfileService(); }
  });

  it('keeps ordinary facts and companion names out of durable traveller memory', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    const candidate = (key: 'preference' | 'trip_destination' | 'current_location' | 'companion_name', value: string) =>
      ({ key, value, scope: 'trip' as const, confidence: 0.99, explicit: true });
    const proposals: Record<string, ReturnType<typeof candidate>[]> = {
      'I want vegetarian food for my daughter': [candidate('preference', 'vegetarian')],
      'My son prefers a quiet hotel': [candidate('preference', 'quiet')],
      'My mother is travelling to Galle': [candidate('trip_destination', 'Galle')],
      'I am called Sarah; my wife is called Maria': [candidate('companion_name', 'Sarah'), candidate('companion_name', 'Maria')],
      'My wife prefers vegetarian food and I prefer vegan food': [candidate('preference', 'vegetarian'), candidate('preference', 'vegan')],
      'I am currently in Colombo': [candidate('current_location', 'Colombo')],
      'I am travelling to Galle': [candidate('trip_destination', 'Galle')],
      'I prefer quiet hotels': [candidate('preference', 'quiet')],
    };
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async (_prompt, context) => ({
        role: 'question_or_faq', intent: 'general_inquiry', entities: {}, confidence: 0.95,
        suggestedAction: 'none', responseText: 'I understand.',
        memoryCandidates: proposals[context.message.text] ?? [],
      }) } }),
    }));
    const send = (id: string, body: string) => processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: body,
    }), `corr-${id}`);
    const rows = (id: string) => pool.query(`SELECT tm.memory_key, tm.memory_value FROM traveller_memories tm
      JOIN users u ON u.user_id=tm.user_id WHERE u.phone_number=$1 AND tm.source_message_id=$2`, [phone, id]);
    try {
      await send('SM-phase8-daughter-beneficiary', 'I want vegetarian food for my daughter');
      await send('SM-phase8-son-preference', 'My son prefers a quiet hotel');
      await send('SM-phase8-mother-destination', 'My mother is travelling to Galle');
      for (const id of ['SM-phase8-daughter-beneficiary', 'SM-phase8-son-preference', 'SM-phase8-mother-destination'])
        expect((await rows(id)).rows).toHaveLength(0);
      await send('SM-phase8-two-names', 'I am called Sarah; my wife is called Maria');
      expect((await rows('SM-phase8-two-names')).rows).toHaveLength(0);
      await send('SM-phase8-mixed-preferences', 'My wife prefers vegetarian food and I prefer vegan food');
      expect((await rows('SM-phase8-mixed-preferences')).rows).toHaveLength(0);
      for (const [id, body, key, value] of [
        ['SM-phase8-first-person-location', 'I am currently in Colombo', 'current_location', 'Colombo'],
        ['SM-phase8-first-person-destination', 'I am travelling to Galle', 'trip_destination', 'Galle'],
        ['SM-phase8-first-person-preference', 'I prefer quiet hotels', 'preference', 'quiet'],
      ]) {
        await send(id, body);
        expect((await rows(id)).rows).toHaveLength(0);
      }
      expect(await cache.getJson(cacheKey)).not.toBeNull();
      await cache.deleteKey(cacheKey);
      const restored = await continuation.load(inbound('SM-phase8-first-person-preference', 'I prefer quiet hotels'));
      expect(restored).not.toBeNull();
      expect(await cache.getJson(cacheKey)).not.toBeNull();
      expect((await new PostgresTravellerMemoryRepository().findForContext(traveller, ['trip:current']))
        .filter((fact) => fact.status === 'proposed').map((fact) => `${fact.key}:${fact.value}`))
        .toEqual([]);
    } finally { initConversationControlPlane(); initProfileGate(); initProfileService(); }
  });

  it('does not turn a bare place into an active hotel draft correction without a pending question', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const hotel = new HotelSearchSessionService(cache);
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
        role: 'change_existing_criteria', intent: 'hotel_search', confidence: 0.95,
        entities: { location: 'Galle', additionalPreferences: 'Galle' },
        suggestedAction: 'none', responseText: 'I can help with that.',
      }) } }),
    }));
    try {
      await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
      await processNormalizedInboundMessage(normalizeInboundMessage({ MessageSid: 'SM-phase8-bare-place',
        From: traveller, To: 'whatsapp:+15550000000', Body: 'Galle' }), 'corr-phase8-bare-place');
      await processNormalizedInboundMessage(normalizeInboundMessage({ MessageSid: 'SM-phase8-other-trip-place',
        From: traveller, To: 'whatsapp:+15550000000', Body: 'I want to visit Galle' }),
      'corr-phase8-other-trip-place');
      expect((await hotel.getAuthoritative(traveller))?.criteria).toMatchObject({ location: 'Colombo' });
      expect((await cache.getJson<{ criteria: Record<string, unknown> }>(`hotel-search:${traveller}`))?.criteria)
        .toMatchObject({ location: 'Colombo' });
      await processNormalizedInboundMessage(normalizeInboundMessage({ MessageSid: 'SM-phase8-explicit-search-place',
        From: traveller, To: 'whatsapp:+15550000000', Body: 'Find hotels in Galle' }),
      'corr-phase8-explicit-search-place');
      expect((await hotel.getAuthoritative(traveller))?.criteria).toMatchObject({ location: 'Galle' });
      expect((await hotel.getAuthoritative(traveller))?.criteria).not.toHaveProperty('additionalPreferences');
      expect((await cache.getJson<{ criteria: Record<string, unknown> }>(`hotel-search:${traveller}`))?.criteria)
        .toMatchObject({ location: 'Galle' });
      expect((await cache.getJson<{ criteria: Record<string, unknown> }>(`hotel-search:${traveller}`))?.criteria)
        .not.toHaveProperty('additionalPreferences');
    } finally { initConversationControlPlane(); initProfileGate(); initProfileService(); }
  });

  it('does not turn conversational location, destination or preference proposals into durable memories', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async (_prompt, context) => ({
        role: 'question_or_faq', intent: 'general_inquiry', confidence: 0.95,
        entities: {}, suggestedAction: 'none', responseText: 'I understand.',
        memoryCandidates: [{
          key: /currently in|current location/i.test(context.message.text) ? 'current_location' as const
            : /travell?ing to|my destination/i.test(context.message.text) ? 'trip_destination' as const : 'preference' as const,
          value: /Colombo/i.test(context.message.text) ? 'Colombo' : /Galle/i.test(context.message.text)
            ? 'Galle' : /Kandy/i.test(context.message.text) ? 'Kandy'
              : /Ella/i.test(context.message.text) ? 'Ella'
                : /vegan/i.test(context.message.text) ? 'vegan' : 'vegetarian',
          scope: 'trip' as const, confidence: 0.99, explicit: true,
        }],
      }) } }),
    }));
    const send = (id: string, body: string) => processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: body,
    }), `corr-${id}`);
    const rows = (id: string) => pool.query(`SELECT tm.memory_key, tm.memory_value FROM traveller_memories tm
      JOIN users u ON u.user_id=tm.user_id WHERE u.phone_number=$1 AND tm.source_message_id=$2`, [phone, id]);
    try {
      await send('SM-wife-current-place', 'My wife is currently in Colombo');
      await send('SM-wife-destination', 'My wife is travelling to Galle');
      await send('SM-wife-beneficiary', 'I want vegetarian food for my wife');
      for (const id of ['SM-wife-current-place', 'SM-wife-destination', 'SM-wife-beneficiary'])
        expect((await rows(id)).rows).toHaveLength(0);
      await send('SM-own-current-place', 'I am currently in Colombo');
      await send('SM-own-destination', 'I am travelling to Galle');
      await send('SM-own-preference', 'I prefer vegetarian food');
      for (const id of ['SM-own-current-place','SM-own-destination','SM-own-preference'])
        expect((await rows(id)).rows).toHaveLength(0);
      await cache.deleteKey(cacheKey);
      expect((await new PostgresTravellerMemoryRepository().findForContext(traveller, ['trip:current']))
        .filter((fact) => fact.status === 'proposed').map((fact) => `${fact.key}:${fact.value}`))
        .toEqual([]);
      await send('SM-own-location-update', 'Set my current location to Kandy');
      await send('SM-own-destination-update', 'Change my destination to Ella');
      await send('SM-own-preference-update', 'Set my preference to vegan');
      for (const [id, key, value] of [
        ['SM-own-location-update', 'current_location', 'Kandy'],
        ['SM-own-destination-update', 'trip_destination', 'Ella'],
        ['SM-own-preference-update', 'preference', 'vegan'],
      ]) expect((await rows(id)).rows).toHaveLength(0);
      await cache.deleteKey(cacheKey);
      expect((await new PostgresTravellerMemoryRepository().findForContext(traveller, ['trip:current']))
        .filter((fact) => fact.status === 'proposed').map((fact) => `${fact.key}:${fact.value}`))
        .toEqual([]);
    } finally { initConversationControlPlane(); initProfileGate(); initProfileService(); }
  });
  it('keeps a pending guest question authoritative when a model calls Galle an area correction', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const hotel = new HotelSearchSessionService(cache);
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async (_prompt, context) => ({
        role: 'change_existing_criteria', intent: 'hotel_search', confidence: 0.95,
        entities: context.message.text === '2' ? { guests: 8 } : { location: 'Galle' },
        suggestedAction: 'none', responseText: 'I have updated the area.',
      }) } }),
    }));
    const send = (id: string, body: string) => processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: body,
    }), `corr-${id}`);
    const persisted = () => hotel.getAuthoritative(traveller);
    const redis = () => cache.getJson<{ criteria: Record<string, unknown> }>(`hotel-search:${traveller}`);
    try {
      await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
      const first = inbound('SM-phase8-pending-guest-seed', 'Hotels');
      await events.saveAccepted(first, first.payload, first.metadata);
      const seed = plan('hotel_search', 'How many guests?');
      seed.interpretation = { ...seed.interpretation!,
        followUpQuestion: { text: 'How many guests?', expectedAnswerType: 'guests' } };
      await continuation.record(first, seed, {
        reply: 'How many guests?', ...await new ActiveConversationStateLoader().loadWithPaused(traveller),
      });
      expect(await continuation.load(first)).toMatchObject({ topic: 'hotel',
        pendingQuestion: { expectedAnswerType: 'guests' } });
      const invalid = await send('SM-phase8-pending-guest-invalid', 'Galle');
      expect(invalid.reply).toMatch(/guests|how many|detail/i);
      expect((await persisted())?.criteria).toMatchObject({ location: 'Colombo' });
      expect((await redis())?.criteria).toMatchObject({ location: 'Colombo' });
      expect(await continuation.load(inbound('SM-phase8-pending-guest-invalid', 'Galle')))
        .toMatchObject({ topic: 'hotel', pendingQuestion: { expectedAnswerType: 'guests' } });
      await send('SM-phase8-pending-guest-valid', '2');
      expect((await persisted())?.criteria).toMatchObject({ location: 'Colombo', guests: 2 });
      expect((await redis())?.criteria).toMatchObject({ location: 'Colombo', guests: 2 });
      const correction = await send('SM-phase8-pending-guest-correction', 'Change my hotel area to Galle');
      expect(correction.reply).toMatch(/Galle|updated/i);
      expect((await persisted())?.criteria).toMatchObject({ location: 'Galle', guests: 2 });
      expect((await redis())?.criteria).toMatchObject({ location: 'Galle', guests: 2 });
    } finally { initConversationControlPlane(); initProfileGate(); initProfileService(); }
  });

  it('does not create or confirm inferred memories even after Redis loss or unbound consent', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const hotel = new HotelSearchSessionService(cache);
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async (_prompt, context) => ({
        role: 'question_or_faq', intent: 'general_inquiry', entities: {}, confidence: 0.95,
        suggestedAction: 'none', responseText: 'I can keep that in mind.',
        memoryCandidates: [{ key: 'preference', value: 'vegetarian', scope: 'profile',
          confidence: 0.99, explicit: true }],
      }) } }),
    }));
    const send = (id: string, body: string) => processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: body,
    }), `corr-${id}`);
    const rows = (id: string) => pool.query(`SELECT tm.memory_value, tm.status FROM traveller_memories tm
      JOIN users u ON u.user_id=tm.user_id WHERE u.phone_number=$1 AND tm.source_message_id=$2`, [phone, id]);
    try {
      await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
      await send('SM-phase8-wife-preference', 'My wife prefers vegetarian food');
      expect((await rows('SM-phase8-wife-preference')).rows).toHaveLength(0);
      await send('SM-phase8-group-preference', 'We prefer vegetarian food');
      expect((await rows('SM-phase8-group-preference')).rows).toHaveLength(0);
      expect((await hotel.getAuthoritative(traveller))?.criteria).toMatchObject({ location: 'Colombo' });
      expect((await cache.getJson<{ criteria: Record<string, unknown> }>(`hotel-search:${traveller}`))?.criteria)
        .toMatchObject({ location: 'Colombo' });
      await send('SM-phase8-own-preference', 'I prefer vegetarian food');
      expect((await rows('SM-phase8-own-preference')).rows).toHaveLength(0);
      await send('SM-phase8-own-preference-consent', 'remember it');
      await cache.deleteKey(`hotel-search:${traveller}`);
      expect((await hotel.get(traveller))?.criteria).toMatchObject({ location: 'Colombo' });
      expect((await new PostgresTravellerMemoryRepository().findForContext(traveller))
        .some((fact) => fact.key === 'preference' && fact.value === 'vegetarian' && fact.status === 'confirmed'))
        .toBe(false);
    } finally { initConversationControlPlane(); initProfileGate(); initProfileService(); }
  });

  it.each(['hotel', 'itinerary'] as const)('keeps an informational turn out of the %s draft', async (flow) => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
        role: 'question_or_faq', intent: 'general_inquiry', entities: {}, confidence: 0.95,
        suggestedAction: 'none', responseText: 'I can explain the options.',
      }) } }),
    }));
    const hotel = new HotelSearchSessionService(cache);
    const itinerary = new ItinerarySessionService(cache);
    const text = flow === 'hotel' ? 'What facilities do hotels in Galle have?'
      : 'What are the highlights of Galle?';
    try {
      if (flow === 'hotel') await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
      else await itinerary.saveAwaitingPreferences(traveller, {
        arrivalDate: '2026-12-01', arrivalTime: '10:00', departureDate: '2026-12-03',
        departureTime: '18:00', adults: 2, budget: 'moderate', travelStyle: 'relaxed',
      });
      const reply = await processNormalizedInboundMessage(normalizeInboundMessage({
        MessageSid: `SM-phase8-${flow}-info-draft`, From: traveller,
        To: 'whatsapp:+15550000000', Body: text,
      }), `corr-phase8-${flow}-info-draft`);
      expect(reply.reply).toContain('explain');
      if (flow === 'hotel') {
        expect((await hotel.getAuthoritative(traveller))?.criteria).toMatchObject({ location: 'Colombo' });
        expect((await hotel.getAuthoritative(traveller))?.criteria).not.toHaveProperty('additionalPreferences');
        expect((await cache.getJson<{ criteria: Record<string, unknown> }>(`hotel-search:${traveller}`))?.criteria)
          .not.toHaveProperty('additionalPreferences');
      } else {
        expect((await itinerary.getAuthoritative(traveller))?.criteria).not.toHaveProperty('additionalPreferences');
        expect((await cache.getJson<{ criteria: Record<string, unknown> }>(`itinerary:${traveller}`))?.criteria)
          .not.toHaveProperty('additionalPreferences');
      }
    } finally { initConversationControlPlane(); initProfileGate(); initProfileService(); }
  });

  it.each(['hotel', 'itinerary'] as const)('rejects legacy %s draft mutations without a CORE authorization grant', async (flow) => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    // Force the compatibility executor to run. The normal DecisionEngine
    // answers this informational turn before the legacy handler is reached.
    const targetIntent = flow === 'hotel' ? 'hotel_search' : 'itinerary_plan';
    const forcedDecision = {
      decide: () => ({ action: 'handle_command', intent: targetIntent, targetFlow: flow,
        confidence: 0.95, entities: {}, missingFields: [], reason: 'compatibility guard regression' }),
      validateResponseQuestion: (_input: unknown, decision: unknown) => decision,
    } as unknown as DecisionEngine;
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ decisionEngine: forcedDecision,
        llmInterpreter: { interpret: async () => ({ role: 'question_or_faq', intent: targetIntent,
          entities: {}, confidence: 0.95, suggestedAction: 'none',
          responseText: 'I can explain the options.' }) } }),
    }));
    const hotel = new HotelSearchSessionService(cache);
    const itinerary = new ItinerarySessionService(cache);
    try {
      if (flow === 'hotel') await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
      else await itinerary.saveAwaitingPreferences(traveller, {
        arrivalDate: '2026-12-01', arrivalTime: '10:00', departureDate: '2026-12-03',
        departureTime: '18:00', adults: 2, budget: 'moderate', travelStyle: 'relaxed',
      });
      const text = flow === 'hotel' ? 'What facilities do hotels in Galle have?'
        : 'What are the highlights of Galle?';
      await processNormalizedInboundMessage(normalizeInboundMessage({
        MessageSid: `SM-phase8-${flow}-forced-legacy-info`, From: traveller,
        To: 'whatsapp:+15550000000', Body: text,
      }), `corr-phase8-${flow}-forced-legacy-info`);
      await processNormalizedInboundMessage(normalizeInboundMessage({
        MessageSid: `SM-phase8-${flow}-forced-legacy-unrelated`, From: traveller,
        To: 'whatsapp:+15550000000', Body: 'I need a taxi',
      }), `corr-phase8-${flow}-forced-legacy-unrelated`);
      if (flow === 'hotel') {
        const beforeExplicit = (await hotel.getAuthoritative(traveller))!;
        const beforeExplicitAnswer = beforeExplicit.criteria;
        expect((await hotel.getAuthoritative(traveller))?.criteria).toMatchObject({ location: 'Colombo' });
        expect((await hotel.getAuthoritative(traveller))?.criteria).not.toHaveProperty('additionalPreferences');
        expect((await cache.getJson<{ criteria: Record<string, unknown> }>(`hotel-search:${traveller}`))?.criteria)
          .not.toHaveProperty('additionalPreferences');
        await processNormalizedInboundMessage(normalizeInboundMessage({
          MessageSid: 'SM-phase8-hotel-forced-legacy-explicit', From: traveller,
          To: 'whatsapp:+15550000000', Body: 'Quiet room please',
        }), 'corr-phase8-hotel-forced-legacy-explicit');
        expect((await hotel.getAuthoritative(traveller))?.criteria).toEqual(beforeExplicitAnswer);
        expect((await hotel.getAuthoritative(traveller))?.revision).toBe(beforeExplicit.revision);
        expect((await cache.getJson<{ criteria: Record<string, unknown> }>(`hotel-search:${traveller}`))?.criteria)
          .toEqual(beforeExplicitAnswer);
      } else {
        expect((await itinerary.getAuthoritative(traveller))?.criteria).not.toHaveProperty('additionalPreferences');
        expect((await cache.getJson<{ criteria: Record<string, unknown> }>(`itinerary:${traveller}`))?.criteria)
          .not.toHaveProperty('additionalPreferences');
      }
      const seed = inbound(`SM-phase8-${flow}-pending-preference-seed`, 'Preferences');
      await events.saveAccepted(seed, seed.payload, seed.metadata);
      const question = `Any other ${flow} preferences?`;
      const pendingPlan = { analysis: { role: 'new_intent' },
        interpretation: { role: 'new_intent', intent: targetIntent, entities: {}, confidence: 0.95,
          responseText: question, followUpQuestion: { text: question, expectedAnswerType: 'preference' } },
        decision: { action: 'answer_general_question', intent: targetIntent, targetFlow: flow,
          entities: {}, confidence: 0.95, missingFields: [], reason: 'pending preference fixture' },
        context: { activeSession: undefined } } as OrchestrationResult;
      await continuation.record(seed, pendingPlan, {
        reply: question, ...await new ActiveConversationStateLoader().loadWithPaused(traveller),
      });
      expect((await continuation.load(seed))?.pendingQuestion).toMatchObject({
        expectedAnswerType: 'preference',
      });
      const beforeUnrelated = flow === 'hotel' ? (await hotel.getAuthoritative(traveller))?.criteria
        : (await itinerary.getAuthoritative(traveller))?.criteria;
      await processNormalizedInboundMessage(normalizeInboundMessage({
        MessageSid: `SM-phase8-${flow}-pending-unrelated-switch`, From: traveller,
        To: 'whatsapp:+15550000000', Body: 'Is Colombo a good place to visit?',
      }), `corr-phase8-${flow}-pending-unrelated-switch`);
      const beforeAnswer = flow === 'hotel' ? await hotel.getAuthoritative(traveller)
        : await itinerary.getAuthoritative(traveller);
      expect(beforeAnswer?.additionalPreferences).toBe(beforeUnrelated?.additionalPreferences);
      expect((await continuation.load(inbound(`SM-phase8-${flow}-pending-unrelated-switch`, 'Is Colombo a good place to visit?'))
        )?.pendingQuestion).toMatchObject({ expectedAnswerType: 'preference' });
      const answer = flow === 'hotel' ? 'Garden view' : 'Slow pace';
      await processNormalizedInboundMessage(normalizeInboundMessage({
        MessageSid: `SM-phase8-${flow}-pending-preference-answer`, From: traveller,
        To: 'whatsapp:+15550000000', Body: answer,
      }), `corr-phase8-${flow}-pending-preference-answer`);
      const durable = flow === 'hotel' ? (await hotel.getAuthoritative(traveller))?.criteria
        : (await itinerary.getAuthoritative(traveller))?.criteria;
      const cached = (await cache.getJson<{ criteria: Record<string, unknown> }>(
        `${flow === 'hotel' ? 'hotel-search' : 'itinerary'}:${traveller}`))?.criteria;
      expect(durable?.additionalPreferences).toBe(beforeUnrelated?.additionalPreferences);
      expect(cached?.additionalPreferences).toBe(beforeUnrelated?.additionalPreferences);
      expect((await continuation.load(inbound(`SM-phase8-${flow}-pending-preference-answer`, answer))
        )?.pendingQuestion).toMatchObject({ expectedAnswerType: 'preference' });
      const after = flow === 'hotel' ? await hotel.getAuthoritative(traveller)
        : await itinerary.getAuthoritative(traveller);
      expect(after?.revision).toBe(beforeAnswer?.revision);
    } finally { initConversationControlPlane(); initProfileGate(); initProfileService(); }
  });
  it('retains the PostgreSQL pending question across a failed model turn and a short answer', async () => {
    const service = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const first = inbound('SM-phase8-failure-question', 'Activities');
    await events.saveAccepted(first, first.payload, first.metadata);
    await service.record(first, plan('excursion_search', 'Which area?'), {
      reply: 'Which area?', activeSession: null, pausedSessions: [],
    });
    const failed = inbound('SM-phase8-failure', 'Can you help?');
    await events.saveAccepted(failed, failed.payload, failed.metadata);
    await service.record(failed, plan('hotel_search'), {
      reply: 'I could not process that just now.', activeSession: null, pausedSessions: [],
    }, true);
    await cache.deleteKey(cacheKey);
    expect(await service.load(failed)).toMatchObject({ topic: 'excursion', revision: 2,
      pendingQuestion: { text: 'Which area?', expectedAnswerType: 'location' } });
    const answer = await new Orchestrator({ llmInterpreter: { interpret: async () => ({
      role: 'question_or_faq', intent: 'general_inquiry', entities: {}, confidence: 0.9,
      responseText: 'How can I help?', suggestedAction: 'none',
    }) } }).plan({ inboundMessage: normalizeInboundMessage({
      MessageSid: 'SM-phase8-failure-answer', From: traveller,
      To: 'whatsapp:+15550000000', Body: 'Colombo',
    }), text: 'Colombo', profileComplete: true, continuation: await service.load(failed) });
    expect(answer.decision).toMatchObject({ action: 'continue_flow', targetFlow: 'excursion',
      entities: { destination: 'Colombo' } });
    await new ExcursionSearchSessionService(cache).saveAwaitingPreferences(traveller,
      answer.decision.sessionPatch?.collectedFields ?? {});
    const answered = inbound('SM-phase8-failure-answer', 'Colombo');
    await events.saveAccepted(answered, answered.payload, answered.metadata);
    await service.record(answered, answer, { ...await new ActiveConversationStateLoader().loadWithPaused(traveller),
      reply: answer.interpretation?.responseText ?? 'Got it, Colombo.' });
    expect((await service.load(answered))?.pendingQuestion).toMatchObject({ expectedAnswerType: 'preference' });
  });

  it('verifies migration 030 and restores a pending question after Redis loss', async () => {
    const columns = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_name='journey_event_checkpoints' AND column_name IN
       ('conversation_topic','pending_question','conversation_revision','conversation_generation','conversation_state_event_id')`);
    expect(columns.rows).toHaveLength(5);
    const migration = await pool.query(`SELECT filename FROM schema_migrations
      WHERE filename='030_journey_conversation_continuation.sql'`);
    expect(migration.rowCount).toBe(1);
    const first = inbound('SM-phase8-first', 'Activities');
    expect(await events.saveAccepted(first, first.payload, first.metadata)).toBe(true);
    const service = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const question = 'Which area would you like to explore?';
    await service.record(first, plan('excursion_search', question), {
      reply: question, activeSession: null, pausedSessions: [],
    });
    expect(await cache.getJson(cacheKey)).toMatchObject({ topic: 'excursion',
      pendingQuestion: { expectedAnswerType: 'location' } });
    await cache.deleteKey(cacheKey);
    const restartedCache = new StateStore();
    try {
      const restarted = new ConversationContinuationService(new PostgresConversationContinuationRepository(),
        restartedCache);
      expect(await restarted.load(first)).toMatchObject({ topic: 'excursion', revision: 1,
        pendingQuestion: { text: question } });
      expect(await cache.getJson(cacheKey)).toMatchObject({ topic: 'excursion' });
    } finally { await restartedCache.disconnect(); }
  });

  it('keeps a reset boundary and rejects a late pre-reset write', async () => {
    const service = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const first = inbound('SM-phase8-old', 'Activities');
    await events.saveAccepted(first, first.payload, first.metadata);
    await service.record(first, plan('excursion_search', 'Which area?'), {
      reply: 'Which area?', activeSession: null, pausedSessions: [],
    });
    const reset = inbound('SM-phase8-reset', 'reset');
    await events.saveAccepted(reset, reset.payload, reset.metadata);
    await service.reset(reset);
    await expect(service.record(first, plan('hotel_search'), {
      reply: 'Hotels?', activeSession: null, pausedSessions: [],
    })).rejects.toMatchObject({ status: 'failed' });
    const next = inbound('SM-phase8-next', 'Hello');
    await events.saveAccepted(next, next.payload, next.metadata);
    await service.record(next, undefined, { reply: 'Hello!', activeSession: null, pausedSessions: [] });
    expect(await service.load(next)).toMatchObject({ topic: null, pendingQuestion: null, generation: 1 });
  });

  it('follows the actual active workflow while keeping the previous task paused', async () => {
    const excursions = new ExcursionSearchSessionService(cache);
    const hotels = new HotelSearchSessionService(cache);
    const loader = new ActiveConversationStateLoader();
    const service = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const intro = inbound('SM-phase8-activities', 'Activities');
    await events.saveAccepted(intro, intro.payload, intro.metadata);
    const areaQuestion = 'Which area would you like to explore?';
    await service.record(intro, plan('excursion_search', areaQuestion), {
      reply: areaQuestion, activeSession: null, pausedSessions: [],
    });
    const colombo = await new Orchestrator({ llmInterpreter: { interpret: async () => ({
      role: 'question_or_faq', intent: 'general_inquiry', entities: {}, confidence: 0.9,
      responseText: 'How can I help?', suggestedAction: 'none',
    }) } }).plan({ inboundMessage: normalizeInboundMessage({
      MessageSid: 'SM-phase8-colombo', From: traveller, To: 'whatsapp:+15550000000', Body: 'Colombo',
    }), text: 'Colombo', profileComplete: true, continuation: await service.load(intro) });
    expect(colombo.decision).toMatchObject({ action: 'continue_flow', targetFlow: 'excursion',
      entities: { destination: 'Colombo' } });
    await excursions.saveAwaitingPreferences(traveller,
      colombo.decision.sessionPatch?.collectedFields ?? {});
    const colomboEvent = inbound('SM-phase8-colombo', 'Colombo');
    await events.saveAccepted(colomboEvent, colomboEvent.payload, colomboEvent.metadata);
    await service.record(colomboEvent, colombo, {
      ...await loader.loadWithPaused(traveller),
      reply: colombo.interpretation?.responseText ?? 'Got it, Colombo.',
    });
      await setWorkflowLifecycleFixture(excursions, traveller, 'paused');
    await hotels.saveAwaitingPreferences(traveller, { location: 'Negombo', additionalPreferences: 'beachfront' });
    const firstState = await loader.loadWithPaused(traveller);
    expect(firstState.activeSession?.flow).toBe('hotel');
    expect(firstState.pausedSessions.map((item) => item.flow)).toContain('excursion');
    const hotelTurn = inbound('SM-phase8-hotel', 'Hotels');
    await events.saveAccepted(hotelTurn, hotelTurn.payload, hotelTurn.metadata);
    await service.record(hotelTurn, plan('hotel_search'), { ...firstState, reply: 'Here are stays.' });
    expect((await service.load(hotelTurn))?.topic).toBe('hotel');
    await setWorkflowLifecycleFixture(hotels, traveller, 'paused');
    await setWorkflowLifecycleFixture(excursions, traveller, 'active');
    const resumed = await loader.loadWithPaused(traveller);
    expect(resumed.activeSession?.flow).toBe('excursion');
    expect(resumed.pausedSessions.map((item) => item.flow)).toContain('hotel');
    const resumeTurn = inbound('SM-phase8-resume', 'resume activities');
    await events.saveAccepted(resumeTurn, resumeTurn.payload, resumeTurn.metadata);
    await service.record(resumeTurn, undefined, { ...resumed, reply: 'Resuming activities.' });
    expect((await service.load(resumeTurn))?.topic).toBe('excursion');
    expect((await excursions.getAuthoritative(traveller))?.criteria.destination).toBe('Colombo');
    expect((await hotels.getAuthoritative(traveller))?.criteria).toMatchObject({
      location: 'Negombo', additionalPreferences: 'beachfront',
    });
  });

  it('carries an airport answer and beachfront preference into the saved hotel draft', async () => {
    const service = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const intro = inbound('SM-phase8-beach', 'A place near the airport with a beach view');
    await events.saveAccepted(intro, intro.payload, intro.metadata);
    const airportQuestion = 'Which airport do you mean?';
    await service.record(intro, plan('hotel_search', airportQuestion), {
      reply: airportQuestion, activeSession: null, pausedSessions: [],
    });
    const hotels = new HotelSearchSessionService(cache);
    await hotels.saveAwaitingPreferences(traveller, { additionalPreferences: 'beachfront view' });
    const answer = await new Orchestrator({ llmInterpreter: { interpret: async () => ({
      role: 'answer_to_current_question', intent: 'hotel_search', confidence: 0.9,
      entities: { location: 'Colombo Airport', additionalPreferences: 'beachfront view' },
      responseText: 'I can look for beachfront stays near Colombo Airport.', suggestedAction: 'none',
    }) } }).plan({ inboundMessage: normalizeInboundMessage({
      MessageSid: 'SM-phase8-airport', From: traveller, To: 'whatsapp:+15550000000', Body: 'Colombo Airport',
    }), text: 'Colombo Airport', profileComplete: true,
      activeSession: (await new ActiveConversationStateLoader().loadWithPaused(traveller)).activeSession,
      continuation: await service.load(intro),
      conversationHistory: [{ role: 'user', content: 'A place near the airport with a beach view' },
        { role: 'assistant', content: airportQuestion }],
    });
    expect(answer.decision.action).toBe('continue_flow');
    await hotels.saveAwaitingPreferences(traveller, answer.decision.sessionPatch?.collectedFields ?? {});
    const answerEvent = inbound('SM-phase8-airport', 'Colombo Airport');
    await events.saveAccepted(answerEvent, answerEvent.payload, answerEvent.metadata);
    await service.record(answerEvent, answer, {
      ...await new ActiveConversationStateLoader().loadWithPaused(traveller),
      reply: answer.interpretation?.responseText ?? 'I can look for beachfront stays.',
    });
    expect((await hotels.getAuthoritative(traveller))?.criteria).toMatchObject({
      location: 'Colombo Airport', additionalPreferences: 'beachfront view',
    });
  });

  it.each([
    { caseName: 'accepted with metadata', accepted: true, modelIntent: 'hotel_search', includeMetadata: true },
    { caseName: 'rejected with metadata', accepted: false, modelIntent: 'hotel_search', includeMetadata: true },
    { caseName: 'rejected without optional metadata', accepted: false, modelIntent: 'hotel_search', includeMetadata: false },
    { caseName: 'informational hotel question rejects a model switch', accepted: false,
      modelIntent: 'hotel_search', includeMetadata: false, forceSwitch: true },
    { caseName: 'general inquiry without optional metadata', accepted: false, modelIntent: 'general_inquiry', includeMetadata: false },
    { caseName: 'accepted without follow-up metadata', accepted: true, modelIntent: 'hotel_search', includeMetadata: false },
    { caseName: 'explicit switch without operation-bound transition proposal is rejected', accepted: false, modelIntent: 'hotel_search',
      includeMetadata: false, omitTransition: true, message: "Let's look at hotels instead." },
    { caseName: 'accepted generic area question', accepted: true, modelIntent: 'hotel_search', includeMetadata: false, genericQuestion: true },
    { caseName: 'rejected despite model clarification', accepted: false, modelIntent: 'hotel_search', includeMetadata: true, clarificationRequired: true },
    { caseName: 'accepted despite conflicting metadata', accepted: true, modelIntent: 'hotel_search', includeMetadata: true,
      metadataText: 'Which area would you prefer for dining?' },
    { caseName: 'rejected despite conflicting metadata', accepted: false, modelIntent: 'hotel_search', includeMetadata: true,
      metadataText: 'Which area would you prefer for dining?' },
    { caseName: 'actual dining question rejects a proposed hotel switch', accepted: false, modelIntent: 'hotel_search',
      includeMetadata: true, forceSwitch: true, hotelQuestion: 'Which area would you prefer for dining?',
      metadataText: 'Which area would you prefer for your hotel?' },
    { caseName: 'accepted neighbourhood paraphrase', accepted: true, modelIntent: 'hotel_search', includeMetadata: false,
      hotelQuestion: 'Which neighbourhood would you prefer for your stay?' },
  ] as const)('keeps an excursion and hotel question coherent: $caseName', async ({ accepted, modelIntent, includeMetadata, ...caseOptions }) => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const excursion = new ExcursionSearchSessionService(cache);
    const hotel = new HotelSearchSessionService(cache);
    await excursion.saveAwaitingPreferences(traveller, { destination: 'Kandy' });
    const originalExcursionId = (await excursion.getAuthoritative(traveller))?.id;
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    const interpreted: string[] = [];
    const hotelQuestion = 'hotelQuestion' in caseOptions ? caseOptions.hotelQuestion
      : 'genericQuestion' in caseOptions && caseOptions.genericQuestion
        ? 'Which area would you prefer?' : 'Which area would you prefer for your hotel?';
    const switchMessage = 'message' in caseOptions ? caseOptions.message
      : accepted ? 'Hotels' : 'Are there hotels near the activity?';
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async (_prompt, context) => {
        interpreted.push(context.message.text);
        if (context.message.text === "Let's return to activities instead.") return {
          role: 'new_intent', intent: 'excursion_search', entities: {}, confidence: 0.95,
          suggestedAction: 'none', responseText: 'Let us return to your activities in Kandy.',
        };
        if (context.message.text === switchMessage) return {
          role: modelIntent === 'general_inquiry' ? 'question_or_faq' : 'new_intent',
          intent: modelIntent, entities: {}, confidence: 0.95,
          ...(accepted && !('omitTransition' in caseOptions) || 'forceSwitch' in caseOptions ? { taskTransition: 'switch' as const }
            : includeMetadata ? { taskTransition: 'none' as const } : {}),
          suggestedAction: 'none',
          responseText: hotelQuestion,
          ...('clarificationRequired' in caseOptions ? {
            clarificationRequired: true, question: hotelQuestion } : {}),
          ...(includeMetadata ? { followUpQuestion: {
            text: 'metadataText' in caseOptions ? caseOptions.metadataText : hotelQuestion,
            expectedAnswerType: 'location' } } : {}),
        };
        return { role: 'answer_to_current_question', intent: 'hotel_search',
          entities: { location: 'Colombo' }, confidence: 0.95, suggestedAction: 'none',
          responseText: 'Got it, Colombo.' };
      } } }),
    }));
    try {
      const first = await processNormalizedInboundMessage(normalizeInboundMessage({
        MessageSid: 'SM-phase8-service-switch', From: traveller, To: 'whatsapp:+15550000000', Body: switchMessage,
      }), 'corr-phase8-service-switch');
      expect(first.reply).toBe(accepted
        ? hotelQuestion
        : 'omitTransition' in caseOptions
          ? 'I have kept your excursion request unchanged. Would you like me to switch to hotel?'
          : 'Would you like to continue your current request or switch to the new one?');
      const firstEvent = inbound('SM-phase8-service-switch', switchMessage);
      const state = await continuation.load(firstEvent);
      const activeExcursion = await excursion.getAuthoritative(traveller);
      if (accepted) {
        expect(activeExcursion?.lifecycleStatus).toBe('paused');
        expect((await hotel.getAuthoritative(traveller))?.lifecycleStatus).not.toBe('paused');
        expect(state).toMatchObject({ topic: 'hotel', pendingQuestion: {
          text: hotelQuestion, expectedAnswerType: 'location',
        } });
        const second = await processNormalizedInboundMessage(normalizeInboundMessage({
          MessageSid: 'SM-phase8-service-answer', From: traveller, To: 'whatsapp:+15550000000', Body: 'Colombo',
        }), 'corr-phase8-service-answer');
        expect(second.reply).toContain('Colombo');
        expect(interpreted).toContain('Colombo');
        expect((await hotel.getAuthoritative(traveller))?.criteria.location).toBe('Colombo');
        expect((await continuation.load(inbound('SM-phase8-service-answer', 'Colombo')))?.topic).toBe('hotel');
        if ('omitTransition' in caseOptions) {
          const returned = await processNormalizedInboundMessage(normalizeInboundMessage({
            MessageSid: 'SM-phase8-service-return', From: traveller, To: 'whatsapp:+15550000000',
            Body: "Let's return to activities instead.",
          }), 'corr-phase8-service-return');
          expect(returned.reply).toContain('activities');
          expect((await excursion.getAuthoritative(traveller))).toMatchObject({
            id: originalExcursionId, lifecycleStatus: 'active', criteria: { destination: 'Kandy' },
          });
          expect((await hotel.getAuthoritative(traveller))?.lifecycleStatus).toBe('paused');
          expect((await continuation.load(inbound('SM-phase8-service-return',
            "Let's return to activities instead.")))?.topic).toBe('excursion');
        }
      } else {
        expect(activeExcursion?.lifecycleStatus).not.toBe('paused');
        expect(await hotel.getAuthoritative(traveller)).toBeNull();
        expect(state?.topic).toBe('excursion');
        expect(state?.pendingQuestion?.expectedAnswerType).toBe('service');
        expect(state?.pendingQuestion?.text).toContain('switch');
      }
    } finally {
      initConversationControlPlane();
      initProfileGate();
      initProfileService();
    }
  });

  it('transfers validated restaurant location centrally without the retired confirmation state', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const hotel = new HotelSearchSessionService(cache);
    const restaurant = new RestaurantSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Kandy' });
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
        role: 'new_intent', intent: 'restaurant_search', entities: {}, confidence: 0.95, taskTransition: 'switch',
        suggestedAction: 'none', responseText: 'Which dining area would you prefer?',
      }) } }),
    }));
    try {
      const reply = await processNormalizedInboundMessage(normalizeInboundMessage({
        MessageSid: 'SM-priority2-restaurant-switch', From: traveller,
        To: 'whatsapp:+15550000000', Body: "Let's look at restaurants instead.",
      }), 'corr-priority2-restaurant-switch');
      expect(reply.reply).toBe('Which dining area would you prefer?');
      expect((await hotel.getAuthoritative(traveller))?.lifecycleStatus).toBe('paused');
      expect((await restaurant.getAuthoritative(traveller))?.pendingLocationConfirmation).toBeUndefined();
      expect((await restaurant.getAuthoritative(traveller))).toMatchObject({lifecycleStatus:'active',criteria:{location:'Kandy'}});
    } finally { initConversationControlPlane(); initProfileGate(); initProfileService(); }
  });

  it.each([true, false])('rejects unsupported model draft and memory changes without a pending question: metadata=%s', async (metadata) => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const hotel = new HotelSearchSessionService(cache);
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async (_prompt, context) => {
        const text = context.message.text;
        const fields = text === 'Tell me about hotel facilities in Galle' ? {}
          : text === 'Change the area to Galle' ? { location: 'Galle' }
          : text === 'Change my hotel area to Galle' ? { location: 'Galle' }
          : text === 'Change the area to Kandy for 4 guests' ? { location: 'Kandy', guests: 4 }
          : text === 'Pool please' ? { location: 'Galle', additionalPreferences: 'Pool' }
          : text === 'I want to know whether this hotel has a pool' ? { additionalPreferences: 'pool' }
          : text.includes('facilities') || text.includes('Galle') ? { location: 'Galle' } : { guests: 8 };
        return { role: text.startsWith('Change') || text === 'What facilities do hotels in Galle have?' ||
            text === 'I live in Galle'
            ? 'change_existing_criteria' : text === 'Pool please' ||
              text === 'Tell me about hotel facilities in Galle'
              ? 'extra_preference' : 'question_or_faq',
          intent: text.startsWith('Change') || text === 'Pool please' || text.includes('facilities') ||
            text === 'I want to know whether this hotel has a pool' ||
            text === 'I live in Galle' ? 'hotel_search' : 'general_inquiry',
          entities: fields, confidence: 0.99, suggestedAction: 'none',
          responseText: text.startsWith('Change') ? 'I have updated your stay preferences.'
            : text === 'Pool please' ? 'I have noted the pool preference.'
              : text.includes('facilities') ? undefined : 'I can help with that question.',
          ...(metadata ? { followUpQuestion: { text: 'What else matters?', expectedAnswerType: 'preference' } } : {}),
          memoryCandidates: text.includes('facilities') || /^I want (?:to know|to find out|details)/.test(text) ||
            text === 'I visited Galle' || text.startsWith('Are there hotels')
            ? [{ key: 'preference', value: text.includes('pool') ? 'pool' : 'Galle',
                scope: 'trip', confidence: 0.99, explicit: true }]
            : [],
        };
      } } }),
    }));
    const send = (id: string, body: string) => processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: body,
    }), `corr-${id}`);
    const persisted = async () => (await hotel.getAuthoritative(traveller))?.criteria;
    const cached = async () => (await cache.getJson<{ criteria: Record<string, unknown> }>(`hotel-search:${traveller}`))?.criteria;
    try {
      await hotel.saveAwaitingPreferences(traveller, {});
      await send('SM-phase8-new-field-past-visit', 'I visited Galle');
      expect((await persisted())?.location).toBeUndefined();
      expect((await cached())?.location).toBeUndefined();
      expect((await pool.query(`SELECT tm.memory_value FROM traveller_memories tm JOIN users u ON u.user_id=tm.user_id
        WHERE u.phone_number=$1 AND tm.source_message_id=$2`, [phone, 'SM-phase8-new-field-past-visit'])).rows)
        .toHaveLength(0);
      await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo', guests: 2 });
      await send('SM-phase8-global-facilities', 'What facilities do hotels in Galle have?');
      expect(await persisted()).toMatchObject({ location: 'Colombo', guests: 2 });
      expect(await cached()).toMatchObject({ location: 'Colombo', guests: 2 });
      const memories = await pool.query(`SELECT tm.memory_value FROM traveller_memories tm JOIN users u ON u.user_id=tm.user_id
        WHERE u.phone_number=$1 AND tm.source_message_id=$2`, [phone, 'SM-phase8-global-facilities']);
      expect(memories.rows).toHaveLength(0);
      await send('SM-phase8-global-hotel-shortcut-question', 'Tell me about hotel facilities in Galle');
      expect(await persisted()).toMatchObject({ location: 'Colombo', guests: 2 });
      expect(await cached()).toMatchObject({ location: 'Colombo', guests: 2 });
      await send('SM-phase8-pool-information', 'I want to know whether this hotel has a pool');
      expect(await persisted()).toMatchObject({ location: 'Colombo', guests: 2 });
      expect((await persisted())?.additionalPreferences).toBeUndefined();
      expect((await cached())?.additionalPreferences).toBeUndefined();
      expect((await pool.query(`SELECT tm.memory_value FROM traveller_memories tm JOIN users u ON u.user_id=tm.user_id
        WHERE u.phone_number=$1 AND tm.source_message_id=$2`, [phone, 'SM-phase8-pool-information'])).rows)
        .toHaveLength(0);
      await send('SM-phase8-global-context-statement', 'I live in Galle');
      expect(await persisted()).toMatchObject({ location: 'Colombo', guests: 2 });
      expect(await cached()).toMatchObject({ location: 'Colombo', guests: 2 });
      for (const [id, message] of [
        ['SM-phase8-info-statement', 'I want to know about hotels in Galle'],
        ['SM-phase8-find-out', 'I want to find out about hotels in Galle'],
        ['SM-phase8-details', 'I want details about hotels in Galle'],
        ['SM-phase8-compare', 'I want to compare hotels in Galle'],
        ['SM-phase8-past-visit', 'I visited Galle'],
        ['SM-phase8-nearby-question', 'Are there hotels near Galle?'],
      ] as const) {
        await send(id, message);
        expect(await persisted()).toMatchObject({ location: 'Colombo', guests: 2 });
        expect(await cached()).toMatchObject({ location: 'Colombo', guests: 2 });
        const stored = await pool.query(`SELECT tm.memory_value FROM traveller_memories tm JOIN users u ON u.user_id=tm.user_id
          WHERE u.phone_number=$1 AND tm.source_message_id=$2`, [phone, id]);
        expect(stored.rows).toHaveLength(0);
      }
      await send('SM-phase8-global-general', 'What is the weather today?');
      expect(await persisted()).toMatchObject({ location: 'Colombo', guests: 2 });
      expect(await cached()).toMatchObject({ location: 'Colombo', guests: 2 });
      await send('SM-phase8-global-correction', 'Change my hotel area to Galle');
      expect(await persisted()).toMatchObject({ location: 'Galle', guests: 2 });
      expect(await cached()).toMatchObject({ location: 'Galle', guests: 2 });
      await send('SM-phase8-global-multi', 'Change the area to Kandy for 4 guests');
      expect(await persisted()).toMatchObject({ location: 'Kandy', guests: 4 });
      expect(await cached()).toMatchObject({ location: 'Kandy', guests: 4 });
      await send('SM-phase8-global-hotel-shortcut', 'Pool please');
      expect(await persisted()).toMatchObject({ location: 'Kandy', guests: 4,
        additionalPreferences: 'Pool' });
      await cache.deleteKey(`hotel-search:${traveller}`);
      expect((await hotel.get(traveller))?.criteria).toMatchObject({ location: 'Kandy', guests: 4,
        additionalPreferences: 'Pool' });
      const history = await pool.query(`SELECT m.content->>'text' AS text FROM messages m
        JOIN users u ON u.user_id=m.user_id WHERE u.phone_number=$1 AND m.role='user'`,[phone]);
      expect(history.rows.map(row=>row.text)).toContain('Pool please');
    } finally { initConversationControlPlane(); initProfileGate(); initProfileService(); }
  });

  it('keeps restaurant preferences grounded before creating a patch and persists an explicit later update', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const restaurant = new RestaurantSearchSessionService(cache);
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async (_prompt, context) => {
        const text = context.message.text;
        if (text === 'Restaurants') return { role: 'new_intent', intent: 'restaurant_search',
          entities: {}, confidence: 0.95, suggestedAction: 'none',
          responseText: 'Is there an atmosphere or preference you have in mind?',
          followUpQuestion: { text: 'Is there an atmosphere or preference you have in mind?',
            expectedAnswerType: 'preference' } };
        return { role: text.startsWith('I prefer') ? 'change_existing_criteria' : 'extra_preference',
          intent: 'restaurant_search', confidence: 0.95,
          entities: { additionalPreferences: text === 'Somewhere romantic' ? 'Galle'
            : text.startsWith('I want to know') ? 'Romantic' : 'Somewhere quiet' },
          suggestedAction: 'none', responseText: 'I have noted your preference.' };
      } } }),
    }));
    const send = (id: string, body: string) => processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: body,
    }), `corr-${id}`);
    try {
      await send('SM-phase8-restaurant-preference-start', 'Restaurants');
      await restaurant.saveAwaitingPreferences(traveller, { location: 'Colombo' });
      await send('SM-phase8-restaurant-preference-conflict', 'Somewhere romantic');
      expect((await restaurant.getAuthoritative(traveller))?.criteria).toMatchObject({
        location: 'Colombo', additionalPreferences: 'Somewhere romantic',
      });
      expect((await cache.getJson<{ criteria: Record<string, unknown> }>(`restaurant-search:${traveller}`))?.criteria)
        .toMatchObject({ location: 'Colombo', additionalPreferences: 'Somewhere romantic' });
      await send('SM-phase8-restaurant-preference-explicit', 'I prefer somewhere quiet');
      expect((await restaurant.getAuthoritative(traveller))?.criteria).toMatchObject({
        location: 'Colombo', additionalPreferences: 'Somewhere quiet',
      });
      expect((await cache.getJson<{ criteria: Record<string, unknown> }>(`restaurant-search:${traveller}`))?.criteria)
        .toMatchObject({ location: 'Colombo', additionalPreferences: 'Somewhere quiet' });
      await send('SM-phase8-restaurant-info', 'I want to know about romantic restaurants');
      expect((await restaurant.getAuthoritative(traveller))?.criteria).toMatchObject({
        location: 'Colombo', additionalPreferences: 'Somewhere quiet',
      });
      expect((await cache.getJson<{ criteria: Record<string, unknown> }>(`restaurant-search:${traveller}`))?.criteria)
        .toMatchObject({ location: 'Colombo', additionalPreferences: 'Somewhere quiet' });
      await cache.deleteKey(`restaurant-search:${traveller}`);
      expect((await restaurant.get(traveller))?.criteria.additionalPreferences).toBe('Somewhere quiet');
    } finally { initConversationControlPlane(); initProfileGate(); initProfileService(); }
  });

  it('rolls back a hotel to restaurant switch when target persistence fails', async () => {
    const prior = inbound('SM-atomic-switch-prior', 'I am considering a hotel');
    await events.saveAccepted(prior, prior.payload, prior.metadata);
    const hotels = new HotelSearchSessionService(cache);
    const restaurants = new RestaurantSearchSessionService(cache);
    await hotels.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    const before = await hotels.getAuthoritative(traveller);
    await pool.query(`CREATE FUNCTION yana_test_fail_restaurant_draft() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.user_id = (SELECT user_id FROM users WHERE phone_number='+94770000984') AND
        NEW.notification_preferences->'yanaRestaurantSearchSessions' IS DISTINCT FROM OLD.notification_preferences->'yanaRestaurantSearchSessions'
        THEN RAISE EXCEPTION 'synthetic restaurant draft failure'; END IF; RETURN NEW; END $$`);
    try {
      await pool.query('CREATE TRIGGER yana_test_fail_restaurant_draft BEFORE UPDATE ON user_preferences FOR EACH ROW EXECUTE FUNCTION yana_test_fail_restaurant_draft()');
      initConversationControlPlane(new ConversationControlPlane({
        interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
          role: 'new_intent', intent: 'restaurant_search', entities: {}, confidence: .95,
          taskTransition: 'switch', suggestedAction: 'none', responseText: 'Which town for dining?',
        }) } }),
      }));
      const response = await processNormalizedInboundMessage(normalizeInboundMessage({
        MessageSid: 'SM-atomic-switch-failure', From: traveller, To: 'whatsapp:+15550000000', Body: 'Restaurants',
      }), 'corr-atomic-switch-failure', true);
      expect(response.reply).toContain('could not save');
      const after = await hotels.getAuthoritative(traveller);
      expect(after?.id).toBe(before?.id);
      expect(after?.revision).toBe(before?.revision);
      expect(after?.lifecycleStatus).toBe(before?.lifecycleStatus);
      expect(await restaurants.getAuthoritative(traveller)).toBeNull();
      expect((await events.findByUserId(traveller))?.eventId).toBe(prior.eventId);
      expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1',
        ['SM-atomic-switch-failure'])).rows[0]?.processing_status).toBe('retryable');
    } finally {
      await pool.query('DROP TRIGGER IF EXISTS yana_test_fail_restaurant_draft ON user_preferences');
      await pool.query('DROP FUNCTION IF EXISTS yana_test_fail_restaurant_draft()');
    }
  });

  it('switches from hotels to dining and reconciles the next location under restaurants', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const hotels = new HotelSearchSessionService(cache);
    const restaurants = new RestaurantSearchSessionService(cache);
    await hotels.saveAwaitingPreferences(traveller, {});
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async (_prompt, context) =>
        context.message.text === 'Restaurants'
          ? { role: 'new_intent', intent: 'restaurant_search', entities: {}, confidence: 0.95,
              taskTransition: 'switch', suggestedAction: 'none',
              responseText: 'Which town or area would you prefer for dining?' }
          : { role: 'answer_to_current_question', intent: 'restaurant_search',
              entities: { location: 'Galle' }, confidence: 0.95, suggestedAction: 'none',
              responseText: 'Got it, Galle.' } } }),
    }));
    try {
      const first = await processNormalizedInboundMessage(normalizeInboundMessage({
        MessageSid: 'SM-phase8-reverse-switch', From: traveller,
        To: 'whatsapp:+15550000000', Body: 'Restaurants',
      }), 'corr-phase8-reverse-switch');
      expect(first.reply).toContain('Which town or area would you prefer for dining?');
      expect((await hotels.getAuthoritative(traveller))?.lifecycleStatus).toBe('paused');
      expect((await restaurants.getAuthoritative(traveller))?.lifecycleStatus).not.toBe('paused');
      expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1',
        ['SM-phase8-reverse-switch'])).rows[0]?.processing_status).toBe('accepted');
      expect((await events.findByUserId(traveller))?.eventId).toBe(first.canonicalEvent!.eventId);
      expect(await continuation.load(inbound('SM-phase8-reverse-switch', 'Restaurants'))).toMatchObject({
        topic: 'restaurant', pendingQuestion: {
          text: 'Which town or area would you prefer for dining?', expectedAnswerType: 'location',
        },
      });
      await processNormalizedInboundMessage(normalizeInboundMessage({
        MessageSid: 'SM-phase8-reverse-answer', From: traveller,
        To: 'whatsapp:+15550000000', Body: 'Galle',
      }), 'corr-phase8-reverse-answer');
      expect((await restaurants.getAuthoritative(traveller))?.criteria.location).toBe('Galle');
      expect((await hotels.getAuthoritative(traveller))?.lifecycleStatus).toBe('paused');
    } finally {
      initConversationControlPlane();
      initProfileGate();
      initProfileService();
    }
  });

  it.each([
    { flow: 'hotel', intent: 'hotel_search', request: 'Hotels',
      question: 'How many nights would you like for your stay?', answerType: 'nights' },
    { flow: 'restaurant', intent: 'restaurant_search', request: 'Restaurants',
      question: 'Which neighbourhood would you prefer for dining?', answerType: 'location' },
    { flow: 'logistics', intent: 'logistics_request', request: 'Transport',
      question: 'Where should your transfer pick you up?', answerType: 'location' },
    { flow: 'itinerary', intent: 'itinerary_plan', request: 'Itinerary',
      question: 'Which day would you like in your itinerary?', answerType: 'date' },
  ] as const)('binds a paraphrased $flow question to its accepted workflow', async ({ flow, intent, request, question, answerType }) => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const excursion = new ExcursionSearchSessionService(cache);
    await excursion.saveAwaitingPreferences(traveller, { destination: 'Kandy' });
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
        role: 'new_intent', intent, entities: {}, confidence: 0.95,
        taskTransition: 'switch', suggestedAction: 'none', responseText: question,
      }) } }),
    }));
    try {
      const reply = await processNormalizedInboundMessage(normalizeInboundMessage({
        MessageSid: `SM-phase8-paraphrase-${flow}`, From: traveller,
        To: 'whatsapp:+15550000000', Body: request,
      }), `corr-phase8-paraphrase-${flow}`);
      expect(reply.reply).toContain(question);
      expect((await excursion.getAuthoritative(traveller))?.lifecycleStatus).toBe('paused');
      expect((await new ActiveConversationStateLoader().loadWithPaused(traveller)).activeSession?.flow).toBe(flow);
      expect(await continuation.load(inbound(`SM-phase8-paraphrase-${flow}`, request))).toMatchObject({
        topic: flow, pendingQuestion: { text: question, expectedAnswerType: answerType },
      });
    } finally {
      initConversationControlPlane(); initProfileGate(); initProfileService();
    }
  });

  it('clarifies a question naming multiple services without switching the active excursion', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const excursion = new ExcursionSearchSessionService(cache);
    await excursion.saveAwaitingPreferences(traveller, { destination: 'Kandy' });
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
        role: 'new_intent', intent: 'hotel_search', entities: {}, confidence: 0.95,
        taskTransition: 'switch', suggestedAction: 'none',
        responseText: 'Which area would you prefer for your hotel or restaurant?',
      }) } }),
    }));
    try {
      const reply = await processNormalizedInboundMessage(normalizeInboundMessage({
        MessageSid: 'SM-phase8-multiple-owners', From: traveller,
        To: 'whatsapp:+15550000000', Body: 'Hotels',
      }), 'corr-phase8-multiple-owners');
      expect(reply.reply).toContain('Which request would you like to continue with?');
      expect((await excursion.getAuthoritative(traveller))?.lifecycleStatus).not.toBe('paused');
      expect(await new HotelSearchSessionService(cache).getAuthoritative(traveller)).toBeNull();
      expect(await continuation.load(inbound('SM-phase8-multiple-owners', 'Hotels'))).toMatchObject({
        topic: 'excursion', pendingQuestion: { text: 'Which request would you like to continue with?',
          expectedAnswerType: 'service' },
      });
    } finally {
      initConversationControlPlane(); initProfileGate(); initProfileService();
    }
  });

  it('validates each dining answer before a command or a different field can advance the queue', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async (_prompt, context) => {
        if (context.message.text === 'Restaurants') return {
          role: 'new_intent', intent: 'restaurant_search', entities: {}, confidence: 0.95,
          suggestedAction: 'none', responseText: 'Which dining area and how many guests?',
        };
        return { role: 'answer_to_current_question', intent: 'restaurant_search',
          entities: context.message.text === 'Colombo' ? { location: 'Colombo' }
            : { guests: context.message.text.match(/\d+/)?.[0] ? Number(context.message.text.match(/\d+/)![0]) : 3 },
          confidence: 0.95, suggestedAction: 'execute_tool',
          proposedAction: { name: 'search' as const, arguments: {} },
          responseText: 'I will search now.',
        };
      } } }),
    }));
    const send = (id: string, body: string) => processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: body,
    }), `corr-${id}`);
    const state = async (id: string, body: string) => continuation.load(inbound(id, body));
    try {
      await send('SM-phase8-ordered-dining-start', 'Restaurants');
      expect(await state('SM-phase8-ordered-dining-start', 'Restaurants')).toMatchObject({
        topic: 'restaurant', pendingQuestion: { expectedAnswerType: 'location',
          remaining: [{ expectedAnswerType: 'guests' }] },
      });
      for (const [id, body] of [
        ['SM-phase8-ordered-dining-number', '2'],
        ['SM-phase8-ordered-dining-count', '2 guests'],
      ]) {
        const reply = await send(id, body);
        expect(reply.reply).toContain('Which dining area?');
        expect(reply.reply).not.toMatch(/book(?:ing|ed)?|search now/i);
        expect(await state(id, body)).toMatchObject({ topic: 'restaurant',
          pendingQuestion: { expectedAnswerType: 'location', remaining: [{ expectedAnswerType: 'guests' }] } });
        expect(await cache.getJson(cacheKey)).toMatchObject({ topic: 'restaurant',
          pendingQuestion: { expectedAnswerType: 'location' } });
        expect(await new RestaurantSearchSessionService(cache).getAuthoritative(traveller)).toBeNull();
      }
      await cache.deleteKey(cacheKey);
      const area = await send('SM-phase8-ordered-dining-area', 'Colombo');
      expect(area.reply).toContain('how many guests?');
      expect(await state('SM-phase8-ordered-dining-area', 'Colombo')).toMatchObject({
        topic: 'restaurant', pendingQuestion: { expectedAnswerType: 'guests' },
      });
      expect((await new RestaurantSearchSessionService(cache).getAuthoritative(traveller))?.criteria)
        .toMatchObject({ location: 'Colombo' });
      const wrongCount = await send('SM-phase8-ordered-dining-wrong-count', 'Colombo');
      expect(wrongCount.reply).toContain('how many guests?');
      expect(await state('SM-phase8-ordered-dining-wrong-count', 'Colombo')).toMatchObject({
        topic: 'restaurant', pendingQuestion: { expectedAnswerType: 'guests' },
      });
      expect((await new RestaurantSearchSessionService(cache).getAuthoritative(traveller))?.criteria)
        .not.toHaveProperty('guests');
      const guests = await send('SM-phase8-ordered-dining-valid-count', '2');
      expect(guests.reply).not.toContain('how many guests?');
      expect((await new RestaurantSearchSessionService(cache).getAuthoritative(traveller))?.criteria)
        .toMatchObject({ location: 'Colombo', guests: 2 });
      expect(await state('SM-phase8-ordered-dining-valid-count', '2')).toMatchObject({
        topic: 'restaurant', pendingQuestion: null,
      });
    } finally { initConversationControlPlane(); initProfileGate(); initProfileService(); }
  });

  it.each([true, false])('ignores unrequested model fields while answering the area: metadata=%s', async (metadata) => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    const question = 'Which dining area and how many guests?';
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async (_prompt, context) => {
        if (context.message.text === 'Restaurants') return {
          role: 'new_intent', intent: 'restaurant_search', entities: {}, confidence: 0.95,
          suggestedAction: 'none', responseText: question,
          ...(metadata ? { followUpQuestion: { text: question, expectedAnswerType: 'location' } } : {}),
        };
        if (context.message.text === 'Actually, Galle') return {
          role: 'change_existing_criteria', intent: 'restaurant_search', confidence: 0.95,
          entities: { location: 'Galle', guests: 9 }, suggestedAction: 'none',
          responseText: 'I have updated the area to Galle. How many guests?',
          ...(metadata ? { followUpQuestion: { text: 'How many guests?', expectedAnswerType: 'guests' } } : {}),
        };
        return { role: 'answer_to_current_question', intent: 'restaurant_search', confidence: 0.95,
          entities: context.message.text === 'Colombo'
            ? { location: 'Galle', guests: 7, diningDate: '2026-12-01', additionalPreferences: 'rooftop' }
            : { guests: 8, diningDate: '2026-12-01' },
          suggestedAction: 'none', responseText: context.message.text === 'Colombo'
            ? 'Galle sounds lovely. Shall I show you options?' : 'Got it.',
        };
      } } }),
    }));
    const send = (id: string, body: string) => processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: body,
    }), `corr-${id}`);
    try {
      await send('SM-phase8-unrequested-start', 'Restaurants');
      const area = await send('SM-phase8-unrequested-area', 'Colombo');
      expect(area.reply).toContain('how many guests?');
      expect(area.reply).not.toContain('Galle');
      expect((await new RestaurantSearchSessionService(cache).getAuthoritative(traveller))?.criteria)
        .toMatchObject({ location: 'Colombo' });
      const afterArea = (await new RestaurantSearchSessionService(cache).getAuthoritative(traveller))?.criteria;
      expect(afterArea).not.toHaveProperty('guests');
      expect(afterArea).not.toHaveProperty('diningDate');
      expect(afterArea).not.toHaveProperty('additionalPreferences');
      expect(await continuation.load(inbound('SM-phase8-unrequested-area', 'Colombo'))).toMatchObject({
        topic: 'restaurant', pendingQuestion: { expectedAnswerType: 'guests' },
      });
      expect(await cache.getJson(cacheKey)).toMatchObject({ topic: 'restaurant',
        pendingQuestion: { expectedAnswerType: 'guests' } });
      const correction = await send('SM-phase8-explicit-correction', 'Actually, Galle');
      expect(correction.reply).toContain('Galle');
      expect((await new RestaurantSearchSessionService(cache).getAuthoritative(traveller))?.criteria)
        .toMatchObject({ location: 'Galle' });
      expect((await new RestaurantSearchSessionService(cache).getAuthoritative(traveller))?.criteria)
        .not.toHaveProperty('guests');
      expect(await continuation.load(inbound('SM-phase8-explicit-correction', 'Actually, Galle'))).toMatchObject({
        topic: 'restaurant', pendingQuestion: { expectedAnswerType: 'guests' },
      });
      const count = await send('SM-phase8-unrequested-count', '2');
      expect(count.reply).not.toContain('how many guests?');
      const afterCount = (await new RestaurantSearchSessionService(cache).getAuthoritative(traveller))?.criteria;
      expect(afterCount).toMatchObject({ location: 'Galle', guests: 2 });
      expect(afterCount).not.toHaveProperty('diningDate');
      expect(await continuation.load(inbound('SM-phase8-unrequested-count', '2'))).toMatchObject({
        topic: 'restaurant', pendingQuestion: null,
      });
    } finally { initConversationControlPlane(); initProfileGate(); initProfileService(); }
  });

  it.each([true, false])('accepts an explicit area correction while that question is pending: metadata=%s', async (metadata) => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    const question = 'Which dining area and how many guests?';
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async (_prompt, context) =>
        context.message.text === 'Restaurants'
          ? { role: 'new_intent', intent: 'restaurant_search', entities: {}, confidence: 0.95,
              suggestedAction: 'none', responseText: question,
              ...(metadata ? { followUpQuestion: { text: question, expectedAnswerType: 'location' } } : {}) }
          : { role: 'answer_to_current_question', intent: 'restaurant_search', confidence: 0.95,
              entities: { location: 'Colombo', guests: 7 }, suggestedAction: 'none',
              responseText: 'Colombo sounds good.' } } }),
    }));
    const send = (id: string, body: string) => processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: body,
    }), `corr-${id}`);
    try {
      await send('SM-phase8-correct-pending-start', 'Restaurants');
      const answer = await send('SM-phase8-correct-pending-area', 'Actually, Galle');
      expect(answer.reply).toContain('how many guests?');
      expect(answer.reply).not.toContain('Colombo');
      const criteria = (await new RestaurantSearchSessionService(cache).getAuthoritative(traveller))?.criteria;
      expect(criteria).toMatchObject({ location: 'Galle' });
      expect(criteria).not.toHaveProperty('guests');
      expect(await continuation.load(inbound('SM-phase8-correct-pending-area', 'Actually, Galle')))
        .toMatchObject({ topic: 'restaurant', pendingQuestion: { expectedAnswerType: 'guests' } });
      expect(await cache.getJson(cacheKey)).toMatchObject({ topic: 'restaurant',
        pendingQuestion: { expectedAnswerType: 'guests' } });
    } finally { initConversationControlPlane(); initProfileGate(); initProfileService(); }
  });

  it.each([
    { intent: 'restaurant_search', role: 'change_existing_criteria' },
    { intent: 'hotel_search', role: 'new_intent' },
  ] as const)('keeps an active draft answer authoritative despite model $role / $intent', async ({ intent, role }) => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async (_prompt, context) =>
        context.message.text === 'Restaurants'
          ? { role: 'new_intent', intent: 'restaurant_search', entities: {}, confidence: 0.95,
              suggestedAction: 'none', responseText: 'Which dining area and how many guests?' }
          : { role, intent, confidence: 0.95,
              entities: { location: 'Galle', guests: 7 }, suggestedAction: 'none',
              responseText: 'Galle sounds good.' } } }),
    }));
    const send = (id: string, body: string) => processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: body,
    }), `corr-${id}`);
    try {
      await send('SM-phase8-active-pending-start', 'Restaurants');
      await new RestaurantSearchSessionService(cache).saveAwaitingPreferences(traveller, {});
      const answer = await send('SM-phase8-active-pending-area', 'Colombo');
      expect(answer.reply).toContain('how many guests?');
      expect(answer.reply).not.toContain('Galle');
      const criteria = (await new RestaurantSearchSessionService(cache).getAuthoritative(traveller))?.criteria;
      expect(criteria).toMatchObject({ location: 'Colombo' });
      expect(criteria).not.toHaveProperty('guests');
      expect(await continuation.load(inbound('SM-phase8-active-pending-area', 'Colombo')))
        .toMatchObject({ topic: 'restaurant', pendingQuestion: { expectedAnswerType: 'guests' } });
    } finally { initConversationControlPlane(); initProfileGate(); initProfileService(); }
  });

  it('accepts area and guest count together only when both appear in the traveller message', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async (_prompt, context) =>
        context.message.text === 'Restaurants'
          ? { role: 'new_intent', intent: 'restaurant_search', entities: {}, confidence: 0.95,
              suggestedAction: 'none', responseText: 'Which dining area and how many guests?' }
          : { role: 'answer_to_current_question', intent: 'restaurant_search', confidence: 0.95,
              entities: { location: 'Colombo', guests: 2, diningDate: '2026-12-01' },
              suggestedAction: 'none', responseText: 'Got it.' } } }),
    }));
    const send = (id: string, body: string) => processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: body,
    }), `corr-${id}`);
    try {
      await send('SM-phase8-multifield-start', 'Restaurants');
      const answer = await send('SM-phase8-multifield-answer', 'Colombo for 2 guests');
      expect(answer.reply).not.toContain('how many guests?');
      const criteria = (await new RestaurantSearchSessionService(cache).getAuthoritative(traveller))?.criteria;
      expect(criteria).toMatchObject({ location: 'Colombo', guests: 2 });
      expect(criteria).not.toHaveProperty('diningDate');
      expect((await continuation.load(inbound('SM-phase8-multifield-answer', 'Colombo for 2 guests')))
        ?.pendingQuestion?.expectedAnswerType).not.toBe('guests');
      expect(await cache.getJson(cacheKey)).toMatchObject({ topic: 'restaurant' });
    } finally { initConversationControlPlane(); initProfileGate(); initProfileService(); }
  });

  it('rejects a night count as a hotel area, then accepts it after the area is saved', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async (_prompt, context) =>
        context.message.text === 'Hotels'
          ? { role: 'new_intent', intent: 'hotel_search', entities: {}, confidence: 0.95,
              suggestedAction: 'none', responseText: 'Which hotel area and how many nights?' }
          : { role: 'answer_to_current_question', intent: 'hotel_search',
              entities: context.message.text === 'Galle' ? { location: 'Galle' } : { durationNights: 2 },
              confidence: 0.95, suggestedAction: 'none', responseText: 'Got it.' } } }),
    }));
    const send = (id: string, body: string) => processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: body,
    }), `corr-${id}`);
    try {
      await send('SM-phase8-ordered-hotel-start', 'Hotels');
      const invalid = await send('SM-phase8-ordered-hotel-invalid', '2 nights');
      expect(invalid.reply).toContain('Which hotel area?');
      expect(await continuation.load(inbound('SM-phase8-ordered-hotel-invalid', '2 nights'))).toMatchObject({
        topic: 'hotel', pendingQuestion: { expectedAnswerType: 'location',
          remaining: [{ expectedAnswerType: 'nights' }] },
      });
      expect(await cache.getJson(cacheKey)).toMatchObject({ topic: 'hotel',
        pendingQuestion: { expectedAnswerType: 'location' } });
      expect(await new HotelSearchSessionService(cache).getAuthoritative(traveller)).toBeNull();
      await cache.deleteKey(cacheKey);
      const area = await send('SM-phase8-ordered-hotel-area', 'Galle');
      expect(area.reply).toContain('how many nights?');
      expect((await new HotelSearchSessionService(cache).getAuthoritative(traveller))?.criteria.location)
        .toBe('Galle');
      expect((await cache.getJson<{ criteria: Record<string, unknown> }>(`hotel-search:${traveller}`))?.criteria.location)
        .toBe('Galle');
      expect(await continuation.load(inbound('SM-phase8-ordered-hotel-area', 'Galle'))).toMatchObject({
        topic: 'hotel', pendingQuestion: { expectedAnswerType: 'nights' },
      });
      const duration = await send('SM-phase8-ordered-hotel-duration', '2');
      expect(duration.reply).not.toContain('how many nights?');
      expect((await new HotelSearchSessionService(cache).getAuthoritative(traveller))?.criteria)
        .toMatchObject({ location: 'Galle', durationNights: 2 });
      expect(await continuation.load(inbound('SM-phase8-ordered-hotel-duration', '2'))).toMatchObject({
        topic: 'hotel', pendingQuestion: null,
      });
    } finally { initConversationControlPlane(); initProfileGate(); initProfileService(); }
  });

  it('still accepts an explicit service switch while a field answer is pending', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async (_prompt, context) =>
        context.message.text === 'Restaurants'
          ? { role: 'new_intent', intent: 'restaurant_search', entities: {}, confidence: 0.95,
              suggestedAction: 'none', responseText: 'Which dining area?' }
          : { role: 'new_intent', intent: 'hotel_search', entities: {}, confidence: 0.95,
              taskTransition: 'switch', suggestedAction: 'none',
              responseText: 'Which area would you prefer for your hotel?' } } }),
    }));
    const send = (id: string, body: string) => processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: body,
    }), `corr-${id}`);
    try {
      await send('SM-phase8-pending-switch-start', 'Restaurants');
      const switched = await send('SM-phase8-pending-switch-hotel', 'Hotels');
      expect(switched.reply).toContain('Which area would you prefer for your hotel?');
      expect(await continuation.load(inbound('SM-phase8-pending-switch-hotel', 'Hotels'))).toMatchObject({
        topic: 'hotel', pendingQuestion: { expectedAnswerType: 'location' },
      });
      expect(await cache.getJson(cacheKey)).toMatchObject({ topic: 'hotel',
        pendingQuestion: { expectedAnswerType: 'location' } });
      expect(await new RestaurantSearchSessionService(cache).getAuthoritative(traveller)).toBeNull();
    } finally { initConversationControlPlane(); initProfileGate(); initProfileService(); }
  });

  it.each([
    { includeMetadata: true, coordinated: false }, { includeMetadata: false, coordinated: false },
    { includeMetadata: true, coordinated: true }, { includeMetadata: false, coordinated: true },
  ])('persists dining area and guests separately: $includeMetadata $coordinated', async ({ includeMetadata, coordinated }) => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    const areaQuestion = coordinated ? 'Which dining area' : 'Which area would you prefer for dining?';
    const guestQuestion = coordinated ? 'how many guests?' : 'How many guests will join you for dining?';
    const fullQuestion = coordinated ? `${areaQuestion} and ${guestQuestion}` : `${areaQuestion} ${guestQuestion}`;
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async (_prompt, context) => {
        if (context.message.text === 'Restaurants') return {
          role: 'new_intent', intent: 'restaurant_search', entities: {}, confidence: 0.95,
          suggestedAction: 'none', responseText: fullQuestion,
          ...(includeMetadata ? { followUpQuestion: { text: fullQuestion, expectedAnswerType: 'location' } } : {}),
        };
        if (context.message.text === 'Colombo') return {
          role: 'answer_to_current_question', intent: 'restaurant_search', entities: { location: 'Colombo' },
          confidence: 0.95, suggestedAction: 'none', responseText: 'Got it, Colombo.',
        };
        return { role: 'answer_to_current_question', intent: 'restaurant_search', entities: { guests: 2 },
          confidence: 0.95, suggestedAction: 'none', responseText: 'Two guests, noted.' };
      } } }),
    }));
    const send = (id: string, body: string) => processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: body,
    }), `corr-${id}`);
    try {
      const first = await send('SM-phase8-dining-two-questions', 'Restaurants');
      expect(first.reply).toContain(areaQuestion);
      expect(first.reply).toContain(guestQuestion);
      expect(await continuation.load(inbound('SM-phase8-dining-two-questions', 'Restaurants'))).toMatchObject({
        topic: 'restaurant', pendingQuestion: { text: areaQuestion, expectedAnswerType: 'location',
          remaining: [{ text: guestQuestion, expectedAnswerType: 'guests' }] },
      });
      await cache.deleteKey(cacheKey);
      const area = await send('SM-phase8-dining-area', 'Colombo');
      expect(area.reply).toContain(guestQuestion);
      expect((await new RestaurantSearchSessionService(cache).getAuthoritative(traveller))?.criteria)
        .toMatchObject({ location: 'Colombo' });
      expect(await continuation.load(inbound('SM-phase8-dining-area', 'Colombo'))).toMatchObject({
        topic: 'restaurant', pendingQuestion: { text: guestQuestion, expectedAnswerType: 'guests' },
      });
      await cache.deleteKey(cacheKey);
      await cache.deleteKey(`restaurant-search:${traveller}`);
      const guests = await send('SM-phase8-dining-guests', '2');
      expect(guests.reply).not.toContain('Which area');
      expect((await new RestaurantSearchSessionService(cache).getAuthoritative(traveller))?.criteria)
        .toMatchObject({ location: 'Colombo', guests: 2 });
      expect(await continuation.load(inbound('SM-phase8-dining-guests', '2'))).toMatchObject({
        topic: 'restaurant', pendingQuestion: null,
      });
    } finally { initConversationControlPlane(); initProfileGate(); initProfileService(); }
  });

  it('reconciles a short night count into the same durable hotel draft', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    const question = 'How many nights would you like for your stay?';
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async (_prompt, context) =>
        context.message.text === 'Hotels'
          ? { role: 'new_intent', intent: 'hotel_search', entities: {}, confidence: 0.95,
              suggestedAction: 'none', responseText: question,
              followUpQuestion: { text: question, expectedAnswerType: 'nights' } }
          : { role: 'answer_to_current_question', intent: 'hotel_search', entities: {}, confidence: 0.95,
              suggestedAction: 'none', responseText: 'Two nights, noted.' } } }),
    }));
    const send = (id: string, body: string) => processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: body,
    }), `corr-${id}`);
    try {
      const first = await send('SM-phase8-hotel-nights-question', 'Hotels');
      expect(first.reply).toContain(question);
      expect(await continuation.load(inbound('SM-phase8-hotel-nights-question', 'Hotels'))).toMatchObject({
        topic: 'hotel', pendingQuestion: { text: question, expectedAnswerType: 'nights' },
      });
      const answer = await send('SM-phase8-hotel-nights-answer', '2');
      expect(answer.reply).toContain('2');
      expect((await new HotelSearchSessionService(cache).getAuthoritative(traveller))?.criteria)
        .toMatchObject({ durationNights: 2 });
      const state = await continuation.load(inbound('SM-phase8-hotel-nights-answer', '2'));
      expect(state).toMatchObject({ topic: 'hotel', pendingQuestion: null });
      await cache.deleteKey(`hotel-search:${traveller}`);
      expect((await new HotelSearchSessionService(cache).getAuthoritative(traveller))?.criteria.durationNights).toBe(2);
    } finally { initConversationControlPlane(); initProfileGate(); initProfileService(); }
  });

  it('keeps a coordinated hotel-area and night-count question through separate answers and Redis loss', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async (_prompt, context) =>
        context.message.text === 'Hotels'
          ? { role: 'new_intent', intent: 'hotel_search', entities: {}, confidence: 0.95,
              suggestedAction: 'none', responseText: 'Which hotel area and how many nights?' }
          : context.message.text === 'Galle'
            ? { role: 'answer_to_current_question', intent: 'hotel_search', entities: { location: 'Galle' },
                confidence: 0.95, suggestedAction: 'none', responseText: 'Got it, Galle.' }
            : { role: 'answer_to_current_question', intent: 'hotel_search', entities: {},
                confidence: 0.95, suggestedAction: 'none', responseText: 'Two nights, noted.' } } }),
    }));
    const send = (id: string, body: string) => processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: body,
    }), `corr-${id}`);
    try {
      expect((await send('SM-phase8-combined-hotel-question', 'Hotels')).reply)
        .toContain('Which hotel area and how many nights?');
      expect(await continuation.load(inbound('SM-phase8-combined-hotel-question', 'Hotels'))).toMatchObject({
        topic: 'hotel', pendingQuestion: { text: 'Which hotel area', expectedAnswerType: 'location',
          remaining: [{ text: 'how many nights?', expectedAnswerType: 'nights' }] },
      });
      expect((await send('SM-phase8-combined-hotel-area', 'Galle')).reply).toContain('how many nights?');
      expect(await continuation.load(inbound('SM-phase8-combined-hotel-area', 'Galle'))).toMatchObject({
        topic: 'hotel', pendingQuestion: { text: 'how many nights?', expectedAnswerType: 'nights' },
      });
      await cache.deleteKey(cacheKey);
      await cache.deleteKey(`hotel-search:${traveller}`);
      await send('SM-phase8-combined-hotel-nights', '2');
      expect((await new HotelSearchSessionService(cache).getAuthoritative(traveller))?.criteria)
        .toMatchObject({ location: 'Galle', durationNights: 2 });
      expect(await continuation.load(inbound('SM-phase8-combined-hotel-nights', '2'))).toMatchObject({
        topic: 'hotel', pendingQuestion: null,
      });
    } finally { initConversationControlPlane(); initProfileGate(); initProfileService(); }
  });

  it.each([true, false])('keeps validated hotel draft fields authoritative: metadata=%s', async (metadata) => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const hotel = new HotelSearchSessionService(cache);
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    const question = 'Which hotel area and how many guests and how many nights?';
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async (_prompt, context) => {
        const text = context.message.text;
        if (text === 'Hotels') return { role: 'new_intent', intent: 'hotel_search', entities: {},
          confidence: 0.95, suggestedAction: 'none', responseText: question,
          ...(metadata ? { followUpQuestion: { text: question, expectedAnswerType: 'location' } } : {}) };
        if (text === 'Actually, make it 8 guests') return {
          role: 'change_existing_criteria', intent: 'hotel_search', entities: { guests: 8, durationNights: 9 },
          confidence: 0.95, suggestedAction: 'none', responseText: 'I have changed the guest count to 8.',
        };
        return { role: 'answer_to_current_question', intent: 'hotel_search', confidence: 0.95,
          entities: text === 'Colombo' ? { location: 'Galle', guests: 7 }
            : text === '2' && context.pendingQuestion?.expectedAnswerType === 'guests'
              ? { guests: 8, durationNights: 9 } : { durationNights: 8, guests: 9 },
          suggestedAction: 'none', responseText: 'Got it.',
          ...(metadata ? { followUpQuestion: { text: 'Got it.', expectedAnswerType: 'preference' } } : {}),
        };
      } } }),
    }));
    const send = (id: string, body: string) => processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: body,
    }), `corr-${id}`);
    const redisHotel = () => cache.getJson<{ criteria: Record<string, unknown> }>(`hotel-search:${traveller}`);
    try {
      await send('SM-phase8-hotel-authority-start', 'Hotels');
      const area = await send('SM-phase8-hotel-authority-area', 'Colombo');
      expect(area.reply).not.toContain('Galle');
      expect((await hotel.getAuthoritative(traveller))?.criteria).toMatchObject({ location: 'Colombo' });
      expect((await redisHotel())?.criteria).toMatchObject({ location: 'Colombo' });
      expect((await hotel.getAuthoritative(traveller))?.criteria).not.toHaveProperty('guests');
      expect(await continuation.load(inbound('SM-phase8-hotel-authority-area', 'Colombo')))
        .toMatchObject({ topic: 'hotel', pendingQuestion: { expectedAnswerType: 'guests' } });

      const count = await send('SM-phase8-hotel-authority-guests', '2');
      expect(count.reply).not.toContain('8 guests');
      expect((await hotel.getAuthoritative(traveller))?.criteria).toMatchObject({ location: 'Colombo', guests: 2 });
      expect((await redisHotel())?.criteria).toMatchObject({ location: 'Colombo', guests: 2 });
      expect((await hotel.getAuthoritative(traveller))?.criteria).not.toHaveProperty('durationNights');
      expect(await continuation.load(inbound('SM-phase8-hotel-authority-guests', '2')))
        .toMatchObject({ topic: 'hotel', pendingQuestion: { expectedAnswerType: 'nights' } });

      await send('SM-phase8-hotel-authority-correction', 'Actually, make it 8 guests');
      expect((await hotel.getAuthoritative(traveller))?.criteria).toMatchObject({ location: 'Colombo', guests: 8 });
      expect((await redisHotel())?.criteria).toMatchObject({ location: 'Colombo', guests: 8 });
      expect((await hotel.getAuthoritative(traveller))?.criteria).not.toHaveProperty('durationNights');
      expect(await continuation.load(inbound('SM-phase8-hotel-authority-correction', 'Actually, make it 8 guests')))
        .toMatchObject({ topic: 'hotel', pendingQuestion: { expectedAnswerType: 'nights' } });

      await send('SM-phase8-hotel-authority-nights', '2');
      expect((await hotel.getAuthoritative(traveller))?.criteria)
        .toMatchObject({ location: 'Colombo', guests: 8, durationNights: 2 });
      expect((await redisHotel())?.criteria).toMatchObject({ location: 'Colombo', guests: 8, durationNights: 2 });
      expect(await continuation.load(inbound('SM-phase8-hotel-authority-nights', '2')))
        .toMatchObject({ topic: 'hotel', pendingQuestion: null });
      await cache.deleteKey(`hotel-search:${traveller}`);
      expect((await hotel.get(traveller))?.criteria).toMatchObject({ location: 'Colombo', guests: 8, durationNights: 2 });
    } finally { initConversationControlPlane(); initProfileGate(); initProfileService(); }
  });

  it('persists both explicitly supplied hotel fields despite conflicting model proposals', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const hotel = new HotelSearchSessionService(cache);
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => ({ ...profile }) } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async (_prompt, context) =>
        context.message.text === 'Hotels'
          ? { role: 'new_intent', intent: 'hotel_search', entities: {}, confidence: 0.95,
              suggestedAction: 'none', responseText: 'Which hotel area and how many guests?' }
          : { role: 'answer_to_current_question', intent: 'hotel_search', confidence: 0.95,
              entities: { location: 'Galle', guests: 8, durationNights: 9 },
              suggestedAction: 'none', responseText: 'Got it.' } } }),
    }));
    const send = (id: string, body: string) => processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: body,
    }), `corr-${id}`);
    try {
      await send('SM-phase8-hotel-multi-start', 'Hotels');
      await send('SM-phase8-hotel-multi-answer', 'Colombo for 2 guests');
      expect((await hotel.getAuthoritative(traveller))?.criteria).toMatchObject({ location: 'Colombo', guests: 2 });
      expect((await cache.getJson<{ criteria: Record<string, unknown> }>(`hotel-search:${traveller}`))?.criteria)
        .toMatchObject({ location: 'Colombo', guests: 2 });
      expect((await hotel.getAuthoritative(traveller))?.criteria).not.toHaveProperty('durationNights');
      const continued = await continuation.load(inbound('SM-phase8-hotel-multi-answer', 'Colombo for 2 guests'));
      expect(continued?.topic).toBe('hotel');
      expect(continued?.pendingQuestion?.expectedAnswerType).not.toBe('guests');
    } finally { initConversationControlPlane(); initProfileGate(); initProfileService(); }
  });

  it.each([
    { label: 'restaurant', cue: 'Restaurants', intent: 'restaurant_search',
      question: 'How many guests for dining?', field: 'guests', cachePrefix: 'restaurant-search' },
    { label: 'excursion', cue: 'Activities', intent: 'excursion_search',
      question: 'How many guests for excursions?', field: 'guests', cachePrefix: 'excursion-search' },
    { label: 'logistics', cue: 'Transport', intent: 'logistics_request',
      question: 'How many passengers for transport?', field: 'passengers', cachePrefix: 'logistics-search' },
  ] as const)('uses the same validated draft patch for $label', async ({ cue, intent, question, field, cachePrefix }) => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async (_prompt, context) =>
        context.message.text === cue
          ? { role: 'new_intent', intent, entities: {}, confidence: 0.95,
              suggestedAction: 'none', responseText: question }
          : { role: 'answer_to_current_question', intent, confidence: 0.95,
              entities: { [field]: 8 }, suggestedAction: 'none', responseText: 'Eight noted.' } } }),
    }));
    const send = (id: string, body: string) => processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: body,
    }), `corr-${id}`);
    const service = intent === 'restaurant_search' ? new RestaurantSearchSessionService(cache)
      : intent === 'excursion_search' ? new ExcursionSearchSessionService(cache)
      : new LogisticsSearchSessionService(cache);
    try {
      await send(`SM-phase8-${intent}-start`, cue);
      await service.saveAwaitingPreferences(traveller, {});
      const answer = await send(`SM-phase8-${intent}-answer`, '2');
      expect(answer.reply).not.toContain('Eight');
      expect((await service.getAuthoritative(traveller))?.criteria).toMatchObject({ [field]: 2 });
      expect((await cache.getJson<{ criteria: Record<string, unknown> }>(`${cachePrefix}:${traveller}`))?.criteria)
        .toMatchObject({ [field]: 2 });
      expect(await continuation.load(inbound(`SM-phase8-${intent}-answer`, '2')))
        .toMatchObject({ pendingQuestion: null });
    } finally { initConversationControlPlane(); initProfileGate(); initProfileService(); }
  });

  it('clarifies an unrecognized coordinated detail without accepting a guessed field', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const hotel = new HotelSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, {});
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
        role: 'new_intent', intent: 'hotel_search', entities: {}, confidence: 0.95,
        suggestedAction: 'none', responseText: 'Which hotel area and what else would matter?',
        followUpQuestion: { text: 'Which hotel area?', expectedAnswerType: 'location' },
      }) } }),
    }));
    try {
      const reply = await processNormalizedInboundMessage(normalizeInboundMessage({
        MessageSid: 'SM-phase8-ambiguous-coordination', From: traveller,
        To: 'whatsapp:+15550000000', Body: 'Hotels',
      }), 'corr-phase8-ambiguous-coordination');
      expect(reply.reply).toBe('Could you clarify which detail you would like to provide first?');
      expect((await hotel.getAuthoritative(traveller))?.criteria.location).toBeUndefined();
      expect(await continuation.load(inbound('SM-phase8-ambiguous-coordination', 'Hotels'))).toMatchObject({
        topic: 'hotel', pendingQuestion: { text: reply.reply },
      });
      expect((await continuation.load(inbound('SM-phase8-ambiguous-coordination', 'Hotels')))
        ?.pendingQuestion?.expectedAnswerType).toBeUndefined();
    } finally { initConversationControlPlane(); initProfileGate(); initProfileService(); }
  });

  it('uses the actual LLM client and parser with a controlled local server across persisted turns', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const requests: string[] = [];
    let decisions = 0;
    const server = createServer((request, response) => {
      let body = '';
      request.on('data', (part) => { body += part; });
      request.on('end', () => {
        const payload = JSON.parse(body) as { tools?: unknown; messages: Array<{ content: string }> };
        requests.push(payload.messages.map((message) => message.content).join('\n'));
        let content: string;
        if (payload.tools) {
          decisions += 1;
          const proposal = decisions === 1
            ? { responseText: 'Sigiriya noted.', destinationUpdate: { action: 'set', destinations: ['Sigiriya'] } }
            : decisions === 2
              ? { responseText: 'Ella instead.', destinationUpdate: { action: 'set', destinations: ['Ella'] } }
              : decisions === 3
                ? { responseText: 'Let me check.', knowledgeRequest: { destinations: ['Ella'], topics: [],
                  informationNeed: 'What can I do there?', contextAction: 'reference' } }
                : decisions === 4 ? { intent: 'search_hotels', responseText: 'I have updated your hotel destination.',
                  fieldUpdates: { location: 'Ella' }, taskTransition: 'continue',
                  destinationUpdate: { action: 'set', destinations: ['Ella'] } }
                  : { intent: decisions === 5 ? 'search_transport' : 'search_excursions',
                    responseText: 'I have updated your destination.', fieldUpdates: { destination: 'Ella' },
                    taskTransition: 'continue', destinationUpdate: { action: 'set', destinations: ['Ella'] } };
          content = JSON.stringify({ intent: 'general_inquiry', parameters: {}, missingFields: [],
            suggestedAction: 'none', taskTransition: 'none', confidence: .95, ...proposal });
        } else content = 'Little Adam’s Peak is a hill southeast of Ella with views over the surrounding area.';
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ choices: [{ message: { content } }] }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Local test server did not start');
    initLLMService({ provider: 'openai', apiKey: 'synthetic-only', model: 'controlled-test',
      baseUrl: `http://127.0.0.1:${address.port}` });
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: new LLMDecisionInterpreter() }) }));
    const send = (id: string, body: string) => processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: body,
    }), `corr-${id}`, true);
    try {
      await send('SM-llm-context-first', 'I am going to Sigiriya');
      await send('SM-llm-context-correction', 'Actually, Ella instead');
      const third = await send('SM-llm-context-followup', 'What can I do there?');
      expect(third.reply).toContain('Little Adam');
      expect(third.reply).toContain('https://en.wikipedia.org/wiki/Ella');
      expect((await continuation.load(third.canonicalEvent!))?.destinationContext?.current).toBe('Ella');
      const hotel = new HotelSearchSessionService(cache);
      await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
      const fourth = await send('SM-llm-context-hotel', 'Change the hotel destination to Ella');
      expect(fourth.reply).toContain('updated your hotel destination');
      expect((await hotel.getAuthoritative(traveller))?.criteria.location).toBe('Ella');
      expect((await continuation.load(fourth.canonicalEvent!))?.destinationContext?.current).toBe('Ella');
      await setWorkflowLifecycleFixture(hotel, traveller, 'paused');
      const logistics = new LogisticsSearchSessionService(cache);
      await logistics.saveAwaitingPreferences(traveller, { pickupLocation: 'Colombo', destination: 'Galle' });
      const fifth = await send('SM-llm-context-transport', 'Change the transport destination to Ella');
      expect(fifth.reply).toContain('updated your destination');
      expect((await logistics.getAuthoritative(traveller))?.criteria.destination).toBe('Ella');
      await setWorkflowLifecycleFixture(logistics, traveller, 'paused');
      const excursion = new ExcursionSearchSessionService(cache);
      await excursion.saveAwaitingPreferences(traveller, { destination: 'Sigiriya' });
      const sixth = await send('SM-llm-context-excursion', 'Change the excursion destination to Ella');
      expect(sixth.reply).toContain('updated your destination');
      expect((await excursion.getAuthoritative(traveller))?.criteria.destination).toBe('Ella');
      expect((await continuation.load(sixth.canonicalEvent!))?.destinationContext?.current).toBe('Ella');
      expect(decisions).toBe(6);
      expect(requests.some((payload) => payload.includes('destinationUpdate'))).toBe(true);
    } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
  });

  it('commits a destination and excursion criteria change through the message-service path', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const excursion = new ExcursionSearchSessionService(cache);
    await excursion.saveAwaitingPreferences(traveller, { destination: 'Sigiriya' });
    const before = await excursion.getAuthoritative(traveller);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
        role: 'change_existing_criteria', intent: 'excursion_search', entities: { destination: 'Ella' }, confidence: .95,
        taskTransition: 'continue', suggestedAction: 'none', responseText: 'I will change the excursion destination.',
        destinationUpdate: { action: 'set', destinations: ['Ella'] },
      }) } }),
    }));
    const reply = await processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: 'SM-context-coupled-excursion', From: traveller, To: 'whatsapp:+15550000000',
      Body: 'Change the excursion destination to Ella',
    }), 'corr-context-coupled-excursion', true);
    expect(reply.reply).toContain('change the excursion destination');
    const after = await excursion.getAuthoritative(traveller);
    expect(after?.id).toBe(before?.id);
    expect(after?.criteria.destination).toBe('Ella');
    expect(after!.revision).toBeGreaterThan(before!.revision!);
    expect((await continuation.load(reply.canonicalEvent!))?.destinationContext?.current).toBe('Ella');
    expect((await excursion.get(traveller))?.criteria.destination).toBe('Ella');
    expect(await cache.getJson(`excursion-search:${traveller}`)).toMatchObject({ criteria: { destination: 'Ella' } });
  });

  it('commits a destination and transport criteria change through the message-service path', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const logistics = new LogisticsSearchSessionService(cache);
    await logistics.saveAwaitingPreferences(traveller, { pickupLocation: 'Colombo', destination: 'Galle' });
    const before = await logistics.getAuthoritative(traveller);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
        role: 'change_existing_criteria', intent: 'logistics_request', entities: { destination: 'Ella' }, confidence: .95,
        taskTransition: 'continue', suggestedAction: 'none', responseText: 'I will change the transport destination.',
        destinationUpdate: { action: 'set', destinations: ['Ella'] },
      }) } }),
    }));
    const reply = await processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: 'SM-context-coupled-transport', From: traveller, To: 'whatsapp:+15550000000',
      Body: 'Change the transport destination to Ella',
    }), 'corr-context-coupled-transport', true);
    expect(reply.reply).toContain('change the transport destination');
    const after = await logistics.getAuthoritative(traveller);
    expect(after?.id).toBe(before?.id);
    expect(after?.criteria.destination).toBe('Ella');
    expect(after!.revision).toBeGreaterThan(before!.revision!);
    expect((await continuation.load(reply.canonicalEvent!))?.destinationContext?.current).toBe('Ella');
    expect((await logistics.get(traveller))?.criteria.destination).toBe('Ella');
    expect(await cache.getJson(`logistics-search:${traveller}`)).toMatchObject({ criteria: { destination: 'Ella' } });
  });

  it('rejects a stale conversation revision without committing a staged hotel change', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const prior = inbound('SM-atomic-stale-prior', 'I am considering Colombo');
    await events.saveAccepted(prior, prior.payload, prior.metadata);
    const hotel = new HotelSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    const before = await hotel.getAuthoritative(traveller);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => {
        await pool.query('UPDATE journey_event_checkpoints SET conversation_revision=conversation_revision+1 WHERE user_key=$1', [traveller]);
        return { role: 'change_existing_criteria', intent: 'hotel_search', entities: { location: 'Ella' }, confidence: .95,
          taskTransition: 'continue', suggestedAction: 'none', responseText: 'I will change the hotel destination.',
          destinationUpdate: { action: 'set', destinations: ['Ella'] } };
      } } }),
    }));
    const reply = await processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: 'SM-atomic-stale-context', From: traveller, To: 'whatsapp:+15550000000',
      Body: 'Change the hotel destination to Ella',
    }), 'corr-atomic-stale-context', true);
    expect(reply.reply).toContain('out of date');
    const after = await hotel.getAuthoritative(traveller);
    expect(after?.revision).toBe(before?.revision);
    expect(after?.criteria).toEqual(before?.criteria);
    expect((await continuation.load(inbound('SM-atomic-stale-context', 'Change the hotel destination to Ella')))
      ?.destinationContext).toBeNull();
  });

  it('rolls back a staged hotel change when its checkpoint write fails in the message path', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const hotel = new HotelSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    const before = await hotel.getAuthoritative(traveller);
    await pool.query(`CREATE FUNCTION yana_test_fail_context_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.user_key = 'whatsapp:+94770000984' AND
        NEW.conversation_destination_context IS DISTINCT FROM OLD.conversation_destination_context
        THEN RAISE EXCEPTION 'synthetic checkpoint failure'; END IF; RETURN NEW; END $$`);
    try {
      await pool.query(`CREATE TRIGGER yana_test_fail_context_write BEFORE UPDATE ON journey_event_checkpoints
        FOR EACH ROW EXECUTE FUNCTION yana_test_fail_context_write()`);
      initConversationControlPlane(new ConversationControlPlane({ continuation,
        interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
          role: 'change_existing_criteria', intent: 'hotel_search', entities: { location: 'Ella' }, confidence: .95,
          taskTransition: 'continue', suggestedAction: 'none', responseText: 'I will change the hotel destination.',
          destinationUpdate: { action: 'set', destinations: ['Ella'] },
        }) } }),
      }));
      await expect(processNormalizedInboundMessage(normalizeInboundMessage({
        MessageSid: 'SM-atomic-checkpoint-failure', From: traveller, To: 'whatsapp:+15550000000',
        Body: 'Change the hotel destination to Ella',
      }), 'corr-atomic-checkpoint-failure', true)).rejects.toThrow();
      const after = await hotel.getAuthoritative(traveller);
      expect(after?.id).toBe(before?.id);
      expect(after?.revision).toBe(before?.revision);
      expect(after?.criteria).toEqual(before?.criteria);
      expect((await continuation.load(inbound('SM-atomic-checkpoint-failure', 'Change the hotel destination to Ella')))
        ?.destinationContext ?? null).toBeNull();
      const receipt = await pool.query("SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1", ['SM-atomic-checkpoint-failure']);
      expect(receipt.rows[0]?.processing_status).toBe('retryable');
      expect(await events.findByUserId(traveller)).toBeNull();
    } finally {
      await pool.query('DROP TRIGGER IF EXISTS yana_test_fail_context_write ON journey_event_checkpoints');
      await pool.query('DROP FUNCTION IF EXISTS yana_test_fail_context_write()');
    }
  });

  it('rolls back accepted event and destination when hotel persistence fails', async () => {
    const prior = inbound('SM-hotel-failure-prior', 'I am considering Colombo');
    await events.saveAccepted(prior, prior.payload, prior.metadata);
    const hotel = new HotelSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    const before = await hotel.getAuthoritative(traveller);
    await pool.query(`CREATE FUNCTION yana_test_fail_hotel_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.user_id = (SELECT user_id FROM users WHERE phone_number='+94770000984') AND
        NEW.notification_preferences->'yanaHotelSearchSessions' IS DISTINCT FROM OLD.notification_preferences->'yanaHotelSearchSessions'
        THEN RAISE EXCEPTION 'synthetic hotel persistence failure'; END IF; RETURN NEW; END $$`);
    try {
      await pool.query('CREATE TRIGGER yana_test_fail_hotel_write BEFORE UPDATE ON user_preferences FOR EACH ROW EXECUTE FUNCTION yana_test_fail_hotel_write()');
      initConversationControlPlane(new ConversationControlPlane({
        interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
          role: 'change_existing_criteria', intent: 'hotel_search', entities: { location: 'Ella' }, confidence: .95,
          taskTransition: 'continue', suggestedAction: 'none', responseText: 'I will change the hotel destination.',
          destinationUpdate: { action: 'set', destinations: ['Ella'] },
        }) } }),
      }));
      const response = await processNormalizedInboundMessage(normalizeInboundMessage({
        MessageSid: 'SM-production-hotel-write-failure', From: traveller, To: 'whatsapp:+15550000000',
        Body: 'Change the hotel destination to Ella',
      }), 'corr-production-hotel-write-failure', true);
      expect(response.reply).toContain('could not save');
      expect((await events.findByUserId(traveller))?.eventId).toBe(prior.eventId);
      expect((await hotel.getAuthoritative(traveller))?.criteria).toEqual(before?.criteria);
      expect((await hotel.getAuthoritative(traveller))?.revision).toBe(before?.revision);
      expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1',
        ['SM-production-hotel-write-failure'])).rows[0]?.processing_status).toBe('retryable');
      expect((await new PostgresConversationContinuationRepository().find(traveller, prior.conversationId))?.destinationContext).toBeNull();
    } finally {
      await pool.query('DROP TRIGGER IF EXISTS yana_test_fail_hotel_write ON user_preferences');
      await pool.query('DROP FUNCTION IF EXISTS yana_test_fail_hotel_write()');
    }
  });

  it('recovers a committed hotel correction after its cache client disconnects', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const hotel = new HotelSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      workflowSessions: { hotel, restaurant: new RestaurantSearchSessionService(cache),
        excursion: new ExcursionSearchSessionService(cache), logistics: new LogisticsSearchSessionService(cache),
        itinerary: new ItinerarySessionService(cache) } as any,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
        role: 'change_existing_criteria', intent: 'hotel_search', entities: { location: 'Ella' }, confidence: .95,
        taskTransition: 'continue', suggestedAction: 'none', responseText: 'I will change the hotel destination.',
        destinationUpdate: { action: 'set', destinations: ['Ella'] },
      }) } }),
    }));
    await cache.disconnect();
    try {
      const reply = await processNormalizedInboundMessage(normalizeInboundMessage({
        MessageSid: 'SM-atomic-cache-disconnected', From: traveller, To: 'whatsapp:+15550000000',
        Body: 'Change the hotel destination to Ella',
      }), 'corr-atomic-cache-disconnected', true);
      expect(reply.reply).toContain('change the hotel destination');
      expect((await hotel.getAuthoritative(traveller))?.criteria.location).toBe('Ella');
      expect((await continuation.load(reply.canonicalEvent!))?.destinationContext?.current).toBe('Ella');
    } finally { await cache.connect(); }
    expect((await hotel.get(traveller))?.criteria.location).toBe('Ella');
    expect(await cache.getJson(`hotel-search:${traveller}`)).toMatchObject({ criteria: { location: 'Ella' } });
  });

  it('commits a destination and hotel criteria change through the message-service path', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const hotel = new HotelSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    const before = await hotel.getAuthoritative(traveller);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
        role: 'change_existing_criteria', intent: 'hotel_search', entities: { location: 'Ella' }, confidence: .95,
        taskTransition: 'continue', suggestedAction: 'none', responseText: 'I will change the hotel destination.',
        destinationUpdate: { action: 'set', destinations: ['Ella'] },
      }) } }),
    }));
    const reply = await processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: 'SM-context-coupled-hotel', From: traveller, To: 'whatsapp:+15550000000',
      Body: 'Change the hotel destination to Ella',
    }), 'corr-context-coupled-hotel', true);
    expect(reply.reply).toContain('change the hotel destination');
    const after = await hotel.getAuthoritative(traveller);
    expect(after?.id).toBe(before?.id);
    expect(after?.criteria.location).toBe('Ella');
    expect(after!.revision).toBeGreaterThan(before!.revision!);
    expect((await continuation.load(reply.canonicalEvent!))?.destinationContext?.current).toBe('Ella');
    expect((await hotel.get(traveller))?.criteria.location).toBe('Ella');
    expect(await cache.getJson(`hotel-search:${traveller}`)).toMatchObject({ criteria: { location: 'Ella' } });
  });

  it('atomically accepts a hotel criteria-only correction through the message path', async () => {
    const prior = inbound('SM-criteria-only-prior', 'I am considering Colombo');
    await events.saveAccepted(prior, prior.payload, prior.metadata);
    const hotel = new HotelSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    const before = await hotel.getAuthoritative(traveller);
    initConversationControlPlane(new ConversationControlPlane({
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
        role: 'change_existing_criteria', intent: 'hotel_search', entities: { location: 'Ella' }, confidence: .95,
        taskTransition: 'continue', suggestedAction: 'none', responseText: 'I will change the hotel location.',
      }) } }),
    }));
    const reply = await processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: 'SM-criteria-only', From: traveller, To: 'whatsapp:+15550000000',
      Body: 'Change the hotel location to Ella',
    }), 'corr-criteria-only', true);
    const after = await hotel.getAuthoritative(traveller);
    expect(after?.id).toBe(before?.id);
    expect(after?.criteria.location).toBe('Ella');
    expect(after!.revision).toBeGreaterThan(before!.revision!);
    expect((await events.findByUserId(traveller))?.eventId).toBe(reply.canonicalEvent!.eventId);
    expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1',
      ['SM-criteria-only'])).rows[0]?.processing_status).toBe('accepted');
  });

  it('rolls back acceptance when a criteria-only hotel write fails', async () => {
    const prior = inbound('SM-criteria-failure-prior', 'I am considering Colombo');
    await events.saveAccepted(prior, prior.payload, prior.metadata);
    const hotel = new HotelSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    const before = await hotel.getAuthoritative(traveller);
    await pool.query(`CREATE FUNCTION yana_test_fail_criteria_only() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.user_id = (SELECT user_id FROM users WHERE phone_number='+94770000984') AND
        NEW.notification_preferences->'yanaHotelSearchSessions' IS DISTINCT FROM OLD.notification_preferences->'yanaHotelSearchSessions'
        THEN RAISE EXCEPTION 'synthetic criteria failure'; END IF; RETURN NEW; END $$`);
    try {
      await pool.query('CREATE TRIGGER yana_test_fail_criteria_only BEFORE UPDATE ON user_preferences FOR EACH ROW EXECUTE FUNCTION yana_test_fail_criteria_only()');
      initConversationControlPlane(new ConversationControlPlane({
        interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
          role: 'change_existing_criteria', intent: 'hotel_search', entities: { location: 'Ella' }, confidence: .95,
          taskTransition: 'continue', suggestedAction: 'none', responseText: 'I will change the hotel location.',
        }) } }),
      }));
      const response = await processNormalizedInboundMessage(normalizeInboundMessage({
        MessageSid: 'SM-criteria-only-failure', From: traveller, To: 'whatsapp:+15550000000',
        Body: 'Change the hotel location to Ella',
      }), 'corr-criteria-only-failure', true);
      expect(response.reply).toContain('could not save');
      expect((await events.findByUserId(traveller))?.eventId).toBe(prior.eventId);
      expect((await hotel.getAuthoritative(traveller))?.criteria).toEqual(before?.criteria);
      expect((await hotel.getAuthoritative(traveller))?.revision).toBe(before?.revision);
      expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1',
        ['SM-criteria-only-failure'])).rows[0]?.processing_status).toBe('retryable');
    } finally {
      await pool.query('DROP TRIGGER IF EXISTS yana_test_fail_criteria_only ON user_preferences');
      await pool.query('DROP FUNCTION IF EXISTS yana_test_fail_criteria_only()');
    }
  });

  for (const kind of ['transport', 'excursion'] as const) {
    for (const failWrite of [false, true]) {
      it(`${failWrite ? 'rolls back' : 'commits'} a criteria-only ${kind} correction through the message path`, async () => {
        const prior = inbound(`SM-${kind}-criteria-prior`, 'I am considering Colombo');
        await events.saveAccepted(prior, prior.payload, prior.metadata);
        const service = kind === 'transport' ? new LogisticsSearchSessionService(cache) : new ExcursionSearchSessionService(cache);
        await service.saveAwaitingPreferences(traveller, { destination: 'Galle' });
        const before = await service.getAuthoritative(traveller);
        const preferenceKey = kind === 'transport' ? 'yanaLogisticsSearchSessions' : 'yanaExcursionSearchSessions';
        if (failWrite) {
          await pool.query(`CREATE FUNCTION yana_test_fail_vertical_criteria() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN IF NEW.user_id = (SELECT user_id FROM users WHERE phone_number='+94770000984') AND
              NEW.notification_preferences->'${preferenceKey}' IS DISTINCT FROM OLD.notification_preferences->'${preferenceKey}'
              THEN RAISE EXCEPTION 'synthetic criteria failure'; END IF; RETURN NEW; END $$`);
          await pool.query('CREATE TRIGGER yana_test_fail_vertical_criteria BEFORE UPDATE ON user_preferences FOR EACH ROW EXECUTE FUNCTION yana_test_fail_vertical_criteria()');
        }
        try {
          initConversationControlPlane(new ConversationControlPlane({
            interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
              role: 'change_existing_criteria', intent: kind === 'transport' ? 'logistics_request' : 'excursion_search',
              entities: { destination: 'Ella' }, confidence: .95, taskTransition: 'continue',
              suggestedAction: 'none', responseText: 'I will change the destination.',
            }) } }),
          }));
          const messageId = `SM-${kind}-criteria-${failWrite ? 'failure' : 'success'}`;
          const reply = await processNormalizedInboundMessage(normalizeInboundMessage({
            MessageSid: messageId, From: traveller, To: 'whatsapp:+15550000000',
            Body: `Change the ${kind} destination to Ella`,
          }), `corr-${messageId}`, true);
          const after = await service.getAuthoritative(traveller);
          const receipt = await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1', [messageId]);
          if (failWrite) {
            expect(reply.reply).toContain('could not save');
            expect(after?.criteria).toEqual(before?.criteria);
            expect(after?.revision).toBe(before?.revision);
            expect((await events.findByUserId(traveller))?.eventId).toBe(prior.eventId);
            expect(receipt.rows[0]?.processing_status).toBe('retryable');
          } else {
            expect(after?.id).toBe(before?.id);
            expect(after?.criteria.destination).toBe('Ella');
            expect(after!.revision).toBeGreaterThan(before!.revision!);
            expect((await events.findByUserId(traveller))?.eventId).toBe(reply.canonicalEvent!.eventId);
            expect(receipt.rows[0]?.processing_status).toBe('accepted');
          }
        } finally {
          if (failWrite) {
            await pool.query('DROP TRIGGER IF EXISTS yana_test_fail_vertical_criteria ON user_preferences');
            await pool.query('DROP FUNCTION IF EXISTS yana_test_fail_vertical_criteria()');
          }
        }
      });
    }
  }

  it('stores a conversational correction during a hotel task without changing its draft', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const hotel = new HotelSearchSessionService(cache);
    await hotel.saveAwaitingPreferences(traveller, { location: 'Colombo' });
    const before = await hotel.getAuthoritative(traveller);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
        role: 'question_or_faq', intent: 'hotel_search', entities: {}, confidence: .95,
        taskTransition: 'continue', suggestedAction: 'none', responseText: 'I have noted Ella.',
        destinationUpdate: { action: 'set', destinations: ['Ella'] },
      }) } }),
    }));
    const reply = await processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: 'SM-context-active-hotel', From: traveller, To: 'whatsapp:+15550000000',
      Body: 'Actually I am going to Ella instead',
    }), 'corr-context-active-hotel', true);
    const after = await hotel.getAuthoritative(traveller);
    expect(after?.id).toBe(before?.id);
    expect(after?.criteria).toEqual(before?.criteria);
    expect(after?.revision).toBe(before?.revision);
    expect((await continuation.load(reply.canonicalEvent!))?.destinationContext?.current).toBe('Ella');
  });

  it('rolls back event acceptance when a destination-only correction fails', async () => {
    const prior = inbound('SM-destination-only-prior', 'I am considering Colombo');
    await events.saveAccepted(prior, prior.payload, prior.metadata);
    await pool.query(`CREATE FUNCTION yana_test_fail_destination_only() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.user_key = 'whatsapp:+94770000984' AND
        NEW.conversation_destination_context IS DISTINCT FROM OLD.conversation_destination_context
        THEN RAISE EXCEPTION 'synthetic destination failure'; END IF; RETURN NEW; END $$`);
    try {
      await pool.query('CREATE TRIGGER yana_test_fail_destination_only BEFORE UPDATE ON journey_event_checkpoints FOR EACH ROW EXECUTE FUNCTION yana_test_fail_destination_only()');
      initConversationControlPlane(new ConversationControlPlane({
        interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
          role: 'question_or_faq', intent: 'general_inquiry', entities: {}, confidence: .95,
          taskTransition: 'none', suggestedAction: 'none', responseText: 'I have noted Ella.',
          destinationUpdate: { action: 'set', destinations: ['Ella'] },
        }) } }),
      }));
      await expect(processNormalizedInboundMessage(normalizeInboundMessage({
        MessageSid: 'SM-destination-only-failure', From: traveller, To: 'whatsapp:+15550000000',
        Body: 'Actually I am going to Ella instead',
      }), 'corr-destination-only-failure', true)).rejects.toThrow();
      expect((await events.findByUserId(traveller))?.eventId).toBe(prior.eventId);
      expect((await pool.query('SELECT processing_status FROM journey_inbound_events WHERE source_event_id=$1',
        ['SM-destination-only-failure'])).rows[0]?.processing_status).toBe('retryable');
      expect((await new PostgresConversationContinuationRepository().find(traveller, prior.conversationId))?.destinationContext).toBeNull();
    } finally {
      await pool.query('DROP TRIGGER IF EXISTS yana_test_fail_destination_only ON journey_event_checkpoints');
      await pool.query('DROP FUNCTION IF EXISTS yana_test_fail_destination_only()');
    }
  });

  it('persists destination corrections and comparisons without creating permanent memories', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async (_prompt, context) => {
        const text = context.message.text;
        const destinations = text.includes('Compare') ? ['Ella', 'Galle'] : text.includes('Ella') ? ['Ella'] :
          text === 'What can I do there?' ? [context.destinationContext?.current ?? 'Sigiriya'] : ['Sigiriya'];
        const contextAction = text.includes('remember') ? 'none' as const : text.includes('Compare') ? 'compare' as const :
          text === 'What can I do there?' ? 'reference' as const : 'set' as const;
        if (text === 'Actually I am going to Ella instead') return {
          role: 'question_or_faq', intent: 'general_inquiry', entities: {}, confidence: .95,
          taskTransition: 'none', responseText: 'Got it, Ella instead.',
          destinationUpdate: { action: 'set', destinations: ['Ella'] },
        };
        return { role: 'question_or_faq', intent: 'general_inquiry', entities: {}, confidence: .95,
          taskTransition: 'none', responseText: 'Let me check.',
          knowledgeRequest: { destinations, topics: [], informationNeed: 'Information about the destination', contextAction } };
      } } }),
    }));
    const send = (id: string, text: string) => processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: text,
    }), `corr-${id}`, true);
    const initialReply = await send('SM-context-sigiriya', 'Tell me about Sigiriya');
    const first = await continuation.load(inbound('SM-context-sigiriya', 'Tell me about Sigiriya'));
    expect(first?.destinationContext).toMatchObject({ current: 'Sigiriya', comparisons: [] });
    const corrected = await send('SM-context-ella', 'Actually I am going to Ella instead');
    expect(corrected.reply).toContain('Ella');
    const second = await continuation.load(inbound('SM-context-ella', 'Actually I am going to Ella instead'));
    expect(second?.destinationContext).toMatchObject({ current: 'Ella', comparisons: [] });
    expect(second!.revision).toBeGreaterThan(first!.revision);
    const followup = await send('SM-context-followup', 'What can I do there?');
    expect(followup.reply).toContain('Little Adam');
    const recovered = await new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache)
      .load(inbound('SM-context-followup', 'What can I do there?'));
    expect(recovered?.destinationContext).toMatchObject({ current: 'Ella', comparisons: [] });
    const stale = await new PostgresConversationContinuationRepository().commitDestination(traveller,
      initialReply.canonicalEvent!.conversationId, initialReply.canonicalEvent!.eventId, first!.revision,
      { current: 'Sigiriya', comparisons: [], sourceEventId: initialReply.canonicalEvent!.eventId });
    expect(stale).toBeNull();
    const staleRevision = await new PostgresConversationContinuationRepository().commitDestination(traveller,
      followup.canonicalEvent!.conversationId, followup.canonicalEvent!.eventId, first!.revision,
      { current: 'Sigiriya', comparisons: [], sourceEventId: followup.canonicalEvent!.eventId });
    expect(staleRevision).toBeNull();
    await send('SM-context-history', 'I remember Sigiriya');
    const afterHistory = await continuation.load(inbound('SM-context-history', 'I remember Sigiriya'));
    expect(afterHistory?.destinationContext).toMatchObject({ current: 'Ella', comparisons: [] });
    await send('SM-context-compare', 'Compare Ella and Galle');
    const compared = await continuation.load(inbound('SM-context-compare', 'Compare Ella and Galle'));
    expect(compared?.destinationContext).toMatchObject({ current: 'Ella', comparisons: ['Ella', 'Galle'] });
    const ambiguous = await send('SM-context-ambiguous', 'What can I do there?');
    expect(ambiguous.reply).toContain('Which destination would you like to explore?');
    const memories = await pool.query(`SELECT m.memory_id FROM traveller_memories m
      JOIN users u ON u.user_id=m.user_id WHERE u.phone_number=$1`, [phone]);
    expect(memories.rowCount).toBe(0);
    await continuation.reset(ambiguous.canonicalEvent!);
    const reset = await continuation.load(ambiguous.canonicalEvent!);
    expect(reset?.destinationContext).toBeNull();
    expect(reset!.generation).toBeGreaterThan(compared!.generation);
  });

  it('grounds a destination question and follow-up through the persisted message-service path', async () => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    let priorUserMessageSeen = false;
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async (_prompt, context) => {
        if (context.message.text === 'Tell me more about that') {
          priorUserMessageSeen = Boolean(context.conversationHistory?.some((turn) =>
            turn.role === 'user' && turn.content.includes('Sigiriya')));
        }
        return { role: 'question_or_faq', intent: 'general_inquiry', entities: {}, confidence: .95,
          taskTransition: 'none', responseText: 'Let me check.',
          knowledgeRequest: { destinations: ['Sigiriya'], topics: [], informationNeed: 'Tell me about the place' } };
      } } }),
    }));
    const send = (id: string, text: string) => processNormalizedInboundMessage(normalizeInboundMessage({
      MessageSid: id, From: traveller, To: 'whatsapp:+15550000000', Body: text,
    }), `corr-${id}`, true);
    const first = await send('SM-grounded-first', 'Tell me about Sigiriya');
    expect(first.reply).toContain('https://whc.unesco.org/en/list/202/');
    const second = await send('SM-grounded-followup', 'Tell me more about that');
    expect(priorUserMessageSeen).toBe(true);
    expect(second.reply).toContain('https://whc.unesco.org/en/list/202/');
    const saved = await pool.query(`SELECT m.role FROM messages m JOIN users u ON u.user_id=m.user_id
      WHERE u.phone_number=$1`, [phone]);
    expect(saved.rows.filter((row) => row.role === 'user').length).toBeGreaterThanOrEqual(2);
    expect(await new ExcursionSearchSessionService(cache).getAuthoritative(traveller)).toBeNull();
  });

  it.each([true, false])('keeps a saved conversational topic coherent without an active workflow: accepted=%s', async (accepted) => {
    const continuation = new ConversationContinuationService(new PostgresConversationContinuationRepository(), cache);
    const intro = inbound('SM-phase8-topic-only-intro', 'Activities');
    await events.saveAccepted(intro, intro.payload, intro.metadata);
    const areaQuestion = 'Which area would you like to explore?';
    await continuation.record(intro, plan('excursion_search', areaQuestion), {
      reply: areaQuestion, activeSession: null, pausedSessions: [],
    });
    const profile = { userId: traveller, form: { preferredName: 'Test Traveller' },
      createdAt: new Date(), updatedAt: new Date() } as unknown as Awaited<ReturnType<ProfileService['getProfile']>>;
    initProfileService({ getProfile: async () => profile } as ProfileService);
    initProfileGate({ check: async () => ({ complete: true }) } as ProfileGate);
    initConversationControlPlane(new ConversationControlPlane({ continuation,
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: { interpret: async () => ({
        role: 'new_intent', intent: 'hotel_search', entities: {}, confidence: 0.95,
        ...(accepted ? { taskTransition: 'switch' as const } : {}), suggestedAction: 'none',
        responseText: 'Which area would you prefer for your hotel?',
      }) } }),
    }));
    try {
      const message = accepted ? 'Hotels' : 'Are there hotels near the activity?';
      const reply = await processNormalizedInboundMessage(normalizeInboundMessage({
        MessageSid: 'SM-phase8-topic-only-switch', From: traveller,
        To: 'whatsapp:+15550000000', Body: message,
      }), 'corr-phase8-topic-only-switch');
      const state = await continuation.load(inbound('SM-phase8-topic-only-switch', message));
      if (accepted) {
        expect(reply.reply).toContain('Which area would you prefer for your hotel?');
        expect(state).toMatchObject({ topic: 'hotel', pendingQuestion: {
          text: 'Which area would you prefer for your hotel?', expectedAnswerType: 'location',
        } });
      } else {
        expect(reply.reply).toContain('Would you like to continue your current request or switch to the new one?');
        expect(state).toMatchObject({ topic: 'excursion', pendingQuestion: { expectedAnswerType: 'service' } });
      }
      expect(await new HotelSearchSessionService(cache).getAuthoritative(traveller)).toBeNull();
    } finally {
      initConversationControlPlane();
      initProfileGate();
      initProfileService();
    }
  });
});
