import { workflow, missingFields as canonicalMissingFields, validateCriteria } from '../orchestration/WorkflowDefinitions.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isInformationalRequest, supportedWorkflowFields } from '../orchestration/MutationAuthority.js';
import { fieldQuestionPurpose, isExplicitServiceRequest } from '../orchestration/ConversationAnalyzer.js';
import { PromptService } from '../orchestration/PromptService.js';
import { handleMetaRestaurantFlowSubmission } from '../services/MetaRestaurantFlowSubmissionService.js';
const searchSnapshots = new WeakMap<object, { id: string; revision: number }>();
/**
 * WhatsApp Webhook Routes
 * Handles inbound WhatsApp messages from Twilio
 */

import {
  normalizeInboundMessage,
  TwilioWebhookPayload,
} from '../utils/messageNormalizer.js';
import { LLMServiceError } from '../services/LLMService.js';
import { getHotelIntakeService } from '../services/HotelIntakeService.js';
import { defaultSearchFlowEngine } from '../services/SearchFlowEngine.js';
import {
  getHotelSearchFlowService,
  type HotelSearchFlowResult,
} from '../services/HotelSearchFlowService.js';
import {
  getHotelSearchSessionService,
  type HotelSearchSession,
} from '../services/hotelSearchSessionService.js';
import {
  getRestaurantSearchSessionService,
  type RestaurantSearchSession,
} from '../services/restaurantSearchSessionService.js';
import {
  getExcursionSearchSessionService,
  type ExcursionSearchSession,
} from '../services/excursionSearchSessionService.js';
import {
  getLogisticsSearchSessionService,
  type LogisticsSearchSession,
} from '../services/logisticsSearchSessionService.js';
import {
  getItinerarySessionService,
  type ItinerarySession,
} from '../services/itinerarySessionService.js';
import {
  getItineraryPlannerService,
  type GeneratedItinerary,
  type DailyItineraryPlan,
} from '../services/ItineraryPlannerService.js';
import {
  getRestaurantSearchFlowService,
  type RestaurantSearchFlowResult,
} from '../services/RestaurantSearchFlowService.js';
import {
  getExcursionSearchFlowService,
  type ExcursionSearchFlowResult,
} from '../services/ExcursionSearchFlowService.js';
import {
  getLogisticsSearchFlowService,
  type LogisticsSearchFlowResult,
} from '../services/LogisticsSearchFlowService.js';
import { getFormTokenService } from '../services/formTokenService.js';
import { openWorkflowForm } from '../services/WorkflowFormService.js';
import { mapHotelRequestFormToCriteria } from '../services/hotelRequestMapper.js';
import {
  mapRestaurantRequestFormToCriteria,
  type RestaurantSearchCriteria,
} from '../services/restaurantRequestMapper.js';
import {
  mapExcursionRequestFormToCriteria,
  type ExcursionSearchCriteria,
} from '../services/excursionRequestMapper.js';
import {
  mapLogisticsRequestFormToCriteria,
  type LogisticsSearchCriteria,
} from '../services/logisticsRequestMapper.js';
import {
  mapItineraryRequestFormToCriteria,
  type ItineraryCriteria,
} from '../services/itineraryRequestMapper.js';
import { getPendingRequestService } from '../services/pendingRequestService.js';
import { getProfileGate } from '../services/profileGate.js';
import { getProfileService } from '../services/profileService.js';
import {
  getTwilioOutboundService,
  splitWhatsAppText,
  type WhatsAppOutboundMessage,
} from '../services/twilioOutboundService.js';
import { getOpenWaOutboundService } from '../services/OpenWaOutboundService.js';
import { getMetaWhatsAppOutboundService } from '../services/MetaWhatsAppOutboundService.js';
import { env } from '../config/environment.js';
import { getItineraryWorkspaceService } from '../services/ItineraryWorkspaceService.js';
import { getOutOfScopeSupportService } from '../services/OutOfScopeSupportService.js';
import {
  getSpeechToTextService,
  isSupportedVoiceContentType,
  SpeechToTextServiceError,
} from '../services/SpeechToTextService.js';
import { getTextToSpeechService, isTextToSpeechEnabled } from '../services/TextToSpeechService.js';
import { getConversationOpeningService } from '../services/ConversationOpeningService.js';
import { CONCIERGE_BUBBLE_SEPARATOR } from '../services/ConciergeConversationService.js';
import { getWeatherContextService } from '../services/WeatherContextService.js';
import { getUnfinishedWorkflowReminderService, isReminderPreferenceMessage } from '../services/UnfinishedWorkflowReminderService.js';
import { getOpenWaContactService } from '../services/OpenWaContactService.js';
import {
  buildHotelCollectionResponse,
  buildHotelFormLink,
  buildItineraryCollectionResponse,
  buildItineraryFormLink,
  buildExcursionBookingCollectionResponse,
  buildExcursionBookingFormLink,
  buildExcursionCollectionResponse,
  buildExcursionFormLink,
  buildLogisticsBookingCollectionResponse,
  buildLogisticsBookingFormLink,
  buildLogisticsCollectionResponse,
  buildLogisticsFormLink,
  buildProfileCollectionResponse,
  buildProfileFormLink,
  buildRestaurantCollectionResponse,
  buildRestaurantFormLink,
} from '../utils/formResponses.js';
import type { ExcursionRequestForm, HotelRequestForm, ItineraryRequestForm, LogisticsRequestForm, RestaurantRequestForm } from '../types/forms.js';
import type { CanonicalConversationEvent, InboundMessage, LLMDecisionOutput } from '../types/core.js';
import { createInboundConversationEvent } from '../orchestration/CanonicalConversationEvent.js';
import type { OrchestrationContext, OrchestrationResult } from '../orchestration/Orchestrator.js';
import type { SemanticInterpretationFailure } from './CanonicalMessageProcessor.js';
import { MessageRepository } from '../db/repositories/MessageRepository.js';
import type { ConversationControlInput } from '../orchestration/ConversationControlPlane.js';
import { PersistenceError } from '../storage/Persistence.js';
import { ItineraryEditService, resolveItineraryEdit } from '../services/ItineraryEditService.js';
import { MemoryUpdater } from '../orchestration/MemoryUpdater.js';
import { renderWhatsAppDecision } from '../orchestration/SemanticUI.js';
import type { HotelSearchCriteria } from '../services/HotelIntakeService.js';
import type { HotelBrowseResult } from '../services/GooglePlacesHotelBrowsingService.js';
import type { RestaurantBrowseResult } from '../services/GooglePlacesRestaurantBrowsingService.js';
import type { ExcursionBrowseResult } from '../services/GooglePlacesExcursionBrowsingService.js';
import { socialPlatformIcon, socialPlatformLabel, type SocialProfileLink } from '../utils/socialProfileLinks.js';
import type { TransportOption } from '../services/TransportProvider.js';
import { handleTravelFailure, logSafeOperatorFailure } from '../services/SafeFailureService.js';
import { getHumanHandoffRuntime } from '../services/handoff/HumanHandoffRuntime.js';
import { getHotelRecheckReceiptService } from '../services/handoff/HotelRecheckReceiptService.js';
import {
  getTravelJourneyStateService,
  resolveJourneyMode,
  type JourneyMode,
  type JourneyService,
} from '../services/TravelJourneyStateService.js';
import { getConversationControlPlane } from '../orchestration/ConversationControlPlane.js';
import { getCanonicalMessageProcessor } from './CanonicalMessageProcessor.js';
import { WorkflowExecutorRegistry } from '../orchestration/WorkflowExecutorRegistry.js';
import { PostgresTravellerMemoryRepository } from '../storage/travellerMemoryRepository.js';
import type { MemoryCandidate } from '../orchestration/TravellerMemory.js';

const VOICE_TRANSCRIPTION_ERROR_MESSAGE =
  "Sorry, I couldn't clearly read that voice note. Could you send it again or type your request?";

export function buildMemoryConfirmationPrompt(candidates: MemoryCandidate[]): string {
  if (!candidates.length) return '';
  const descriptions = candidates.map((candidate) => `${candidate.key.replaceAll('_', ' ')}: ${candidate.value}`);
  const scope = candidates.every((candidate) => candidate.scope === 'profile') ? 'future conversations' : 'this trip';
  const choice = candidates.length === 1 ? 'Reply “remember it” or “not now”.'
    : 'To save just one, reply “remember key: value” using one item above; otherwise reply “not now”.';
  return `Would you like me to remember ${descriptions.join('; ')} for ${scope}? ${choice}`;
}

export function withConversationalLead(reply: string, plan: OrchestrationResult): string {
  if (plan.decision.action !== 'switch_flow') return reply;
  const lead = plan.interpretation?.responseText?.trim();
  if (!lead || lead.length > 500 || /https?:\/\//i.test(lead) || reply.includes(lead)) return reply;
  return `${lead}\n\n${reply}`;
}

export async function handleTravellerMemoryConsent(
  userId: string,
  text: string,
  repository = new PostgresTravellerMemoryRepository()
): Promise<string | null> {
  const normalized = text.trim().toLocaleLowerCase().replace(/[.!?]+$/g, '');
  const remember = /^(?:yes,?\s+)?remember\s+(.+)$/.exec(normalized);
  const decline = ['not now', "don't remember it", 'do not remember it'].includes(normalized);
  if (!remember && !decline) return null;
  try {
    const pending = (await repository.findForContext(userId, ['trip:current'])).filter((fact) => fact.status === 'proposed');
    if (!pending.length) return null;
    if (decline) {
      await repository.rejectPending(userId);
      return 'Of course — I won’t retain that personal information. We can continue with your current travel request.';
    }
    const selection = remember![1].trim();
    const selected = selection === 'it' && pending.length === 1 ? pending[0]
      : pending.find((fact) => `${fact.key.replaceAll('_', ' ')}: ${fact.value}`.toLocaleLowerCase() === selection);
    if (!selected) return pending.length === 1
      ? `Please reply “remember it” to save ${pending[0].key.replaceAll('_', ' ')}: ${pending[0].value}, or “not now”.`
      : `Please choose one exact item to save: ${pending.map((fact) => `${fact.key.replaceAll('_', ' ')}: ${fact.value}`).join('; ')}.`;
    const confirmed = await repository.confirmPending(userId, selected.key, selected.value);
    return confirmed ? `I’ll remember ${selected.key.replaceAll('_', ' ')}: ${selected.value} ${selected.scope === 'profile' ? 'for future conversations' : 'for this trip'}.`
      : 'I could not confirm that memory. Your travel request is still available.';
  } catch {
    return 'I couldn’t safely update that preference just now, so I have not treated it as confirmed. We can continue without it.';
  }
}
const VOICE_OPENAI_CONFIG_ERROR_MESSAGE =
  'Voice notes are temporarily unavailable. Please type your request for now or ask for human help.';
const VOICE_TWILIO_CONFIG_ERROR_MESSAGE =
  'I cannot access that voice note right now. Please type your request or ask for human help.';
const VOICE_DOWNLOAD_ERROR_MESSAGE =
  "Sorry, I couldn't download that voice note from WhatsApp. Could you send it again or type your request?";
const VOICE_TOO_LARGE_ERROR_MESSAGE =
  'That voice note is too large for me to process here. Could you send a shorter one or type your request?';
const UNSUPPORTED_MEDIA_MESSAGE =
  'Sorry, I can only read text and WhatsApp voice notes right now. Could you type your request or send a voice note?';

interface ConversationDeliveryOptions {
  voicePreferred?: boolean;
  event?: CanonicalConversationEvent;
  continuationCapture?: { plan?: OrchestrationResult; modelFailure?: boolean; failureOutcome?: 'retryable' | 'rejected' };
  /** Semantic result created by CanonicalMessageProcessor for this exact event. */
  semanticPlan?: OrchestrationResult;
  /** A recognised provider/model failure from the canonical semantic boundary. */
  semanticFailure?: SemanticInterpretationFailure;
}

/** Legacy handlers may use pending-answer authority only when the structured,
 * delivered question and the accepted conversation both own that field. */
function verifiedPendingPreference(plan: OrchestrationResult | undefined,
  flow: 'hotel' | 'itinerary' | 'excursion' | 'logistics'): 'additionalPreferences' | undefined {
  const question = plan?.context.pendingQuestion;
  if (!question || question.expectedAnswerType !== 'preference' ||
      plan?.decision.targetFlow !== flow ||
      (plan.context.activeSession?.flow !== flow && plan.context.conversationTopic !== flow)) return undefined;
  const purpose = fieldQuestionPurpose(question.text);
  return purpose?.expectedAnswerType === 'preference' &&
    !purpose.ambiguous && (purpose.flow === flow || purpose.flow === 'none')
    ? 'additionalPreferences' : undefined;
}

function isUnrelatedServiceTurn(plan: OrchestrationResult | undefined,
  flow: 'hotel' | 'itinerary' | 'excursion' | 'logistics'): boolean {
  return plan?.analysis.role === 'new_intent' &&
    plan.analysis.targetFlow !== 'none' && plan.analysis.targetFlow !== flow &&
    isExplicitServiceRequest(plan.context.message.text.toLocaleLowerCase(),
      plan.analysis.targetFlow, flow);
}

function shouldUseAsyncWhatsAppDelivery(options: ConversationDeliveryOptions): boolean {
  return options.event?.channel !== 'website_ui' && options.event?.channel !== 'website_form' &&
    getWhatsAppOutboundService().isConfigured();
}

export interface ActiveWorkflowExecutionContext {
  userId: string;
  outboundFrom: string;
  userMessage: string;
  inboundText: string;
  correlationId: string;
  options: ConversationDeliveryOptions;
  searchExecution?: boolean;
}

export interface ConversationMessageServiceDependencies {
  /** The canonical processor and control plane are supplied together so a
   * constructed instance cannot interpret against a different state owner. */
  controlPlane?: ReturnType<typeof getConversationControlPlane>;
  canonicalProcessor?: ReturnType<typeof getCanonicalMessageProcessor>;
  workflowExecutors?: WorkflowExecutorRegistry<ActiveWorkflowExecutionContext>;
  hotelSearchFlow?: ReturnType<typeof getHotelSearchFlowService>;
  restaurantSearchFlow?: ReturnType<typeof getRestaurantSearchFlowService>;
  excursionSearchFlow?: ReturnType<typeof getExcursionSearchFlowService>;
  outboundService?: WhatsAppOutboundService;
}

export interface ConversationMessageService {
  processWebhookPayload: typeof processWebhookPayload;
  processNormalizedInboundMessage: typeof processNormalizedInboundMessage;
  processCanonicalInboundMessage: typeof processCanonicalInboundMessage;
  processInboundMessage: typeof processInboundMessage;
  buildWebhookReply: typeof buildWebhookReply;
  deliverWebhookReplyThroughTwilio: typeof deliverWebhookReplyThroughTwilio;
}

const constructionContext = new AsyncLocalStorage<ConversationMessageServiceDependencies>();

/** Creates a fresh registry with the same production adapters as the default
 * application instance. The adapters remain private; their dependencies are
 * resolved from the calling factory's async context. */
export function createProductionWorkflowExecutorRegistry(): WorkflowExecutorRegistry<ActiveWorkflowExecutionContext> {
  const registry = new WorkflowExecutorRegistry<ActiveWorkflowExecutionContext>();
  registry.register('restaurant', executeActiveRestaurantWorkflow);
  registry.register('excursion', executeActiveExcursionWorkflow);
  registry.register('logistics', executeActiveLogisticsWorkflow);
  registry.register('hotel', executeActiveHotelWorkflow);
  registry.register('itinerary', executeActiveItineraryWorkflow);
  return registry;
}

const defaultWorkflowExecutors = createProductionWorkflowExecutorRegistry();

function dependencies(): ConversationMessageServiceDependencies {
  return constructionContext.getStore() ?? {};
}

function controlPlane() { return dependencies().controlPlane ?? getConversationControlPlane(); }
function canonicalProcessor() { return dependencies().canonicalProcessor ?? getCanonicalMessageProcessor(); }
function executors() { return dependencies().workflowExecutors ?? defaultWorkflowExecutors; }
function hotelSearchFlow() { return dependencies().hotelSearchFlow ?? getHotelSearchFlowService(); }
function restaurantSearchFlow() { return dependencies().restaurantSearchFlow ?? getRestaurantSearchFlowService(); }
function excursionSearchFlow() { return dependencies().excursionSearchFlow ?? getExcursionSearchFlowService(); }

/**
 * Creates an isolated conversation-processing instance. Production wrappers
 * below deliberately retain the existing getter-based defaults; this factory
 * is only a construction boundary, never an authorization bypass.
 */
export function createConversationMessageService(
  supplied: ConversationMessageServiceDependencies = {}
): ConversationMessageService {
  if (Boolean(supplied.controlPlane) !== Boolean(supplied.canonicalProcessor)) {
    throw new Error('ConversationMessageService requires a coherent controlPlane/canonicalProcessor pair');
  }
  if (supplied.controlPlane && supplied.canonicalProcessor &&
      supplied.canonicalProcessor.getControlPlane() !== supplied.controlPlane) {
    throw new Error('ConversationMessageService processor is bound to a different control plane');
  }
  const run = <T>(operation: () => Promise<T>) => constructionContext.run(supplied, operation);
  return {
    processWebhookPayload: (...args) => run(() => processWebhookPayload(...args)),
    processNormalizedInboundMessage: (...args) => run(() => processNormalizedInboundMessage(...args)),
    processCanonicalInboundMessage: (...args) => run(() => processCanonicalInboundMessage(...args)),
    processInboundMessage: (...args) => run(() => processInboundMessage(...args)),
    buildWebhookReply: (...args) => run(() => buildWebhookReply(...args)),
    deliverWebhookReplyThroughTwilio: (...args) => run(() => deliverWebhookReplyThroughTwilio(...args)),
  };
}

export async function processWebhookPayload(
  payload: TwilioWebhookPayload,
  correlationId: string,
  normalizedMessage = normalizeInboundMessage(payload)
): Promise<{ inboundMessage: InboundMessage; reply: string }> {
  return processNormalizedInboundMessage(normalizedMessage, correlationId);
}

export async function processNormalizedInboundMessage(
  inboundMessage: InboundMessage,
  correlationId: string,
  outboundDeliveryManaged = false
): Promise<{ inboundMessage: InboundMessage; reply: string; canonicalEvent?: CanonicalConversationEvent }> {
  const event = createInboundConversationEvent(inboundMessage, correlationId);
  return processCanonicalInboundMessage(
    inboundMessage,
    { ...event, metadata: { ...event.metadata, outboundDeliveryManaged } }
  );
}

export async function processCanonicalInboundMessage(
  inboundMessage: InboundMessage,
  input: CanonicalConversationEvent
): Promise<{ inboundMessage: InboundMessage; reply: string; canonicalEvent?: CanonicalConversationEvent }> {
  try {
    return await canonicalProcessor().process(input, async (event, semanticPlan, semanticFailure) => {
    const correlationId = event.correlationId;
    const authorizedUiAction = typeof event.metadata.authorizedUiAction === 'string'
      ? event.metadata.authorizedUiAction : undefined;
    const websiteResultQuestion = event.channel === 'website_ui' && event.eventType === 'text' &&
      event.payload.action === 'ask_about_result' && event.payload.content && typeof event.payload.content === 'object' &&
      (event.payload.content as { type?: unknown }).type === 'text'
      ? event.payload.content as InboundMessage['content'] : undefined;
    const canonicalInboundMessage: InboundMessage = authorizedUiAction && inboundMessage.content.type === 'interactive'
      ? { ...inboundMessage, type: 'text', inputType: 'text', content: { type: 'text', body: authorizedUiAction } }
      : websiteResultQuestion
        ? { ...inboundMessage, type: 'text', inputType: 'text', content: websiteResultQuestion }
        : inboundMessage;
    await getUnfinishedWorkflowReminderService().onInbound(canonicalInboundMessage.from).catch(() => undefined);
    const continuationCapture: { plan?: OrchestrationResult; modelFailure?: boolean; failureOutcome?: 'retryable' | 'rejected' } = {};
    const result = await processNormalizedInboundMessageCore(canonicalInboundMessage, correlationId, event, continuationCapture,
      semanticPlan, semanticFailure);
    if (isResetCue(extractMessageText(result.inboundMessage) ?? '')) {
      if (!continuationCapture.plan?.conversationResetCommitted) throw new PersistenceError('conflict');
    } else {
      await controlPlane().recordContinuation(event, continuationCapture.plan, result.reply,
        continuationCapture.modelFailure, continuationCapture.failureOutcome);
    }
    const messages = new MessageRepository();
      const historyText = event.metadata.interactionType === 'flow_reply'
      ? 'Submitted restaurant preferences form'
        : extractMessageText(result.inboundMessage);
    try {
      if (historyText) {
         const savedUser = await messages.appendConversationTurn({ traveller: inboundMessage.from, peer: inboundMessage.to,
           requestId: inboundMessage.messageId || correlationId, role: 'user', text: historyText,
           ...(isResetCue(historyText) ? { conversationBoundary: 'reset' as const } : {}) });
        await messages.appendConversationTurn({ traveller: inboundMessage.from, peer: inboundMessage.to,
          requestId: inboundMessage.messageId || correlationId, role: 'assistant', text: result.reply.replaceAll(CONCIERGE_BUBBLE_SEPARATOR, '\n\n') });
        if (event.metadata.outboundDeliveryManaged !== true)
          await messages.markAssistantDelivery(inboundMessage.from,
            inboundMessage.messageId || correlationId, 'provider_accepted');
         if (savedUser === 'absent') throw new Error('Conversation history has no durable traveller');
      }
    } catch (error) {
      console.warn('conversation_history_persist_failed', {
        correlationId,
        errorType: error instanceof Error ? error.name : typeof error,
        ...(process.env.NODE_ENV === 'test' && error instanceof Error ? { errorMessage: error.message } : {}),
        redacted: true,
      });
      result.reply += '\n\nI could not save this conversation for later. Please keep the details until we reconnect.';
    }
    await getUnfinishedWorkflowReminderService().scheduleFromReply(
      inboundMessage.from, result.reply, historyText ?? ''
    ).catch(() => undefined);
    return { ...result, canonicalEvent: event };
    });
  } catch (error) {
    if (error instanceof PersistenceError) return { inboundMessage, reply: error.message };
    throw error;
  }
}

async function processNormalizedInboundMessageCore(
  inboundMessage: InboundMessage,
  correlationId: string,
  event: CanonicalConversationEvent,
  continuationCapture: { plan?: OrchestrationResult; modelFailure?: boolean; failureOutcome?: 'retryable' | 'rejected' },
  semanticPlan?: OrchestrationResult,
  semanticFailure?: SemanticInterpretationFailure
): Promise<{ inboundMessage: InboundMessage; reply: string }> {
  // Meta Flow submissions are semantically interpreted by the canonical
  // processor before their existing deterministic Zod/CORE commit path.
  if (event.channel === 'whatsapp_meta' && inboundMessage.content.type === 'interactive' &&
      inboundMessage.content.interactionType === 'flow_reply') {
    const handled = await handleMetaRestaurantFlowSubmission(inboundMessage, correlationId, event);
    return { inboundMessage, reply: handled.reply ?? 'I received your dining preferences.' };
  }
  const voiceInput = await transcribeVoiceInputIfNeeded(inboundMessage, correlationId);

  if (voiceInput.status === 'error') {
    continuationCapture.modelFailure = true;
    return {
      inboundMessage,
      reply: voiceInput.message,
    };
  }

  const userText = extractMessageText(voiceInput.inboundMessage) ?? '';
  let interpreted = semanticPlan;
  if (voiceInput.transcript) {
    try { interpreted = await controlPlane().interpretCanonicalEvent(event, userText); }
    catch (error) {
      logConversationInterpretationFailure('conversation_control_interpretation_failed', correlationId, error);
      continuationCapture.modelFailure = true;
      continuationCapture.failureOutcome = error instanceof LLMServiceError && error.retryable
        ? 'retryable' : 'rejected';
      const retryAfterMs = error instanceof LLMServiceError && error.code === 'PROVIDER_RATE_LIMITED'
        ? error.providerDetails?.retryAfterMs : undefined;
      return { inboundMessage: voiceInput.inboundMessage, reply: buildModelFailureReply(undefined, retryAfterMs) };
    }
  } else if (event.eventType === 'media') {
    continuationCapture.modelFailure = true;
  }
  if (userText && !interpreted && !semanticFailure) {
    continuationCapture.modelFailure = true;
    continuationCapture.failureOutcome = 'retryable';
    return { inboundMessage: voiceInput.inboundMessage, reply: buildModelFailureReply() };
  }
  const opening = getConversationOpeningService();
  const isTextMessage = !voiceInput.transcript && voiceInput.inboundMessage.content.type === 'text' && Boolean(userText);
  if (isTextMessage) await opening.markTextActivity(voiceInput.inboundMessage.from);
  const nameState = isTextMessage ? await opening.getNameState(voiceInput.inboundMessage.from) : null;
  const storedProfile = isTextMessage
    ? await getProfileService().getProfile(voiceInput.inboundMessage.from).catch(() => null)
    : null;
  const whatsappName = isTextMessage
    ? getInboundUserContext(voiceInput.inboundMessage).profileName ??
      (voiceInput.inboundMessage.metadata?.provider === 'openwa'
        ? await getOpenWaContactService().getWhatsAppDisplayName(voiceInput.inboundMessage.from)
        : null)
    : null;
  const journeyName = storedProfile?.form.preferredName || nameState?.preferredName || whatsappName || undefined;
  if (isTextMessage && journeyName) {
    await opening.rememberExistingName(voiceInput.inboundMessage.from, journeyName);
  }

  const effectiveMessage = journeyName
    ? {
        ...voiceInput.inboundMessage,
        metadata: { ...voiceInput.inboundMessage.metadata, preferredName: journeyName },
      }
    : voiceInput.inboundMessage;
  let reply = await processInboundMessage(effectiveMessage, correlationId, {
    voicePreferred: Boolean(voiceInput.transcript),
    event,
    continuationCapture,
    // Audio is deliberately interpreted only after transcription; for text,
    // interactive and UI events this is the plan produced at canonical ingress.
    semanticPlan: interpreted,
    semanticFailure: voiceInput.transcript ? undefined : semanticFailure,
  });
  if (env.features.weatherContextEnabled && /\b(outdoor|hike|hiking|safari|beach|surf|surfing|walking tour|boat|kayak|cycling)\b/i.test(userText)) {
    const location = /\b(here|near me|nearby)\b/i.test(userText)
      ? await new PostgresTravellerMemoryRepository()
        .findForContext(effectiveMessage.from, ['trip:current'])
        .then((facts) => facts.find((fact) => fact.key === 'current_location' && fact.status === 'confirmed')?.value)
        .catch(() => undefined)
      : undefined;
    const weatherAdvice = await getWeatherContextService().outdoorAdvice(userText, location);
    if (weatherAdvice) reply += `\n\n${weatherAdvice}`;
  }
  await synchronizeTravelJourneyState(voiceInput.inboundMessage.from, userText);

  if (voiceInput.transcript) {
    if (await opening.shouldOpenVoiceConversation(voiceInput.inboundMessage.from) && !/^(hi|hello|good\s+(morning|afternoon|evening)|i'm sorry)\b/i.test(reply)) {
      reply = `Hi there! Sure, let me help with that. ${reply}`;
    }
    return {
      inboundMessage: voiceInput.inboundMessage,
      reply: `I heard: "${voiceInput.transcript}"\n\n${reply}`,
    };
  }

  return {
    inboundMessage: voiceInput.inboundMessage,
    reply,
  };
}

export async function processInboundMessage(
  inboundMessage: InboundMessage,
  correlationId: string,
  options: ConversationDeliveryOptions = {}
): Promise<string> {
  let inboundText = extractMessageText(inboundMessage);

  if (inboundText && isReminderPreferenceMessage(inboundText)) {
    return await getUnfinishedWorkflowReminderService().handlePreferenceMessage(inboundMessage.from, inboundText)
      ?? 'I could not update that reminder preference. Please try again.';
  }

  // `processInboundMessage` remains exported for legacy deterministic test and
  // maintenance callers. Production channel adapters always supply the
  // canonical accepted event; only the legacy compatibility surface may retain
  // the historical pre-CORE shortcuts.
  const legacyDirectCaller = !options.event;

  // The canonical boundary already classified this as a safe model/provider
  // failure. Do not retry semantic routing here or let a vertical fallback
  // reinterpret the same text. Deterministic form/UI callbacks never enter
  // this text-conversation path.
  if (options.semanticFailure && inboundText) {
    if (options.continuationCapture) {
      options.continuationCapture.modelFailure = true;
      options.continuationCapture.failureOutcome = options.semanticFailure.retryable ? 'retryable' : 'rejected';
    }
    // A plain greeting needs no workflow decision. Preserve the normal welcome
    // when the model is rate-limited or returns an invalid proposal, while
    // keeping all non-greeting turns fail-closed and non-executable.
    if (isGreeting(inboundText) && !/^(?:start|menu)$/i.test(inboundText.trim())) {
      return buildWelcomeMessage(getInboundUserContext(inboundMessage));
    }
    return buildModelFailureReply(undefined, options.semanticFailure.retryAfterMs);
  }

  // Canonical Reset is already committed by CORE/ControlPlane before this
  // response handler runs. Return its confirmation before the profile gate or
  // any legacy collection branch can replace the reply after a successful
  // reset transaction.
  if (options.event && options.semanticPlan?.conversationResetCommitted &&
      inboundText !== null && isResetCue(inboundText)) {
    if (options.continuationCapture) options.continuationCapture.plan = options.semanticPlan;
    return resetConversation(inboundMessage.from, getInboundUserContext(inboundMessage), true, correlationId);
  }

  // A canonical switch is valid only after the ControlPlane transaction has
  // committed. Check before any legacy response shortcut or lifecycle write.
  if (options.event && options.semanticPlan?.decision.action === 'switch_flow') {
    if (!options.semanticPlan.atomicWorkflowCommitted) {
      if (options.continuationCapture) {
        options.continuationCapture.modelFailure = true;
        options.continuationCapture.failureOutcome = 'retryable';
      }
      return buildModelFailureReply(options.semanticPlan.context.activeSession?.flow);
    }
    if (options.continuationCapture) options.continuationCapture.plan = options.semanticPlan;
    return workflowTransitionReply(options.semanticPlan);
  }

  if (legacyDirectCaller && inboundText) {
    const outOfScopeReply = await getOutOfScopeSupportService().handleMessage(inboundMessage.from, inboundText);
    if (outOfScopeReply) return outOfScopeReply;
    if (isFlightServiceRequestMessage(inboundText)) return buildUnsupportedFlightServiceReply();
  }

  const profileGateResult = await getProfileGate().check(inboundMessage.from);
  const userContext = getInboundUserContext(inboundMessage);

  if (!profileGateResult.complete) {
    if (inboundText) {
      try {
        const preProfilePlan = options.semanticPlan ?? await controlPlane().interpret({
          event: options.event,
          inboundMessage,
          text: inboundText,
          correlationId,
          profileComplete: false,
        });
        if (isOpeningGreeting(inboundText, preProfilePlan.context)) {
          return buildWelcomeMessage(userContext);
        }
        if ((preProfilePlan.decision.action === 'answer_general_question' ||
          preProfilePlan.decision.action === 'answer_smalltalk') &&
          preProfilePlan.interpretation?.responseText) {
          return preProfilePlan.interpretation.responseText;
        }
      } catch (error) {
        logConversationInterpretationFailure('pre_profile_interpretation_failed', correlationId, error);
        if (isGreeting(inboundText)) {
          const openingPlan = await controlPlane().plan({
            event: options.event, inboundMessage, text: inboundText, correlationId, profileComplete: false,
          });
          if (isOpeningGreeting(inboundText, openingPlan.context)) return buildWelcomeMessage(userContext);
        }
        return buildModelFailureReply();
      }
    }
    await savePendingProfileGateRequest(inboundMessage, correlationId);
    const token = getFormTokenService().createToken(inboundMessage.from, 'profile');
    return buildProfileCollectionResponse(buildProfileFormLink(token), userContext.profileName);
  }

  if (!inboundText) {
    console.log(
      `[${correlationId}] Skipping LLM decision: no text content available for message type=${inboundMessage.type}`
    );
    return 'I received your message, but I can only handle text messages in this test build.';
  }

  if (legacyDirectCaller) {
    const memoryConsentReply = await handleTravellerMemoryConsent(inboundMessage.from, inboundText);
    if (memoryConsentReply) return memoryConsentReply;
    if (isResetCue(inboundText)) return resetConversation(inboundMessage.from, userContext, false, correlationId);
  }

  console.log('inbound_user_context', {
    correlationId,
    profileNamePresent: Boolean(userContext.profileName),
    countryPresent: Boolean(userContext.country),
    redacted: true,
  });

  let userMessage = await resolveUserMessageAfterProfileGate(
    inboundMessage.from,
    inboundText,
    correlationId
  );

  const profileRequiredHotelSession = await getHotelSearchSessionService().get(inboundMessage.from);
  if (profileRequiredHotelSession?.state === 'profile_required' && isResumeCue(inboundText)) {
    userMessage = profileRequiredHotelSession.originalMessage ?? userMessage;
    await getHotelSearchSessionService().clear(inboundMessage.from);
  }

  const conversationControlInput = {
    event: options.event,
    inboundMessage,
    text: userMessage,
    correlationId,
    profileComplete: true,
    profile: await getProfileService().getProfile(inboundMessage.from),
  };
  let orchestrationPlan = options.semanticPlan ?? await controlPlane().plan(conversationControlInput);
  if (options.continuationCapture) options.continuationCapture.plan = orchestrationPlan;
  // A deterministic explicit Reset plan intentionally has no model
  // interpretation. Do not fall back to a second LLM call here: the
  // ControlPlane has already classified and authorized the control command.
  if (!orchestrationPlan.interpretation &&
      !(orchestrationPlan.analysis.role === 'command' && orchestrationPlan.analysis.command === 'reset')) {
    try {
      orchestrationPlan = await controlPlane().interpret(conversationControlInput);
      if (options.continuationCapture) options.continuationCapture.plan = orchestrationPlan;
    } catch (error) {
      logConversationInterpretationFailure('conversation_control_interpretation_failed', correlationId, error);
      if (options.continuationCapture) options.continuationCapture.modelFailure = true;
      if (isOpeningGreeting(inboundText, orchestrationPlan.context)) return buildWelcomeMessage(userContext);
      return buildModelFailureReply(orchestrationPlan.context.activeSession?.flow);
    }
  }
  if (options.event && orchestrationPlan.decision.action === 'switch_flow') {
    if (!orchestrationPlan.atomicWorkflowCommitted) {
      if (options.continuationCapture) {
        options.continuationCapture.modelFailure = true;
        options.continuationCapture.failureOutcome = 'retryable';
      }
      return buildModelFailureReply(orchestrationPlan.context.activeSession?.flow);
    }
    return workflowTransitionReply(orchestrationPlan);
  }
  if (options.event && orchestrationPlan.atomicWorkflowCommitted &&
      orchestrationPlan.decision.action === 'continue_flow' &&
      (orchestrationPlan.decision.transitionMode === 'resume' ||
        Object.keys(orchestrationPlan.decision.entities).length > 0 ||
        Boolean(orchestrationPlan.decision.sessionPatch))) {
    // The authoritative transaction has already applied this workflow
    // transition. Do not let legacy form/restore handlers write it again.
    return workflowTransitionReply(orchestrationPlan);
  }
  // A greeting is a safe conversational turn even when the model cannot
  // classify it. Do not turn a simple hello into an unrelated clarification,
  // reopen saved results, or consume a pending workflow question.
  if (isGreeting(inboundText) && !/^(?:start|menu)$/i.test(inboundText.trim())) {
    if (isOpeningGreeting(inboundText, orchestrationPlan.context)) return buildWelcomeMessage(userContext);
    return orchestrationPlan.interpretation?.responseText || 'Hello again. What would you like to explore?';
  }
  const canonicalCommand = canonicalCommandText(orchestrationPlan);
  if (canonicalCommand) {
    inboundText = canonicalCommand;
    userMessage = canonicalCommand;
  }
  console.log('conversation_control_decision', {
    correlationId,
    action: orchestrationPlan.decision.action,
    targetFlow: orchestrationPlan.decision.targetFlow,
    activeFlow: orchestrationPlan.context.activeSession?.flow ?? 'none',
    awaitedField: orchestrationPlan.context.activeSession?.awaitedField ?? 'none',
    redacted: true,
  });

  // Reset clears conversational context only. Workflow lifecycle changes are
  // committed by the authorized ControlPlane transition below.
  if (isResetCue(inboundText)) return resetConversation(inboundMessage.from, userContext,
    Boolean(options.event && orchestrationPlan.conversationResetCommitted), correlationId);

  // Event-less compatibility callers may answer questions, but they cannot
  // create or advance a durable workflow. Canonical lifecycle proposals must
  // already have been committed by CORE/ControlPlane before delivery reaches
  // the legacy response handlers below.
  const eventlessNonConversationalAction = !options.event &&
    !['answer_general_question', 'answer_smalltalk', 'no_op'].includes(orchestrationPlan.decision.action);
  const testOnlyLegacyFallback = env.nodeEnv === 'test' &&
    process.env.LEGACY_CONVERSATION_ROUTING_FALLBACK === 'true';
  if (!testOnlyLegacyFallback && (eventlessNonConversationalAction ||
      (!options.event && requiresCommittedWorkflowTransition(orchestrationPlan)) ||
      (options.event && requiresAtomicCriteriaTransition(orchestrationPlan) && !orchestrationPlan.atomicWorkflowCommitted))) {
    return orchestrationPlan.interpretation?.question ||
      orchestrationPlan.interpretation?.responseText ||
      'I can continue that request once it has been confirmed through the conversation flow. Please resend what you would like to do.';
  }

  // These independently-authorised support operations may only run after CORE
  // has accepted the event and supplied its semantic outcome. They cannot be
  // used as a fallback when interpretation failed (handled above).
  const outOfScopeReply = await getOutOfScopeSupportService().handleMessage(inboundMessage.from, inboundText);
  if (outOfScopeReply && orchestrationPlan.decision.targetFlow === 'none') return outOfScopeReply;
  if (isFlightServiceRequestMessage(inboundText) && orchestrationPlan.decision.targetFlow === 'none') {
    return buildUnsupportedFlightServiceReply();
  }
  const memoryConsentReply = await handleTravellerMemoryConsent(inboundMessage.from, inboundText);
  if (memoryConsentReply && orchestrationPlan.decision.targetFlow === 'none') return memoryConsentReply;

  // Commands are semantic input too. The analyzer/CORE must first identify a
  // command and bind it to the current authoritative journey before this
  // delivery coordinator performs the deterministic operation.
  if (orchestrationPlan.decision.action === 'handle_command' &&
      orchestrationPlan.analysis.command === 'reset') {
      return resetConversation(inboundMessage.from, userContext, false, correlationId);
  }
  if (options.event && orchestrationPlan.decision.action === 'pause_flow') {
    if (!orchestrationPlan.atomicWorkflowCommitted) {
      if (options.continuationCapture) {
        options.continuationCapture.modelFailure = true;
        options.continuationCapture.failureOutcome = 'retryable';
      }
      return buildModelFailureReply(orchestrationPlan.context.activeSession?.flow);
    }
    return orchestrationPlan.interpretation?.responseText ||
      'I have paused that request. You can return to it whenever you are ready.';
  }

  if (orchestrationPlan.decision.action === 'ask_clarifying_question' &&
      orchestrationPlan.decision.reason === 'The reply does not match the pending answer type.') {
    const question = orchestrationPlan.context.pendingQuestion?.text;
    return question ? `I may have misunderstood. ${question.replace(/\?*$/, '?')}` :
      'I may have misunderstood that detail. Could you clarify it for me?';
  }

  // Model candidates remain turn-local. Persistent traveller memory can only
  // be changed through the existing authorised profile paths, never by normal
  // conversation or an unfinished workflow.
  const memoryConfirmationPrompt = '';
  const withMemoryConfirmation = (reply: string): string => memoryConfirmationPrompt && !reply.includes(memoryConfirmationPrompt)
    ? `${reply}\n\n${memoryConfirmationPrompt}` : reply;

  if (
    orchestrationPlan.decision.action === 'pause_flow' ||
    (!orchestrationPlan.interpretation && isStopConversationCue(inboundText))
  ) {
    return withMemoryConfirmation(
      orchestrationPlan.interpretation?.responseText ||
      'I can keep your current request available. What would you like to do next?'
    );
  }

  let correctedFieldsSaved = Boolean(orchestrationPlan.atomicWorkflowCommitted);
  if (
    !correctedFieldsSaved && orchestrationPlan.atomicWorkflowCommitted && orchestrationPlan.interpretation &&
    orchestrationPlan.memoryUpdate.shouldPersist &&
    orchestrationPlan.context.activeSession &&
    !isTransactionalWorkflowState(orchestrationPlan.context.activeSession.state) &&
    orchestrationPlan.decision.targetFlow === orchestrationPlan.context.activeSession.flow &&
    (orchestrationPlan.decision.action === 'continue_flow' ||
      orchestrationPlan.decision.action === 'execute_search') &&
    Object.keys(orchestrationPlan.decision.entities).length > 0
  ) {
    const outcome = await new MemoryUpdater().persistUpdate(
      orchestrationPlan.context,
      orchestrationPlan.memoryUpdate
    );
    if (outcome.status === 'failed') {
      return 'I could not safely apply that change. Please try again or use the current request form.';
    }
    correctedFieldsSaved = outcome.status === 'durable';
    if (outcome.status === 'degraded' && orchestrationPlan.decision.targetFlow === 'hotel' &&
        orchestrationPlan.decision.reason !== 'Persist the corrected fields without running a new action.') {
      return startFreshHotelSearch(inboundMessage.from, userMessage);
    }
    console.log('conversation_control_state_reconciled', {
      correlationId,
      flow: orchestrationPlan.decision.targetFlow,
      outcome: outcome.status,
      redacted: true,
    });
  }

  if (orchestrationPlan.interpretation?.role === 'change_existing_criteria' &&
      (!orchestrationPlan.interpretation.proposedAction ||
        orchestrationPlan.interpretation.proposedAction.name === 'none') &&
      orchestrationPlan.decision.action === 'continue_flow' &&
      Object.keys(orchestrationPlan.decision.entities).length > 0) {
    return correctedFieldsSaved
      ? withMemoryConfirmation(orchestrationPlan.interpretation.responseText || 'I have updated your saved details.')
      : 'I could not safely apply that change. Please try again or use the current request form.';
  }

  if (orchestrationPlan.decision.reason === 'Persist the grounded answer to the current question.') {
    return correctedFieldsSaved
      ? withMemoryConfirmation(orchestrationPlan.interpretation?.responseText || 'I have saved that detail for your request.')
      : 'I could not safely save that detail. Could you send it again?';
  }

  if (
    orchestrationPlan.decision.action === 'ask_clarifying_question' &&
    orchestrationPlan.context.activeSession &&
    orchestrationPlan.interpretation &&
    (orchestrationPlan.interpretation.question || orchestrationPlan.interpretation.responseText ||
      orchestrationPlan.interpretation.clarificationRequired)
  ) {
    return withMemoryConfirmation(orchestrationPlan.interpretation?.question || orchestrationPlan.interpretation?.responseText ||
      'Please confirm what you would like to change. I have kept your current saved details.');
  }
  if (orchestrationPlan.decision.action === 'answer_general_question') {
    return withMemoryConfirmation(orchestrationPlan.interpretation?.responseText ||
      'I can help with that. Could you tell me a little more about what you would like to know?');
  }
  if (orchestrationPlan.decision.action === 'answer_smalltalk') {
    if (isOpeningGreeting(inboundText, orchestrationPlan.context)) {
      return withMemoryConfirmation(buildWelcomeMessage(userContext));
    }
    return withMemoryConfirmation(orchestrationPlan.interpretation?.responseText ||
      (isGreeting(inboundText) ? 'Hello again. What would you like to explore?' : 'You’re welcome. Let me know what you would like to do next.'));
  }
  if (orchestrationPlan.interpretation && orchestrationPlan.decision.action === 'no_op') {
    return withMemoryConfirmation(orchestrationPlan.interpretation.responseText ||
      'Could you tell me a little more about what you have in mind?');
  }

  if (orchestrationPlan.interpretation && orchestrationPlan.decision.action === 'continue_flow' &&
      orchestrationPlan.decision.targetFlow !== 'none' &&
      orchestrationPlan.decision.targetFlow !== 'profile') {
    if (orchestrationPlan.decision.reason === 'Save a location answer before starting discovery.' ||
        orchestrationPlan.decision.reason === 'Save a preference before starting discovery.' ||
        orchestrationPlan.decision.reason === 'Create or update a discovery draft without executing a provider search.') {
      if (!orchestrationPlan.atomicWorkflowCommitted && !orchestrationPlan.context.activeSession && Object.keys(orchestrationPlan.decision.entities).length > 0) {
        if (options.event) {
          if (options.continuationCapture) { options.continuationCapture.modelFailure = true; options.continuationCapture.failureOutcome = 'retryable'; }
          return buildModelFailureReply();
        }
      }
      return withMemoryConfirmation(orchestrationPlan.interpretation.responseText ??
        discoveryDraftReply(orchestrationPlan));
    }
    if (orchestrationPlan.decision.missingFields.length > 0 &&
        (orchestrationPlan.interpretation.proposedAction?.name === 'search' ||
          (!orchestrationPlan.interpretation.proposedAction &&
            (orchestrationPlan.interpretation.suggestedAction === 'ask_missing' ||
              orchestrationPlan.interpretation.suggestedAction === 'execute_tool')))) {
      if (!orchestrationPlan.atomicWorkflowCommitted && !orchestrationPlan.context.activeSession && Object.keys(orchestrationPlan.decision.entities).length > 0) {
        if (options.event) {
          if (options.continuationCapture) { options.continuationCapture.modelFailure = true; options.continuationCapture.failureOutcome = 'retryable'; }
          return buildModelFailureReply();
        }
      }
      return withMemoryConfirmation(orchestrationPlan.interpretation.responseText ||
        new PromptService().missingFieldQuestion(orchestrationPlan.decision.missingFields[0]));
    }
    if (!orchestrationPlan.interpretation.proposedAction ||
        orchestrationPlan.interpretation.proposedAction.name === 'none') {
      return withMemoryConfirmation(orchestrationPlan.interpretation.responseText ||
        'I have kept your request details. What would you like to do next?');
    }

    // A validated continue decision is terminal for conversational ownership.
    // Its patch was applied above for an active workflow; an inactive draft is
    // created through the same allow-listed session writers.  Do not hand the
    // turn to a vertical handler merely because it has its own missing-field
    // dialogue implementation.
    if (!orchestrationPlan.atomicWorkflowCommitted && !orchestrationPlan.context.activeSession && orchestrationPlan.decision.sessionPatch &&
        Object.keys(orchestrationPlan.decision.entities).length > 0) {
      if (options.event) {
        if (options.continuationCapture) { options.continuationCapture.modelFailure = true; options.continuationCapture.failureOutcome = 'retryable'; }
        return buildModelFailureReply();
      }
    }
    return withMemoryConfirmation(orchestrationPlan.interpretation.responseText ||
      (orchestrationPlan.decision.missingFields.length
        ? new PromptService().missingFieldQuestion(orchestrationPlan.decision.missingFields[0])
        : 'I have kept your request details. What would you like to do next?'));
  }

  if (orchestrationPlan.interpretation && orchestrationPlan.decision.action === 'execute_search' &&
      (orchestrationPlan.decision.reason === 'The traveller explicitly requested options for the saved draft.' ||
        orchestrationPlan.interpretation.proposedAction?.name === 'search' ||
        (!orchestrationPlan.interpretation.proposedAction &&
          (orchestrationPlan.interpretation.suggestedAction === 'execute_tool' ||
            orchestrationPlan.interpretation.suggestedAction === 'ask_missing')))) {
    return withMemoryConfirmation(await executeValidatedSearch(
      inboundMessage.from, inboundMessage.to, userMessage, correlationId,
      orchestrationPlan, options
    ));
  }

  if (orchestrationPlan.decision.action === 'ask_clarifying_question' &&
      orchestrationPlan.decision.reason === 'The conversational interpretation conflicts with an explicit task cue.') {
    return 'I may have misunderstood. Would you like to continue your current request or switch to another task?';
  }

  if (orchestrationPlan.decision.action === 'ask_clarifying_question' &&
      orchestrationPlan.interpretation &&
      (orchestrationPlan.interpretation.clarificationRequired ||
        (orchestrationPlan.interpretation.suggestedAction === 'clarify' &&
          orchestrationPlan.interpretation.intent === 'general_inquiry' &&
          Boolean(orchestrationPlan.interpretation.responseText)) ||
        orchestrationPlan.interpretation.question ||
        orchestrationPlan.interpretation.proposedAction ||
        orchestrationPlan.decision.reason === 'The proposed schema does not match the interpreted workflow.' ||
        (orchestrationPlan.context.activeSession?.state === 'awaiting_preferences' &&
          orchestrationPlan.analysis.role === 'question_or_faq'))) {
    return withMemoryConfirmation(orchestrationPlan.interpretation.question ||
      orchestrationPlan.interpretation.responseText ||
      'Could you clarify what you would like to do? I have kept your current request.');
  }

  if (orchestrationPlan.decision.action === 'ask_clarifying_question' &&
      orchestrationPlan.interpretation &&
      !(env.nodeEnv === 'test' && process.env.LEGACY_CONVERSATION_ROUTING_FALLBACK === 'true')) {
    return withMemoryConfirmation(orchestrationPlan.interpretation.responseText ||
      'Could you clarify what you would like to do? I have kept your current request.');
  }

  if (isFlightServiceRequestMessage(userMessage)) {
    return buildUnsupportedFlightServiceReply();
  }

  if (orchestrationPlan.decision.action === 'switch_flow') {
    if (options.event) {
      if (options.continuationCapture) {
        options.continuationCapture.modelFailure = true;
        options.continuationCapture.failureOutcome = 'retryable';
      }
      return buildModelFailureReply(orchestrationPlan.context.activeSession?.flow);
    }
    const switchedReply = await handleEventlessServiceSwitch(
      orchestrationPlan,
      inboundMessage.from,
      userMessage,
      { event: undefined }
    );
    if (switchedReply) {
      return withMemoryConfirmation(withConversationalLead(switchedReply, orchestrationPlan));
    }
    if (orchestrationPlan.interpretation) {
      return withMemoryConfirmation('I have kept your current request. Which part of the new request would you like to start with?');
    }
  }

  // Keyword-based service switches are a compatibility path for turns that
  // were not interpreted. A validated interpretation owns conversational
  // meaning, including whether a service mention is only a side question.
  // A test flag must never turn an unapproved semantic proposal into a
  // vertical lifecycle write. Compatibility responses remain available above,
  // while workflow changes require the canonical CORE grant in production too.
  // The legacy router is retained only for explicitly opted-in compatibility
  // tests. Production configuration rejects this flag, and canonical channel
  // adapters always provide an event and use the ControlPlane decision.
  const allowLegacyRouting = env.nodeEnv === 'test' &&
    process.env.LEGACY_CONVERSATION_ROUTING_FALLBACK === 'true';
  const mayRunFormGate = (flow: string): boolean =>
    (env.nodeEnv === 'test' && !orchestrationPlan.interpretation) || allowLegacyRouting ||
    (Boolean(orchestrationPlan.interpretation) && orchestrationPlan.decision.action === 'send_form' &&
      orchestrationPlan.decision.targetFlow === flow);
  const explicitServiceSwitchReply = (orchestrationPlan.interpretation && !allowLegacyRouting) ||
    (env.nodeEnv !== 'test' && !orchestrationPlan.interpretation) ? null
    : await handleExplicitServiceSwitch(inboundMessage.from, userMessage, inboundText);

  if (explicitServiceSwitchReply) {
    return withMemoryConfirmation(withConversationalLead(explicitServiceSwitchReply, orchestrationPlan));
  }

  if (!orchestrationPlan.interpretation && isBroadExploreRequest(userMessage)) {
    return 'Of course. What would you like to explore: hotels, excursions, restaurants, or transport?';
  }

  const orchestratedContinuation = orchestrationPlan.decision.targetFlow === 'hotel'
    ? { handled: false }
    : await executors().execute(
    orchestrationPlan,
    {
      userId: inboundMessage.from,
      outboundFrom: inboundMessage.to,
      userMessage,
      inboundText,
      correlationId,
      options,
    },
    { requireActiveFlow: true }
  );
  if (orchestratedContinuation.handled && orchestratedContinuation.reply) {
    return withMemoryConfirmation(orchestratedContinuation.reply);
  }

  // A durable request is historical data, not evidence that this turn belongs
  // to that workflow.  In particular, a bare "no" must not revive an old
  // dining form or start its search.  Explicit resume is handled above by
  // resumeConversation(), which selects an authoritative active/paused
  // workflow rather than inferring ownership from the latest request record.
  const activeFlow = orchestrationPlan.context.activeSession?.flow;

  const itineraryFormReply = mayRunFormGate('itinerary') ? await handleItineraryFormGate(
    inboundMessage.from,
    userMessage,
    inboundText,
    orchestrationPlan.decision.action === 'send_form' && orchestrationPlan.decision.targetFlow === 'itinerary'
  ) : null;
  if (itineraryFormReply) return itineraryFormReply;

  if ((!orchestrationPlan.interpretation || allowLegacyRouting) &&
      (!activeFlow || activeFlow === 'itinerary')) {
    const latestItineraryContinuationReply = await handleLatestItineraryRequestContinuation(
      inboundMessage.from,
      userMessage,
      inboundText,
      correlationId,
      orchestrationPlan
    );
    if (latestItineraryContinuationReply) return latestItineraryContinuationReply;
  }

  const restaurantFormReply = mayRunFormGate('restaurant') ? await handleRestaurantFormGate(
    inboundMessage.from,
    userMessage,
    inboundText,
    orchestrationPlan.decision.action === 'send_form' && orchestrationPlan.decision.targetFlow === 'restaurant'
  ) : null;

  if (restaurantFormReply) {
    return withMemoryConfirmation(restaurantFormReply);
  }

  const excursionFormReply = mayRunFormGate('excursion') ? await handleExcursionFormGate(
    inboundMessage.from,
    userMessage,
    inboundText,
    orchestrationPlan.decision.action === 'send_form' && orchestrationPlan.decision.targetFlow === 'excursion'
  ) : null;

  if (excursionFormReply) {
    return withMemoryConfirmation(excursionFormReply);
  }

  const logisticsFormReply = mayRunFormGate('logistics') ? await handleLogisticsFormGate(
    inboundMessage.from,
    userMessage,
    inboundText,
    validateCriteria('logistics', orchestrationPlan.decision.entities, false) as LogisticsSearchCriteria,
    orchestrationPlan.decision.action === 'send_form' && orchestrationPlan.decision.targetFlow === 'logistics'
  ) : null;

  if (logisticsFormReply) {
    return withMemoryConfirmation(logisticsFormReply);
  }

  const storedHotelSession = await getHotelSearchSessionService().get(inboundMessage.from);
  const activeHotelSession = storedHotelSession?.lifecycleStatus === 'paused' ? null : storedHotelSession;
  const conversationRoute = (orchestrationPlan.interpretation && !allowLegacyRouting) || env.nodeEnv !== 'test'
    ? { action: 'continue_current_flow' as const }
    : await routeActiveConversation(userMessage, activeHotelSession, correlationId, orchestrationPlan);

  if (conversationRoute.action === 'start_new_hotel_search') {
    return withMemoryConfirmation(await startFreshHotelSearch(inboundMessage.from, userMessage));
  }

  if (conversationRoute.action === 'reset_current_flow') {
    return resetConversation(inboundMessage.from, userContext, false, correlationId);
  }

  const hotelContinuation = orchestrationPlan.decision.targetFlow !== 'hotel'
    ? { handled: false }
    : await executors().execute(
    orchestrationPlan,
    {
      userId: inboundMessage.from,
      outboundFrom: inboundMessage.to,
      userMessage,
      inboundText,
      correlationId,
      options,
    },
    { requireActiveFlow: true }
  );
  if (hotelContinuation.handled && hotelContinuation.reply) {
    return withMemoryConfirmation(hotelContinuation.reply);
  }

  const hotelFormReply = mayRunFormGate('hotel') ? await handleHotelFormGate(
    inboundMessage.from,
    userMessage,
    inboundText,
    validateCriteria('hotel', orchestrationPlan.decision.entities, false) as HotelSearchCriteria,
    orchestrationPlan.decision.action === 'send_form' && orchestrationPlan.decision.targetFlow === 'hotel'
  ) : null;

  if (hotelFormReply) {
    return withMemoryConfirmation(hotelFormReply);
  }

  if (isResumeCue(inboundText)) {
    return buildPostProfileGreeting(inboundMessage.from, userContext);
  }

  if (isGreeting(userMessage)) {
    if (isOpeningGreeting(userMessage, orchestrationPlan.context)) return buildWelcomeMessage(userContext);
    if (orchestrationPlan.interpretation?.responseText) return orchestrationPlan.interpretation.responseText;
    return 'Hello again. What would you like to explore?';
  }

  if (orchestrationPlan.interpretation && orchestrationPlan.decision.action === 'no_op') {
    return withMemoryConfirmation(orchestrationPlan.interpretation.responseText ||
      'Could you tell me a little more about what you have in mind?');
  }

  // Every interpreted turn is now resolved by the validated control-plane
  // decision and the existing workflow executors above. The compatibility
  // router below must never choose another schema or response for that turn.
  if (orchestrationPlan.interpretation && !allowLegacyRouting) {
    if (orchestrationPlan.decision.action === 'handoff') {
      const hotel = await getHotelSearchSessionService().get(inboundMessage.from);
      if (hotel?.selectedHotel) {
        await getHotelSearchSessionService().markHandoffConsentPending(inboundMessage.from);
        return 'Would you like me to share the minimum stay-request details with a human travel concierge? Reply "yes, connect me" to consent, or "no" to keep the request here.';
      }
      return 'A human concierge may be able to help. Please choose a stay first if you would like help with a hotel request. No details have been forwarded.';
    }
    if (orchestrationPlan.decision.action === 'send_form') {
      return 'I could not open the request form for that service. Please try again; no request was submitted.';
    }
    if (orchestrationPlan.decision.action === 'execute_search') {
      return 'I could not start that search yet. Please try again; no provider result has been confirmed.';
    }
    return withMemoryConfirmation(orchestrationPlan.interpretation.responseText ||
      (orchestrationPlan.context.activeSession
        ? 'Could you clarify what you would like to do next? I have kept your current request.'
        : buildIntentClarificationReply()));
  }

  // A missing interpretation must not hand conversational ownership to a
  // vertical keyword matcher. Preserve the journey and ask for a retry; CORE
  // has not authorised a workflow or provider side effect.
  if (env.nodeEnv !== 'test') {
    return withMemoryConfirmation(orchestrationPlan.context.activeSession
      ? 'Could you clarify what you would like to do next? I have kept your current request.'
      : 'Could you tell me a little more about what you would like to explore?');
  }

  try {
    const interpretedPlan = orchestrationPlan;
    const decision = mapOrchestrationPlanToLegacyDecision(interpretedPlan);
    const renderedUI = interpretedPlan.ui ? renderWhatsAppDecision(interpretedPlan.ui) : undefined;

    console.log('validated_orchestration_decision', {
      correlationId,
      action: interpretedPlan.decision.action,
      targetFlow: interpretedPlan.decision.targetFlow,
      confidence: decision.confidence,
      redacted: true,
    });

    if (interpretedPlan.decision.action === 'ask_clarifying_question' && interpretedPlan.context.activeSession) {
      return renderedUI?.text || interpretedPlan.interpretation?.question || interpretedPlan.interpretation?.responseText ||
        'Please confirm what you would like to change. I have kept your current saved details.';
    }
    if (interpretedPlan.decision.action === 'ask_clarifying_question' && interpretedPlan.interpretation?.question) {
      return renderedUI?.text || interpretedPlan.interpretation.question;
    }
    if (interpretedPlan.decision.action === 'answer_general_question' && interpretedPlan.interpretation?.responseText) {
      return renderedUI?.text || interpretedPlan.interpretation.responseText;
    }
    if (interpretedPlan.decision.targetFlow === 'profile') {
      const token = getFormTokenService().createToken(inboundMessage.from, 'profile');
      return buildProfileCollectionResponse(buildProfileFormLink(token), userContext.profileName);
    }

    if (/hotel|accommodation|stay|room/i.test(decision.intent)) {
      if (isBookingIntentCue(userMessage) || isHotelRequestMessage(userMessage)) {
        return startFreshHotelSearch(inboundMessage.from, userMessage);
      }
      return interpretedPlan.interpretation?.responseText ||
        'I can help you explore stays. Which town or area interests you?';
    }

    // Restaurant and excursion discovery needs only a location. Do not send
    // exploratory requests through booking-only date/party forms.
    if (!isBookingIntentCue(userMessage) &&
      (isRestaurantRelatedIntent(decision.intent) || isRestaurantRequestMessage(userMessage))) {
      const location = getDiscoveryLocation(decision.parameters, userMessage);
      if (!location) {
        await clearCompetingSearchSessions(inboundMessage.from, 'restaurant');
        await getRestaurantSearchSessionService().saveAwaitingPreferences(
          inboundMessage.from,
          {},
          { originalMessage: userMessage }
        );
        return 'I can help you explore places to eat. Which town or area should I search? I’ll show suggestions first; table availability and reservations are not live through YANA yet.';
      }
      return presentRestaurantPreferenceIntake(
        inboundMessage.from,
        location,
        userMessage,
        decision.parameters
      );
    }

    if (!isBookingIntentCue(userMessage) &&
      (isExcursionRelatedIntent(decision.intent) || isExcursionRequestMessage(userMessage))) {
      const destination = getDiscoveryLocation(decision.parameters, userMessage);
      if (!destination) {
        await clearCompetingSearchSessions(inboundMessage.from, 'excursion');
        await getExcursionSearchSessionService().saveAwaitingPreferences(
          inboundMessage.from,
          {},
          { originalMessage: userMessage }
        );
        return 'I can help you explore experiences and things to do. Which town or area are you interested in? I’ll start with suggestions; live availability and booking are not connected yet.';
      }
      return startExcursionDiscovery(
        inboundMessage.from,
        inboundMessage.to,
        userMessage,
        destination,
        decision.parameters,
        correlationId,
        options
      );
    }

    if (decision.suggestedAction === 'ask_missing' && decision.missingFields.length > 0) {
      if (decision.intent === 'greeting') {
        return buildWelcomeMessage(userContext);
      }

      return interpretedPlan.interpretation?.responseText ||
        `Could you share a little more about ${decision.missingFields.join(', ')}?`;
    }

    if (decision.suggestedAction === 'execute_tool') {
      if (isItineraryRelatedIntent(decision.intent) || isItineraryRequestMessage(userMessage)) {
        await clearCompetingSearchSessions(inboundMessage.from, 'itinerary');
        const token = getFormTokenService().createToken(inboundMessage.from, 'itinerary');
        const itineraryFormResponse = buildItineraryCollectionResponse(buildItineraryFormLink(token));
        const profile = await getProfileService().getProfile(inboundMessage.from);
        await getItinerarySessionService().saveFormSent(
          inboundMessage.from,
          userMessage,
          profile?.form
        );
        return itineraryFormResponse;
      }

      if (isRestaurantRelatedIntent(decision.intent) || isRestaurantRequestMessage(userMessage)) {
        await clearCompetingSearchSessions(inboundMessage.from, 'restaurant');
        const token = getFormTokenService().createToken(inboundMessage.from, 'restaurant');
        const restaurantFormResponse = buildRestaurantCollectionResponse(buildRestaurantFormLink(token));
        const profile = await getProfileService().getProfile(inboundMessage.from);
        await getRestaurantSearchSessionService().saveRestaurantFormSent(
          inboundMessage.from,
          userMessage,
          profile?.form
        );
        return restaurantFormResponse;
      }

      if (isExcursionRelatedIntent(decision.intent) || isExcursionRequestMessage(userMessage)) {
        const discoveryDestination = getStringParam(decision.parameters, ['destination', 'location', 'city']);
        if (discoveryDestination && isExplorationRequest(userMessage) && !isBookingIntentCue(userMessage)) {
          const criteria: ExcursionSearchCriteria = {
            destination: discoveryDestination,
            category: getStringParam(decision.parameters, ['category', 'activity', 'interest']) ?? undefined,
            originalRequest: userMessage,
          };
          await clearCompetingSearchSessions(inboundMessage.from, 'excursion');
          await getExcursionSearchSessionService().saveSearching(inboundMessage.from, criteria);

          if (shouldUseAsyncWhatsAppDelivery(options)) {
            launchBackgroundSearch(searchExcursionsAndNotify(
              inboundMessage.from,
              inboundMessage.to,
              criteria,
              correlationId,
              { voicePreferred: options.voicePreferred }
            ), correlationId);
            return `I’ll look for things to do in ${discoveryDestination} and send you a few ideas shortly. These are exploration suggestions, not confirmed availability or prices.`;
          }

          const discoveryResult = await searchExcursions(
            inboundMessage.from,
            criteria,
            correlationId
          );
          const nextOffset = discoveryResult.browseResponse?.results.length
            ? Math.min(3, discoveryResult.browseResponse.results.length)
            : 0;
          await saveExcursionSearchResults(
            inboundMessage.from,
            criteria,
            discoveryResult,
            nextOffset
          );
          return discoveryResult.reply;
        }

        await clearCompetingSearchSessions(inboundMessage.from, 'excursion');
        const token = getFormTokenService().createToken(inboundMessage.from, 'excursion');
        const excursionFormResponse = buildExcursionCollectionResponse(buildExcursionFormLink(token));
        const profile = await getProfileService().getProfile(inboundMessage.from);
        await getExcursionSearchSessionService().saveExcursionFormSent(
          inboundMessage.from,
          userMessage,
          profile?.form
        );
        return excursionFormResponse;
      }

      if (isLogisticsRelatedIntent(decision.intent) || isLogisticsRequestMessage(userMessage)) {
        await clearCompetingSearchSessions(inboundMessage.from, 'logistics');
        const token = getFormTokenService().createToken(inboundMessage.from, 'logistics');
        const logisticsFormResponse = buildLogisticsCollectionResponse(buildLogisticsFormLink(token));
        const profile = await getProfileService().getProfile(inboundMessage.from);
        await getLogisticsSearchSessionService().saveTransportFormSent(
          inboundMessage.from,
          userMessage,
          profile?.form
        );
        return logisticsFormResponse;
      }

      if (isGeneralInquiryIntent(decision.intent) || isLowConfidenceDecision(decision)) {
        return interpretedPlan.interpretation?.responseText || buildIntentClarificationReply();
      }

      return 'I can help with travel planning, but I need a little more detail before I can guide this properly.';
    }

    if (decision.suggestedAction === 'handoff') {
      return 'Thanks. This may need a human concierge to step in, but handoff routing is not connected yet.';
    }

    if (
      isGeneralInquiryIntent(decision.intent) ||
      isLowConfidenceDecision(decision) ||
      isTripPlanningPrompt(userMessage)
    ) {
      return interpretedPlan.interpretation?.responseText || buildIntentClarificationReply();
    }

    return 'I can help with that. Could you tell me a little more about what you need for this trip?';
  } catch (error) {
    if (error instanceof LLMServiceError) {
      logConversationInterpretationFailure('conversation_interpretation_failed', correlationId, error);
      return buildModelFailureReply();
    }

    throw error;
  }
}

function discoveryDraftReply(plan: OrchestrationResult): string {
  const fields = plan.decision.sessionPatch?.collectedFields ?? plan.decision.entities;
  const place = getStringParam(fields, ['location', 'destination']);
  if (plan.decision.targetFlow === 'hotel' && place) {
    return `I’ve kept your stay preferences around ${place}. Shall I show you a few options?`;
  }
  if (plan.decision.targetFlow === 'restaurant' && place) {
    return `I’ve kept ${place} for dining. Shall I show you a few options?`;
  }
  if (plan.decision.targetFlow === 'excursion' && place) {
    return `I’ve kept ${place} for activities. Shall I show you a few options?`;
  }
  return 'Would you like me to show you a few options?';
}

function workflowTransitionReply(plan: OrchestrationResult): string {
  const missingField = plan.decision.missingFields[0];
  if (missingField) return new PromptService().missingFieldQuestion(missingField);
  return plan.interpretation?.responseText || discoveryDraftReply(plan);
}

async function handleEventlessServiceSwitch(
  plan: OrchestrationResult,
  userId: string,
  userMessage: string,
  boundary: { event: undefined }
): Promise<string | null> {
    void userId;
    void userMessage;
    void boundary;
    // Event-less compatibility can explain the request, but cannot mutate a
    // workflow. Creation/switching must be authorized by canonical CORE.
    if (!plan.atomicWorkflowCommitted) return plan.interpretation?.responseText ||
      'I can help start that request. Please send it again so I can confirm and save it safely.';
    return workflowTransitionReply(plan);
}

async function handlePendingRestaurantLocationConfirmation(
  userId: string,
  outboundFrom: string,
  text: string,
  correlationId: string,
  options: ConversationDeliveryOptions
): Promise<string | null> {
  const session = await getRestaurantSearchSessionService().get(userId);
  const currentHotel = await getHotelSearchSessionService().get(userId);
  if (currentHotel?.lifecycleStatus !== 'paused' && currentHotel?.stage === 'awaiting_preferences' &&
      (!session?.updatedAt || Date.parse(currentHotel.updatedAt) >= Date.parse(session.updatedAt))) {
    return null;
  }
  const proposed = session?.lifecycleStatus === 'paused' ? undefined : session?.pendingLocationConfirmation;
  if (!proposed || session?.state !== 'confirming_location') return null;
  const reply = text.trim().replace(/[.!?]+$/, '');
  if (/\bsource it\b/i.test(reply)) return null;
  if (/^(?:no|no thanks|somewhere else|another place)$/i.test(reply)) {
    await getRestaurantSearchSessionService().saveAwaitingPreferences(userId, {}, {
      originalMessage: session.originalMessage,
    });
    return 'Of course. Which town or area would you prefer for dining?';
  }
  const yes = reply.match(/^(?:yes|yeah|yep|sure|ok|okay)(?:[,\s]+(?:use\s+)?(.+))?$/i);
  const alternate = yes?.[1]?.trim();
  const candidate = (yes ? alternate ?? '' : reply)
    .replace(/^(?:no,?\s+|use\s+|try\s+|search\s+in\s+|look\s+in\s+|(?:i(?:'d| would) prefer)\s+)/i, '')
    .replace(/\s+instead$/i, '').trim();
  const explicit = candidate.split(/\s+/).length <= 3
    ? getPendingDiscoveryLocation(candidate)
    : getDiscoveryLocation({}, candidate);
  if (!yes && !explicit) return null;
  const location = explicit && !/^(?:there|here|same place|same location)$/i.test(explicit) ? explicit : proposed;
  return isBookingIntentCue(session.originalMessage ?? '')
    ? presentRestaurantPreferenceIntake(userId, location, session.originalMessage ?? text)
    : startRestaurantDiscovery(userId, outboundFrom, session.originalMessage ?? text,
      location, {}, correlationId, options, true);
}

function canonicalCommandText(plan: OrchestrationResult): string | undefined {
  if (plan.analysis.role !== 'command') return undefined;
  const selection = plan.analysis.entities.selection;
  if (typeof selection !== 'number' || selection < 1 || selection > 3) return undefined;
  if (plan.analysis.command === 'book') return `book ${selection}`;
  if (plan.analysis.command === 'details') return `details ${selection}`;
  return undefined;
}

function isTransactionalWorkflowState(state?: string): boolean {
  return Boolean(state && /(?:booking|reservation|payment|provider|handoff|confirmed|cancel)/i.test(state));
}

function requiresCommittedWorkflowTransition(plan: OrchestrationResult): boolean {
  if (['switch_flow', 'pause_flow', 'execute_search', 'send_form'].includes(plan.decision.action)) return true;
  return requiresAtomicCriteriaTransition(plan);
}

function requiresAtomicCriteriaTransition(plan: OrchestrationResult): boolean {
  return plan.decision.action === 'continue_flow' && plan.decision.targetFlow !== 'none' &&
    plan.decision.targetFlow !== 'profile' &&
    (Object.keys(plan.decision.entities).length > 0 || Boolean(plan.decision.sessionPatch));
}

function buildIntentClarificationReply(): string {
  return 'I’d be happy to help with your travel plans. Are you looking for things to do or excursions, a hotel, restaurants, transport, a full trip plan, or local recommendations? Tell me what sounds useful and I’ll guide you from there.';
}

function logConversationInterpretationFailure(event: string, correlationId: string, error: unknown): void {
  const modelError = error instanceof LLMServiceError ? error : undefined;
  console.error(event, {
    correlationId,
    category: modelError?.code === 'PROVIDER_TIMEOUT' ? 'timeout'
      : modelError?.code === 'PROVIDER_UNAVAILABLE' || modelError?.code === 'PROVIDER_RATE_LIMITED'
        ? 'provider_unavailable' : modelError ? 'provider_contract_or_response' : 'unexpected',
    errorCode: modelError?.code,
    providerStatus: modelError?.providerDetails?.status,
    providerErrorType: modelError?.providerDetails?.type,
    providerErrorCode: modelError?.providerDetails?.code,
    safeDetail: modelError?.providerDetails?.safeDetail,
  });
}

function buildModelFailureReply(flow?: string, retryAfterMs?: number): string {
  const current = flow ? ` I've kept your current request for ${flow}.` : '';
  if (typeof retryAfterMs === 'number' && retryAfterMs > 0) {
    const seconds = Math.max(1, Math.ceil(Math.min(retryAfterMs, 60_000) / 1000));
    return `I'm temporarily unable to prepare that reply because the service is busy.${current} Your conversation details are being kept. Please try again in about ${seconds} seconds.`;
  }
  return `I'm sorry, I couldn't process that just now.${current} Please resend your message in a moment.`;
}

type VoiceInputResult =
  | { status: 'ok'; inboundMessage: InboundMessage; transcript?: string }
  | { status: 'error'; message: string };

async function transcribeVoiceInputIfNeeded(
  inboundMessage: InboundMessage,
  correlationId: string
): Promise<VoiceInputResult> {
  if (inboundMessage.content.type === 'text' && inboundMessage.content.body.trim()) {
    return { status: 'ok', inboundMessage };
  }

  if (inboundMessage.inputType === 'voice' && inboundMessage.content.type !== 'audio') {
    return { status: 'error', message: VOICE_DOWNLOAD_ERROR_MESSAGE };
  }

  const rawPayload = inboundMessage.metadata?.rawPayload as TwilioWebhookPayload | undefined;
  const numMedia = parseInt(rawPayload?.NumMedia || '0', 10);

  if (numMedia > 0 && inboundMessage.content.type !== 'audio') {
    return { status: 'error', message: UNSUPPORTED_MEDIA_MESSAGE };
  }

  if (inboundMessage.content.type !== 'audio') {
    return { status: 'ok', inboundMessage };
  }

  const contentType =
    inboundMessage.content.contentType ||
    rawPayload?.MediaContentType0 ||
    '';

  if (!isSupportedVoiceContentType(contentType)) {
    return { status: 'error', message: UNSUPPORTED_MEDIA_MESSAGE };
  }

  try {
    const result = await getSpeechToTextService().transcribe({
      mediaUrl: inboundMessage.content.audioUrl,
      contentType,
      messageSid: inboundMessage.messageId,
      userId: inboundMessage.from,
    });

    return {
      status: 'ok',
      transcript: result.transcript,
      inboundMessage: {
        ...inboundMessage,
        type: 'text',
        inputType: 'voice',
        content: {
          type: 'text',
          body: result.transcript,
        },
        metadata: {
          ...inboundMessage.metadata,
          voice: {
            transcript: result.transcript,
            originalMediaUrl: inboundMessage.content.audioUrl,
            contentType: result.contentType,
            bytes: result.bytes,
            model: result.model,
          },
        },
      },
    };
  } catch (error) {
    if (error instanceof SpeechToTextServiceError) {
      handleTravelFailure('voice', correlationId, error);
      return { status: 'error', message: buildVoiceTranscriptionErrorMessage(error) };
    }

    throw error;
  }
}

function buildVoiceTranscriptionErrorMessage(error: SpeechToTextServiceError): string {
  switch (error.code) {
    case 'missing_api_key':
      return VOICE_OPENAI_CONFIG_ERROR_MESSAGE;
    case 'missing_twilio_credentials':
      return VOICE_TWILIO_CONFIG_ERROR_MESSAGE;
    case 'unsupported_media_type':
      return UNSUPPORTED_MEDIA_MESSAGE;
    case 'media_too_large':
      return VOICE_TOO_LARGE_ERROR_MESSAGE;
    case 'download_failed':
      return VOICE_DOWNLOAD_ERROR_MESSAGE;
    case 'transcription_failed':
    default:
      return VOICE_TRANSCRIPTION_ERROR_MESSAGE;
  }
}

async function handleHotelFormGate(
  userId: string,
  userMessage: string,
  inboundText: string,
  initialCriteria: HotelSearchCriteria = {},
  approvedAction = false
): Promise<string | null> {
  if (isResumeCue(inboundText)) {
    const restoredHotelRequest = await restoreLatestHotelRequest(userId);
    if (restoredHotelRequest) {
      return restoredHotelRequest;
    }
  }

  const activeHotelSession = await getHotelSearchSessionService().get(userId);
  if (activeHotelSession?.state === 'hotel_form_sent' && isFormResendCue(userMessage)) {
      return resendHotelFormLink(
        userId,
        userMessage,
        "I've sent a fresh hotel form link for you."
      );
  }
  if (approvedAction || (isHotelRequestMessage(userMessage) && isBookingIntentCue(userMessage))) {
    if (activeHotelSession?.state === 'hotel_form_sent') return resendHotelFormLink(
      userId, userMessage, "I've sent a fresh hotel form link for you."
    );
    const hotelFormResponse = await openWorkflowForm(userId, 'hotel', userMessage, initialCriteria);

    if (isResumeCue(inboundText) && userMessage !== inboundText) {
      return `${await buildPostProfileGreeting(userId)}\n\n${hotelFormResponse}`;
    }

    return hotelFormResponse;
  }

  return null;
}

async function handleItineraryFormGate(
  userId: string,
  userMessage: string,
  inboundText: string,
  approvedAction = false
): Promise<string | null> {
  if (isResumeConversationCue(inboundText)) {
    const restoredItineraryRequest = await restoreLatestItineraryRequest(userId);
    if (restoredItineraryRequest) return restoredItineraryRequest;
  }

  if (approvedAction || isItineraryRequestMessage(userMessage)) {
    return openWorkflowForm(userId, 'itinerary', userMessage);
  }

  return null;
}

async function handleActiveItinerarySession(
  userId: string,
  userMessage: string,
  inboundText: string,
  correlationId: string,
  activeSession?: ItinerarySession | null,
  plan?: OrchestrationResult
): Promise<string | null> {
  const sessionService = getItinerarySessionService();
  const session = activeSession ?? (await sessionService.get(userId));

  if (!session || isGreeting(inboundText) || isUnrelatedServiceTurn(plan, 'itinerary')) return null;

  if (isResetCue(inboundText)) {
    await sessionService.clear(userId);
    return 'I have cleared the itinerary plan. Tell me when you want to start planning again.';
  }

  if (session.state === 'planning') {
    return 'I am still building the itinerary. I will send the day-by-day plan here as soon as it is ready.';
  }

  if (session.state === 'showing_itinerary' || session.state === 'editing_itinerary') {
    if (!session.itinerary) return null;

    const daySelection = parseDayCue(inboundText);
    if (daySelection) {
      await sessionService.setCurrentDay(userId, daySelection);
      return buildItineraryDayReply(session.itinerary, daySelection);
    }

    if (isNextDayCue(inboundText)) {
      const nextDay = Math.min((session.currentDay ?? 1) + 1, session.itinerary.days.length);
      await sessionService.setCurrentDay(userId, nextDay);
      return buildItineraryDayReply(session.itinerary, nextDay);
    }

    if (isItineraryEditCue(inboundText)) {
      const command = resolveItineraryEdit(userMessage, session);
      if (!command) return 'Which day and part of the plan would you like to change? For example: change day 2 afternoon to a museum visit.';
      const updated = await new ItineraryEditService(sessionService).apply(userId, command);
      const itinerary = updated.itinerary!;
      return buildItineraryReply(
        itinerary,
        await createItineraryWorkspaceLink(userId, itinerary, updated.criteria, 'Edited from WhatsApp')
      );
    }

    if (isBookingIntentCue(inboundText)) {
      return 'Of course. Tell me which part you want to book first: hotels, transport, excursions, or restaurants.';
    }

    if (isResumeConversationCue(inboundText)) {
      return buildItineraryReply(session.itinerary);
    }

    if (isResumeCue(inboundText)) {
      return buildItineraryReply(session.itinerary);
    }

    return null;
  }

  if (session.state !== 'awaiting_preferences' && session.state !== 'itinerary_form_completed') {
    return null;
  }

  if (!hasCompleteItineraryCriteria(session.criteria)) {
    if (isResumeCue(inboundText) || isResumeConversationCue(inboundText)) {
      return restoreLatestItineraryRequest(userId);
    }
    return null;
  }

  if (isResumeConversationCue(inboundText)) {
    return buildItineraryPreferencePrompt(session.criteria);
  }

  if (isInformationalRequest(userMessage)) return null;
  const preference = isNoExtraPreferenceCue(inboundText) ? undefined :
    supportedWorkflowFields('itinerary', { additionalPreferences: userMessage }, userMessage,
      { existingFields: session.criteria, pendingField: verifiedPendingPreference(plan, 'itinerary') }).additionalPreferences as string | undefined;
  if (!isNoExtraPreferenceCue(inboundText) && !preference) return null;
  const criteria = {
    ...session.criteria,
    additionalPreferences: preference,
  };
  await sessionService.savePlanning(userId, criteria);

  const itinerary = await planItinerary(userId, criteria, correlationId);
  await sessionService.saveItinerary(userId, criteria, itinerary);
  return buildItineraryReply(
    itinerary,
    await createItineraryWorkspaceLink(userId, itinerary, criteria, 'Generated from WhatsApp')
  );
}

async function handleLatestItineraryRequestContinuation(
  userId: string,
  userMessage: string,
  inboundText: string,
  correlationId: string,
  plan?: OrchestrationResult
): Promise<string | null> {
  if (isUnrelatedServiceTurn(plan, 'itinerary')) return null;
  if (
    !isNoExtraPreferenceCue(inboundText) &&
    !isResumeCue(inboundText) &&
    !isTripPlanningPrompt(userMessage)
  ) {
    return null;
  }

  const latestItineraryRequest = await getProfileService().getLatestServiceRequestOverall(userId);

  if (latestItineraryRequest?.type !== 'itinerary') {
    return null;
  }

  const criteria = mapItineraryRequestFormToCriteria(
    latestItineraryRequest.form as ItineraryRequestForm
  );

  if (!hasCompleteItineraryCriteria(criteria)) {
    return null;
  }

  if (isTripPlanningPrompt(userMessage) && !isResumeCue(inboundText)) {
    await getItinerarySessionService().saveAwaitingPreferences(userId, criteria);
    return buildItineraryPreferencePrompt(criteria);
  }

  if (isInformationalRequest(userMessage)) return null;
  const approvedPreference = isNoExtraPreferenceCue(inboundText) ? undefined :
    supportedWorkflowFields('itinerary', { additionalPreferences: userMessage }, userMessage,
      { existingFields: criteria, pendingField: verifiedPendingPreference(plan, 'itinerary') }).additionalPreferences as string | undefined;
  if (!isNoExtraPreferenceCue(inboundText) && !approvedPreference) return null;
  const criteriaWithPreferences = {
    ...criteria,
    additionalPreferences: approvedPreference,
  };
  await getItinerarySessionService().savePlanning(userId, criteriaWithPreferences);

  const itinerary = await planItinerary(userId, criteriaWithPreferences, correlationId);
  await getItinerarySessionService().saveItinerary(userId, criteriaWithPreferences, itinerary);
  return buildItineraryReply(
    itinerary,
    await createItineraryWorkspaceLink(
      userId,
      itinerary,
      criteriaWithPreferences,
      'Generated from latest trip form'
    )
  );
}

async function handleExplicitServiceSwitch(
  userId: string,
  userMessage: string,
  inboundText: string
): Promise<string | null> {
  if (
    isGreeting(inboundText) ||
    isResetCue(inboundText) ||
    isResumeCue(inboundText) ||
    isResumeConversationCue(inboundText)
  ) {
    return null;
  }

  const [
    activeHotelSession,
    activeRestaurantSession,
    activeExcursionSession,
    activeLogisticsSession,
    activeItinerarySession,
  ] = await Promise.all([
    getHotelSearchSessionService().get(userId),
    getRestaurantSearchSessionService().get(userId),
    getExcursionSearchSessionService().get(userId),
    getLogisticsSearchSessionService().get(userId),
    getItinerarySessionService().get(userId),
  ]);
  const hasActiveSession = Boolean(
    activeHotelSession ||
      activeRestaurantSession ||
      activeExcursionSession ||
      activeLogisticsSession ||
      activeItinerarySession
  );

  if (activeItinerarySession && isItinerarySpecificEditMessage(userMessage)) {
    return null;
  }

  if (isFreshRestaurantSearchCue(userMessage, hasActiveSession)) {
    if (isBookingIntentCue(userMessage)) {
      return handleRestaurantFormGate(userId, userMessage, inboundText);
    }
    await clearCompetingSearchSessions(userId, 'restaurant');
    if (activeHotelSession || (activeItinerarySession && /\b(restaurants?|dining|place to eat)\b/i.test(userMessage))) {
      const location = getDiscoveryLocation({}, userMessage);
      if (!location) {
        const previous = getStringParam({ ...(activeHotelSession?.criteria ?? activeItinerarySession?.criteria ?? {}) }, ['location', 'destination']);
        if (previous) {
          await getRestaurantSearchSessionService().saveLocationConfirmation(userId, previous, userMessage);
          return `Would you like me to use ${previous} for the restaurant search, or should I look somewhere else?`;
        }
        await getRestaurantSearchSessionService().saveAwaitingPreferences(
          userId,
          {},
          { originalMessage: userMessage }
        );
        return 'I can help you explore places to eat. Which town or area should I search? I’ll show suggestions first; table availability and reservations are not live through YANA yet.';
      }
      return presentRestaurantPreferenceIntake(userId, location, userMessage);
    }
    return null;
  }

  if (isExplicitHotelSearchCue(userMessage, hasActiveSession)) {
    if (activeHotelSession?.state === 'hotel_form_sent') {
      return handleHotelFormGate(userId, userMessage, inboundText);
    }
    return startFreshHotelSearch(userId, userMessage);
  }

  if (
    activeItinerarySession &&
    isHotelRequestMessage(userMessage) &&
    !isItinerarySpecificEditMessage(userMessage)
  ) {
    return startFreshHotelSearch(userId, userMessage);
  }

  if (isFreshExcursionSearchCue(userMessage, hasActiveSession)) {
    if (isBookingIntentCue(userMessage)) {
      return handleExcursionFormGate(userId, userMessage, inboundText);
    }
    await clearCompetingSearchSessions(userId, 'excursion');
    if (activeHotelSession || (activeItinerarySession && /\b(excursions?|activities|things to do|attractions?|tours?)\b/i.test(userMessage))) {
      const destination = getDiscoveryLocation({}, userMessage);
      if (!destination) {
        await getExcursionSearchSessionService().saveAwaitingPreferences(
          userId,
          {},
          { originalMessage: userMessage }
        );
        return 'I can help you explore experiences and things to do. Which town or area are you interested in? I’ll start with suggestions; live availability and booking are not connected yet.';
      }
      return startExcursionDiscovery(
        userId,
        process.env.TWILIO_WHATSAPP_NUMBER ?? '',
        userMessage,
        destination,
        {},
        `excursion-switch-${Date.now()}`,
        {}
      );
    }
    return null;
  }

  if (isFreshLogisticsSearchCue(userMessage, hasActiveSession)) {
    return handleLogisticsFormGate(userId, userMessage, inboundText);
  }

  if (isTripPlanningPrompt(userMessage) && !isItineraryEditCue(userMessage)) {
    return handleItineraryFormGate(userId, userMessage, inboundText);
  }

  return null;
}

async function handleRestaurantFormGate(
  userId: string,
  userMessage: string,
  inboundText: string,
  approvedAction = false
): Promise<string | null> {
  if (isResumeCue(inboundText)) {
    const restoredRestaurantRequest = await restoreLatestRestaurantRequest(userId);
    if (restoredRestaurantRequest) {
      return restoredRestaurantRequest;
    }
  }

  if (approvedAction || (isRestaurantRequestMessage(userMessage) && isBookingIntentCue(userMessage))) {
    return openWorkflowForm(userId, 'restaurant', userMessage);
  }

  return null;
}

async function handleActiveRestaurantSearchSession(
  userId: string,
  outboundFrom: string,
  userMessage: string,
  inboundText: string,
  correlationId: string,
  activeSession?: RestaurantSearchSession | null,
  options: ConversationDeliveryOptions = {}
): Promise<string | null> {
  const sessionService = getRestaurantSearchSessionService();
  const session = activeSession ?? (await sessionService.get(userId));

  if (!session || isGreeting(inboundText)) {
    return null;
  }

  if (isResetCue(inboundText)) {
    await sessionService.clear(userId);
    return 'I have cleared the restaurant search. Tell me what kind of dining experience you want next.';
  }

  if (session.stage === 'reservation_pending' || session.state === 'reservation_pending') {
    return session.selectedRestaurant
      ? buildReservationProviderBoundaryReply(
          session.selectedRestaurant.selectedRestaurantSnapshot.name,
          session.selectedRestaurant.selectedRestaurantSnapshot.googleMapsUri
        )
      : 'I have your restaurant selection saved. The table availability and reservation check is the next step.';
  }

  if (session.pendingLocationConfirmation) {
    return `Would you like me to use ${session.pendingLocationConfirmation} for dining, or should I search another area?`;
  }

  if (
    session.stage === 'awaiting_preferences' &&
    !session.criteria.location
  ) {
    const location = getPendingDiscoveryLocation(inboundText);
    if (!location) {
      return 'Which town or area should I search for restaurants? You can reply with a place such as Colombo, Kandy, or Galle.';
    }
    return presentRestaurantPreferenceIntake(
      userId,
      location,
      session.originalMessage ?? userMessage
    );
  }

  if (session.stage === 'results') {
    const bookSelection = parseNumberedCue(inboundText, 'book');
    if (bookSelection) {
      const selectedRestaurant = await sessionService.selectRestaurant(userId, bookSelection);
      if (!selectedRestaurant) {
        return 'Please choose from the latest list only: book 1, book 2, or book 3.';
      }

      return buildReservationProviderBoundaryReply(
        selectedRestaurant.selectedRestaurantSnapshot.name,
        selectedRestaurant.selectedRestaurantSnapshot.googleMapsUri
      );
    }

    const detailsSelection = parseNumberedCue(inboundText, 'details');
    if (detailsSelection) {
      const detailsReply = buildRestaurantDetailsReply(session, detailsSelection);
      return detailsReply ?? 'Please choose from the latest list only: details 1, details 2, or details 3.';
    }

    if (isNextCue(inboundText)) {
      const next = defaultSearchFlowEngine.nextPage(getRestaurantSessionResultBatches(session),
        session.latestDisplayedBatchIndex, session.nextOffset, session.results.length);
      if (!next) {
        return 'I have shown all 9 restaurant suggestions. Reply details 1, details 2, or details 3 for more information. Please contact the restaurant directly to confirm availability or reserve.';
      }
      const { page, nextOffset } = next;
      await sessionService.saveResults(userId, session.criteria, session.results, nextOffset);

      const deliveredCardReply = await sendResultCardPage(
        userId,
        outboundFrom,
        buildRestaurantResultCardReply(session.criteria, page),
        '🍽️ Here are the next restaurant options.',
        options
      );
      if (deliveredCardReply) {
        return deliveredCardReply;
      }

      return restaurantSearchFlow().buildBrowseResultsPageReply(
        session.criteria,
        page,
        nextOffset,
        session.results.length
      );
    }

    if (isResumeConversationCue(inboundText)) {
      return replayRestaurantResults(userId, session);
    }

    return null;
  }

  if (session.stage === 'searching') {
    return 'I am still checking the best restaurant matches for you. I will send the options here as soon as they are ready.';
  }

  if (session.stage !== 'awaiting_preferences') {
    return null;
  }

  if (isResumeCue(inboundText) || isResumeConversationCue(inboundText)) {
    return buildRestaurantPreferencePrompt(session.criteria);
  }

  if (session.state === 'restaurant_form_sent') {
    const token = getFormTokenService().createToken(userId, 'restaurant');
    return `I have your dining request saved. Please complete its details here when you are ready to proceed: ${buildRestaurantFormLink(token)}`;
  }

  if (!session.criteria.location) {
    return 'Which town or area would you like me to use for dining?';
  }
  const showOptionsCue = /^(?:yes|yes please|sure|show(?: me)? (?:some )?(?:options|places|restaurants)|find(?: me)? (?:some )?(?:options|places|restaurants))$/i.test(inboundText.trim());
  if (!isNoExtraPreferenceCue(inboundText) && !showOptionsCue) {
    return `I have ${session.criteria.location} for dining. Is there a cuisine or atmosphere you prefer, or shall I show you some options?`;
  }

  const criteria = {
    ...session.criteria,
    additionalPreferences: session.criteria.additionalPreferences,
  };
  await sessionService.saveSearching(userId, criteria);

  const acknowledgement =
    'Let me check on that and get back to you. I am searching the best restaurant matches now and will send the options here shortly.';

  if (shouldUseAsyncWhatsAppDelivery(options)) {
    launchBackgroundSearch(searchRestaurantsAndNotify(userId, outboundFrom, criteria, correlationId, options), correlationId);
    return acknowledgement;
  }

  const restaurantSearchResult = await searchRestaurants(userId, criteria, correlationId);
  const nextOffset = restaurantSearchResult.browseResponse?.results.length
    ? Math.min(3, restaurantSearchResult.browseResponse.results.length)
    : 0;
  await saveRestaurantSearchResults(userId, criteria, restaurantSearchResult, nextOffset);
  return restaurantSearchResult.reply;
}

async function handleExcursionFormGate(
  userId: string,
  userMessage: string,
  inboundText: string,
  approvedAction = false
): Promise<string | null> {
  if (isResumeCue(inboundText)) {
    const restoredExcursionRequest = await restoreLatestExcursionRequest(userId);
    if (restoredExcursionRequest) {
      return restoredExcursionRequest;
    }
  }

  if (approvedAction || (isExcursionRequestMessage(userMessage) && isBookingIntentCue(userMessage))) {
    return openWorkflowForm(userId, 'excursion', userMessage);
  }

  return null;
}

async function handleActiveExcursionSearchSession(
  userId: string,
  outboundFrom: string,
  userMessage: string,
  inboundText: string,
  correlationId: string,
  activeSession?: ExcursionSearchSession | null,
  options: ConversationDeliveryOptions = {},
  plan?: OrchestrationResult
): Promise<string | null> {
  const sessionService = getExcursionSearchSessionService();
  const session = activeSession ?? (await sessionService.get(userId));

  if (!session || isGreeting(inboundText) || isUnrelatedServiceTurn(plan, 'excursion')) return null;

  if (isResetCue(inboundText)) {
    await sessionService.clear(userId);
    return 'I have cleared the excursion search. Tell me what kind of experience you want next.';
  }

  if (session.stage === 'provider_pending' || session.state === 'provider_pending') {
    return 'Your experience request is saved, but YANA has not contacted the provider. Availability, price, and a booking are not confirmed; provider or concierge follow-up is not connected yet.';
  }

  if (
    session.stage === 'awaiting_preferences' &&
    !session.criteria.destination
  ) {
    const destination = getPendingDiscoveryLocation(inboundText);
    if (!destination) {
      return 'Which town or area should I use for these activities? You can reply with a place such as Colombo, Kandy, or Galle.';
    }
    return startExcursionDiscovery(
      userId,
      outboundFrom,
      session.originalMessage ?? userMessage,
      destination,
      {},
      correlationId,
      options
    );
  }

  if (session.stage === 'booking_form' || session.state === 'booking_form') {
    if (isResumeCue(inboundText) || isResumeConversationCue(inboundText)) {
      return "I'm waiting for the booking request form. Please complete it, then return here and type \"done\".";
    }
  }

  if (session.stage === 'results') {
    if (session.results.length === 0) {
      if (/\b(search again|try again|retry)\b/i.test(inboundText)) {
        const criteria = session.criteria;
        await sessionService.saveSearching(userId, criteria);

        if (shouldUseAsyncWhatsAppDelivery(options)) {
          launchBackgroundSearch(searchExcursionsAndNotify(userId, outboundFrom, criteria, correlationId, options), correlationId);
          return 'That earlier search did not return options. I am running it again now and will send any matches here.';
        }

        const retryResult = await searchExcursions(userId, criteria, correlationId);
        await saveExcursionSearchResults(userId, criteria, retryResult, 0);
        return retryResult.reply;
      }

      return 'I could not find experience suggestions from the earlier search. Reply "search again" and I will retry, or send a different activity or destination.';
    }

    const bookSelection = parseNumberedCue(inboundText, 'book');
    if (bookSelection) {
      const selectedExperience = await sessionService.selectExperience(userId, bookSelection);
      if (!selectedExperience) {
        return 'Please choose from the latest list only: book 1, book 2, or book 3.';
      }

      const token = getFormTokenService().createToken(userId, 'excursion_booking');
      return buildExcursionBookingCollectionResponse(buildExcursionBookingFormLink(token));
    }

    const detailsSelection = parseNumberedCue(inboundText, 'details');
    if (detailsSelection) {
      return buildExcursionDetailsReply(session, detailsSelection) ??
        'Please choose from the latest list only: details 1, details 2, or details 3.';
    }

    if (isNextCue(inboundText)) {
      const next = defaultSearchFlowEngine.nextPage(getExcursionSessionResultBatches(session),
        session.latestDisplayedBatchIndex, session.nextOffset, session.results.length);
      if (!next) {
        return 'I have shown all 9 experience suggestions. Reply details 1, details 2, or details 3 for more information. Live availability and provider booking are not connected yet.';
      }
      const { page, nextOffset } = next;
      await sessionService.saveResults(userId, session.criteria, session.results, nextOffset);

      const deliveredCardReply = await sendResultCardPage(
        userId,
        outboundFrom,
        buildExcursionResultCardReply(session.criteria, page),
        '🧭 Here are the next experience options.',
        options
      );
      if (deliveredCardReply) {
        return deliveredCardReply;
      }

      return excursionSearchFlow().buildBrowseResultsPageReply(
        session.criteria,
        page,
        nextOffset,
        session.results.length
      );
    }

    if (isResumeConversationCue(inboundText)) {
      return replayExcursionResults(userId, session);
    }

    return null;
  }

  if (session.stage === 'searching') {
    const searchStartedAt = Date.parse(session.updatedAt);
    if (!Number.isFinite(searchStartedAt) || Date.now() - searchStartedAt > 2 * 60 * 1000) {
      const criteria = session.criteria;
      await sessionService.saveSearching(userId, criteria);

      if (shouldUseAsyncWhatsAppDelivery(options)) {
        launchBackgroundSearch(searchExcursionsAndNotify(userId, outboundFrom, criteria, correlationId, options), correlationId);
        return 'The earlier search stalled, so I am restarting it now. I will send any experience matches here.';
      }

      const retryResult = await searchExcursions(userId, criteria, correlationId);
      await saveExcursionSearchResults(userId, criteria, retryResult, 0);
      return retryResult.reply;
    }

    return 'I am still checking the best experience matches for you. I will send the options here as soon as they are ready.';
  }

  if (session.stage !== 'awaiting_preferences') return null;

  if (!hasCompleteExcursionCriteria(session.criteria)) {
    if (isResumeCue(inboundText) || isResumeConversationCue(inboundText)) {
      return restoreLatestExcursionRequest(userId);
    }
    return null;
  }

  if (isResumeCue(inboundText) || isResumeConversationCue(inboundText)) {
    return buildExcursionPreferencePrompt(session.criteria);
  }

  const approvedPreference = isNoExtraPreferenceCue(inboundText) ? undefined :
    supportedWorkflowFields('excursion', { additionalPreferences: userMessage }, userMessage,
      { existingFields: session.criteria,
        pendingField: verifiedPendingPreference(plan, 'excursion') }).additionalPreferences as string | undefined;
  if (!isNoExtraPreferenceCue(inboundText) && !approvedPreference) return null;
  const criteria = { ...session.criteria, additionalPreferences: approvedPreference };
  await sessionService.saveSearching(userId, criteria);

  const acknowledgement =
    'Let me check on that and get back to you. I am searching the best experience matches now and will send the options here shortly.';

  if (shouldUseAsyncWhatsAppDelivery(options)) {
    launchBackgroundSearch(searchExcursionsAndNotify(userId, outboundFrom, criteria, correlationId, options), correlationId);
    return acknowledgement;
  }

  const excursionSearchResult = await searchExcursions(userId, criteria, correlationId);
  const nextOffset = excursionSearchResult.browseResponse?.results.length
    ? Math.min(3, excursionSearchResult.browseResponse.results.length)
    : 0;
  await saveExcursionSearchResults(userId, criteria, excursionSearchResult, nextOffset);
  return excursionSearchResult.reply;
}

async function handleActiveHotelSearchSession(
  userId: string,
  outboundFrom: string,
  inboundText: string,
  correlationId: string,
  activeSession?: HotelSearchSession | null,
  options: ConversationDeliveryOptions = {},
  plan?: OrchestrationResult
): Promise<string | null> {
  const sessionService = getHotelSearchSessionService();
  const session = activeSession ?? (await sessionService.get(userId));

  if (!session || session.lifecycleStatus === 'paused' || isUnrelatedServiceTurn(plan, 'hotel')) {
    return null;
  }

  if (isGreeting(inboundText)) {
    return null;
  }

  if (session.state === 'profile_required') {
    return null;
  }

  if (session.state === 'hotel_form_sent') {
    if (isFormResendCue(inboundText) || (isHotelRequestMessage(inboundText) && isBookingIntentCue(inboundText))) {
      return resendHotelFormLink(
        userId,
        inboundText,
        "No problem. Here's a fresh hotel form link."
      );
    }

    if (isResumeCue(inboundText) || isResumeConversationCue(inboundText)) {
      const restoredHotelRequest = await restoreLatestHotelRequest(userId);
      if (restoredHotelRequest) {
        return restoredHotelRequest;
      }

      return 'I am still waiting for the hotel request form details. Please complete the hotel form link I sent, then return here and type "done".';
    }

    return null;
  }

  if (session.stage === 'booking_provider_pending' || session.state === 'booking_provider_pending') {
    if (session.humanHandoff) {
      return 'Your request is already with a human concierge. YANA will not book or charge while the concierge is handling it.';
    }
    if (session.pendingSourcingConsent) {
      if (/^(?:no|not now|cancel)$/i.test(inboundText.trim())) {
        await sessionService.clearSourcingConsentPending(userId);
        await sessionService.saveResults(userId, session.criteria, session.results, session.nextOffset);
        return 'Okay. No new sourcing request was saved. Reply "book 1", "book 2", or "next" to check another YANA option.';
      }
      if (!/^(?:yes|yes,? source it|source it)$/i.test(inboundText.trim())) {
        return /\b(?:hotel|stay|source|sourcing|request|status)\b/i.test(inboundText)
          ? 'Would you like YANA to save a sourcing request for this stay? Reply "yes, source it" or "no". Availability and price are not confirmed.'
          : null;
      }
      if (!session.selectedHotel) {
        return 'Your hotel selection is no longer available. Please choose a hotel again; no sourcing request was saved.';
      }
      try {
        const sourcingForm = buildHotelSourcingRequestForm(session.criteria, session.selectedHotel.selectedHotelSnapshot);
        const latestRequest = await getProfileService().getLatestServiceRequest(userId, 'hotel');
        const previousForm = latestRequest?.form as HotelRequestForm | undefined;
        const sameRequest = previousForm?.sourcingStatus === 'awaiting_quote' &&
          previousForm.preferredHotelName === sourcingForm.preferredHotelName &&
          previousForm.preferredGooglePlaceId === sourcingForm.preferredGooglePlaceId &&
          previousForm.destination === sourcingForm.destination &&
          previousForm.checkIn === sourcingForm.checkIn &&
          previousForm.checkOut === sourcingForm.checkOut &&
          previousForm.adults === sourcingForm.adults &&
          previousForm.rooms === sourcingForm.rooms &&
          previousForm.budget === sourcingForm.budget;
        const request = sameRequest && latestRequest
          ? latestRequest
          : await getProfileService().saveServiceRequest(userId, 'hotel', sourcingForm);
        await sessionService.markSourcingRequestSaved(userId, request.id);
        return `I’ve saved your request for ${session.selectedHotel.selectedHotelSnapshot.name} with YANA. We’ll need to confirm availability and a final quote before you decide. No reservation or payment has been made. You can ask me to check another YANA option here at any time.`;
      } catch (error) {
        logSafeOperatorFailure(console, 'hotel_sourcing_request_save_failed', correlationId, error);
        return 'I could not save the YANA sourcing request yet. Please reply "yes, source it" to retry. No reservation or payment was attempted.';
      }
    }
    if (session.pendingHumanHandoffConsent) {
      if (/^(?:no|not now|cancel)$/i.test(inboundText.trim())) {
        await sessionService.clearHandoffConsentPending(userId);
        return 'Okay, I will keep the request here. No details were shared, and no booking or payment was attempted.';
      }
      if (!isExplicitHandoffConsent(inboundText)) {
        return /\b(?:hotel|stay|handoff|concierge|connect|request|status)\b/i.test(inboundText)
          ? 'Would you like me to share the minimum stay-request details with a human travel concierge? Reply "yes, connect me" to consent, or "no" to keep the request here.'
          : null;
      }
      if (!session.selectedHotel) {
        return 'Your selected stay is no longer available in this session. No handoff, booking, or payment was attempted.';
      }
      const handoff = await getHumanHandoffRuntime().requestHotelHandoff({
        whatsappUserId: userId,
        correlationId,
        travelerConsented: true,
        criteria: session.criteria,
        selectedHotel: session.selectedHotel,
        recheckReceipt: session.recheckReceipt,
      });
      return handoff.reply;
    }
    if (session.sourcingRequestId) {
      if (isNextCue(inboundText) || parseNumberedCue(inboundText, 'book')) {
        await sessionService.saveResults(userId, session.criteria, session.results, session.nextOffset);
        return handleActiveHotelSearchSession(userId, outboundFrom, inboundText, correlationId, await sessionService.get(userId), options, plan);
      }
      return /\b(?:hotel|stay|request|status|booking)\b/i.test(inboundText)
        ? `Your request for ${session.selectedHotel?.selectedHotelSnapshot.name ?? 'this stay'} is saved with YANA. A price and reservation are still unconfirmed. Reply "next" to see more YANA options.`
        : null;
    }
    return /\b(?:hotel|stay|request|status|booking)\b/i.test(inboundText)
      ? session.selectedHotel
        ? buildBookingProviderBoundaryReply(session.selectedHotel.selectedHotelSnapshot.name)
        : 'I have your hotel selection saved. The booking provider check is the next integration boundary.'
      : null;
  }

  if (session.stage === 'results') {
    const bookSelection = parseNumberedCue(inboundText, 'book');
    if (bookSelection) {
      const selectedHotel = await sessionService.selectHotel(userId, bookSelection);
      if (!selectedHotel) {
        return 'Please choose from the latest list only: book 1, book 2, or book 3.';
      }

      let bookingCheck: HotelSearchFlowResult;
      try {
        bookingCheck = await hotelSearchFlow().handleBookingCheck(
          session.criteria,
          selectedHotel.selectedHotelSnapshot,
          {
            correlationId,
            sessionId: userId,
            userLanguage: 'en',
          }
        );
      } catch (error) {
        logSafeOperatorFailure(console, 'hotel_booking_check_failed', correlationId, error);
        bookingCheck = { status: 'provider_failed', criteria: session.criteria, reply: '' };
      }
      if (bookingCheck.status === 'browse_results') {
        if (!bookingCheck.authoritativeProvider) {
          return 'I could not preserve the supplier recheck safely. Please try the booking check again. No booking or payment was attempted.';
        }
        const receipt = await getHotelRecheckReceiptService().issue(selectedHotel, session.criteria, bookingCheck.authoritativeProvider);
        await sessionService.saveRecheckReceipt(userId, receipt);
        await sessionService.markHandoffConsentPending(userId);
        return `${bookingCheck.reply}\n\nWould you like me to share the minimum stay-request details with a human travel concierge? Reply "yes, connect me" to consent.`;
      }
      if (bookingCheck.status === 'provider_not_connected' || bookingCheck.status === 'provider_failed') {
        await sessionService.markSourcingConsentPending(userId);
        return `I couldn't confirm a room for ${selectedHotel.selectedHotelSnapshot.name} through YANA's connected suppliers yet. Would you like YANA to save a sourcing request for this stay? Reply "yes, source it" or "no". We’ll confirm availability and a final quote before any booking or payment.`;
      }
      return bookingCheck.reply;
    }

    const detailsSelection = parseNumberedCue(inboundText, 'details');
    if (detailsSelection) {
      const detailsReply = buildHotelDetailsReply(session, detailsSelection);
      if (detailsReply) {
        return detailsReply;
      }

      return 'Please choose from the latest list only: details 1, details 2, or details 3.';
    }

    if (isNextCue(inboundText)) {
      const next = defaultSearchFlowEngine.nextPage(getSessionResultBatches(session),
        session.latestDisplayedBatchIndex, session.nextOffset, session.results.length);
      if (!next) {
        return 'I have shown all 9 hotel suggestions for this search. Which hotel would you like me to help you book? Reply book 1, book 2, or book 3 from the latest list.';
      }
      const { page, nextOffset } = next;
      await sessionService.saveResults(userId, session.criteria, session.results, nextOffset);

      const deliveredCardReply = await sendResultCardPage(
        userId,
        outboundFrom,
        buildHotelResultCardReply(session.criteria, page, ''),
        '🏨 Here are the next hotel options.',
        options
      );
      if (deliveredCardReply) {
        return deliveredCardReply;
      }

      return hotelSearchFlow().buildBrowseResultsPageReply(
        session.criteria,
        page,
        nextOffset,
        session.results.length
      );
    }

    if (!(isResumeCue(inboundText) || isResumeConversationCue(inboundText))) {
      // Saved results are rendered only for explicit result commands. Small
      // talk, deferrals and topic changes must not replay the first page.
      return null;
    }

    const firstPage = session.results.slice(0, 3);
    if (firstPage.length > 0) {
      const nextOffset = Math.min(3, session.results.length);
      await sessionService.saveResults(userId, session.criteria, session.results, nextOffset);

      return hotelSearchFlow().buildBrowseResultsPageReply(
        session.criteria,
        firstPage,
        nextOffset,
        session.results.length
      );
    }

    return 'I finished checking, but I did not find usable hotel matches for this search. Please share a new location or budget and I will try again.';
  }

  if (session.stage === 'searching') {
    return 'Just a moment, I am still checking the best hotel matches for you. I will send the options here as soon as they are ready.';
  }

  if (session.stage !== 'awaiting_preferences') {
    return null;
  }

  if (!session.criteria.location?.trim()) {
    if (isResumeCue(inboundText) || isResumeConversationCue(inboundText)) {
      const restoredHotelRequest = await restoreLatestHotelRequest(userId);
      if (restoredHotelRequest) {
        return restoredHotelRequest;
      }
    }

    return null;
  }

  if ((isResumeCue(inboundText) || isResumeConversationCue(inboundText)) &&
      !/^(?:yes|ok|okay)$/i.test(inboundText.trim())) {
    return buildHotelPreferencePrompt(session.criteria);
  }

  if (isInformationalRequest(inboundText)) return null;
  const wantsOptions = hasCompleteHotelCriteria(session.criteria) || isNoExtraPreferenceCue(inboundText) ||
    /^(?:yes|yes please|sure|show(?: me)?(?: the| some)? options|show(?: me)? hotels|find(?: me)? hotels)$/i.test(inboundText.trim());
  if (!wantsOptions) {
    if (/[?]\s*$/.test(inboundText.trim())) return null;
    if (/\b(?:weekend|today|tomorrow|tonight|january|february|march|april|may|june|july|august|september|october|november|december)\b|\b\d{1,2}(?:st|nd|rd|th)?\b/i.test(inboundText)) {
      return `I can show you stays around ${session.criteria.location} now. We can use those dates when you decide to book.`;
    }
    const approved = supportedWorkflowFields('hotel', { additionalPreferences: inboundText }, inboundText,
      { existingFields: session.criteria, pendingField: verifiedPendingPreference(plan, 'hotel') }).additionalPreferences as string | undefined;
    if (!approved) return null;
    await sessionService.saveAwaitingPreferences(userId, {
      ...session.criteria, additionalPreferences: [session.criteria.additionalPreferences, approved]
        .filter(Boolean).join('; ').slice(0, 500),
    }, { originalMessage: session.originalMessage });
    return 'I have that preference. Shall I show you a few options in the area?';
  }

  const criteria = {
    ...session.criteria,
    additionalPreferences: /^(?:yes|yes please|sure|show(?: me)?(?: the| some)? options|show(?: me)? hotels|find(?: me)? hotels)$/i.test(inboundText.trim()) ||
      isNoExtraPreferenceCue(inboundText)
      ? session.criteria.additionalPreferences :
        supportedWorkflowFields('hotel', { additionalPreferences: inboundText }, inboundText,
          { existingFields: session.criteria, pendingField: verifiedPendingPreference(plan, 'hotel') }).additionalPreferences as string | undefined ?? session.criteria.additionalPreferences,
  };
  await sessionService.saveSearching(userId, criteria);

  const acknowledgement =
    'Let me check on that and get back to you. I am searching the best hotel matches now and will send the options here shortly.';

  if (shouldUseAsyncWhatsAppDelivery(options)) {
    launchBackgroundSearch(searchHotelsAndNotify(userId, outboundFrom, criteria, correlationId, options), correlationId);
    return acknowledgement;
  }

  try {
    const hotelSearchResult = await searchHotels(userId, criteria, correlationId);
    const nextOffset = hotelSearchResult.browseResponse?.results.length
      ? Math.min(3, hotelSearchResult.browseResponse.results.length)
      : 0;
    await saveHotelSearchResults(userId, criteria, hotelSearchResult, nextOffset);
    return hotelSearchResult.reply;
  } catch (error) {
    return handleTravelFailure('hotel', correlationId, error).reply;
  }
}

type ConversationRoute =
  | { action: 'continue_current_flow' }
  | { action: 'reset_current_flow' }
  | { action: 'start_new_hotel_search' };

async function routeActiveConversation(
  userMessage: string,
  activeHotelSession: HotelSearchSession | null,
  correlationId: string,
  plan: OrchestrationResult
): Promise<ConversationRoute> {
  if (!activeHotelSession) {
    return { action: 'continue_current_flow' };
  }

  if (isCurrentHotelSessionCommand(userMessage) || isGreeting(userMessage)) {
    return { action: 'continue_current_flow' };
  }

  if (isNaturalResetCue(userMessage) && !isHotelRequestMessage(userMessage)) {
    return { action: 'reset_current_flow' };
  }

  if (isFreshHotelSearchCue(userMessage)) {
    return { action: 'start_new_hotel_search' };
  }

  if (shouldTreatHotelRequestAsNewSearch(userMessage, activeHotelSession)) {
    return { action: 'start_new_hotel_search' };
  }

  const decision = mapOrchestrationPlanToLegacyDecision(plan);
  console.log('hotel_route_decision', { correlationId, intent: decision.intent,
    confidence: decision.confidence, redacted: true });
  if (activeHotelSession.stage === 'awaiting_preferences') {
    return { action: 'continue_current_flow' };
  }
  if (decision.confidence >= 0.7 && isHotelRelatedIntent(decision.intent) &&
      (decision.suggestedAction === 'ask_missing' || decision.suggestedAction === 'execute_tool')) {
    return { action: 'start_new_hotel_search' };
  }
  return { action: 'continue_current_flow' };
}

async function handleLogisticsFormGate(
  userId: string,
  userMessage: string,
  inboundText: string,
  initialCriteria: LogisticsSearchCriteria = {},
  approvedAction = false
): Promise<string | null> {
  if (isResumeCue(inboundText)) {
    const restoredLogisticsRequest = await restoreLatestLogisticsRequest(userId);
    if (restoredLogisticsRequest) {
      return restoredLogisticsRequest;
    }
  }

  if (approvedAction || isLogisticsRequestMessage(userMessage)) {
    return openWorkflowForm(userId, 'logistics', userMessage, initialCriteria);
  }

  return null;
}

async function handleActiveLogisticsSearchSession(
  userId: string,
  outboundFrom: string,
  userMessage: string,
  inboundText: string,
  correlationId: string,
  activeSession?: LogisticsSearchSession | null,
  options: ConversationDeliveryOptions = {},
  plan?: OrchestrationResult
): Promise<string | null> {
  const sessionService = getLogisticsSearchSessionService();
  const session = activeSession ?? (await sessionService.get(userId));

  if (!session || isGreeting(inboundText) || isUnrelatedServiceTurn(plan, 'logistics')) return null;

  if (isResetCue(inboundText)) {
    await sessionService.clear(userId);
    return 'I have cleared the transport search. Tell me what journey you want next.';
  }

  if (session.stage === 'provider_pending' || session.state === 'provider_pending') {
    return 'Your transport quote request is prepared. No vehicle, availability, or price is confirmed; a transport operator must review it and provide a quote before you proceed.';
  }

  if (session.stage === 'booking_form') {
    return 'I have your request option selected. Please complete the quote-request form; this does not book a vehicle or confirm availability or price.';
  }

  if (session.stage === 'results') {
    const bookSelection = parseNumberedCue(inboundText, 'book');
    if (bookSelection) {
      const selectedOption = await sessionService.selectOption(userId, bookSelection);
      if (!selectedOption) {
        return 'Please choose from the latest list only: book 1, book 2, or book 3.';
      }

      const token = getFormTokenService().createToken(userId, 'logistics_booking');
      return buildLogisticsBookingCollectionResponse(buildLogisticsBookingFormLink(token));
    }

    const detailsSelection = parseNumberedCue(inboundText, 'details');
    if (detailsSelection) {
      return buildLogisticsDetailsReply(session, detailsSelection) ??
        'Please choose from the latest list only: details 1, details 2, or details 3.';
    }

    if (isNextCue(inboundText)) {
      const next = defaultSearchFlowEngine.nextPage(getLogisticsSessionResultBatches(session),
        session.latestDisplayedBatchIndex, session.nextOffset, session.results.length);
      if (!next) {
        return 'I have shown all 9 illustrative transport request options. Which should I send for an operator quote and availability check? Reply book 1, book 2, or book 3 from the latest list.';
      }
      const { page, nextOffset } = next;
      await sessionService.saveResults(userId, session.criteria, session.results, nextOffset);

      const deliveredCardReply = await sendResultCardPage(
        userId,
        outboundFrom,
        buildLogisticsResultCardReply(session.criteria, page),
        '🚗 Here are the next transport options.',
        options
      );
      if (deliveredCardReply) {
        return deliveredCardReply;
      }

      return getLogisticsSearchFlowService().buildOptionsPageReply(
        session.criteria,
        page,
        nextOffset,
        session.results.length
      );
    }

    if (isResumeConversationCue(inboundText)) {
      return replayLogisticsResults(userId, session);
    }

    return null;
  }

  if (session.stage === 'searching') {
    return 'I am still checking the best transport matches for you. I will send the options here as soon as they are ready.';
  }

  if (session.stage !== 'awaiting_preferences') {
    return null;
  }

  if (!hasCompleteLogisticsCriteria(session.criteria)) {
    if (isResumeCue(inboundText) || isResumeConversationCue(inboundText)) {
      return restoreLatestLogisticsRequest(userId);
    }
    return null;
  }

  if (isResumeCue(inboundText) || isResumeConversationCue(inboundText)) {
    return buildLogisticsPreferencePrompt(session.criteria);
  }

  const approvedPreference = isNoExtraPreferenceCue(inboundText) ? undefined :
    supportedWorkflowFields('logistics', { additionalPreferences: userMessage }, userMessage,
      { existingFields: session.criteria,
        pendingField: verifiedPendingPreference(plan, 'logistics') }).additionalPreferences as string | undefined;
  if (!isNoExtraPreferenceCue(inboundText) && !approvedPreference) return null;
  const criteria = { ...session.criteria, additionalPreferences: approvedPreference };
  await sessionService.saveSearching(userId, criteria);

  const acknowledgement =
    'Let me check on that and get back to you. I am searching the best transport matches now and will send the options here shortly.';

  if (shouldUseAsyncWhatsAppDelivery(options)) {
    launchBackgroundSearch(searchLogisticsAndNotify(userId, outboundFrom, criteria, correlationId, options), correlationId);
    return acknowledgement;
  }

  const logisticsSearchResult = await searchLogistics(userId, criteria, correlationId);
  const nextOffset = logisticsSearchResult.options?.length
    ? Math.min(3, logisticsSearchResult.options.length)
    : 0;
  await saveLogisticsSearchResults(userId, criteria, logisticsSearchResult, nextOffset);
  return logisticsSearchResult.reply;
}

function shouldTreatHotelRequestAsNewSearch(
  message: string,
  activeHotelSession: HotelSearchSession
): boolean {
  if (!isHotelRequestMessage(message)) {
    return false;
  }

  if (activeHotelSession.stage === 'awaiting_preferences') {
    return hasFreshStartCue(message) || hasDirectionChangeCue(message);
  }

  return (
    activeHotelSession.stage === 'results' ||
    activeHotelSession.stage === 'searching' ||
    activeHotelSession.stage === 'booking_provider_pending'
  );
}

async function startFreshHotelSearch(
  userId: string, userMessage: string, collectedCriteria: HotelSearchCriteria = {}
): Promise<string> {
  await getHotelIntakeService().clear(userId);
  await getHotelSearchSessionService().clear(userId);
  await clearCompetingSearchSessions(userId, 'hotel');
  await getPendingRequestService().clearProfileGateRequest(userId);
  if (!isBookingIntentCue(userMessage)) {
    const location = getHotelAreaFromText(userMessage, true) ??
      collectedCriteria.location ?? await getRecentTripArea(userId);
    const criteria = validateCriteria('hotel', { ...(location ? { location } : {}), ...collectedCriteria }, false) as HotelSearchCriteria;
    await getHotelSearchSessionService().saveAwaitingPreferences(userId, criteria,
      { originalMessage: userMessage });
    return criteria.location
      ? `I can look for stays around ${criteria.location}. Do you have a style or area in mind, or shall I show you a few options?`
      : 'I can help you explore stays. Which town or area are you considering?';
  }
  const reply = await handleHotelFormGate(
    userId,
    userMessage,
    userMessage
  );
  return reply
    ? `Of course. I'll start a fresh hotel search.\n\n${reply}`
    : await createHotelRequestFormReply(userId, userMessage);
}

async function createHotelRequestFormReply(userId: string, userMessage: string): Promise<string> {
  const token = getFormTokenService().createToken(userId, 'hotel');
  const hotelFormResponse = buildHotelCollectionResponse(buildHotelFormLink(token));
  const profile = await getProfileService().getProfile(userId);
  await getHotelSearchSessionService().saveHotelFormSent(userId, userMessage, profile?.form);
  return `Of course. I'll start a fresh hotel search.\n\n${hotelFormResponse}`;
}

async function resendHotelFormLink(
  userId: string,
  userMessage: string,
  intro: string
): Promise<string> {
  const token = getFormTokenService().createToken(userId, 'hotel');
  const hotelFormResponse = buildHotelCollectionResponse(buildHotelFormLink(token));
  const profile = await getProfileService().getProfile(userId);
  await getHotelSearchSessionService().saveHotelFormSent(
    userId,
    userMessage,
    profile?.form
  );

  return `${intro}\n\n${hotelFormResponse}`;
}

async function clearCompetingSearchSessions(
  userId: string,
  activeType: 'hotel' | 'restaurant' | 'excursion' | 'logistics' | 'itinerary'
): Promise<void> {
  void activeType;
  // Clear only the legacy transient intake buffer. Durable workflow lifecycle
  // belongs to the canonical ControlPlane transaction.
  if (activeType !== 'hotel') await getHotelIntakeService().clear(userId);
}

async function resetConversation(
  userId: string,
  userContext: InboundUserContext,
  savedRequestsPaused = false,
  correlationId?: string
): Promise<string> {
  // The ControlPlane owns durable workflow reset. These are only disposable
  // intake/UI hints; a cache outage after the PostgreSQL commit must not make
  // the successful reset look rolled back to the traveller.
  const cleanup = [
    ['hotel_intake', () => getHotelIntakeService().clear(userId)],
    ['profile_gate', () => getPendingRequestService().clearProfileGateRequest(userId)],
    ['travel_journey', () => getTravelJourneyStateService().clear(userId)],
  ] as const;
  await Promise.all(cleanup.map(async ([stage, clear]) => {
    try { await clear(); }
    catch (error) {
      console.warn('conversation_reset_cache_cleanup_failed', {
        stage, correlationId, errorType: error instanceof Error ? error.name : 'UnknownError', redacted: true,
      });
    }
  }));

  const profile = await getProfileService().getProfile(userId);
  const greeting = buildWelcomeMessage({ ...userContext,
    profileName: profile?.form.preferredName || userContext.profileName });
  return savedRequestsPaused
    ? `${greeting}\n\nYour conversation context has been reset. Your saved requests are paused and remain available if you want to continue them.`
    : `${greeting}\n\nYour conversation context has been reset. Saved requests remain available if you want to continue them.`;
}

async function synchronizeTravelJourneyState(userId: string, userText: string): Promise<void> {
  try {
    const [hotel, restaurant, excursion, logistics, itinerary] = await Promise.all([
      getHotelSearchSessionService().get(userId),
      getRestaurantSearchSessionService().get(userId),
      getExcursionSearchSessionService().get(userId),
      getLogisticsSearchSessionService().get(userId),
      getItinerarySessionService().get(userId),
    ]);

    const activeSessions: Array<{
      service: JourneyService;
      updatedAt: string;
      stage: string;
    }> = [];
    if (hotel && hotel.state !== 'reset' && hotel.lifecycleStatus !== 'paused') {
      activeSessions.push({ service: 'hotel', updatedAt: hotel.updatedAt, stage: hotel.stage });
    }
    if (restaurant && restaurant.state !== 'reset' && restaurant.lifecycleStatus !== 'paused') {
      activeSessions.push({ service: 'restaurant', updatedAt: restaurant.updatedAt, stage: restaurant.stage });
    }
    if (excursion && excursion.state !== 'reset' && excursion.lifecycleStatus !== 'paused') {
      activeSessions.push({ service: 'excursion', updatedAt: excursion.updatedAt, stage: excursion.stage });
    }
    if (logistics && logistics.state !== 'reset' && logistics.lifecycleStatus !== 'paused') {
      activeSessions.push({ service: 'transport', updatedAt: logistics.updatedAt, stage: logistics.stage });
    }
    if (itinerary && itinerary.state !== 'completed' && itinerary.lifecycleStatus !== 'paused') {
      activeSessions.push({ service: 'itinerary', updatedAt: itinerary.updatedAt, stage: itinerary.state });
    }

    const activeSession = activeSessions.sort(
      (left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt)
    )[0];
    const inferredService = inferJourneyService(userText);
    const activeService = isBroadExploreRequest(userText)
      ? undefined
      : inferredService ?? activeSession?.service;
    const isBookingStage = Boolean(activeSession && isBookingStageForJourney(activeSession));
    const mode: JourneyMode = isPlainChatMessage(userText) && !isBookingStage
      ? 'chat'
      : resolveJourneyMode({
          message: userText,
          activeService,
          bookingStageActive: isBookingStage,
        });

    await getTravelJourneyStateService().set(userId, mode, mode === 'chat' ? undefined : activeService);
  } catch {
    // Journey-state bookkeeping is auxiliary; never block a customer reply on it.
    console.warn('[TravelJourneyState] Could not update conversation mode');
  }
}

function isBookingStageForJourney(session: { service: JourneyService; stage: string }): boolean {
  if (session.service === 'hotel') return session.stage === 'booking_provider_pending';
  if (session.service === 'restaurant') return session.stage === 'reservation_pending';
  if (session.service === 'excursion' || session.service === 'transport') {
    return session.stage === 'booking_form' || session.stage === 'provider_pending';
  }
  return session.stage === 'awaiting_booking';
}

function isPlainChatMessage(message: string): boolean {
  return isGreeting(message) ||
    /^(?:thanks|thank you|okay|ok|cool|great|all good|how are you)[.!? ]*$/i.test(message.trim());
}

function isBroadExploreRequest(message: string): boolean {
  return /\b(?:i(?:'m| am) just exploring|i want to explore|let(?:'s| us) explore|help me explore|what can i explore)\b/i.test(message) &&
    !inferJourneyService(message);
}

function isExplorationRequest(message: string): boolean {
  return /\b(?:what can (?:i|we) do|what should (?:i|we) do|things to do|things can (?:i|we) do|what can (?:i|we) see|what should (?:i|we) see|what(?:'s| is) (?:on|happening)|anything to do|anything happening|activities|excursions|experiences|local sights|sightseeing|ideas|recommendations|suggestions|explore)\b/i.test(message);
}

function inferJourneyService(message: string): JourneyService | undefined {
  if (isHotelRequestMessage(message)) return 'hotel';
  if (isRestaurantRequestMessage(message)) return 'restaurant';
  if (isExcursionRequestMessage(message)) return 'excursion';
  if (isLogisticsRequestMessage(message)) return 'transport';
  if (isItineraryRequestMessage(message)) return 'itinerary';
  return undefined;
}

async function restoreLatestHotelRequest(userId: string): Promise<string | null> {
  const latestHotelRequest = await getProfileService().getLatestServiceRequest(userId, 'hotel');

  if (latestHotelRequest?.type !== 'hotel') {
    return null;
  }

  const criteria = mapHotelRequestFormToCriteria(latestHotelRequest.form as HotelRequestForm);
  await getHotelSearchSessionService().saveAwaitingPreferences(userId, criteria);
  return buildHotelPreferencePrompt(criteria);
}

async function restoreLatestRestaurantRequest(userId: string): Promise<string | null> {
  const latestRestaurantRequest = await getProfileService().getLatestServiceRequest(
    userId,
    'restaurant'
  );

  if (latestRestaurantRequest?.type !== 'restaurant') {
    return null;
  }

  const criteria = mapRestaurantRequestFormToCriteria(
    latestRestaurantRequest.form as RestaurantRequestForm
  );
  await getRestaurantSearchSessionService().saveAwaitingPreferences(userId, criteria);
  return buildRestaurantPreferencePrompt(criteria);
}

async function restoreLatestItineraryRequest(userId: string): Promise<string | null> {
  const latestItineraryRequest = await getProfileService().getLatestServiceRequest(
    userId,
    'itinerary'
  );

  if (latestItineraryRequest?.type !== 'itinerary') return null;

  const criteria = mapItineraryRequestFormToCriteria(
    latestItineraryRequest.form as ItineraryRequestForm
  );
  await getItinerarySessionService().saveAwaitingPreferences(userId, criteria);
  return buildItineraryPreferencePrompt(criteria);
}

async function restoreLatestExcursionRequest(userId: string): Promise<string | null> {
  const latestExcursionRequest = await getProfileService().getLatestServiceRequest(
    userId,
    'excursion'
  );

  if (latestExcursionRequest?.type !== 'excursion') {
    return null;
  }

  const criteria = mapExcursionRequestFormToCriteria(
    latestExcursionRequest.form as ExcursionRequestForm
  );
  await getExcursionSearchSessionService().saveAwaitingPreferences(userId, criteria);
  return buildExcursionPreferencePrompt(criteria);
}

async function restoreLatestLogisticsRequest(userId: string): Promise<string | null> {
  const latestLogisticsRequest = await getProfileService().getLatestServiceRequest(
    userId,
    'logistics'
  );

  if (latestLogisticsRequest?.type !== 'logistics') {
    return null;
  }

  const criteria = mapLogisticsRequestFormToCriteria(
    latestLogisticsRequest.form as LogisticsRequestForm
  );
  await getLogisticsSearchSessionService().saveAwaitingPreferences(userId, criteria);
  return buildLogisticsPreferencePrompt(criteria);
}

function launchBackgroundSearch(job: Promise<void>, correlationId: string): void {
  void job.catch((error) => logSafeOperatorFailure(console, 'background_search_failed', correlationId, error));
}

async function searchHotelsAndNotify(
  userId: string,
  outboundFrom: string,
  criteria: HotelSearchCriteria,
  correlationId: string,
  options: ConversationDeliveryOptions = {}
): Promise<void> {
  let started: DeliverySession = null;
  try {
    started = await getHotelSearchSessionService().get(userId);
    if (!started?.id && env.nodeEnv !== 'test') return;
    const hotelSearchResult = await searchHotels(userId, criteria, correlationId, started);
    await saveHotelSearchResults(userId, criteria, hotelSearchResult, 0);
    const shouldContinue = () => isCurrentHotelDelivery(userId, hotelSearchResult);

    if (hotelSearchResult.browseResponse?.results.length) {
      const firstPage = hotelSearchResult.browseResponse.results.slice(0, 3);
      await saveHotelSearchResults(userId, criteria, hotelSearchResult,
        Math.min(3, hotelSearchResult.browseResponse.results.length));
      const delivered = await sendResultMessagesToWhatsApp(
        userId,
        buildHotelResultCardReply(criteria, firstPage, hotelSearchResult.reply),
        { voice: options.voicePreferred, from: outboundFrom, shouldContinue }
      );
      if (!delivered) await saveHotelSearchResults(userId, criteria, hotelSearchResult, 0);
      return;
    }

    await getWhatsAppOutboundService().sendWhatsAppReply(
      userId,
      hotelSearchResult.reply,
      { voice: options.voicePreferred, from: outboundFrom, shouldContinue }
    );
  } catch (error) {
    if (error instanceof PersistenceError) return;
    if (!isCurrentSearchSession(started, await readDeliverySession(() => getHotelSearchSessionService().get(userId)), 'searching')) return;
    const safeFailure = handleTravelFailure('hotel', correlationId, error);
    await getWhatsAppOutboundService().sendWhatsAppReply(
      userId,
      safeFailure.reply,
      { voice: options.voicePreferred, from: outboundFrom,
        shouldContinue: async () => isCurrentSearchSession(started,
          await readDeliverySession(() => getHotelSearchSessionService().get(userId)), 'searching') }
    );
  }
}

async function searchHotels(
  userId: string,
  criteria: HotelSearchCriteria,
  correlationId: string,
  started?: DeliverySession
): Promise<HotelSearchFlowResult> {
  const snapshot = started ?? await getHotelSearchSessionService().get(userId);
  const result = await hotelSearchFlow().handleBrowseSearch(criteria, {
    correlationId,
    sessionId: userId,
    userLanguage: 'en',
  });
  if (snapshot?.id) searchSnapshots.set(result, { id: snapshot.id, revision: snapshot.revision ?? 0 });
  return result;
}

async function planItinerary(
  _userId: string,
  criteria: ItineraryCriteria,
  _correlationId: string
): Promise<GeneratedItinerary> {
  return getItineraryPlannerService().plan(criteria);
}

async function searchRestaurantsAndNotify(
  userId: string,
  outboundFrom: string,
  criteria: RestaurantSearchCriteria,
  correlationId: string,
  options: ConversationDeliveryOptions = {}
): Promise<void> {
  let started: DeliverySession = null;
  try {
    started = await getRestaurantSearchSessionService().get(userId);
    if (!started?.id && env.nodeEnv !== 'test') return;
    const restaurantSearchResult = await searchRestaurants(userId, criteria, correlationId, started);
    await saveRestaurantSearchResults(userId, criteria, restaurantSearchResult, 0);
    const shouldContinue = () => isCurrentSearchDelivery(restaurantSearchResult, () => getRestaurantSearchSessionService().get(userId));

    if (restaurantSearchResult.browseResponse?.results.length) {
      const firstPage = restaurantSearchResult.browseResponse.results.slice(0, 3);
      await saveRestaurantSearchResults(userId, criteria, restaurantSearchResult,
        Math.min(3, restaurantSearchResult.browseResponse.results.length));
      const delivered = await sendResultMessagesToWhatsApp(
        userId,
        buildRestaurantResultCardReply(criteria, firstPage),
        { voice: options.voicePreferred, from: outboundFrom, shouldContinue }
      );
      if (!delivered) await saveRestaurantSearchResults(userId, criteria, restaurantSearchResult, 0);
      return;
    }

    await getWhatsAppOutboundService().sendWhatsAppReply(
      userId,
      restaurantSearchResult.reply,
      { voice: options.voicePreferred, from: outboundFrom, shouldContinue }
    );
  } catch (error) {
    if (error instanceof PersistenceError) return;
    if (!isCurrentSearchSession(started, await readDeliverySession(() => getRestaurantSearchSessionService().get(userId)), 'searching')) return;
    const safeFailure = handleTravelFailure('restaurant', correlationId, error);
    await getWhatsAppOutboundService().sendWhatsAppReply(
      userId,
      safeFailure.reply,
      { voice: options.voicePreferred, from: outboundFrom,
        shouldContinue: async () => isCurrentSearchSession(started,
          await readDeliverySession(() => getRestaurantSearchSessionService().get(userId)), 'searching') }
    );
  }
}

async function searchRestaurants(
  userId: string,
  criteria: RestaurantSearchCriteria,
  correlationId: string,
  started?: DeliverySession
): Promise<RestaurantSearchFlowResult> {
  const snapshot = started ?? await getRestaurantSearchSessionService().get(userId);
  const result = await restaurantSearchFlow().handleBrowseSearch(criteria, {
    correlationId,
    sessionId: userId,
    userLanguage: 'en',
  });
  if (snapshot?.id) searchSnapshots.set(result, { id: snapshot.id, revision: snapshot.revision ?? 0 });
  return result;
}

async function executeValidatedSearch(
  userId: string,
  outboundFrom: string,
  originalMessage: string,
  correlationId: string,
  plan: OrchestrationResult,
  options: ConversationDeliveryOptions
): Promise<string> {
  const result = await executors().execute(plan, {
    userId, outboundFrom, userMessage: originalMessage, inboundText: originalMessage,
    correlationId, options, searchExecution: true,
  });
  return result.reply ?? plan.interpretation?.responseText ??
    'I could not start that request safely. Please try again.';
}

async function startRestaurantDiscovery(
  userId: string,
  outboundFrom: string,
  originalRequest: string,
  location: string,
  parameters: Record<string, unknown>,
  correlationId: string,
  options: ConversationDeliveryOptions,
  preserveWorkflow = false
): Promise<string> {
  const criteria: RestaurantSearchCriteria = {
    location,
    cuisine: getStringParam(parameters, ['cuisine', 'food_type']) ?? undefined,
    diningStyle: getStringParam(parameters, ['diningStyle', 'style', 'setting', 'atmosphere']) ?? undefined,
    dietaryRequirements: getStringParam(parameters, ['dietary', 'dietary_requirements']) ?? undefined,
    specialOccasion: getStringParam(parameters, ['specialOccasion']) ?? undefined,
    additionalPreferences: getStringParam(parameters, ['additionalPreferences']) ?? undefined,
    originalRequest,
  };
  if (!preserveWorkflow) await getRestaurantSearchSessionService().clear(userId);
  await clearCompetingSearchSessions(userId, 'restaurant');
  await getRestaurantSearchSessionService().saveSearching(userId, criteria);

  if (shouldUseAsyncWhatsAppDelivery(options)) {
    launchBackgroundSearch(searchRestaurantsAndNotify(userId, outboundFrom, criteria, correlationId, options), correlationId);
    return `I’ll look for places to eat around ${location} and send you a few suggestions shortly. These are discovery listings, not confirmed table availability or reservations.`;
  }

  try {
    const result = await searchRestaurants(userId, criteria, correlationId);
    await saveRestaurantSearchResults(
      userId,
      criteria,
      result,
      result.browseResponse?.results.length ? Math.min(3, result.browseResponse.results.length) : 0
    );
    return result.reply;
  } catch (error) {
    return handleTravelFailure('restaurant', correlationId, error).reply;
  }
}

async function presentRestaurantPreferenceIntake(
  userId: string,
  location: string,
  originalMessage: string,
  extracted: Record<string, unknown> = {}
): Promise<string> {
  const profile = await getProfileService().getProfile(userId);
  const profileDietaryRestrictions = profile?.form.dietaryRestrictions?.trim() || undefined;
  const criteria: RestaurantSearchCriteria = {
    location,
    cuisine: getStringParam(extracted, ['cuisine', 'food_type']) ?? undefined,
    diningStyle: getStringParam(extracted, ['style', 'setting', 'atmosphere']) ?? undefined,
    dietaryRequirements:
      getStringParam(extracted, ['dietary', 'dietary_requirements']) ??
      profileDietaryRestrictions,
    originalRequest: originalMessage,
  };
  await getRestaurantSearchSessionService().saveAwaitingPreferences(userId, criteria, {
    originalMessage,
    profileContext: profile?.form,
  });

  if (!isBookingIntentCue(originalMessage)) {
    return `I have ${location} for dining. Is there a cuisine or atmosphere you prefer, or shall I show you some options?`;
  }
  const token = getFormTokenService().createToken(userId, 'restaurant');

  if (env.whatsapp.provider === 'meta') {
    const current = await getRestaurantSearchSessionService().getAuthoritative(userId);
    if (current?.id !== undefined && current.revision !== undefined) {
      getFormTokenService().bindRevision(token, 'restaurant', current.revision, current.id);
    }
    const delivered = current?.id !== undefined && current.revision !== undefined &&
      await getMetaWhatsAppOutboundService().sendRestaurantPreferenceFlow(
      userId,
      {
        flowToken: token,
        location,
        dietaryRestrictions: profileDietaryRestrictions,
      }
    );
    if (delivered) {
      return [
        `I have ${location}. I opened a short dining-preferences form in WhatsApp.`,
        'Please confirm cuisine, party size, dietary needs, and allergies, then I’ll search.',
      ].join(' ');
    }
  }

  return buildRestaurantCollectionResponse(buildRestaurantFormLink(token));
}

async function searchExcursionsAndNotify(
  userId: string,
  outboundFrom: string,
  criteria: ExcursionSearchCriteria,
  correlationId: string,
  options: ConversationDeliveryOptions = {}
): Promise<void> {
  let started: DeliverySession = null;
  try {
    started = await getExcursionSearchSessionService().get(userId);
    if (!started?.id && env.nodeEnv !== 'test') return;
    const excursionSearchResult = await searchExcursions(userId, criteria, correlationId, started);
    await saveExcursionSearchResults(userId, criteria, excursionSearchResult, 0);
    const shouldContinue = () => isCurrentSearchDelivery(excursionSearchResult, () => getExcursionSearchSessionService().get(userId));

    if (excursionSearchResult.browseResponse?.results.length) {
      const firstPage = excursionSearchResult.browseResponse.results.slice(0, 3);
      await saveExcursionSearchResults(userId, criteria, excursionSearchResult,
        Math.min(3, excursionSearchResult.browseResponse.results.length));
      const outbound = getWhatsAppOutboundService();
      let delivered = false;

      try {
        delivered = await sendResultMessagesToWhatsApp(
          userId,
          buildExcursionResultCardReply(criteria, firstPage),
          { voice: options.voicePreferred, from: outboundFrom, shouldContinue }
        );
      } catch (error) {
        console.warn(`[${correlationId}] Excursion result cards failed; falling back to text`, error);
      }

      if (!delivered) {
        try {
          delivered = await outbound.sendWhatsAppReply(userId, excursionSearchResult.reply, {
            voice: options.voicePreferred,
            from: outboundFrom,
            shouldContinue,
          });
        } catch (error) {
          console.warn(`[${correlationId}] Excursion text fallback delivery failed`, error);
        }
      }

      if (!delivered) await saveExcursionSearchResults(userId, criteria, excursionSearchResult, 0);
      return;
    }

    await getWhatsAppOutboundService().sendWhatsAppReply(
      userId,
      excursionSearchResult.reply,
      { voice: options.voicePreferred, from: outboundFrom, shouldContinue }
    );
  } catch (error) {
    if (error instanceof PersistenceError) return;
    if (!isCurrentSearchSession(started, await readDeliverySession(() => getExcursionSearchSessionService().get(userId)), 'searching')) return;
    const safeFailure = handleTravelFailure('excursion', correlationId, error);
    const active = await getExcursionSearchSessionService().get(userId).catch(() => null);
    if (active?.stage === 'searching' && JSON.stringify(active.criteria) === JSON.stringify(criteria)) {
      try {
        await getExcursionSearchSessionService().saveResults(userId, criteria, [], 0,
          { id: active.id, revision: active.revision ?? 0 });
      } catch { return; }
    }
    const failureSnapshot = await readDeliverySession(() => getExcursionSearchSessionService().get(userId));
    await getWhatsAppOutboundService().sendWhatsAppReply(
      userId,
      safeFailure.reply,
      { voice: options.voicePreferred, from: outboundFrom, shouldContinue: async () => isCurrentSearchSession(failureSnapshot, await readDeliverySession(() => getExcursionSearchSessionService().get(userId)), 'results') }
    );
  }
}

async function searchExcursions(
  userId: string,
  criteria: ExcursionSearchCriteria,
  correlationId: string,
  started?: DeliverySession
): Promise<ExcursionSearchFlowResult> {
  const snapshot = started ?? await getExcursionSearchSessionService().get(userId);
  const result = await excursionSearchFlow().handleBrowseSearch(criteria, {
    correlationId,
    sessionId: userId,
    userLanguage: 'en',
  });
  if (snapshot?.id) searchSnapshots.set(result, { id: snapshot.id, revision: snapshot.revision ?? 0 });
  return result;
}

async function startExcursionDiscovery(
  userId: string,
  outboundFrom: string,
  originalRequest: string,
  destination: string,
  parameters: Record<string, unknown>,
  correlationId: string,
  options: ConversationDeliveryOptions
): Promise<string> {
  const criteria: ExcursionSearchCriteria = {
    destination,
    category: getStringParam(parameters, ['category', 'activity', 'interest']) ?? undefined,
    originalRequest,
  };
  await getExcursionSearchSessionService().clear(userId);
  await clearCompetingSearchSessions(userId, 'excursion');
  await getExcursionSearchSessionService().saveSearching(userId, criteria);

  if (shouldUseAsyncWhatsAppDelivery(options)) {
    launchBackgroundSearch(searchExcursionsAndNotify(userId, outboundFrom, criteria, correlationId, options), correlationId);
    return `I’ll look for things to do around ${destination} and send you a few suggestions shortly. These are discovery ideas, not confirmed availability or prices.`;
  }

  try {
    const result = await searchExcursions(userId, criteria, correlationId);
    await saveExcursionSearchResults(
      userId,
      criteria,
      result,
      result.browseResponse?.results.length ? Math.min(3, result.browseResponse.results.length) : 0
    );
    return result.reply;
  } catch (error) {
    return handleTravelFailure('excursion', correlationId, error).reply;
  }
}

async function searchLogisticsAndNotify(
  userId: string,
  outboundFrom: string,
  criteria: LogisticsSearchCriteria,
  correlationId: string,
  options: ConversationDeliveryOptions = {}
): Promise<void> {
  let started: DeliverySession = null;
  try {
    started = await getLogisticsSearchSessionService().get(userId);
    if (!started?.id && env.nodeEnv !== 'test') return;
    const logisticsSearchResult = await searchLogistics(userId, criteria, correlationId, started);
    await saveLogisticsSearchResults(userId, criteria, logisticsSearchResult, 0);
    const shouldContinue = () => isCurrentSearchDelivery(logisticsSearchResult, () => getLogisticsSearchSessionService().get(userId));

    if (logisticsSearchResult.options?.length) {
      const firstPage = logisticsSearchResult.options.slice(0, 3);
      await saveLogisticsSearchResults(userId, criteria, logisticsSearchResult,
        Math.min(3, logisticsSearchResult.options.length));
      const delivered = await sendResultMessagesToWhatsApp(
        userId,
        buildLogisticsResultCardReply(criteria, firstPage),
        { voice: options.voicePreferred, from: outboundFrom, shouldContinue }
      );
      if (!delivered) await saveLogisticsSearchResults(userId, criteria, logisticsSearchResult, 0);
      return;
    }

    await getWhatsAppOutboundService().sendWhatsAppReply(
      userId,
      logisticsSearchResult.reply,
      { voice: options.voicePreferred, from: outboundFrom, shouldContinue }
    );
  } catch (error) {
    if (error instanceof PersistenceError) return;
    if (!isCurrentSearchSession(started, await readDeliverySession(() => getLogisticsSearchSessionService().get(userId)), 'searching')) return;
    const safeFailure = handleTravelFailure('transport', correlationId, error);
    await getWhatsAppOutboundService().sendWhatsAppReply(
      userId,
      safeFailure.reply,
      { voice: options.voicePreferred, from: outboundFrom,
        shouldContinue: async () => isCurrentSearchSession(started,
          await readDeliverySession(() => getLogisticsSearchSessionService().get(userId)), 'searching') }
    );
  }
}

async function searchLogistics(
  userId: string,
  criteria: LogisticsSearchCriteria,
  correlationId: string,
  started?: DeliverySession
): Promise<LogisticsSearchFlowResult> {
  const snapshot = started ?? await getLogisticsSearchSessionService().get(userId);
  const result = await getLogisticsSearchFlowService().handleProviderSearch(criteria, {
    correlationId,
    sessionId: userId,
    userLanguage: 'en',
  });
  if (snapshot?.id) searchSnapshots.set(result, { id: snapshot.id, revision: snapshot.revision ?? 0 });
  return result;
}

async function saveHotelSearchResults(
  userId: string,
  criteria: HotelSearchCriteria,
  hotelSearchResult: HotelSearchFlowResult,
  nextOffset: number
): Promise<void> {
  const expected = searchSnapshots.get(hotelSearchResult);
  await getHotelSearchSessionService().saveResults(
      userId,
      criteria,
      hotelSearchResult.browseResponse?.results ?? [],
      nextOffset,
      ...(expected ? [expected] as const : [])
    );
  if (expected) searchSnapshots.set(hotelSearchResult, { ...expected, revision: expected.revision + 1 });
}

async function isCurrentHotelDelivery(
  userId: string,
  hotelSearchResult: HotelSearchFlowResult
): Promise<boolean> {
  return isCurrentSearchDelivery(hotelSearchResult, () => getHotelSearchSessionService().get(userId));
}

type DeliverySession = {
  id: string;
  revision?: number;
  stage: string;
  lifecycleStatus?: 'active' | 'paused';
  outboundPausedAt?: string;
} | null;

function isCurrentSearchSession(
  expected: DeliverySession,
  current: DeliverySession,
  stage: string
): boolean {
  return Boolean(expected && current && current.id === expected.id &&
    (current.revision ?? 0) === (expected.revision ?? 0) &&
    current.stage === stage && current.lifecycleStatus !== 'paused' &&
    !current.outboundPausedAt);
}

async function isCurrentSearchDelivery(
  result: object,
  getSession: () => Promise<DeliverySession>
): Promise<boolean> {
  const expected = searchSnapshots.get(result);
  if (!expected) return false;
  return isCurrentSearchSession({ ...expected, stage: 'results' }, await readDeliverySession(getSession), 'results');
}

async function readDeliverySession(getSession: () => Promise<DeliverySession>): Promise<DeliverySession> {
  try { return await getSession(); }
  catch { return null; }
}
async function saveRestaurantSearchResults(
  userId: string,
  criteria: RestaurantSearchCriteria,
  restaurantSearchResult: RestaurantSearchFlowResult,
  nextOffset: number
): Promise<void> {
  const expected = searchSnapshots.get(restaurantSearchResult);
  await getRestaurantSearchSessionService().saveResults(
      userId,
      criteria,
      restaurantSearchResult.browseResponse?.results ?? [],
      nextOffset,
      ...(expected ? [expected] as const : [])
    );
  if (expected) searchSnapshots.set(restaurantSearchResult, { ...expected, revision: expected.revision + 1 });
}
async function saveExcursionSearchResults(
  userId: string,
  criteria: ExcursionSearchCriteria,
  excursionSearchResult: ExcursionSearchFlowResult,
  nextOffset: number
): Promise<void> {
  const expected = searchSnapshots.get(excursionSearchResult);
  await getExcursionSearchSessionService().saveResults(
    userId,
    criteria,
    excursionSearchResult.browseResponse?.results ?? [],
    nextOffset,
    ...(expected ? [expected] as const : [])
  );
  if (expected) searchSnapshots.set(excursionSearchResult, { ...expected, revision: expected.revision + 1 });
}
async function saveLogisticsSearchResults(
  userId: string,
  criteria: LogisticsSearchCriteria,
  logisticsSearchResult: LogisticsSearchFlowResult,
  nextOffset: number
): Promise<void> {
  const expected = searchSnapshots.get(logisticsSearchResult);
  await getLogisticsSearchSessionService().saveResults(
      userId,
      criteria,
      logisticsSearchResult.options ?? [],
      nextOffset,
      ...(expected ? [expected] as const : [])
    );
  if (expected) searchSnapshots.set(logisticsSearchResult, { ...expected, revision: expected.revision + 1 });
}
async function savePendingProfileGateRequest(
  inboundMessage: InboundMessage,
  correlationId: string
): Promise<void> {
  try {
    await getPendingRequestService().saveProfileGateRequest(inboundMessage);
  } catch (error) {
    logSafeOperatorFailure(console, 'profile_gate_request_save_failed', correlationId, error);
  }
}

async function resolveUserMessageAfterProfileGate(
  userId: string,
  inboundText: string,
  correlationId: string
): Promise<string> {
  try {
    const pendingRequest = await getPendingRequestService().consumeProfileGateRequest(userId);

    if (pendingRequest && isResumeCue(inboundText)) {
      console.log(
        `[${correlationId}] Resuming pending profile-gate request from message ${pendingRequest.messageId}`
      );
      return pendingRequest.messageText;
    }
  } catch (error) {
    logSafeOperatorFailure(console, 'profile_gate_request_consume_failed', correlationId, error);
  }

  return inboundText;
}

function extractMessageText(inboundMessage: InboundMessage): string | null {
  const { content } = inboundMessage;

  if (content.type === 'text') {
    return content.body.trim();
  }

  if (content.type === 'media') {
    return content.caption?.trim() || null;
  }

  if (content.type === 'interactive') {
    return content.selectedId.trim() || content.selectedTitle?.trim() || null;
  }

  return null;
}

interface InboundUserContext {
  profileName?: string;
  country?: string;
  countryCode?: string;
}

function getInboundUserContext(inboundMessage: InboundMessage): InboundUserContext {
  const rawPayload = inboundMessage.metadata?.rawPayload as
    | TwilioWebhookPayload
    | undefined;
  const phoneNumber = inboundMessage.from.replace(/^whatsapp:/, '');
  const countryMatch = getCountryFromPhoneNumber(phoneNumber);

  return {
    profileName: cleanProfileName(
      typeof inboundMessage.metadata?.preferredName === 'string'
        ? inboundMessage.metadata.preferredName
        : typeof inboundMessage.metadata?.profileName === 'string'
          ? inboundMessage.metadata.profileName
          : rawPayload?.ProfileName
    ),
    country: countryMatch?.country,
    countryCode: countryMatch?.countryCode,
  };
}

function cleanProfileName(profileName?: string): string | undefined {
  const cleaned = profileName?.replace(/[\u200e\u200f]/g, '').trim();
  return cleaned && /[\p{L}\p{N}]/u.test(cleaned) ? cleaned : undefined;
}

function isGreeting(message: string): boolean {
  const normalized = message
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .trim();

  return /^(hi|hello|hey|hiya|yo|good morning|good afternoon|good evening|start|menu)$/.test(
    normalized
  );
}

function isResumeCue(message: string): boolean {
  const normalized = message
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .trim();

  return /^(done|completed|complete|submitted|continue|resume|ok|okay|yes|profile done|i completed it|i submitted it)$/.test(
    normalized
  );
}

function isResetCue(message: string): boolean {
  return /^(restart|reset|start over|start again|new search|new request|clear|cancel)$/i.test(
    message.trim()
  );
}

function isStopConversationCue(message: string): boolean {
  const normalized = message.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, '').trim();
  return /^(stop|end|stop now|end this|stop search|stop searching|stop results|cancel results)$/.test(normalized);
}

function isNaturalResetCue(message: string): boolean {
  return /\b(restart|reset|start over|start again|clear|cancel|forget)\b/i.test(message);
}

function isResumeConversationCue(message: string): boolean {
  const normalized = message
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .trim();

  return /^(resume|continue|where were we|pick up|anything yet|waiting|still waiting|status|update|any update|check status|show results)$/.test(
    normalized
  ) || /^how long\b/.test(normalized);
}

function isFormResendCue(message: string): boolean {
  const normalized = message.toLowerCase();
  return /\b(resend|re send|send again|send it again|send the link|link again|new link|fresh link|lost the link|dont have it|don't have it|i dont have it|i don't have it|expired)\b/i.test(
    normalized
  );
}

function isNextCue(message: string): boolean {
  return /^(next|more|show more|show me more|more options|more matches|next 3|another 3|another three|more results)$/i.test(
    message.trim()
  );
}

function isCurrentHotelSessionCommand(message: string): boolean {
  return (
    isResumeCue(message) ||
    isResumeConversationCue(message) ||
    isNextCue(message) ||
    parseNumberedCue(message, 'book') !== null ||
    parseNumberedCue(message, 'details') !== null
  );
}

function isFreshHotelSearchCue(message: string): boolean {
  return (hasFreshStartCue(message) || hasDirectionChangeCue(message)) && isHotelRequestMessage(message);
}

function isExplicitHotelSearchCue(message: string, hasActiveSession = false): boolean {
  if (!isHotelRequestMessage(message)) return false;
  if (!hasActiveSession) return false;
  return (
    hasFreshStartCue(message) ||
    hasDirectionChangeCue(message) ||
    /\b(find|looking for|need|want|search|hotel in|place to stay|book a hotel)\b/i.test(message)
  );
}

function isFreshRestaurantSearchCue(message: string, hasActiveSession = false): boolean {
  if (!isRestaurantRequestMessage(message)) return false;
  return (
    !hasActiveSession ||
    hasFreshStartCue(message) ||
    hasDirectionChangeCue(message) ||
    /\b(find|looking for|need|want|restaurant|restuarent|food|dinner|lunch|breakfast|near me|not a hotel)\b/i.test(
      message
    )
  );
}

function isFreshExcursionSearchCue(message: string, hasActiveSession = false): boolean {
  if (!isExcursionRequestMessage(message)) return false;
  return (
    !hasActiveSession ||
    hasFreshStartCue(message) ||
    hasDirectionChangeCue(message) ||
    /\b(find|looking for|need|want|excursion|things to do|activity|tour|safari|hiking|surfing|snorkelling|snorkeling|not a hotel)\b/i.test(message)
  );
}

function isFreshLogisticsSearchCue(message: string, hasActiveSession = false): boolean {
  if (!isLogisticsRequestMessage(message)) return false;
  return !hasActiveSession || hasFreshStartCue(message) || hasDirectionChangeCue(message);
}

function hasFreshStartCue(message: string): boolean {
  return /\b(restart|reset|start over|start again|new|fresh|another|different)\b/i.test(message);
}

function hasDirectionChangeCue(message: string): boolean {
  return /\b(actually|instead|change|changed my mind|switch|rather|not this|not these|different)\b/i.test(
    message
  );
}

function parseNumberedCue(message: string, action: 'book' | 'details'): number | null {
  const normalized = message.toLowerCase().trim();
  const pattern =
    action === 'book' ? /^(?:book\s*)?([1-3])$/ : /^details\s*([1-3])$/;
  const match = normalized.match(pattern);
  return match ? Number(match[1]) : null;
}

function parseDayCue(message: string): number | null {
  const match = message.toLowerCase().trim().match(/^(?:show\s*)?day\s*([1-9][0-9]?)$/);
  return match ? Number(match[1]) : null;
}

function isNextDayCue(message: string): boolean {
  return /^(next day|tomorrow|show next day)$/i.test(message.trim());
}

function isItineraryEditCue(message: string): boolean {
  return /\b(change|more|less|add|remove|replace|avoid|luxury|budget|beach|safari|hiking|driving|hotel|restaurant|transport|activity|family friendly|sunrise)\b/i.test(
    message
  );
}

function isItinerarySpecificEditMessage(message: string): boolean {
  return /\b(?:change|add|remove|replace|swap|move)\b/i.test(message) &&
    /\b(?:itinerary|day\s*[1-9][0-9]?|route|plan)\b/i.test(message);
}

function isBookingIntentCue(message: string): boolean {
  return /\b(?:book(?:ing)?|reserve|reservation|purchase|pay)\b|\bconfirm\s+(?:the\s+|my\s+)?(?:booking|reservation|order)\b|\bproceed\s+with\s+(?:the\s+|my\s+)?(?:booking|reservation|order)\b/i.test(
    message
  );
}

function isNoExtraPreferenceCue(message: string): boolean {
  return /^(no|no thanks|none|nothing|nope|no extra|no preferences|nothing else|done|search|start search|start planning|plan it|go ahead|go ahead and plan)$/i.test(
    message.trim()
  );
}

function isHotelRequestMessage(message: string): boolean {
  if (/\bnot\s+(?:a\s+)?(?:hotels?|accommodation|place to stay)\b/i.test(message)) return false;
  return /\b(hotels?|stays?|accommodation|rooms?|resorts?|bnb|b&b)\b/i.test(message);
}

function isExplicitHandoffConsent(message: string): boolean {
  return /^(?:yes[, ]+)?(?:connect me|share (?:it|them|the details)|human help|concierge|yes)$/i.test(message.trim());
}

function isFlightServiceRequestMessage(message: string): boolean {
  const normalized = message.toLowerCase();
  const mentionsFlightService =
    /\bflights?\b|\bair\s*fares?\b|\b(?:airline|air|plane)\s*tickets?\b/.test(normalized) ||
    /\b(?:fly|flying)\s+(?:me\s+)?(?:from|to)\b/.test(normalized);

  if (!mentionsFlightService) {
    return false;
  }

  const mentionsTransfer =
    /\b(?:airport\s+)?(?:transfer|pickup|pick up|drop-?off)|taxi|driver|chauffeur\b/.test(
      normalized
    );

  return !mentionsTransfer;
}

function buildUnsupportedFlightServiceReply(): string {
  return (
    'Flight search and booking are not available through Yana yet. ' +
    'Please use an airline or a trusted flight-booking platform for current fares and tickets. ' +
    'I can still help plan your Sri Lanka itinerary or find hotels, restaurants, excursions, and transport.'
  );
}

function isRestaurantRequestMessage(message: string): boolean {
  const normalized = message.toLowerCase();
  return /\b(hungry|food|restaurants?|restuarents?|resturants?|resurants?|dining|eat|place to eat|where can we eat|where should we eat|breakfast|lunch|dinner|brunch|coffee|cafe|fine dining|seafood|pizza|burger|romantic dinner|romantic place|family dinner|vegetarian|vegan|buffet|steak|sushi|indian food|chinese food|sri lankan food|italian|mexican|thai|bbq|somewhere for dinner|good seafood|romantic restaurant|somewhere nice|craving)\b/i.test(
    normalized
  );
}

function isItineraryRequestMessage(message: string): boolean {
  const normalized = message.toLowerCase();
  return /\b(plan my trip|plan my holiday|plan my itinerary|travel around|7 day itinerary|10 day itinerary|where should i go|things to see|tour sri lanka|family holiday|honeymoon|backpacking|road trip|vacation|holiday planning|travel plan|trip planner|planning my trip|visiting sri lanka|visit sri lanka|i'?ll be here for a week|travelling around sri lanka|traveling around sri lanka|need help planning|full itinerary|itinerary|itinery|intenry|itenerary|itin(?:e|a)rary|(?:one|1|a) day (?:plan|itinerary))\b/i.test(
    normalized
  );
}

function isExcursionRequestMessage(message: string): boolean {
  const normalized = message.toLowerCase();
  return /\b(things to do|activities|excursions?|tour|tour guide|day trip|experiences?|adventure|historic places|history|temples?|forts?|museum|culture|culture tour|nature|wildlife|national park|safari|elephants?|leopards?|bird watching|whale watching|dolphins?|beach|surfing|snorkell?ing|scuba diving|diving|kayaking|rafting|hiking|trekking|mountain|waterfall|camping|cycling|shopping|markets?|gem shopping|tea factory|tea plantation|train ride|ella train|photography|sunrise|sunset|wellness|spa|yoga|meditation|nightlife|festival|concert|events?|family activities|kids activities|romantic experiences|private tour|group tour|best things|visit historic|go surfing|wife loves wildlife|looking for adventure|sightseeing|local sights?|what(?:'s| is) (?:on|happening))\b/i.test(normalized) ||
    /\bwhat (?:can|could|should) (?:i|we) (?:do|see|visit)(?:\s+(?:in|around|near|at)\b|\s+(?:here|nearby)\b)/i.test(normalized) ||
    /\b(?:anything|something) (?:to do|to see|happening)(?:\s+(?:in|around|near|at)\b|\s+(?:here|nearby)\b)/i.test(normalized);
}

function isLogisticsRequestMessage(message: string): boolean {
  const normalized = message.toLowerCase();
  return /\b(taxi|uber|pick me up|ride|transport|driver|chauffeur|airport transfer|airport pickup|airport drop|car|rent a car|vehicle|van|minibus|bus|train|book transport|take me|need a ride|pickup|pick up|drop off|dropoff|travel from|go to|how do i get there|transfer|private driver|luxury transfer|family transport|coach|boat transfer|ferry|motorbike rental|bike rental|airport|arrange a van|chauffeur for the day|transport for six|transport for 6)\b/i.test(
    normalized
  );
}

function isHotelRelatedIntent(intent: string): boolean {
  return /hotel|stay|check_?in|check_?out|guest|pax|meal|board|budget|room/i.test(intent);
}

function isRestaurantRelatedIntent(intent: string): boolean {
  return /restaurant|dining|dinner|lunch|breakfast|brunch|food|cuisine|cafe|coffee|reservation/i.test(intent);
}

function isItineraryRelatedIntent(intent: string): boolean {
  return /itinerary|trip_?planning|travel_?planning|holiday|vacation|road_?trip|tour_plan|planner/i.test(intent);
}

function isExcursionRelatedIntent(intent: string): boolean {
  return /excursion|activity|experience|tour|adventure|safari|wildlife|culture|history|temple|museum|surf|diving|hiking|shopping|wellness|nightlife|event/i.test(intent);
}

function isLogisticsRelatedIntent(intent: string): boolean {
  return /logistics|transport|transfer|taxi|ride|driver|chauffeur|airport|pickup|drop|vehicle|car|van|bus|train|ferry|uber|bolt|pickme/i.test(intent);
}

function isGeneralInquiryIntent(intent: string): boolean {
  return /general|inquiry|trip|itinerary|travel_planning/i.test(intent);
}

function isLowConfidenceDecision(decision: { confidence: number; intent: string }): boolean {
  return decision.confidence < 0.5 || /\b(unknown|unclear)\b/i.test(decision.intent);
}

async function executeActiveRestaurantWorkflow(
  context: ActiveWorkflowExecutionContext,
  plan: OrchestrationResult
): Promise<{ handled: boolean; reply?: string }> {
  if (context.searchExecution) {
    const fields = plan.decision.sessionPatch?.collectedFields ?? plan.decision.entities;
    return { handled: true, reply: await startRestaurantDiscovery(context.userId,
      context.outboundFrom, context.userMessage, String(fields.location), fields,
      context.correlationId, context.options, plan.context.activeSession?.flow === 'restaurant') };
  }
  const session = await getRestaurantSearchSessionService().get(context.userId);
  if (!session || session.lifecycleStatus === 'paused') return { handled: false };
  const reply = await handleActiveRestaurantSearchSession(
    context.userId,
    context.outboundFrom,
    context.userMessage,
    context.inboundText,
    context.correlationId,
    session,
    context.options
  );
  return reply ? { handled: true, reply } : { handled: false };
}

async function executeActiveExcursionWorkflow(
  context: ActiveWorkflowExecutionContext,
  plan: OrchestrationResult
): Promise<{ handled: boolean; reply?: string }> {
  if (context.searchExecution) {
    const fields = plan.decision.sessionPatch?.collectedFields ?? plan.decision.entities;
    return { handled: true, reply: await startExcursionDiscovery(context.userId,
      context.outboundFrom, context.userMessage, String(fields.destination), fields,
      context.correlationId, context.options) };
  }
  const session = await getExcursionSearchSessionService().get(context.userId);
  if (!session || session.lifecycleStatus === 'paused') return { handled: false };
  const reply = await handleActiveExcursionSearchSession(
    context.userId,
    context.outboundFrom,
    context.userMessage,
    context.inboundText,
    context.correlationId,
    session,
    context.options,
    plan
  );
  return reply ? { handled: true, reply } : { handled: false };
}

async function executeActiveLogisticsWorkflow(
  context: ActiveWorkflowExecutionContext,
  plan: OrchestrationResult
): Promise<{ handled: boolean; reply?: string }> {
  if (context.searchExecution) {
    const criteria = (plan.decision.sessionPatch?.collectedFields ?? plan.decision.entities) as LogisticsSearchCriteria;
    await clearCompetingSearchSessions(context.userId, 'logistics');
    await getLogisticsSearchSessionService().saveSearching(context.userId, criteria);
    if (shouldUseAsyncWhatsAppDelivery(context.options)) {
      launchBackgroundSearch(searchLogisticsAndNotify(context.userId, context.outboundFrom, criteria, context.correlationId, context.options), context.correlationId);
      return { handled: true, reply: 'I’ll prepare transport options and send them here shortly. No vehicle or price is confirmed.' };
    }
    const result = await searchLogistics(context.userId, criteria, context.correlationId);
    await saveLogisticsSearchResults(context.userId, criteria, result,
      result.options?.length ? Math.min(3, result.options.length) : 0);
    return { handled: true, reply: result.reply };
  }
  const session = await getLogisticsSearchSessionService().get(context.userId);
  if (!session || session.lifecycleStatus === 'paused') return { handled: false };
  const reply = await handleActiveLogisticsSearchSession(
    context.userId,
    context.outboundFrom,
    context.userMessage,
    context.inboundText,
    context.correlationId,
    session,
    context.options,
    plan
  );
  return reply ? { handled: true, reply } : { handled: false };
}

async function executeActiveHotelWorkflow(
  context: ActiveWorkflowExecutionContext,
  plan: OrchestrationResult
): Promise<{ handled: boolean; reply?: string }> {
  if (context.searchExecution) {
    const criteria = (plan.decision.sessionPatch?.collectedFields ?? plan.decision.entities) as HotelSearchCriteria;
    await clearCompetingSearchSessions(context.userId, 'hotel');
    await getHotelSearchSessionService().saveSearching(context.userId, criteria);
    if (shouldUseAsyncWhatsAppDelivery(context.options)) {
      launchBackgroundSearch(searchHotelsAndNotify(context.userId, context.outboundFrom, criteria, context.correlationId, context.options), context.correlationId);
      return { handled: true, reply: `I’ll look for stays around ${criteria.location} and send you some options shortly. Availability and prices are not confirmed.` };
    }
    const result = await searchHotels(context.userId, criteria, context.correlationId);
    await saveHotelSearchResults(context.userId, criteria, result,
      result.browseResponse?.results.length ? Math.min(3, result.browseResponse.results.length) : 0);
    return { handled: true, reply: result.reply };
  }
  const stored = await getHotelSearchSessionService().get(context.userId);
  if (!stored || stored.lifecycleStatus === 'paused') return { handled: false };
  const reply = await handleActiveHotelSearchSession(
    context.userId,
    context.outboundFrom,
    context.inboundText,
    context.correlationId,
    stored,
    context.options,
    plan
  );
  return reply ? { handled: true, reply } : { handled: false };
}

async function executeActiveItineraryWorkflow(
  context: ActiveWorkflowExecutionContext,
  plan: OrchestrationResult
): Promise<{ handled: boolean; reply?: string }> {
  // The WhatsApp text handler contains legacy day-selection and edit helpers.
  // A canonical inbound event may reach them only after CORE/ControlPlane has
  // committed the operation-bound transition; otherwise a natural-language
  // command could mutate itinerary state after clarification or rejection.
  if (context.options.event && !plan.atomicWorkflowCommitted) return { handled: false };
  if (context.searchExecution) {
    return { handled: true, reply: plan.interpretation?.responseText ??
      'I can help plan that trip. Please share the remaining trip details.' };
  }
  const session = await getItinerarySessionService().get(context.userId);
  if (!session || session.lifecycleStatus === 'paused') return { handled: false };
  const reply = await handleActiveItinerarySession(
    context.userId,
    context.userMessage,
    context.inboundText,
    context.correlationId,
    session,
    plan
  );
  return reply ? { handled: true, reply } : { handled: false };
}
function mapOrchestrationPlanToLegacyDecision(
  plan: OrchestrationResult
): LLMDecisionOutput {
  const intentByFlow: Record<string, string> = {
    hotel: 'search_hotels',
    restaurant: 'search_restaurants',
    excursion: 'search_excursions',
    logistics: 'search_transport',
    itinerary: 'plan_itinerary',
    profile: 'profile_update',
    none: plan.decision.intent === 'smalltalk' ? 'greeting' : 'general_inquiry',
  };
  const suggestedAction: LLMDecisionOutput['suggestedAction'] =
    plan.decision.action === 'execute_search'
      ? 'execute_tool'
      : plan.decision.action === 'handoff'
        ? 'handoff'
        : plan.decision.action === 'continue_flow' ||
            plan.decision.action === 'send_form' ||
            plan.decision.action === 'require_profile'
          ? 'ask_missing'
          : 'clarify';

  return {
    contractVersion: plan.interpretation ? '2.0' : undefined,
    responseText: plan.interpretation?.responseText,
    intent: intentByFlow[plan.decision.targetFlow] ?? 'general_inquiry',
    intentConfidence: plan.interpretation?.confidence ?? plan.decision.confidence,
    ambiguity: plan.interpretation ? {
      isAmbiguous: Boolean(plan.interpretation.clarificationRequired),
      alternatives: [],
    } : undefined,
    clarificationRequired: plan.interpretation?.clarificationRequired,
    clarificationQuestion: plan.interpretation?.question,
    parameters: { ...plan.decision.entities },
    fieldUpdates: plan.interpretation ? { ...plan.decision.entities } : undefined,
    missingFields: [...plan.decision.missingFields],
    taskTransition: plan.interpretation?.taskTransition,
    recommendedSchema: plan.interpretation?.recommendedSchema,
    uiRecommendation: plan.interpretation?.uiRecommendation,
    proposedAction: plan.interpretation?.proposedAction,
    unresolvedQuestions: plan.interpretation?.unresolvedQuestions,
    suggestedAction,
    confidence: plan.decision.confidence,
    reasoning: plan.decision.reason,
  };
}

function isTripPlanningPrompt(message: string): boolean {
  return isItineraryRequestMessage(message) || /\b(plan|planning|itinerary|trip|holiday|vacation)\b/i.test(message);
}

function buildWelcomeMessage(context: InboundUserContext): string {
  const greeting = context.profileName ? `Hi ${context.profileName}` : 'Hi';
  return `${greeting}, I am Yana, your personal travel concierge.${CONCIERGE_BUBBLE_SEPARATOR}` +
    'Tell me what you have in mind. I can help you explore places, plan your trip, or arrange stays, dining, activities and transport when you are ready.';
}

function isOpeningGreeting(message: string, context: OrchestrationContext): boolean {
  return isGreeting(message) && context.historyStatus === 'empty' &&
    !context.activeSession && !context.pausedSessions?.length;
}

async function buildPostProfileGreeting(
  userId: string,
  fallbackContext: InboundUserContext = {}
): Promise<string> {
  const profile = await getProfileService().getProfile(userId);
  const name = profile?.form.preferredName || fallbackContext.profileName;
  const greeting = name ? `Hi ${name}` : 'Hi';

  return `${greeting}, I am Yana, your personal tour concierge. Thank you for the information, I will keep that context in mind. I can help with hotels, transport, restaurants, excursions, itinerary planning, local recommendations, or anything else you need while planning your tour. How can I help you today?`;
}

function buildHotelPreferencePrompt(criteria: HotelSearchCriteria): string {
  if (!hasCompleteHotelCriteria(criteria)) {
    return criteria.location
      ? `I have ${criteria.location} as the area for your stay. Would you like to add a preference, or shall I show you a few options?`
      : 'Which town or area should I use to look for stays?';
  }

  return [
    "Great! I've gathered the following details from your search form:",
    '',
    `Destination: ${criteria.location}`,
    `Check-in: ${criteria.checkinDate}`,
    `Check-out: ${criteria.checkoutDate}`,
    `Guests: ${criteria.guests}`,
    `Rooms: ${criteria.rooms}`,
    `Meal Plan: ${criteria.boardBasis ? formatBoardBasisForUser(criteria.boardBasis) : 'No preference'}`,
    `Preferred Rating: ${criteria.starRating ?? 'No preference'}`,
    `Budget Per Night: ${criteria.budgetPerNight ? `${criteria.budgetPerNight.currency} ${criteria.budgetPerNight.amount}` : 'Not provided'}`,
    '',
    "Before I start searching, are there any additional travel preferences you'd like me to consider?",
    '',
    'For example:',
    '',
    'Beachfront, city center, mountain, or countryside location',
    'Facilities such as pool, spa, gym, kids club, or water sports',
    'Room preferences such as suite, ocean view, balcony, or connecting rooms',
    '',
    'Reply with your preferences, or type "no" and I will start searching.',
  ].join('\n');
}

function buildRestaurantPreferencePrompt(criteria: RestaurantSearchCriteria): string {
  if (!hasCompleteRestaurantCriteria(criteria)) {
    return criteria.location
      ? `I have ${criteria.location} for dining. Is there a cuisine or atmosphere you prefer, or shall I show you some options?`
      : 'Which town or area would you like me to use for dining?';
  }

  return [
    'Great!',
    '',
    "I've gathered the following dining preferences:",
    '',
    `Location: ${criteria.location}`,
    `Date: ${criteria.diningDate}`,
    `Time: ${criteria.diningTime}`,
    `Guests: ${criteria.guests}`,
    `Cuisine: ${criteria.cuisine ?? 'No preference'}`,
    `Setting: ${criteria.diningStyle ?? 'No preference'}`,
    `Budget: ${criteria.priceRange ?? 'No preference'}`,
    `Seating: ${criteria.indoorOutdoor ?? 'No preference'}`,
    '',
    "Before I start searching, is there anything else you'd like me to consider?",
    '',
    'For example:',
    '',
    'live music',
    'ocean view',
    'family friendly',
    'quiet atmosphere',
    'child friendly',
    'pet friendly',
    'wine selection',
    'sunset dining',
    '',
    'Reply with your preferences, or type "no" and I will start searching.',
  ].join('\n');
}

function buildItineraryPreferencePrompt(criteria: ItineraryCriteria): string {
  if (!hasCompleteItineraryCriteria(criteria)) {
    return 'I do not have the completed trip planning details yet. Please complete the itinerary form link I sent, or tell me your arrival, departure, guests, budget, transport, and main interests.';
  }

  const guestParts = [
    criteria.adults ? `${criteria.adults} Adults` : undefined,
    criteria.children ? `${criteria.children} Children` : undefined,
  ].filter(Boolean);

  return [
    'Wonderful!',
    '',
    "I've gathered the following:",
    '',
    `Arrival date: ${criteria.arrivalDate}`,
    `Departure date: ${criteria.departureDate}`,
    `Guests: ${guestParts.join(', ') || 'Not specified'}`,
    '',
    'Interests:',
    ...(criteria.interests?.length ? criteria.interests : ['Mixed']),
    '',
    `Budget: ${criteria.budget ?? 'No preference'}`,
    `Preferred Transport: ${criteria.preferredTransport ?? 'No preference'}`,
    '',
    'I will map this as a round trip from BIA and bring you back close to the airport before departure.',
    '',
    'You can still edit it after I send the plan: more beach time, less driving, add safari, remove nightlife, change day 3, or book hotels.',
  ].join('\n');
}

function buildExcursionPreferencePrompt(criteria: ExcursionSearchCriteria): string {
  if (!hasCompleteExcursionCriteria(criteria)) {
    return 'I do not have the completed excursion details yet. Please complete the excursion form link I sent, or tell me the destination, date, time, guests, activity type, and budget so I can continue.';
  }

  return [
    'Great!',
    '',
    "I've gathered the following excursion preferences:",
    '',
    `Destination: ${criteria.destination}`,
    `Date: ${criteria.preferredDate}`,
    `Time: ${criteria.preferredTime}`,
    `Guests: ${criteria.guests}`,
    `Experience: ${criteria.category ?? 'No preference'}`,
    `Duration: ${criteria.duration ?? 'No preference'}`,
    `Pickup: ${criteria.pickupLocation ?? 'No preference'}`,
    `Budget: ${criteria.budget ?? 'No preference'}`,
    '',
    "Before I start searching, is there anything else you'd like me to consider?",
    '',
    'Examples:',
    '',
    'beginner friendly',
    'private guide',
    'photography spots',
    'less crowded',
    'sunset experience',
    'wildlife focus',
    'local culture',
    '',
    'Reply with your preferences, or type "no" and I will start searching.',
  ].join('\n');
}

function buildLogisticsPreferencePrompt(criteria: LogisticsSearchCriteria): string {
  if (!hasCompleteLogisticsCriteria(criteria)) {
    return 'I do not have the completed transport details yet. Please complete the transport form link I sent, or tell me the pickup, destination, date, time, passengers, and vehicle preference so I can continue.';
  }

  return [
    'Great!',
    '',
    "I've gathered your transport details:",
    '',
    `Pickup: ${criteria.pickupLocation}`,
    `Destination: ${criteria.destination}`,
    `Date: ${criteria.pickupDate}`,
    `Time: ${criteria.pickupTime}`,
    `Passengers: ${criteria.passengers}`,
    `Vehicle: ${criteria.vehicleType ?? 'No preference'}`,
    `Luggage: ${criteria.luggage ?? 'No preference'}`,
    '',
    "Before I start looking for the best transport option, is there anything else you'd like me to consider?",
    '',
    'Examples:',
    '',
    'child seat',
    'luxury vehicle',
    'English-speaking driver',
    'multiple stops',
    'pet friendly',
    '',
    'Reply with your preferences, or type "no" and I will start searching.',
  ].join('\n');
}

function hasCompleteHotelCriteria(criteria: HotelSearchCriteria): boolean {
  return canonicalMissingFields('hotel', { ...criteria }, workflow('hotel')!.requestRequired).length === 0;
}

function hasCompleteRestaurantCriteria(criteria: RestaurantSearchCriteria): boolean {
  return canonicalMissingFields('restaurant', { ...criteria }, workflow('restaurant')!.requestRequired).length === 0;
}

function hasCompleteItineraryCriteria(criteria: ItineraryCriteria): boolean {
  return canonicalMissingFields('itinerary', { ...criteria }, workflow('itinerary')!.requestRequired).length === 0;
}

function hasCompleteExcursionCriteria(criteria: ExcursionSearchCriteria): boolean {
  return canonicalMissingFields('excursion', { ...criteria }, workflow('excursion')!.requestRequired).length === 0;
}

function hasCompleteLogisticsCriteria(criteria: LogisticsSearchCriteria): boolean {
  return canonicalMissingFields('logistics', { ...criteria }, workflow('logistics')!.requestRequired).length === 0;
}

function buildHotelDetailsReply(
  session: HotelSearchSession,
  displayNumber: number
): string | null {
  const latestDisplayedBatchIndex =
    typeof session.latestDisplayedBatchIndex === 'number'
      ? session.latestDisplayedBatchIndex
      : session.nextOffset
        ? Math.ceil(session.nextOffset / 3) - 1
        : -1;

  if (!session || latestDisplayedBatchIndex < 0) {
    return null;
  }

  const hotel = getSessionResultBatches(session)[latestDisplayedBatchIndex]?.[displayNumber - 1];
  if (!hotel) {
    return null;
  }

  const lines = [
    `${displayNumber}. ${hotel.name}`,
    hotel.rating
      ? `Rating: ${hotel.rating.toFixed(1)}/5${hotel.reviewCount ? ` (${hotel.reviewCount} reviews)` : ''}`
      : undefined,
    hotel.googlePlaceId || hotel.googleMapsUri ? 'Listing details: Google Maps' : undefined,
    hotel.roomName ? `Room: ${hotel.roomName}` : undefined,
    hotel.sltdaVerified
      ? `Sri Lanka Tourism registration: Verified${hotel.sltdaLicenceValidUntil ? `; licence valid to ${hotel.sltdaLicenceValidUntil}` : ''}`
      : undefined,
    hotel.mealPlan ? `Meal plan: ${formatInventoryLabel(hotel.mealPlan)}` : undefined,
    hotel.refundable === undefined
      ? undefined
      : `Cancellation: ${hotel.refundable ? 'Refundable' : 'Non-refundable'}`,
    hotel.priceRange
      ? `${hotel.rateAmount !== undefined ? 'Returned total' : 'Price signal'}: ${hotel.priceRange}`
      : 'Price signal: confirm live rate',
    hotel.address ? `Address: ${hotel.address}` : undefined,
    hotel.thumbnailUrl ? `Thumbnail: ${hotel.thumbnailUrl}` : undefined,
    '',
    `Reply "book ${displayNumber}" if you would like me to request a fresh supplier rate check for this stay.`,
  ].filter((line): line is string => typeof line === 'string');

  return lines.join('\n');
}

function buildRestaurantDetailsReply(
  session: RestaurantSearchSession,
  displayNumber: number
): string | null {
  const latestDisplayedBatchIndex =
    typeof session.latestDisplayedBatchIndex === 'number'
      ? session.latestDisplayedBatchIndex
      : session.nextOffset
        ? Math.ceil(session.nextOffset / 3) - 1
        : -1;

  if (!session || latestDisplayedBatchIndex < 0) {
    return null;
  }

  const restaurant = getRestaurantSessionResultBatches(session)[latestDisplayedBatchIndex]?.[
    displayNumber - 1
  ];
  if (!restaurant) {
    return null;
  }

  const lines = [
    `${displayNumber}. ${restaurant.name}`,
    restaurant.rating
      ? `Rating: ${restaurant.rating.toFixed(1)}/5${restaurant.reviewCount ? ` (${restaurant.reviewCount} reviews)` : ''}`
      : undefined,
    restaurant.priceRange ? `Price level: ${restaurant.priceRange}` : 'Price level: confirm locally',
    restaurant.cuisine ? `Cuisine: ${restaurant.cuisine}` : undefined,
    restaurant.address ? `Address: ${restaurant.address}` : undefined,
    buildSmartPlaceLink(restaurant) ? `Smart view: ${buildSmartPlaceLink(restaurant)}` : undefined,
    restaurant.googleMapsUri ? `Map: ${restaurant.googleMapsUri}` : undefined,
    '',
    `Reply "book ${displayNumber}" if you would like me to prepare the reservation check for this restaurant.`,
  ].filter((line): line is string => typeof line === 'string');

  return lines.join('\n');
}

function buildExcursionDetailsReply(
  session: ExcursionSearchSession,
  displayNumber: number
): string | null {
  const latestDisplayedBatchIndex =
    typeof session.latestDisplayedBatchIndex === 'number'
      ? session.latestDisplayedBatchIndex
      : session.nextOffset
        ? Math.ceil(session.nextOffset / 3) - 1
        : -1;

  if (!session || latestDisplayedBatchIndex < 0) return null;

  const experience = getExcursionSessionResultBatches(session)[latestDisplayedBatchIndex]?.[
    displayNumber - 1
  ];
  if (!experience) return null;

  const lines = [
    `${displayNumber}. ${experience.name}`,
    experience.category ? `Category: ${experience.category}` : undefined,
    experience.rating
      ? `Rating: ${experience.rating.toFixed(1)}/5${experience.reviewCount ? ` (${experience.reviewCount} reviews)` : ''}`
      : undefined,
    experience.priceRange ? `Estimated price: ${experience.priceRange}` : 'Estimated price: confirm locally',
    experience.shortDescription,
    experience.address ? `Address: ${experience.address}` : undefined,
    buildSmartPlaceLink(experience) ? `Smart view: ${buildSmartPlaceLink(experience)}` : undefined,
    experience.googleMapsUri ? `Map: ${experience.googleMapsUri}` : undefined,
    '',
    `Reply "book ${displayNumber}" if you would like me to prepare the booking request for this experience.`,
  ].filter((line): line is string => typeof line === 'string');

  return lines.join('\n');
}

function buildLogisticsDetailsReply(
  session: LogisticsSearchSession,
  displayNumber: number
): string | null {
  const latestDisplayedBatchIndex =
    typeof session.latestDisplayedBatchIndex === 'number'
      ? session.latestDisplayedBatchIndex
      : session.nextOffset
        ? Math.ceil(session.nextOffset / 3) - 1
        : -1;

  if (!session || latestDisplayedBatchIndex < 0) return null;

  const option = getLogisticsSessionResultBatches(session)[latestDisplayedBatchIndex]?.[
    displayNumber - 1
  ];
  if (!option) return null;

  const lines = [
    `${displayNumber}. ${option.provider}`,
    'Status: request option only — not live inventory or a confirmed quote',
    `Vehicle: ${option.vehicle}`,
    `Quote status: ${option.estimatedPrice}`,
    `Vehicle type: ${option.vehicleType}`,
    `Suggested capacity: ${option.capacity} (operator must confirm vehicle fit)`,
    `Luggage: ${option.luggageCapacity}`,
    `Duration status: ${option.estimatedDuration}`,
    option.notes,
    '',
    `Reply "book ${displayNumber}" if you would like me to prepare an operator quote request for this option.`,
  ].filter((line): line is string => typeof line === 'string' && line.length > 0);

  return lines.join('\n');
}

function buildItineraryReply(itinerary: GeneratedItinerary, workspaceLink?: string): string {
  return [
    'Wonderful, I have prepared your itinerary.',
    '',
    `Route: ${formatCompactRoute(itinerary.mapSummary)}`,
    `Length: ${itinerary.days.length} days`,
    `Budget: ${itinerary.budgetEstimate}`,
    '',
    workspaceLink ? `Open your interactive itinerary: ${workspaceLink}` : 'Reply "workspace" and I will send the interactive itinerary link.',
    '',
    'You can edit it there, or reply here with changes like "more beach time", "less driving", "change day 3", or "book hotels".',
  ].filter(Boolean).join('\n');
}

async function createItineraryWorkspaceLink(
  userId: string,
  itinerary: GeneratedItinerary,
  criteria: ItineraryCriteria,
  note: string
): Promise<string> {
  const workspace = await getItineraryWorkspaceService().createOrUpdateWorkspace(
    userId,
    itinerary,
    criteria,
    note
  );
  return buildItineraryWorkspaceLink(workspace.shareToken);
}

function buildItineraryWorkspaceLink(shareToken: string): string {
  const publicBaseUrl =
    process.env.FORM_PUBLIC_BASE_URL ||
    process.env.PUBLIC_BASE_URL ||
    'http://localhost:3000';
  return `${publicBaseUrl.replace(/\/$/, '')}/itinerary/${encodeURIComponent(shareToken)}`;
}

function formatRouteMap(mapSummary: string): string {
  return mapSummary
    .split(/\s*->\s*/)
    .filter(Boolean)
    .map((stop, index, stops) => {
      const prefix = index === 0 ? 'Start' : index === stops.length - 1 ? 'Finish' : `Stop ${index}`;
      return `${prefix}: ${stop}`;
    })
    .join('\n');
}

function formatCompactRoute(mapSummary: string): string {
  const stops = mapSummary.split(/\s*->\s*/).filter(Boolean);
  if (stops.length <= 5) {
    return stops.join(' -> ');
  }

  return [
    stops[0],
    ...stops.slice(1, 4),
    `+${stops.length - 5} stops`,
    stops[stops.length - 1],
  ].join(' -> ');
}

function buildItineraryDayReply(itinerary: GeneratedItinerary, dayNumber: number): string {
  const day = itinerary.days[dayNumber - 1];
  if (!day) {
    return `I only have ${itinerary.days.length} days in this itinerary. Reply "day 1" through "day ${itinerary.days.length}".`;
  }

  return [
    `Day ${day.day} - ${day.date} - ${day.location}`,
    formatDailyPlan(day),
    '',
    'Reply "next day" to continue, or tell me what to change for this day.',
  ].join('\n');
}

function formatDailyPlan(day: DailyItineraryPlan): string {
  return [
    '',
    `Day ${day.day}: ${day.date} - ${day.location}`,
    `Morning: ${day.morning}`,
    `Afternoon: ${day.afternoon}`,
    `Evening: ${day.evening}`,
    `Hotel: ${day.hotel}`,
    `Restaurants: ${day.restaurantSuggestions.join('; ')}`,
    `Experiences: ${day.experiences.join('; ')}`,
    `Transport: ${day.transport}`,
    `Estimated Travel Time: ${day.estimatedTravelTime}`,
    `Approximate Cost: ${day.approximateCost}`,
  ].join('\n');
}

async function enrichHotelResultsForWhatsApp(
  userId: string,
  fallbackMessage: string
): Promise<TwilioReply> {
  const session = await getHotelSearchSessionService().get(userId);

  if (!session || session.stage !== 'results') {
    return fallbackMessage;
  }

  const latestDisplayedBatchIndex =
    typeof session.latestDisplayedBatchIndex === 'number'
      ? session.latestDisplayedBatchIndex
      : session.nextOffset
        ? Math.ceil(session.nextOffset / 3) - 1
        : -1;

  const latestBatch = getSessionResultBatches(session)[latestDisplayedBatchIndex] ?? [];
  if (latestBatch.length === 0 || !fallbackMessage.startsWith('I found these hotel matches')) {
    return fallbackMessage;
  }

  return buildHotelResultCardReply(session.criteria, latestBatch, fallbackMessage);
}

async function enrichSearchResultsForWhatsApp(
  userId: string,
  fallbackMessage: string
): Promise<TwilioReply> {
  const restaurantReply = await enrichRestaurantResultsForWhatsApp(userId, fallbackMessage);
  if (restaurantReply !== fallbackMessage) {
    return restaurantReply;
  }

  const excursionReply = await enrichExcursionResultsForWhatsApp(userId, fallbackMessage);
  if (excursionReply !== fallbackMessage) {
    return excursionReply;
  }

  const logisticsReply = await enrichLogisticsResultsForWhatsApp(userId, fallbackMessage);
  if (logisticsReply !== fallbackMessage) {
    return logisticsReply;
  }

  return enrichHotelResultsForWhatsApp(userId, fallbackMessage);
}

async function enrichRestaurantResultsForWhatsApp(
  userId: string,
  fallbackMessage: string
): Promise<TwilioReply> {
  const session = await getRestaurantSearchSessionService().get(userId);

  if (!session || session.stage !== 'results') {
    return fallbackMessage;
  }

  const latestDisplayedBatchIndex =
    typeof session.latestDisplayedBatchIndex === 'number'
      ? session.latestDisplayedBatchIndex
      : session.nextOffset
        ? Math.ceil(session.nextOffset / 3) - 1
        : -1;

  const latestBatch = getRestaurantSessionResultBatches(session)[latestDisplayedBatchIndex] ?? [];
  if (latestBatch.length === 0 || !fallbackMessage.startsWith('I found these restaurant matches')) {
    return fallbackMessage;
  }

  return buildRestaurantResultCardReply(session.criteria, latestBatch);
}

async function enrichExcursionResultsForWhatsApp(
  userId: string,
  fallbackMessage: string
): Promise<TwilioReply> {
  const session = await getExcursionSearchSessionService().get(userId);

  if (!session || session.stage !== 'results') {
    return fallbackMessage;
  }

  const latestDisplayedBatchIndex =
    typeof session.latestDisplayedBatchIndex === 'number'
      ? session.latestDisplayedBatchIndex
      : session.nextOffset
        ? Math.ceil(session.nextOffset / 3) - 1
        : -1;

  const latestBatch = getExcursionSessionResultBatches(session)[latestDisplayedBatchIndex] ?? [];
  if (latestBatch.length === 0 || !fallbackMessage.startsWith('I found these experience matches')) {
    return fallbackMessage;
  }

  return buildExcursionResultCardReply(session.criteria, latestBatch);
}

async function enrichLogisticsResultsForWhatsApp(
  userId: string,
  fallbackMessage: string
): Promise<TwilioReply> {
  const session = await getLogisticsSearchSessionService().get(userId);

  if (!session || session.stage !== 'results') {
    return fallbackMessage;
  }

  const latestDisplayedBatchIndex =
    typeof session.latestDisplayedBatchIndex === 'number'
      ? session.latestDisplayedBatchIndex
      : session.nextOffset
        ? Math.ceil(session.nextOffset / 3) - 1
        : -1;

  const latestBatch = getLogisticsSessionResultBatches(session)[latestDisplayedBatchIndex] ?? [];
  if (latestBatch.length === 0 || !fallbackMessage.startsWith('I prepared illustrative transport request options')) {
    return fallbackMessage;
  }

  return buildLogisticsResultCardReply(session.criteria, latestBatch);
}

export async function buildWebhookReply(
  userId: string,
  reply: string,
  voicePreferred: boolean,
  correlationId: string
): Promise<TwilioReply> {
  const enrichedReply = await enrichSearchResultsForWhatsApp(userId, reply);

  if (!voicePreferred || !isTextToSpeechEnabled()) {
    return enrichedReply;
  }

  const text = (typeof enrichedReply === 'string'
    ? enrichedReply
    : enrichedReply.map((message) => message.body).join('\n\n')).replaceAll(CONCIERGE_BUBBLE_SEPARATOR, '\n\n');

  try {
    const audio = await getTextToSpeechService().synthesize(text);
    if (!audio) {
      return enrichedReply;
    }

    return [
      { body: text },
      {
        body: 'Voice reply',
        mediaUrl: audio.mediaUrl,
      },
    ];
  } catch (error) {
    logSafeOperatorFailure(console, 'tts_text_fallback_used', correlationId, error);
    return enrichedReply;
  }
}

interface TwilioMessage {
  body: string;
  mediaUrl?: string;
  socialLinks?: SocialProfileLink[];
  resultId?: string;
}

type TwilioReply = string | TwilioMessage[];

interface WhatsAppOutboundService {
  sendWhatsAppReply(
    to: string,
    body: string,
    options?: { voice?: boolean; from?: string; shouldContinue?: () => boolean | Promise<boolean> }
  ): Promise<boolean>;
  sendWhatsAppMessages(
    to: string,
    messages: WhatsAppOutboundMessage[],
    options?: { voice?: boolean; from?: string; shouldContinue?: () => boolean | Promise<boolean> }
  ): Promise<boolean>;
  isConfigured(): boolean;
}

function getWhatsAppOutboundService(): WhatsAppOutboundService {
  const injected = dependencies().outboundService;
  if (injected) return injected;
  if (env.whatsapp.provider === 'openwa') {
    return getOpenWaOutboundService();
  }

  if (env.whatsapp.provider === 'meta') {
    return getMetaWhatsAppOutboundService();
  }

  return getTwilioOutboundService();
}

async function sendResultCardPage(
  to: string,
  from: string,
  messages: WhatsAppOutboundMessage[],
  acknowledgement: string,
  options: ConversationDeliveryOptions = {}
): Promise<string | null> {
  const outbound = getWhatsAppOutboundService();
  if (!outbound.isConfigured()) {
    return null;
  }

  const delivered = await sendResultMessagesToWhatsApp(to, messages, {
    from,
    voice: options.voicePreferred,
  });

  return delivered ? acknowledgement : null;
}

async function addWebsiteSelectionTokens(to: string, messages: WhatsAppOutboundMessage[]): Promise<WhatsAppOutboundMessage[]> {
  return Promise.all(messages.map(async message => {
    if (!message.resultId) return message;
    const match = message.body.match(/(^|\n)(Smart view:\s*)(https?:\/\/[^\s]+)/i);
    if (!match) return message;
    try {
      const link = new URL(match[3]);
      const segments = link.pathname.split('/').filter(Boolean);
      if (segments.length !== 3 || segments[0] !== 'places' || segments[1] !== 'smart') return message;
      const resultPlaceId = decodeURIComponent(segments[2]);
      const token = await controlPlane().issueWebsiteResultActionToken(to, message.resultId, resultPlaceId);
      if (!token) return message;
      link.searchParams.set('selection', token);
      return { ...message, body: message.body.replace(match[3], link.toString()) };
    } catch {
      return message;
    }
  }));
}

/** Every result batch, including the first page and webhook-synchronous
 * responses, gets the same server-bound Smart View action as later pages. */
async function sendResultMessagesToWhatsApp(
  to: string,
  messages: WhatsAppOutboundMessage[],
  options: { voice?: boolean; from?: string; shouldContinue?: () => boolean | Promise<boolean> }
): Promise<boolean> {
  const linkedMessages = await addWebsiteSelectionTokens(to, messages);
  return getWhatsAppOutboundService().sendWhatsAppMessages(to, linkedMessages, options);
}

export async function deliverWebhookReplyThroughTwilio(
  to: string,
  from: string,
  reply: TwilioReply,
  correlationId: string
): Promise<boolean> {
  const outbound = getWhatsAppOutboundService();
  if (!outbound.isConfigured()) {
    return false;
  }

  try {
    const linkedReply = typeof reply === 'string' ? reply : await addWebsiteSelectionTokens(to, reply);
    const delivered =
      typeof reply === 'string'
        ? await outbound.sendWhatsAppReply(to, reply, { from })
        : await outbound.sendWhatsAppMessages(to, linkedReply as WhatsAppOutboundMessage[], { from });

    if (!delivered) {
      console.warn(`[${correlationId}] WhatsApp REST reply was not delivered; falling back to TwiML`);
    }

    return delivered;
  } catch (error) {
    logSafeOperatorFailure(console, 'whatsapp_rest_delivery_failed', correlationId, error);
    return false;
  }
}

function buildHotelResultCardReply(
  criteria: HotelSearchCriteria,
  hotels: HotelBrowseResult[],
  fallbackMessage: string
): TwilioMessage[] {
  const intro = [
    `🏨 I found these hotel matches for ${criteria.location ?? 'your search'}.`,
    criteria.additionalPreferences ? `✨ I included your preference: ${criteria.additionalPreferences}.` : undefined,
    'Reply "next" or "more" for more options, "details 1", or "book 1" to request a stay.',
  ].filter((line): line is string => typeof line === 'string');

  return [
    { body: intro.join('\n') },
    ...hotels.map((hotel, index) => buildHotelResultCard(index + 1, hotel)),
  ];
}

function buildRestaurantResultCardReply(
  criteria: RestaurantSearchCriteria,
  restaurants: RestaurantBrowseResult[]
): TwilioMessage[] {
  const intro = [
    `🍽️ I found these restaurant matches for ${criteria.location ?? 'your search'}.`,
    criteria.additionalPreferences ? `✨ I included your preference: ${criteria.additionalPreferences}.` : undefined,
    'Reply "next" or "more" for more options, or "details 1". These are discovery matches, not confirmed reservations; please contact the restaurant directly to reserve.',
  ].filter((line): line is string => typeof line === 'string');

  return [
    { body: intro.join('\n') },
    ...restaurants.map((restaurant, index) => buildRestaurantResultCard(index + 1, restaurant)),
  ];
}

function buildExcursionResultCardReply(
  criteria: ExcursionSearchCriteria,
  experiences: ExcursionBrowseResult[]
): TwilioMessage[] {
  const intro = [
    `🧭 I found these experience matches for ${criteria.destination ?? 'your search'}.`,
    criteria.additionalPreferences ? `✨ I included your preference: ${criteria.additionalPreferences}.` : undefined,
    'Reply "next" or "more" for more options, or "details 1". These suggestions do not confirm live availability or booking.',
  ].filter((line): line is string => typeof line === 'string');

  return [
    { body: intro.join('\n') },
    ...experiences.map((experience, index) => buildExcursionResultCard(index + 1, experience)),
  ];
}

function buildLogisticsResultCardReply(
  criteria: LogisticsSearchCriteria,
  options: TransportOption[]
): TwilioMessage[] {
  const intro = [
    `🚗 I prepared illustrative transport request options from ${criteria.pickupLocation ?? 'your pickup'} to ${criteria.destination ?? 'your destination'}. These are not live provider inventory or confirmed quotes.`,
    criteria.additionalPreferences ? `✨ I included your preference: ${criteria.additionalPreferences}.` : undefined,
    'Reply "next" or "more" for more options, "details 1", or "book 1" to request an operator quote.',
  ].filter((line): line is string => typeof line === 'string');

  return [
    { body: intro.join('\n') },
    ...options.map((option, index) => buildLogisticsResultCard(index + 1, option)),
  ];
}

function buildHotelResultCard(displayNumber: number, hotel: HotelBrowseResult): TwilioMessage {
  const rating =
    typeof hotel.rating === 'number'
      ? `${hotel.rating.toFixed(1)}/5${hotel.reviewCount ? ` (${hotel.reviewCount} reviews)` : ''}`
      : 'Rating not listed';
  const smartLink = hotel.googlePlaceId ? buildSmartPlaceLink({ id: hotel.googlePlaceId }) : undefined;
  const lines = [
    smartLink ? `Smart view: ${smartLink}` : undefined,
    `🏨 *${displayNumber}. ${hotel.name}*`,
    hotel.sltdaVerified
      ? `✅ Sri Lanka Tourism registration: Verified${hotel.sltdaLicenceValidUntil ? `; licence valid to ${hotel.sltdaLicenceValidUntil}` : ''}`
      : undefined,
    `⭐ Rating: ${rating}`,
    hotel.googlePlaceId || hotel.googleMapsUri ? 'Listing details: Google Maps' : undefined,
    hotel.roomName ? `🛏️ Room: ${hotel.roomName}` : undefined,
    hotel.mealPlan ? `🍽️ Meal plan: ${formatInventoryLabel(hotel.mealPlan)}` : undefined,
    hotel.refundable === undefined
      ? undefined
      : `↩️ Cancellation: ${hotel.refundable ? 'Refundable' : 'Non-refundable'}`,
    hotel.priceRange
      ? `💰 ${hotel.rateAmount !== undefined ? 'Returned total' : 'Price signal'}: ${hotel.priceRange}`
      : '💰 Price signal: confirm live rate',
    hotel.address ? `📍 Location: ${hotel.address}` : undefined,
    `✨ Why Yana picked it: ${buildHotelRecommendationReason(hotel)}`,
    ...buildSocialProfileLines(hotel.socialLinks),
    `✅ Request this stay: reply *book ${displayNumber}*`,
    `ℹ️ More info: reply *details ${displayNumber}*`,
  ].filter((line): line is string => typeof line === 'string' && line.length > 0);

  return {
    body: lines.join('\n'),
    mediaUrl: isPublicHttpsUrl(hotel.thumbnailUrl) ? hotel.thumbnailUrl : undefined,
    socialLinks: hotel.socialLinks,
    resultId: hotel.id || hotel.googlePlaceId,
  };
}

function formatInventoryLabel(value: string): string {
  return value.toLowerCase().replace(/_/g, ' ').replace(/^\w/, (letter) => letter.toUpperCase());
}

function buildRestaurantResultCard(
  displayNumber: number,
  restaurant: RestaurantBrowseResult
): TwilioMessage {
  const rating =
    typeof restaurant.rating === 'number'
      ? `${restaurant.rating.toFixed(1)}/5${restaurant.reviewCount ? ` (${restaurant.reviewCount} reviews)` : ''}`
      : 'Rating not listed';
  const mapsLink = buildGoogleMapsShortLink(restaurant);
  const smartLink = buildSmartPlaceLink(restaurant);
  const lines = [
    smartLink ? `Smart view: ${smartLink}` : undefined,
    `🍽️ *${displayNumber}. ${restaurant.name}*`,
    `⭐ Rating: ${rating}`,
    restaurant.priceRange ? `💰 Price level: ${restaurant.priceRange}` : '💰 Price level: confirm locally',
    restaurant.cuisine ? `🍜 Cuisine: ${restaurant.cuisine}` : undefined,
    restaurant.address ? `📍 Location: ${restaurant.address}` : undefined,
    `✨ Why Yana picked it: ${buildRestaurantRecommendationReason(restaurant)}`,
    ...buildSocialProfileLines(restaurant.socialLinks),
    mapsLink ? `🗺️ View on Google Maps: ${mapsLink}` : undefined,
    'ℹ️ Discovery suggestion only — YANA cannot check table availability or make a reservation yet.',
    `ℹ️ More info: reply *details ${displayNumber}*`,
  ].filter((line): line is string => typeof line === 'string' && line.length > 0);

  return {
    body: lines.join('\n'),
    mediaUrl: isPublicHttpsUrl(restaurant.thumbnailUrl) ? restaurant.thumbnailUrl : undefined,
    socialLinks: restaurant.socialLinks,
    resultId: restaurant.id,
  };
}

function buildExcursionResultCard(
  displayNumber: number,
  experience: ExcursionBrowseResult
): TwilioMessage {
  const rating =
    typeof experience.rating === 'number'
      ? `${experience.rating.toFixed(1)}/5${experience.reviewCount ? ` (${experience.reviewCount} reviews)` : ''}`
      : 'Rating not listed';
  const mapsLink = buildGoogleMapsShortLink(experience);
  const smartLink = buildSmartPlaceLink(experience);
  const lines = [
    smartLink ? `Smart view: ${smartLink}` : undefined,
    `🧭 *${displayNumber}. ${experience.name}*`,
    experience.category ? `🎯 Category: ${experience.category}` : undefined,
    `⭐ Rating: ${rating}`,
    experience.priceRange ? `💰 Estimated price: ${experience.priceRange}` : '💰 Estimated price: confirm locally',
    experience.shortDescription,
    experience.address ? `📍 Location: ${experience.address}` : undefined,
    `✨ Why Yana picked it: ${buildExcursionRecommendationReason(experience)}`,
    ...buildSocialProfileLines(experience.socialLinks),
    mapsLink ? `🗺️ View on Google Maps: ${mapsLink}` : undefined,
    'ℹ️ Discovery suggestion only — live availability and provider booking are not connected yet.',
    `ℹ️ More info: reply *details ${displayNumber}*`,
  ].filter((line): line is string => typeof line === 'string' && line.length > 0);

  return {
    body: lines.join('\n'),
    mediaUrl: isPublicHttpsUrl(experience.thumbnailUrl) ? experience.thumbnailUrl : undefined,
    socialLinks: experience.socialLinks,
    resultId: experience.id,
  };
}

function buildSocialProfileLines(links?: SocialProfileLink[]): string[] {
  return (links ?? []).map(
    (link) => `${socialPlatformIcon(link.platform)} ${socialPlatformLabel(link.platform)}: ${link.url}`
  );
}

function buildLogisticsResultCard(
  displayNumber: number,
  option: TransportOption
): TwilioMessage {
  const lines = [
    `🚗 *${displayNumber}. ${option.provider}*`,
    'ℹ️ Status: request option only — not live inventory or a confirmed quote',
    `🚘 Vehicle: ${option.vehicle}`,
    `💰 Quote status: ${option.estimatedPrice}`,
    `🚙 Vehicle type: ${option.vehicleType}`,
    `👥 Suggested capacity: ${option.capacity} (operator must confirm fit)`,
    `⏱️ Duration status: ${option.estimatedDuration}`,
    `✨ Why Yana picked it: ${buildLogisticsRecommendationReason(option)}`,
    `✅ Request operator quote: reply *book ${displayNumber}*`,
    `ℹ️ More info: reply *details ${displayNumber}*`,
  ];

  return {
    body: lines.join('\n'),
    mediaUrl: buildTransportCardImageUrl(option),
    resultId: option.id,
  };
}

function buildHotelRecommendationReason(hotel: HotelBrowseResult): string {
  if (typeof hotel.rating === 'number' && typeof hotel.reviewCount === 'number' && hotel.reviewCount > 0) {
    return `strong guest rating with ${hotel.reviewCount} reviews and a useful location signal.`;
  }

  if (typeof hotel.rating === 'number') {
    return `strong guest rating and a useful location signal.`;
  }

  return 'it looks relevant to your location and stay preferences.';
}

function buildRestaurantRecommendationReason(restaurant: RestaurantBrowseResult): string {
  if (restaurant.cuisine && typeof restaurant.rating === 'number') {
    return `it matches the dining style with a ${restaurant.rating.toFixed(1)}/5 guest rating.`;
  }

  if (restaurant.cuisine) {
    return `it matches the cuisine and dining preferences from your form.`;
  }

  if (typeof restaurant.rating === 'number') {
    return `it has a strong ${restaurant.rating.toFixed(1)}/5 rating and fits the area.`;
  }

  return 'it fits the area and dining preferences you shared.';
}

function buildExcursionRecommendationReason(experience: ExcursionBrowseResult): string {
  if (experience.category && typeof experience.rating === 'number') {
    return `it matches the experience type with a ${experience.rating.toFixed(1)}/5 visitor rating.`;
  }

  if (experience.category) {
    return `it matches the experience type and destination you asked for.`;
  }

  if (typeof experience.rating === 'number') {
    return `it has a strong ${experience.rating.toFixed(1)}/5 visitor rating and fits the destination.`;
  }

  return 'it fits the destination and activity preferences you shared.';
}

function buildLogisticsRecommendationReason(option: TransportOption): string {
  return option.capacity > 4
    ? 'the vehicle category may fit the passenger or luggage request; an operator must confirm the actual vehicle.'
    : 'the vehicle category fits the preferences you shared; an operator must confirm the actual vehicle.';
}

function buildGoogleMapsShortLink(hotel: HotelBrowseResult): string | undefined {
  const placeId = resolveHotelGooglePlaceId(hotel);
  if (!placeId) {
    return hotel.googleMapsUri;
  }

  return `${getPublicBaseUrl()}/places/google/${encodeURIComponent(placeId)}`;
}

function resolveHotelGooglePlaceId(hotel: HotelBrowseResult): string | undefined {
  if (hotel.googlePlaceId) return hotel.googlePlaceId;
  if (!hotel.id || /^yana_hotel_[^:]+:yana_room_/i.test(hotel.id)) return undefined;
  return hotel.id;
}

function buildSmartPlaceLink(place: { id?: string }): string | undefined {
  if (!place.id) {
    return undefined;
  }

  return `${getPublicBaseUrl()}/places/smart/${encodeURIComponent(place.id)}`;
}

function buildTransportCardImageUrl(option: TransportOption): string {
  const params = new URLSearchParams({
    provider: option.provider,
    vehicle: option.vehicle,
    type: option.vehicleType,
  });

  return `${getPublicBaseUrl()}/media/transport-card/${encodeURIComponent(option.id)}.png?${params.toString()}`;
}

function getPublicBaseUrl(): string {
  const publicBaseUrl =
    process.env.FORM_PUBLIC_BASE_URL ||
    process.env.PUBLIC_BASE_URL ||
    `http://localhost:${process.env.PORT || '3000'}`;

  return publicBaseUrl.replace(/\/$/, '');
}

function isPublicHttpsUrl(value?: string): value is string {
  return typeof value === 'string' && /^https:\/\//i.test(value);
}

function getSessionResultBatches(session: HotelSearchSession) {
  if (session.resultBatches?.length) {
    return session.resultBatches;
  }

  const batches = [];
  for (let index = 0; index < session.results.length; index += 3) {
    batches.push(session.results.slice(index, index + 3));
  }
  return batches;
}

function getRestaurantSessionResultBatches(session: RestaurantSearchSession) {
  if (session.resultBatches?.length) {
    return session.resultBatches;
  }

  const batches = [];
  for (let index = 0; index < session.results.length; index += 3) {
    batches.push(session.results.slice(index, index + 3));
  }
  return batches;
}

function getExcursionSessionResultBatches(session: ExcursionSearchSession) {
  if (session.resultBatches?.length) {
    return session.resultBatches;
  }

  const batches = [];
  for (let index = 0; index < session.results.length; index += 3) {
    batches.push(session.results.slice(index, index + 3));
  }
  return batches;
}

function getLogisticsSessionResultBatches(session: LogisticsSearchSession) {
  if (session.resultBatches?.length) {
    return session.resultBatches;
  }

  const batches = [];
  for (let index = 0; index < session.results.length; index += 3) {
    batches.push(session.results.slice(index, index + 3));
  }
  return batches;
}

async function replayRestaurantResults(
  userId: string,
  session: RestaurantSearchSession
): Promise<string> {
  const firstPage = session.results.slice(0, 3);
  if (firstPage.length === 0) {
    return 'I finished checking, but I did not find usable restaurant matches for this search. Please share a new location, cuisine, or budget and I will try again.';
  }

  const nextOffset = Math.min(3, session.results.length);
  await getRestaurantSearchSessionService().saveResults(
    userId,
    session.criteria,
    session.results,
    nextOffset
  );

  return restaurantSearchFlow().buildBrowseResultsPageReply(
    session.criteria,
    firstPage,
    nextOffset,
    session.results.length
  );
}

async function replayExcursionResults(
  userId: string,
  session: ExcursionSearchSession
): Promise<string> {
  const firstPage = session.results.slice(0, 3);
  if (firstPage.length === 0) {
    return 'I finished checking, but I did not find usable experience matches for this search. Please share a new destination, activity type, or budget and I will try again.';
  }

  const nextOffset = Math.min(3, session.results.length);
  await getExcursionSearchSessionService().saveResults(
    userId,
    session.criteria,
    session.results,
    nextOffset
  );

  return excursionSearchFlow().buildBrowseResultsPageReply(
    session.criteria,
    firstPage,
    nextOffset,
    session.results.length
  );
}

async function replayLogisticsResults(
  userId: string,
  session: LogisticsSearchSession
): Promise<string> {
  const firstPage = session.results.slice(0, 3);
  if (firstPage.length === 0) {
    return 'I finished checking, but I did not find usable transport matches for this search. Please share a new pickup, destination, vehicle type, or passenger count and I will try again.';
  }

  const nextOffset = Math.min(3, session.results.length);
  await getLogisticsSearchSessionService().saveResults(
    userId,
    session.criteria,
    session.results,
    nextOffset
  );

  return getLogisticsSearchFlowService().buildOptionsPageReply(
    session.criteria,
    firstPage,
    nextOffset,
    session.results.length
  );
}

function buildBookingProviderBoundaryReply(hotelName: string): string {
  return [
    `I have saved your request for ${hotelName}.`,
    '',
    'No room, rate, or reservation is confirmed yet.',
    '',
    'A fresh supplier rate recheck must pass before any booking or payment step. Booking and payment remain disabled until provider and commercial approval is complete.',
  ].join('\n');
}

function buildHotelSourcingRequestForm(criteria: HotelSearchCriteria, hotel: HotelBrowseResult): HotelRequestForm {
  return {
    destination: criteria.location ?? hotel.address ?? '',
    checkIn: criteria.checkinDate ?? '',
    checkOut: criteria.checkoutDate ?? '',
    adults: criteria.guests ?? 2,
    children: 0,
    rooms: criteria.rooms ?? 1,
    budget: criteria.budgetPerNight
      ? `${criteria.budgetPerNight.currency} ${criteria.budgetPerNight.amount} per night`
      : 'Not specified',
    starRating: criteria.starRating,
    hotelType: criteria.hotelType,
    facilities: criteria.facilities,
    bedPreference: criteria.bedPreference,
    specialOccasion: criteria.specialOccasion,
    preferredHotelName: hotel.name,
    preferredGooglePlaceId: hotel.googlePlaceId,
    sourcingStatus: 'awaiting_quote',
  };
}

function buildReservationProviderBoundaryReply(restaurantName: string, googleMapsUri?: string): string {
  return [
    'I’ve saved your restaurant selection.',
    '',
    `Selected: ${restaurantName}.`,
    googleMapsUri ? `You can view its Google Maps listing: ${googleMapsUri}` : undefined,
    '',
    'YANA does not currently have a live restaurant reservation connection, so I cannot check table availability or reserve it. Please contact the restaurant directly to confirm.',
  ].filter(Boolean).join('\n');
}

function formatBoardBasisForUser(
  boardBasis: NonNullable<HotelSearchCriteria['boardBasis']>
): string {
  const labels = {
    room_only: 'Room only',
    bnb: 'Breakfast included',
    half_board: 'Half board',
    full_board: 'Full board',
    all_inclusive: 'All inclusive',
  };

  return labels[boardBasis];
}

function getCountryFromPhoneNumber(
  phoneNumber: string
): { countryCode: string; country: string } | null {
  const digits = phoneNumber.replace(/[^\d+]/g, '');
  const countryCodes: Array<[string, string]> = [
    ['+94', 'Sri Lanka'],
    ['+91', 'India'],
    ['+44', 'the United Kingdom'],
    ['+1', 'the United States or Canada'],
    ['+61', 'Australia'],
    ['+971', 'the United Arab Emirates'],
    ['+966', 'Saudi Arabia'],
    ['+974', 'Qatar'],
    ['+965', 'Kuwait'],
    ['+65', 'Singapore'],
    ['+60', 'Malaysia'],
    ['+49', 'Germany'],
    ['+33', 'France'],
    ['+39', 'Italy'],
    ['+31', 'the Netherlands'],
  ];

  const match = countryCodes.find(([countryCode]) =>
    digits.startsWith(countryCode)
  );

  return match ? { countryCode: match[0], country: match[1] } : null;
}

function getStringParam(
  parameters: Record<string, unknown>,
  keys: string[]
): string | null {
  for (const key of keys) {
    const value = parameters[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }

  return null;
}

function getDiscoveryLocation(parameters: Record<string, unknown>, message: string): string | null {
  const fromDecision = getStringParam(parameters, ['location', 'destination', 'city', 'area']);
  if (fromDecision) return fromDecision;

  const match = message.match(
    /\b(?:in|near|around|at)\s+([A-Z][A-Za-z0-9' -]{1,45}?)(?=\s+(?:tomorrow|today|tonight|now|please|this|next|from|for|on|what|where|with|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b|[,.!?]|$)/i
  );
  const candidate = match?.[1]?.trim();
  return candidate && !/^(?:me|here|there)$/i.test(candidate) ? candidate : null;
}

function getHotelAreaFromText(message: string, awaitingArea: boolean): string | null {
  const explicitArea = message.match(/\b(?:change|update|set|move)\s+(?:(?:my|our|the)\s+)?(?:(?:hotel|stay)\s+)?(?:area|location)\s+to\s+([\p{L}\p{M}' -]{2,40})(?=[,.!?]|$)/iu)?.[1]?.trim();
  if (explicitArea) return getPendingDiscoveryLocation(explicitArea);
  const directed = getDiscoveryLocation({}, message);
  if (directed) return directed;
  const beforePreference = message.match(/^\s*([\p{L}\p{M}' -]{2,40}?)\s*,\s*(?:close|near|by|on)\b/iu)?.[1]?.trim();
  const candidate = beforePreference ?? (awaitingArea || /\btown\s*$/i.test(message)
    ? message.trim() : '');
  if (!candidate || candidate.split(/\s+/).length > 3 ||
      /\b(?:next|weekend|tomorrow|today|tonight|date|night|november|december|january|february|march|april|may|june|july|august|september|october|colonial|pool|beach|hotel|stay|wife|husband|done|complete|completed|submitted|resume|continue|help|plan|yes|no|thanks)\b/i.test(candidate)) {
    return null;
  }
  return getPendingDiscoveryLocation(candidate);
}

function safeHotelDiscoveryReply(reply: string | undefined, previousArea?: string, currentArea?: string): string | null {
  const text = reply?.trim();
  if (!text || text.length > 500 ||
      /\b(?:form|book(?:ing|ed)?|reserv(?:e|ation)|payment|paid|confirmed|availability|available|prices?|check.?in|check.?out|guests?|rooms?)\b/i.test(text) ||
      (currentArea && /\b(?:which|what)\s+(?:town|area|location)\b|\bwhere\s+(?:would|should|do)\s+you\s+(?:like|want|stay)\b/i.test(text)) ||
      (previousArea && currentArea && previousArea.toLowerCase() !== currentArea.toLowerCase() &&
        text.toLowerCase().includes(previousArea.toLowerCase()))) {
    return null;
  }
  return text;
}

async function getRecentTripArea(userId: string): Promise<string | null> {
  const history: Array<{ role: 'user' | 'assistant'; content: string }> =
    await new MessageRepository().findRecentByTraveller(userId, 12).catch(() => []);
  let lastReset = -1;
  history.forEach((turn, index) => {
    if (turn.role === 'user' && isResetCue(turn.content)) lastReset = index;
  });
  for (const turn of history.slice(lastReset + 1).reverse()) {
    if (turn.role !== 'user') continue;
    const match = turn.content.match(
      /\b(?:coming|going|travell?ing|visiting|arriving|staying)\s+(?:to|in)\s+([\p{L}\p{M}' -]{2,45}?)(?=\s+(?:with|for|on|and|next|this)\b|[,.!?]|$)/iu
    );
    const area = match?.[1]?.trim();
    if (area && !/^(?:sri lanka|lk)$/i.test(area)) return area.replace(/\b\p{L}/gu, (letter) => letter.toUpperCase());
  }
  return null;
}

function getPendingDiscoveryLocation(message: string): string | null {
  const cleaned = message.trim().replace(/^[\s,.!?]+|[\s,.!?]+$/g, '');
  if (!cleaned || cleaned.length > 60 || !/^[\p{L}\p{M}' -]+$/u.test(cleaned)) return null;
  if (/\b(?:restaurant|resturant|resturants|dining|activities?|attractions?|hotel|transport|food|things to do)\b/i.test(cleaned)) {
    return null;
  }

  const normalized = cleaned.toLowerCase().replace(/\s+/g, ' ');
  const aliases: Record<string, string> = {
    collombo: 'Colombo',
    colombo: 'Colombo',
  };
  return aliases[normalized] ?? cleaned.replace(/\b\p{L}/gu, (letter) => letter.toUpperCase());
}

export function toTwiml(reply: TwilioReply): string {
  const messages =
    typeof reply === 'string'
      ? splitWhatsAppText(reply).map((part) => `<Message>${escapeXml(part)}</Message>`)
      : reply.flatMap((message) => {
          const bodyParts = splitWhatsAppText(message.body);
          return bodyParts.map((body, index) => {
          const parts = [
            '<Message>',
              `<Body>${escapeXml(body)}</Body>`,
              index === 0 && message.mediaUrl ? `<Media>${escapeXml(message.mediaUrl)}</Media>` : undefined,
            '</Message>',
          ].filter((part): part is string => typeof part === 'string');

          return parts.join('');
          });
        });

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Response>',
    ...messages,
    '</Response>',
  ].join('');
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}
