import { z } from 'zod';
import type { OrchestrationFlow } from './Orchestrator.js';
import { SchemaEngine } from '../services/SchemaEngine.js';
import { memoryCandidateSchema } from './TravellerMemory.js';

const text = z.string().trim().min(1).max(500);
const count = z.number().int().min(1).max(100);
export const travelDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(
  (value) => !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value,
  'Invalid calendar date'
);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const fields: Record<string, z.ZodTypeAny> = {
  location: text, destination: text, pickupLocation: text, checkinDate: travelDate, checkoutDate: travelDate,
  pickupDate: travelDate, pickupTime: time, diningDate: travelDate, diningTime: time,
  arrivalDate: travelDate, departureDate: travelDate, preferredDate: travelDate, preferredTime: time,
  guests: count, adults: count, children: z.number().int().min(0).max(50), rooms: count, passengers: count,
  durationNights: count,
  boardBasis: z.enum(['room_only', 'bnb', 'half_board', 'full_board', 'all_inclusive']),
  budgetPerNight: z.object({ amount: z.number().positive().finite(), currency: z.string().regex(/^[A-Z]{3}$/) }).strict(),
  interests: z.array(text).max(20),
  destinationPlaceId: text,
  destinationAddress: text,
  destinationName: text,
};
export const WORKFLOW_DEFINITIONS = {
  hotel: { schema: 'search_hotels', required: ['location', 'checkinDate', 'checkoutDate', 'guests'], discoveryRequired: ['location'], providerSearchRequired: ['location'], requestRequired: ['location', 'checkinDate', 'checkoutDate', 'guests', 'rooms'],
    fields: ['location', 'checkinDate', 'checkoutDate', 'guests', 'rooms', 'durationNights', 'boardBasis', 'budgetPerNight', 'starRating', 'hotelType', 'facilities', 'bedPreference', 'specialOccasion', 'additionalPreferences'] },
  restaurant: { schema: 'search_restaurants', required: ['location'], discoveryRequired: ['location'], providerSearchRequired: ['location'], requestRequired: ['location', 'diningDate', 'diningTime', 'guests', 'priceRange'],
    fields: ['location', 'diningDate', 'diningTime', 'guests', 'cuisine', 'priceRange', 'diningStyle', 'dietaryRequirements', 'allergies', 'indoorOutdoor', 'specialOccasion', 'seatingPreference', 'additionalPreferences'] },
  excursion: { schema: 'search_excursions', required: ['destination'], discoveryRequired: ['destination'], providerSearchRequired: ['destination'], requestRequired: ['destination', 'preferredDate', 'preferredTime', 'guests', 'budget'],
    fields: ['destination', 'preferredDate', 'preferredTime', 'guests', 'category', 'tourType', 'budget', 'duration', 'fitnessLevel', 'activityType', 'experienceCategory', 'additionalPreferences'] },
  logistics: { schema: 'search_transport', required: ['pickupLocation', 'destination', 'pickupDate', 'passengers'], discoveryRequired: [], providerSearchRequired: ['pickupLocation', 'destination', 'pickupDate', 'pickupTime', 'passengers'], requestRequired: ['pickupLocation', 'destination', 'pickupDate', 'pickupTime', 'passengers'],
    fields: ['pickupLocation', 'destination', 'destinationPlaceId', 'destinationAddress', 'destinationName', 'pickupDate', 'pickupTime', 'passengers', 'vehicleType', 'luggage', 'childSeatsRequired', 'accessibility', 'journeyType', 'preferredProvider', 'specialRequirements', 'flightNumber', 'budget', 'additionalPreferences'] },
  itinerary: { schema: 'plan_itinerary', required: ['arrivalDate', 'departureDate', 'adults'], discoveryRequired: [], providerSearchRequired: ['arrivalDate', 'arrivalTime', 'departureDate', 'departureTime', 'adults', 'budget', 'travelStyle'], requestRequired: ['arrivalDate', 'arrivalTime', 'departureDate', 'departureTime', 'adults', 'budget', 'travelStyle'],
    fields: ['arrivalAirport', 'arrivalDate', 'arrivalTime', 'departureAirport', 'departureDate', 'departureTime', 'adults', 'children', 'childAges', 'budget', 'accommodationStyle', 'travelStyle', 'interests', 'preferredTransport', 'walkingPreference', 'specialRequirements', 'additionalPreferences'] },
} as const;
export type ServiceFlow = keyof typeof WORKFLOW_DEFINITIONS;
export const WORKFLOW_SCHEMA_VERSION = '1.0';
export function workflow(flow: OrchestrationFlow) {
  return flow in WORKFLOW_DEFINITIONS ? WORKFLOW_DEFINITIONS[flow as ServiceFlow] : undefined;
}
export type WorkflowActionStage = 'discovery' | 'provider_search' | 'booking' | 'confirmation';
/** Booking forms and provider confirmations retain their own deterministic validators. */
export function requiredFieldsForAction(flow: OrchestrationFlow, stage: WorkflowActionStage): readonly string[] {
  const definition = workflow(flow);
  if (!definition || stage === 'confirmation') return [];
  if (stage === 'discovery') return definition.discoveryRequired;
  if (stage === 'provider_search') return definition.providerSearchRequired;
  return definition.requestRequired;
}
const normalize = (field: string) => field.replace(/[_-]/g, '').toLowerCase();
export function canonicalField(flow: OrchestrationFlow, field: string): string | undefined {
  const aliases: Record<string, string> = flow === 'logistics'
    ? { dropofflocation: 'destination', date: 'pickupDate', time: 'pickupTime' }
    : flow === 'hotel' ? { destination: 'location', city: 'location', checkin: 'checkinDate', checkout: 'checkoutDate', mealplan: 'boardBasis' }
    : flow === 'excursion' ? { location: 'destination', city: 'destination' } : flow === 'restaurant'
      ? { destination: 'location', city: 'location', occasion: 'specialOccasion',
          preference: 'additionalPreferences', atmosphere: 'diningStyle' } : {};
  return aliases[normalize(field)] ?? workflow(flow)?.fields.find((key) => normalize(key) === normalize(field));
}
export function validateCriteria(flow: OrchestrationFlow, input: Record<string, unknown>, strict = true): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(input)) {
    if (value === undefined) continue;
    const key = canonicalField(flow, field);
    if (!key) { if (strict) throw new Error('Unapproved workflow field'); else continue; }
    const parsed = (fields[key] ?? (key.endsWith('Time') ? time : text)).safeParse(value);
    if (!parsed.success) { if (strict) throw new Error('Invalid workflow value'); else continue; }
    if (key in result && JSON.stringify(result[key]) !== JSON.stringify(parsed.data)) throw new Error('Conflicting field aliases');
    result[key] = parsed.data;
  }
  for (const [start, end] of [['checkinDate', 'checkoutDate'], ['arrivalDate', 'departureDate']]) {
    if (typeof result[start] === 'string' && typeof result[end] === 'string' && result[end] <= result[start]) {
      if (strict) throw new Error('Invalid date order');
      delete result[end];
    }
  }
  return result;
}
export function missingFields(flow: OrchestrationFlow, input: Record<string, unknown>, required?: readonly string[]): string[] {
  const values = validateCriteria(flow, input, false);
  const definition = workflow(flow);
  return new SchemaEngine().getMissingFields({ schemaName: definition?.schema ?? flow, version: WORKFLOW_SCHEMA_VERSION,
    requiredFields: [...(required ?? definition?.required ?? [])], optionalFields: [], fields: {} }, values);
}

export const decisionOutputSchema = z.object({
  structuredOperation: z.discriminatedUnion('action', [
    z.object({ action: z.literal('update_draft'), workflow: z.enum(['hotel', 'restaurant', 'excursion', 'logistics']),
      workflowId: z.string().min(1).max(100), expectedRevision: z.number().int().nonnegative(), fields: z.record(z.unknown()) }).strict(),
    z.object({ action: z.literal('submit_form'), formType: z.enum(['profile', 'hotel', 'restaurant', 'excursion', 'logistics', 'itinerary', 'excursion_booking', 'logistics_booking']),
      workflowId: z.string().min(1).max(100).nullable(), expectedRevision: z.number().int().nonnegative().nullable(),
      payloadDigest: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
    z.object({ action: z.literal('edit_itinerary'), workflowId: z.string().min(1).max(100),
      expectedRevision: z.number().int().nonnegative(), command: z.record(z.unknown()) }).strict(),
    z.object({ action: z.literal('workflow_transition'), operation: z.enum(['create', 'switch', 'pause', 'resume', 'update']),
      intent: z.string().min(1).max(80),
      source: z.object({ workflow: z.enum(['hotel', 'restaurant', 'excursion', 'logistics', 'itinerary']),
        id: z.string().min(1).max(100), expectedRevision: z.number().int().nonnegative(),
        expectedLifecycleStatus: z.enum(['active', 'paused']) }).strict().nullable(),
      target: z.object({ workflow: z.enum(['hotel', 'restaurant', 'excursion', 'logistics', 'itinerary']),
        id: z.string().min(1).max(100).nullable(), expectedRevision: z.number().int().nonnegative().nullable(),
        expectedLifecycleStatus: z.enum(['absent', 'active', 'paused']) }).strict().nullable(),
      criteria: z.record(z.unknown()),
      destinationUpdate: z.object({ action: z.enum(['set', 'compare', 'clear']), destinations: z.array(text).max(2) }).strict().optional(),
    }).strict(),
  ]).optional(),
  contractVersion: z.literal('2.0').default('2.0'),
  responseText: z.string().trim().max(4096).default(''),
  knowledgeRequest: z.object({ destinations: z.array(z.string().trim().min(1).max(80)).min(1).max(2),
    topics: z.array(z.string().trim().min(1).max(80)).max(3),
    informationNeed: z.string().trim().min(1).max(200),
    contextAction: z.enum(['set', 'compare', 'reference', 'none']).optional() }).strict().optional(),
  destinationUpdate: z.object({ action: z.enum(['set', 'compare', 'clear']),
    destinations: z.array(z.string().trim().min(1).max(80)).max(2) }).strict().optional(),
  intent: z.string().min(1).max(80), parameters: z.record(z.unknown()).default({}),
  intentConfidence: z.number().finite().min(0).max(1).optional(),
  ambiguity: z.object({
    isAmbiguous: z.boolean(), alternatives: z.array(z.string().min(1).max(80)).max(5),
    reason: z.string().trim().max(500).optional(),
  }).strict().default({ isAmbiguous: false, alternatives: [] }),
  clarificationRequired: z.boolean().default(false),
  clarificationQuestion: z.string().trim().min(1).max(500).optional(),
  followUpQuestion: z.object({ text: z.string().trim().min(1).max(500),
    expectedAnswerType: z.string().trim().min(1).max(80).optional() }).strict().optional(),
  fieldUpdates: z.record(z.unknown()).default({}),
  memoryCandidates: z.array(memoryCandidateSchema).max(12).default([]),
  missingFields: z.array(z.string().min(1).max(80)).max(30).default([]),
  taskTransition: z.enum(['continue', 'pause', 'resume', 'switch', 'none']).default('none'),
  recommendedSchema: z.string().min(1).max(80).optional(),
  uiRecommendation: z.object({
    mode: z.enum(['chat_reply', 'clarification', 'clarification_form', 'results_list', 'search_editor', 'itinerary_editor', 'confirmation']),
    schemaId: z.string().min(1).max(80).optional(),
  }).strict().optional(),
  proposedAction: z.object({
    // Proposals are advisory. Do not let arbitrary tool names, transaction
    // identifiers, or unvalidated criteria cross this boundary.
    name: z.enum(['none', 'search', 'open_form', 'handoff']),
    arguments: z.object({ schemaId: z.string().min(1).max(80).optional() }).strict().default({}),
  }).strict().optional(),
  unresolvedQuestions: z.array(z.string().trim().min(1).max(500)).max(10).default([]),
  suggestedAction: z.enum(['none', 'ask_missing', 'execute_tool', 'clarify', 'handoff']).default('none'),
  confidence: z.number().finite().min(0).max(1), reasoning: z.string().max(1000).optional(),
}).strict().superRefine((value, context) => {
  if (/\b(?:i(?:'ve| have)?|we(?:'ve| have)?)\s+(?:already\s+)?(?:booked|reserved|charged|paid|confirmed\s+(?:your|the)\s+(?:booking|reservation|payment))\b|\b(?:your|the)\s+(?:booking|reservation|payment|charge|room|hotel|stay|table|ride)\s+(?:is|was|has been)\s+(?:confirmed|booked|reserved|completed|successful|processed|paid)\b|\b(?:booking|reservation|payment)\s+(?:confirmed|complete|completed|successful)\b/i.test(value.responseText)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['responseText'], message: 'Unverified transaction outcome' });
  }
  if (value.intentConfidence !== undefined && Math.abs(value.intentConfidence - value.confidence) > 0.001) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['intentConfidence'], message: 'Confidence fields must agree' });
  }
  if ((value.clarificationRequired || value.ambiguity.isAmbiguous) && !value.clarificationQuestion) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['clarificationQuestion'], message: 'Clarification question required' });
  }
  const allowedSchemas = new Set([...Object.values(WORKFLOW_DEFINITIONS).map((item) => item.schema), 'general_inquiry']);
  if (value.recommendedSchema && !allowedSchemas.has(value.recommendedSchema)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['recommendedSchema'], message: 'Unregistered schema' });
  }
  if (value.uiRecommendation?.schemaId && !allowedSchemas.has(value.uiRecommendation.schemaId)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['uiRecommendation', 'schemaId'], message: 'Unregistered UI schema' });
  }
  if (value.proposedAction?.arguments.schemaId && !allowedSchemas.has(value.proposedAction.arguments.schemaId)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['proposedAction', 'arguments', 'schemaId'], message: 'Unregistered action schema' });
  }
});
