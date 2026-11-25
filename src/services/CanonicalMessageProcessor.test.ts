import { describe, expect, it, vi } from 'vitest';
import { createInboundConversationEvent, createWebsiteConversationEvent } from '../orchestration/CanonicalConversationEvent.js';
import { getConversationControlPlane } from '../orchestration/ConversationControlPlane.js';
import { CanonicalMessageProcessor, getCanonicalMessageProcessor } from './CanonicalMessageProcessor.js';
import { LLMServiceError } from './LLMService.js';

vi.mock('./WorkflowLockService.js', () => ({
  withWorkflowLock: async (_userId: string, operation: () => Promise<unknown>) => operation(),
}));

describe('CanonicalMessageProcessor', () => {
  it('uses the explicitly injected control plane for acceptance and interpretation', async () => {
    const event = createWebsiteConversationEvent({ sourceEventId: 'injected-cp', correlationId: 'corr-injected-cp',
      userId: 'whatsapp:+94770000002', channel: 'website_ui', eventType: 'text',
      payload: { content: { type: 'text', body: 'hello' } } });
    const semantic = { decision: { action: 'answer_general_question' } } as any;
    const controlPlane = {
      acceptEvent: vi.fn(async () => event),
      interpretCanonicalEvent: vi.fn(async () => semantic),
    } as any;
    const processor = new CanonicalMessageProcessor(controlPlane);
    await expect(processor.process(event, async (_accepted, plan) => plan)).resolves.toBe(semantic);
    expect(controlPlane.acceptEvent).toHaveBeenCalledWith(event);
    expect(controlPlane.interpretCanonicalEvent).toHaveBeenCalledWith(event);
  });

  it('keeps separately constructed processors bound to their own control planes', async () => {
    const event = createWebsiteConversationEvent({ sourceEventId: 'isolated-cp', correlationId: 'corr-isolated-cp',
      userId: 'whatsapp:+94770000003', channel: 'website_ui', eventType: 'text',
      payload: { content: { type: 'text', body: 'hello' } } });
    const first = { acceptEvent: vi.fn(async () => event), interpretCanonicalEvent: vi.fn(async () => undefined) } as any;
    const second = { acceptEvent: vi.fn(async () => event), interpretCanonicalEvent: vi.fn(async () => undefined) } as any;
    await Promise.all([
      new CanonicalMessageProcessor(first).process(event, async () => undefined),
      new CanonicalMessageProcessor(second).process(event, async () => undefined),
    ]);
    expect(first.acceptEvent).toHaveBeenCalledOnce();
    expect(second.acceptEvent).toHaveBeenCalledOnce();
    expect(first.interpretCanonicalEvent).toHaveBeenCalledOnce();
    expect(second.interpretCanonicalEvent).toHaveBeenCalledOnce();
  });

  it('passes WhatsApp and website text through the same accepted session and workflow boundary', async () => {
    const userId = 'whatsapp:+94770000001';
    const whatsapp = createInboundConversationEvent({
      messageId: 'wa-1', from: userId, to: 'whatsapp:yana', timestamp: new Date(),
      type: 'text', content: { type: 'text', body: 'Plan a trip' },
    }, 'corr-wa');
    const website = createWebsiteConversationEvent({
      sourceEventId: 'web-1', correlationId: 'corr-web', userId,
      channel: 'website_ui', eventType: 'text',
      payload: { content: { type: 'text', body: 'Saturday works' } },
    });
    const accept = vi.spyOn(getConversationControlPlane(), 'acceptEvent').mockImplementation(async (event) => ({
      ...event, sessionId: 'session:shared', workflowId: 'trip-1', stateVersion: 4,
    }));
    const interpret = vi.spyOn(getConversationControlPlane(), 'interpretCanonicalEvent').mockResolvedValue(undefined);
    try {
      const processor = getCanonicalMessageProcessor();
      const first = await processor.process(whatsapp, async (event) => event);
      const second = await processor.process(website, async (event) => event);
      expect(first).toMatchObject({ sessionId: 'session:shared', workflowId: 'trip-1', stateVersion: 4 });
      expect(second).toMatchObject({ sessionId: 'session:shared', workflowId: 'trip-1', stateVersion: 4 });
      expect(first.eventId).not.toBe(second.eventId);
      expect(accept).toHaveBeenCalledTimes(2);
      expect(interpret).toHaveBeenCalledTimes(2);
    } finally { accept.mockRestore(); interpret.mockRestore(); }
  });

  it('does not execute a deterministic UI action after an idempotency rejection', async () => {
    const event = createWebsiteConversationEvent({
      sourceEventId: 'selection-1', correlationId: 'corr-ui', userId: 'whatsapp:+94770000001',
      channel: 'website_ui', eventType: 'ui_selection', workflowId: 'trip-1',
      expectedStateVersion: 2, payload: { action: 'select_day', selectedDay: 2 },
    });
    const accept = vi.spyOn(getConversationControlPlane(), 'acceptEvent')
      .mockResolvedValueOnce({ ...event, sessionId: 'session:shared', stateVersion: 2 })
      .mockRejectedValueOnce(new Error('duplicate'));
    const execute = vi.fn().mockResolvedValue('selected');
    const interpret = vi.spyOn(getConversationControlPlane(), 'interpretCanonicalEvent').mockResolvedValue(undefined);
    try {
      const processor = getCanonicalMessageProcessor();
      await expect(processor.process(event, execute)).resolves.toBe('selected');
      await expect(processor.process(event, execute)).rejects.toThrow('duplicate');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(interpret).toHaveBeenCalledTimes(1);
    } finally { accept.mockRestore(); interpret.mockRestore(); }
  });

  it.each([
    ['form', 'form_submission', { formType: 'hotel', fields: { location: 'Galle' } }],
    ['card action', 'ui_action', { action: 'show_details', resultId: 'place-1' }],
  ] as const)('runs %s through semantic interpretation before CORE callback', async (_name, eventType, payload) => {
    const event = createWebsiteConversationEvent({ sourceEventId: `semantic-${eventType}`,
      correlationId: `corr-${eventType}`, userId: 'whatsapp:+94770000001',
      channel: eventType === 'form_submission' ? 'website_form' : 'website_ui', eventType: eventType as any,
      payload: payload as Record<string, unknown> });
    const controlPlane = getConversationControlPlane();
    const accept = vi.spyOn(controlPlane, 'acceptEvent').mockResolvedValue(event);
    const semantic = { decision: { action: 'no_op' } } as any;
    const interpret = vi.spyOn(controlPlane, 'interpretCanonicalEvent').mockResolvedValue(semantic);
    const execute = vi.fn(async (_accepted, plan) => plan);
    try {
      await expect(getCanonicalMessageProcessor().process(event, execute)).resolves.toBe(semantic);
      expect(interpret).toHaveBeenCalledWith(event);
      expect(execute).toHaveBeenCalledWith(event, semantic, undefined);
    } finally { accept.mockRestore(); interpret.mockRestore(); }
  });

  it('runs a WhatsApp button through semantic interpretation before CORE callback', async () => {
    const event = createInboundConversationEvent({ messageId: 'button-semantic', from: 'whatsapp:+94770000001',
      to: 'whatsapp:yana', timestamp: new Date(), type: 'interactive', inputType: 'interactive',
      content: { type: 'interactive', interactionType: 'button_reply', selectedId: 'hotel:1', selectedTitle: 'View hotel' } }, 'corr-button');
    const controlPlane = getConversationControlPlane();
    const accept = vi.spyOn(controlPlane, 'acceptEvent').mockResolvedValue(event);
    const semantic = { decision: { action: 'no_op' } } as any;
    const interpret = vi.spyOn(controlPlane, 'interpretCanonicalEvent').mockResolvedValue(semantic);
    const execute = vi.fn(async (_accepted, plan) => plan);
    try {
      await expect(getCanonicalMessageProcessor().process(event, execute)).resolves.toBe(semantic);
      expect(interpret).toHaveBeenCalledWith(event);
    } finally { accept.mockRestore(); interpret.mockRestore(); }
  });

  it('passes recognised transient model failure to an independently authorised callback without a plan', async () => {
    const event = createWebsiteConversationEvent({ sourceEventId: 'form-timeout', correlationId: 'corr-timeout',
      userId: 'whatsapp:+94770000001', channel: 'website_form', eventType: 'form_submission',
      payload: { formType: 'hotel', fields: { location: 'Galle' } } });
    const controlPlane = getConversationControlPlane();
    const accept = vi.spyOn(controlPlane, 'acceptEvent').mockResolvedValue(event);
    const interpret = vi.spyOn(controlPlane, 'interpretCanonicalEvent')
      .mockRejectedValue(new LLMServiceError('timeout', 'PROVIDER_TIMEOUT', true));
    const execute = vi.fn(async (_event, plan, failure) => ({ plan, failure }));
    try {
      await expect(getCanonicalMessageProcessor().process(event, execute)).resolves.toMatchObject({
        plan: undefined, failure: { category: 'transient_provider_failure', code: 'PROVIDER_TIMEOUT' },
      });
      expect(execute).toHaveBeenCalledOnce();
    } finally { accept.mockRestore(); interpret.mockRestore(); }
  });

  it('does not swallow configuration or programming failures as model failures', async () => {
    const event = createWebsiteConversationEvent({ sourceEventId: 'bad-config', correlationId: 'corr-config',
      userId: 'whatsapp:+94770000001', channel: 'website_ui', eventType: 'ui_action', payload: { action: 'select_day' } });
    const controlPlane = getConversationControlPlane();
    const accept = vi.spyOn(controlPlane, 'acceptEvent').mockResolvedValue(event);
    const interpret = vi.spyOn(controlPlane, 'interpretCanonicalEvent')
      .mockRejectedValue(new LLMServiceError('key missing', 'MISSING_API_KEY', false));
    const execute = vi.fn();
    try {
      await expect(getCanonicalMessageProcessor().process(event, execute)).rejects.toMatchObject({ code: 'MISSING_API_KEY' });
      expect(execute).not.toHaveBeenCalled();
    } finally { accept.mockRestore(); interpret.mockRestore(); }
  });

  it('allows an independently authorised form commit to proceed while surfacing configuration failure', async () => {
    const event = createWebsiteConversationEvent({ sourceEventId: 'form-config', correlationId: 'corr-form-config',
      userId: 'whatsapp:+94770000001', channel: 'website_form', eventType: 'form_submission', workflowId: 'hotel-1',
      expectedStateVersion: 2, payload: { formType: 'hotel', fields: { location: 'Galle' } } });
    const controlPlane = getConversationControlPlane();
    const accept = vi.spyOn(controlPlane, 'acceptEvent').mockResolvedValue(event);
    const interpret = vi.spyOn(controlPlane, 'interpretCanonicalEvent')
      .mockRejectedValue(new LLMServiceError('key missing', 'MISSING_API_KEY', false));
    const execute = vi.fn(async (_event, _plan, failure) => failure);
    try {
      await expect(getCanonicalMessageProcessor().process(event, execute)).resolves.toMatchObject({
        category: 'configuration_error', code: 'MISSING_API_KEY',
      });
      expect(execute).toHaveBeenCalledOnce();
    } finally { accept.mockRestore(); interpret.mockRestore(); }
  });

  it('classifies malformed model output as non-executable and never supplies a semantic plan', async () => {
    const event = createWebsiteConversationEvent({ sourceEventId: 'bad-output', correlationId: 'corr-output',
      userId: 'whatsapp:+94770000001', channel: 'website_ui', eventType: 'ui_action', payload: { action: 'select_day' } });
    const controlPlane = getConversationControlPlane();
    const accept = vi.spyOn(controlPlane, 'acceptEvent').mockResolvedValue(event);
    const interpret = vi.spyOn(controlPlane, 'interpretCanonicalEvent')
      .mockRejectedValue(new LLMServiceError('invalid response', 'PARSE_ERROR', false));
    const execute = vi.fn(async (_event, plan, failure) => ({ plan, failure }));
    try {
      await expect(getCanonicalMessageProcessor().process(event, execute)).resolves.toMatchObject({
        plan: undefined, failure: { category: 'invalid_model_proposal', code: 'PARSE_ERROR' },
      });
    } finally { accept.mockRestore(); interpret.mockRestore(); }
  });
});
