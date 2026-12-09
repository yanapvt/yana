import { describe, expect, it, vi } from 'vitest';
import {
  createConversationMessageService,
  createProductionWorkflowExecutorRegistry,
  deliverWebhookReplyThroughTwilio,
} from './ConversationMessageService.js';
import { CanonicalMessageProcessor } from './CanonicalMessageProcessor.js';

function outbound(sent: string[]) {
  return {
    isConfigured: () => true,
    sendWhatsAppReply: vi.fn(async (_to: string, body: string) => { sent.push(body); return true; }),
    sendWhatsAppMessages: vi.fn(async (_to: string, messages: Array<{ body: string }>) => {
      sent.push(...messages.map((message) => message.body));
      return true;
    }),
  };
}

describe('ConversationMessageService factory isolation', () => {
  it('creates independent production registries with the existing flow adapters', async () => {
    const first = createProductionWorkflowExecutorRegistry();
    const second = createProductionWorkflowExecutorRegistry();
    expect(first).not.toBe(second);
    for (const flow of ['hotel', 'restaurant', 'excursion', 'logistics', 'itinerary'] as const) {
      expect(first.has(flow)).toBe(true);
      expect(second.has(flow)).toBe(true);
    }
    const plan = { decision: { action: 'continue_flow', targetFlow: 'hotel' } } as any;
    await expect(first.execute(plan, {} as any)).resolves.toEqual({ handled: false });
  });

  it('requires a coherent canonical processor/control plane pair', () => {
    expect(() => createConversationMessageService({ controlPlane: {} as any }))
      .toThrow('coherent controlPlane/canonicalProcessor pair');
    expect(() => createConversationMessageService({ canonicalProcessor: {} as any }))
      .toThrow('coherent controlPlane/canonicalProcessor pair');
    const first = {} as any;
    const second = {} as any;
    expect(() => createConversationMessageService({
      controlPlane: first,
      canonicalProcessor: new CanonicalMessageProcessor(second),
    })).toThrow('processor is bound to a different control plane');
  });

  it('keeps outbound delivery isolated between explicitly constructed instances', async () => {
    const firstSent: string[] = [];
    const secondSent: string[] = [];
    const first = createConversationMessageService({ outboundService: outbound(firstSent),
      workflowExecutors: createProductionWorkflowExecutorRegistry() });
    const second = createConversationMessageService({ outboundService: outbound(secondSent),
      workflowExecutors: createProductionWorkflowExecutorRegistry() });

    await first.deliverWebhookReplyThroughTwilio('whatsapp:+15550000001', 'whatsapp:+15550000002', 'first', 'factory-a');
    await second.deliverWebhookReplyThroughTwilio('whatsapp:+15550000003', 'whatsapp:+15550000002', 'second', 'factory-b');

    expect(firstSent).toEqual(['first']);
    expect(secondSent).toEqual(['second']);
  });

  it('binds first-page Smart View links before WhatsApp result delivery', async () => {
    const sent: string[] = [];
    const resultActions = {
      issueWebsiteResultActionToken: vi.fn(async () => 'opaque-server-bound-selection'),
    };
    const outboundService = outbound(sent);
    const processor = new CanonicalMessageProcessor(resultActions as any);
    const instance = createConversationMessageService({
      controlPlane: resultActions as any,
      canonicalProcessor: processor,
      outboundService,
    });

    await instance.deliverWebhookReplyThroughTwilio('whatsapp:+15550000001', 'whatsapp:+15550000002', [{
      body: '🏨 1. Example Stay\nSmart view: https://forms.example/places/smart/place-1',
      resultId: 'result-1',
    }], 'result-link');

    expect(resultActions.issueWebsiteResultActionToken).toHaveBeenCalledWith(
      'whatsapp:+15550000001', 'result-1', 'place-1'
    );
    expect(outboundService.sendWhatsAppMessages).toHaveBeenCalledWith(
      'whatsapp:+15550000001',
      [expect.objectContaining({ body: expect.stringContaining(
        'https://forms.example/places/smart/place-1?selection=opaque-server-bound-selection'
      ) })],
      { from: 'whatsapp:+15550000002' }
    );
  });

  it('keeps concurrent and delayed asynchronous delivery in the originating instance context', async () => {
    const firstSent: string[] = [];
    const secondSent: string[] = [];
    const firstOutbound = outbound(firstSent);
    const secondOutbound = outbound(secondSent);
    firstOutbound.sendWhatsAppReply.mockImplementation(async (_to, body) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      firstSent.push(body);
      return true;
    });
    secondOutbound.sendWhatsAppReply.mockImplementation(async (_to, body) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      secondSent.push(body);
      return true;
    });
    const first = createConversationMessageService({ outboundService: firstOutbound });
    const second = createConversationMessageService({ outboundService: secondOutbound });

    await Promise.all([
      first.deliverWebhookReplyThroughTwilio('whatsapp:+15550000001', 'whatsapp:+15550000002', 'delayed-a', 'factory-delayed-a'),
      second.deliverWebhookReplyThroughTwilio('whatsapp:+15550000003', 'whatsapp:+15550000002', 'delayed-b', 'factory-delayed-b'),
    ]);

    expect(firstSent).toEqual(['delayed-a']);
    expect(secondSent).toEqual(['delayed-b']);
  });

  it('does not leak a rejected instance operation into a subsequent instance', async () => {
    const failures = {
      isConfigured: () => true,
      sendWhatsAppReply: vi.fn(async () => { throw new Error('synthetic outbound failure'); }),
      sendWhatsAppMessages: vi.fn(async () => false),
    };
    const recovered: string[] = [];
    const failing = createConversationMessageService({ outboundService: failures });
    const succeeding = createConversationMessageService({ outboundService: outbound(recovered) });

    await expect(failing.deliverWebhookReplyThroughTwilio(
      'whatsapp:+15550000001', 'whatsapp:+15550000002', 'fails', 'factory-failure'
    )).resolves.toBe(false);
    await succeeding.deliverWebhookReplyThroughTwilio(
      'whatsapp:+15550000003', 'whatsapp:+15550000002', 'recovers', 'factory-recovery'
    );

    expect(recovered).toEqual(['recovers']);
  });

  it('leaves the compatibility export outside constructed-instance dependencies', async () => {
    const sent: string[] = [];
    const instance = createConversationMessageService({ outboundService: outbound(sent) });
    await instance.deliverWebhookReplyThroughTwilio('whatsapp:+15550000001', 'whatsapp:+15550000002', 'only-instance', 'factory-c');
    expect(sent).toEqual(['only-instance']);

    // The compatibility export has no injected dependency context, so it must
    // not reuse this instance's outbound implementation.
    await deliverWebhookReplyThroughTwilio('whatsapp:+15550000001', 'whatsapp:+15550000002', 'default-only', 'factory-default');
    expect(sent).toEqual(['only-instance']);
  });
});
