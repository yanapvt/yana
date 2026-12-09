import { beforeEach, describe, expect, it, vi } from 'vitest';

describe('MetaWhatsAppOutboundService', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();

    process.env.NODE_ENV = 'test';
    process.env.WHATSAPP_PROVIDER = 'meta';
    process.env.META_WHATSAPP_ACCESS_TOKEN = 'test-meta-token';
    process.env.META_WHATSAPP_PHONE_NUMBER_ID = '123456789';
    process.env.META_WHATSAPP_VERIFY_TOKEN = 'test-verify-token';
    process.env.META_WHATSAPP_API_VERSION = 'v20.0';
    process.env.TRANSCRIPTION_MODEL = 'whisper-large-v3-turbo';
  });

  it('does not send a late text reply after its workflow is invalidated', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { MetaWhatsAppOutboundService } = await import('./MetaWhatsAppOutboundService.js');
    expect(await new MetaWhatsAppOutboundService().sendWhatsAppReply('whatsapp:+94777269221', 'Old result', {
      shouldContinue: () => false,
    })).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('stops a split reply after its workflow changes', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => '' });
    vi.stubGlobal('fetch', fetchMock);
    const { MetaWhatsAppOutboundService } = await import('./MetaWhatsAppOutboundService.js');
    const shouldContinue = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(true)
      .mockResolvedValue(false);
    expect(await new MetaWhatsAppOutboundService().sendWhatsAppReply(
      'whatsapp:+94777269221', 'A'.repeat(4000), { shouldContinue }
    )).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends image result cards as a Meta carousel with book and details quick replies', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => '',
    });
    vi.stubGlobal('fetch', fetchMock);

    const { MetaWhatsAppOutboundService } = await import('./MetaWhatsAppOutboundService.js');
    const issue = vi.fn(async (_userId: string, resultId: string) =>
      ({ request: `signed-request-${resultId}`, details: `signed-details-${resultId}` }));
    const service = new MetaWhatsAppOutboundService(issue);

    const sent = await service.sendWhatsAppMessages('whatsapp:+94 77 726 9221', [
      {
        body: 'I found these hotel matches for Kandy.\nReply "next" or "more" for more options.',
      },
      {
        body: [
          '1. Hotel One',
          'Rating: 4.8/5 (120 reviews)',
          'Why Yana picked it: Great location near the lake with strong reviews and a useful distance signal for a short Kandy stay.',
          'Smart view: https://example.com/places/smart/one',
          'View on Google Maps: https://example.com/place/one',
          'Book now: reply book 1',
          'More info: reply details 1',
        ].join('\n'),
        mediaUrl: 'https://example.com/hotel-one.jpg',
        resultId: 'hotel-one',
      },
      {
        body: [
          '2. Hotel Two',
          'Rating: 4.7/5 (98 reviews)',
          'Why Yana picked it: Strong reviews and family friendly.',
          'View on Google Maps: https://example.com/place/two',
          'Book now: reply book 2',
          'More info: reply details 2',
        ].join('\n'),
        mediaUrl: 'https://example.com/hotel-two.jpg',
        resultId: 'hotel-two',
      },
    ]);

    expect(sent).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://graph.facebook.com/v20.0/123456789/messages',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer test-meta-token',
          'Content-Type': 'application/json',
        }),
      })
    );

    const request = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const payload = JSON.parse(String(request.body));
    expect(payload.to).toBe('94777269221');
    expect(payload.type).toBe('interactive');
    expect(payload.interactive.type).toBe('carousel');
    expect(payload.interactive.action.cards).toHaveLength(2);
    expect(payload.interactive.action.cards[0].header.image.link).toBe(
      'https://example.com/hotel-one.jpg'
    );
    expect(payload.interactive.action.cards[0].action.buttons).toEqual([
      { type: 'quick_reply', quick_reply: { id: 'signed-request-hotel-one', title: 'Choose' } },
      { type: 'quick_reply', quick_reply: { id: 'signed-details-hotel-one', title: 'Details' } },
    ]);
    expect(payload.interactive.action.cards[1].action.buttons).toEqual([
      { type: 'quick_reply', quick_reply: { id: 'signed-request-hotel-two', title: 'Choose' } },
      { type: 'quick_reply', quick_reply: { id: 'signed-details-hotel-two', title: 'Details' } },
    ]);
    expect(payload.interactive.action.cards[0].body.text).toContain('1. Hotel One');
    expect(payload.interactive.action.cards[0].body.text).toContain('⭐ 4.8/5');
    expect(payload.interactive.action.cards[0].body.text).toContain('✨ Strong reviews + location');
    expect(payload.interactive.action.cards[0].body.text).not.toContain('View on Google Maps');
    expect(payload.interactive.action.cards[0].body.text).not.toContain('Smart view');
    expect(payload.interactive.action.cards[0].body.text).not.toContain('Book now');
    expect(payload.interactive.action.cards[0].body.text.length).toBeLessThan(160);
    expect(payload.interactive.action.cards[1].body.text.length).toBeLessThan(160);
  });

  it('renders transport cards as unconfirmed quote requests in Meta', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => '',
    });
    vi.stubGlobal('fetch', fetchMock);

    const { MetaWhatsAppOutboundService } = await import('./MetaWhatsAppOutboundService.js');
    const service = new MetaWhatsAppOutboundService(async (_userId, resultId) =>
      ({ request: `signed-request-${resultId}`, details: `signed-details-${resultId}` }));
    const transportCard = (number: number) => ({
      body: [
        `${number}. Van transfer request`,
        'Status: request option only — not live inventory or a confirmed quote',
        'Vehicle: Van transfer',
        'Quote status: Not quoted; an operator must confirm price',
        'Suggested capacity: 7 (operator must confirm fit)',
        'Duration status: Not estimated; operator must confirm route time',
        `Request operator quote: reply book ${number}`,
        `More info: reply details ${number}`,
      ].join('\n'),
      mediaUrl: `https://example.com/transport-${number}.jpg`,
      resultId: `transport-${number}`,
    });

    const sent = await service.sendWhatsAppMessages('whatsapp:+94777269221', [
      { body: 'These are illustrative request options, not live provider inventory.' },
      transportCard(1),
      transportCard(2),
    ]);

    expect(sent).toBe(true);
    const request = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const payload = JSON.parse(String(request.body));
    const firstCard = payload.interactive.action.cards[0];
    expect(firstCard.action.buttons[0]).toEqual({
      type: 'quick_reply',
      quick_reply: { id: 'signed-request-transport-1', title: 'Request Quote' },
    });
    expect(firstCard.body.text).toContain('request option only');
    expect(firstCard.body.text).toContain('💬 Not quoted');
    expect(firstCard.body.text).not.toMatch(/rating|book now/i);
  });

  it('uses a labelled social URL button on a carousel card when Google supplied a social profile', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => '' });
    vi.stubGlobal('fetch', fetchMock);
    const { MetaWhatsAppOutboundService } = await import('./MetaWhatsAppOutboundService.js');
    const service = new MetaWhatsAppOutboundService(async (_userId, resultId) =>
      ({ request: `signed-request-${resultId}`, details: `signed-details-${resultId}` }));

    await service.sendWhatsAppMessages('whatsapp:+94777269221', [
      { body: 'I found these restaurant matches.' },
      {
        body: '🍽️ *1. Social Cafe*\nℹ️ Discovery suggestion only — contact the restaurant directly.\nℹ️ More info: reply *details 1*',
        mediaUrl: 'https://images.example/cafe-one.jpg',
        resultId: 'cafe-one',
        socialLinks: [{ platform: 'instagram', url: 'https://www.instagram.com/socialcafe/' }],
      },
      {
        body: '🍽️ *2. Other Cafe*\nℹ️ Discovery suggestion only — contact the restaurant directly.\nℹ️ More info: reply *details 2*',
        mediaUrl: 'https://images.example/cafe-two.jpg',
        resultId: 'cafe-two',
        socialLinks: [{ platform: 'facebook', url: 'https://www.facebook.com/othercafe/' }],
      },
    ]);

    const payload = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body));
    expect(payload.interactive.action.cards[0].action.buttons).toEqual([
      { type: 'quick_reply', quick_reply: { id: 'signed-details-cafe-one', title: 'Details' } },
      { type: 'url', url: { link: 'https://www.instagram.com/socialcafe/', title: '📷 Instagram' } },
    ]);
    expect(payload.interactive.action.cards[1].action.buttons[1]).toEqual({
      type: 'url',
      url: { link: 'https://www.facebook.com/othercafe/', title: '🔵 Facebook' },
    });
  });

  it('falls back to text rather than sending unbound Meta carousel action IDs', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => '' });
    vi.stubGlobal('fetch', fetchMock);
    const { MetaWhatsAppOutboundService } = await import('./MetaWhatsAppOutboundService.js');
    const service = new MetaWhatsAppOutboundService(async () => null);
    await service.sendWhatsAppMessages('whatsapp:+94777269221', [
      { body: 'Results' },
      { body: '1. Place One', mediaUrl: 'https://images.example/one.jpg', resultId: 'one' },
      { body: '2. Place Two', mediaUrl: 'https://images.example/two.jpg', resultId: 'two' },
    ]);
    expect(fetchMock).toHaveBeenCalled();
    for (const [, init] of fetchMock.mock.calls) {
      const payload = JSON.parse(String((init as RequestInit).body));
      expect(payload.type).not.toBe('interactive');
    }
  });

  it('sends a single result as native Meta reply buttons with server-bound action IDs', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => '' });
    vi.stubGlobal('fetch', fetchMock);
    const { MetaWhatsAppOutboundService } = await import('./MetaWhatsAppOutboundService.js');
    const issue = vi.fn(async (_userId: string, resultId: string) => ({
      request: `signed-request-${resultId}`, details: `signed-details-${resultId}`,
    }));
    const service = new MetaWhatsAppOutboundService(issue);

    const sent = await service.sendWhatsAppMessages('whatsapp:+94777269221', [{
      body: [
        '🍽️ 1. SunsetBlu',
        '⭐ Rating: 4.6/5 (1238 reviews)',
        '📍 Location: Lotus Road, Colombo',
        'Smart view: https://example.com/smart/one',
        'ℹ️ Discovery suggestion only — YANA cannot check table availability.',
        'ℹ️ More info: reply details 1',
      ].join('\n'),
      resultId: 'sunsetblu',
    }]);

    expect(sent).toBe(true);
    expect(issue).toHaveBeenCalledWith('whatsapp:+94777269221', 'sunsetblu');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body));
    expect(payload.type).toBe('interactive');
    expect(payload.interactive.type).toBe('button');
    expect(payload.interactive.action.buttons).toEqual([
      { type: 'reply', reply: { id: 'signed-details-sunsetblu', title: 'Details' } },
    ]);
    expect(payload.interactive.body.text).toContain('SunsetBlu');
    expect(payload.interactive.body.text).not.toContain('Smart view');
    expect(payload.interactive.body.text).not.toContain('reply details 1');
  });

  it('adds a bound Smart View URL action to a Meta result card', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => '' });
    vi.stubGlobal('fetch', fetchMock);
    const { MetaWhatsAppOutboundService } = await import('./MetaWhatsAppOutboundService.js');
    const service = new MetaWhatsAppOutboundService(async (_userId, resultId) => ({
      request: `signed-request-${resultId}`, details: `signed-details-${resultId}`,
    }));

    await service.sendWhatsAppMessages('whatsapp:+94777269221', [{
      body: [
        '🍽️ 1. SunsetBlu',
        'Smart view: https://forms.example/places/smart/sunsetblu?selection=server-bound-token',
        'ℹ️ Discovery suggestion only — details are not a reservation.',
      ].join('\n'),
      resultId: 'sunsetblu',
    }]);

    const payload = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body));
    expect(payload.interactive.action.buttons).toEqual([
      { type: 'reply', reply: { id: 'signed-details-sunsetblu', title: 'Details' } },
    ]);
    expect(payload.interactive.body.text).toContain(
      'Smart view: https://forms.example/places/smart/sunsetblu?selection=server-bound-token'
    );
    expect(payload.interactive.action.buttons.some((button: { type: string }) => button.type === 'url')).toBe(false);
  });

  it('sends a no-image result batch as individual native buttons after its intro', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => '' });
    vi.stubGlobal('fetch', fetchMock);
    const { MetaWhatsAppOutboundService } = await import('./MetaWhatsAppOutboundService.js');
    const service = new MetaWhatsAppOutboundService(async (_userId, resultId) => ({
      request: `signed-request-${resultId}`, details: `signed-details-${resultId}`,
    }));

    expect(await service.sendWhatsAppMessages('whatsapp:+94777269221', [
      { body: 'I found two options.' },
      { body: '1. Hotel One\nRating: 4.8/5', resultId: 'hotel-one' },
      { body: '2. Hotel Two\nRating: 4.6/5', resultId: 'hotel-two' },
    ])).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const payloads = fetchMock.mock.calls.map(([, init]) =>
      JSON.parse(String((init as RequestInit).body)));
    expect(payloads[0].type).toBe('text');
    expect(payloads.slice(1).map(payload => payload.interactive.type)).toEqual(['button', 'button']);
    expect(payloads[1].interactive.action.buttons).toEqual([
      { type: 'reply', reply: { id: 'signed-request-hotel-one', title: 'Choose' } },
      { type: 'reply', reply: { id: 'signed-details-hotel-one', title: 'Details' } },
    ]);
    expect(payloads[2].interactive.action.buttons[0].reply.id).toBe('signed-request-hotel-two');
  });

  it('uses the text fallback when the current result cannot receive a bound action identity', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => '' });
    vi.stubGlobal('fetch', fetchMock);
    const { MetaWhatsAppOutboundService } = await import('./MetaWhatsAppOutboundService.js');
    const service = new MetaWhatsAppOutboundService(async () => null);
    await service.sendWhatsAppMessages('whatsapp:+94777269221', [
      { body: '1. Place One', resultId: 'place-one' },
    ]);
    expect(fetchMock).toHaveBeenCalled();
    for (const [, init] of fetchMock.mock.calls) {
      expect(JSON.parse(String((init as RequestInit).body)).type).not.toBe('interactive');
    }
  });

  it('stops sending the result batch when the conversation becomes stale', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => '' });
    vi.stubGlobal('fetch', fetchMock);
    const { MetaWhatsAppOutboundService } = await import('./MetaWhatsAppOutboundService.js');
    const service = new MetaWhatsAppOutboundService(async (_userId, resultId) => ({
      request: `signed-request-${resultId}`, details: `signed-details-${resultId}`,
    }));
    const shouldContinue = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await service.sendWhatsAppMessages('whatsapp:+94777269221', [
      { body: '1. Place One', resultId: 'place-one' },
      { body: '2. Place Two', resultId: 'place-two' },
    ], { shouldContinue })).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('renders pending workflow confirmation as Meta buttons with opaque server-issued identities', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ messages: [{ id: 'wamid.out' }] }),
      text: async () => '' });
    vi.stubGlobal('fetch', fetchMock);
    const { MetaWhatsAppOutboundService } = await import('./MetaWhatsAppOutboundService.js');
    const accepted = vi.fn();
    const sent = await new MetaWhatsAppOutboundService().sendWhatsAppReply(
      'whatsapp:+94777269221', 'I have kept your restaurant request unchanged. Would you like me to switch to a ride request?', {
        pendingSwitchButtons: { confirm: 'yana2.signed-confirm', decline: 'yana2.signed-decline' },
        onProviderAccepted: accepted,
      });
    expect(sent).toBe(true);
    const payload = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body));
    expect(payload.type).toBe('interactive');
    expect(payload.interactive.type).toBe('button');
    expect(payload.interactive.action.buttons).toEqual([
      { type: 'reply', reply: { id: 'yana2.signed-confirm', title: 'Yes, switch' } },
      { type: 'reply', reply: { id: 'yana2.signed-decline', title: 'Keep current' } },
    ]);
    expect(accepted).toHaveBeenCalledWith('wamid.out');
  });

  it('sends the published restaurant preference flow with bounded prefill data', async () => {
    process.env.META_WHATSAPP_RESTAURANT_FLOW_ID = 'published-flow-123';
    vi.resetModules();
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => '' });
    vi.stubGlobal('fetch', fetchMock);
    const { MetaWhatsAppOutboundService } = await import('./MetaWhatsAppOutboundService.js');

    const sent = await new MetaWhatsAppOutboundService().sendRestaurantPreferenceFlow(
      'whatsapp:+94777269221',
      {
        flowToken: 'opaque-form-token',
        location: 'Moratuwa',
        dietaryRestrictions: 'Vegetarian',
      }
    );

    expect(sent).toBe(true);
    const request = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const payload = JSON.parse(String(request.body));
    expect(payload.interactive.type).toBe('flow');
    expect(payload.interactive.action.parameters).toMatchObject({
      flow_id: 'published-flow-123',
      flow_token: 'opaque-form-token',
      flow_action: 'navigate',
      flow_action_payload: {
        screen: 'RESTAURANT_PREFERENCES',
        data: { location: 'Moratuwa', dietary_restrictions: 'Vegetarian' },
      },
    });
  });
});
