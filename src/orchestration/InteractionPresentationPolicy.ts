import type { CanonicalConversationEvent } from '../types/core.js';
import type { SemanticUI } from './SemanticUI.js';

export type InteractionPresentation =
  | 'conversation'
  | 'whatsapp_text_choice'
  | 'meta_restaurant_flow'
  | 'meta_result_cards'
  | 'website_form'
  | 'website_search_editor'
  | 'website_itinerary_workspace';

/**
 * Maps validated state to a renderer the channel can actually deliver.
 * This function does not interpret intent, authorize an operation, or mutate
 * state; CORE and the ControlPlane remain the only owners of those decisions.
 */
export function chooseInteractionPresentation(input: {
  event: Pick<CanonicalConversationEvent, 'channel' | 'eventType' | 'metadata'>;
  ui?: SemanticUI;
  hasResultCards?: boolean;
}): InteractionPresentation {
  const { event, ui } = input;
  if (event.channel === 'website_form' && event.eventType === 'form_submission') return 'website_form';
  if (event.channel === 'website_ui' && event.eventType === 'ui_selection') return 'website_itinerary_workspace';
  if (event.channel === 'website_ui' && ui?.mode === 'search_editor') return 'website_search_editor';
  if (event.channel === 'website_ui' && ui?.mode === 'itinerary_editor') return 'website_itinerary_workspace';
  if (event.channel === 'whatsapp_meta' && event.eventType === 'interactive' &&
      event.metadata.interactionType === 'flow_reply') return 'meta_restaurant_flow';
  if (event.channel === 'whatsapp_meta' && input.hasResultCards) return 'meta_result_cards';
  if (event.channel.startsWith('whatsapp_') &&
      (ui?.mode === 'clarification' || ui?.mode === 'confirmation')) return 'whatsapp_text_choice';
  return 'conversation';
}
