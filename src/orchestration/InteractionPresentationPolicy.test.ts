import { describe, expect, it } from 'vitest';
import { chooseInteractionPresentation } from './InteractionPresentationPolicy.js';

describe('channel-aware interaction presentation policy', () => {
  it('keeps open-ended WhatsApp messages conversational', () => {
    expect(chooseInteractionPresentation({ event: { channel: 'whatsapp_twilio', eventType: 'text', metadata: {} } }))
      .toBe('conversation');
  });

  it('uses text choices for WhatsApp clarification instead of assuming buttons exist', () => {
    expect(chooseInteractionPresentation({ event: { channel: 'whatsapp_openwa', eventType: 'text', metadata: {} },
      ui: { mode: 'clarification' } as any })).toBe('whatsapp_text_choice');
  });

  it('selects only the implemented Meta restaurant Flow for its Flow reply', () => {
    expect(chooseInteractionPresentation({ event: { channel: 'whatsapp_meta', eventType: 'interactive',
      metadata: { interactionType: 'flow_reply' } } })).toBe('meta_restaurant_flow');
  });

  it('routes website search and itinerary work to their existing structured surfaces', () => {
    expect(chooseInteractionPresentation({ event: { channel: 'website_ui', eventType: 'ui_action', metadata: {} },
      ui: { mode: 'search_editor' } as any })).toBe('website_search_editor');
    expect(chooseInteractionPresentation({ event: { channel: 'website_ui', eventType: 'ui_selection', metadata: {} } }))
      .toBe('website_itinerary_workspace');
  });
});
