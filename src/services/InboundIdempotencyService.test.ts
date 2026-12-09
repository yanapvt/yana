import { describe, expect, it, vi } from 'vitest';
import { InboundIdempotencyService } from './InboundIdempotencyService.js';
function unavailableRedis() { return { connect: vi.fn(), isConnected: () => false } as any; }
describe('InboundIdempotencyService durable fallback', () => {
  it('uses an atomic shared claim during Redis outage and across concurrent instances', async () => {
    const claims = new Set<string>(); const durable = { claim: vi.fn(async ({ messageIdHash }: any) => { const fresh = !claims.has(messageIdHash); claims.add(messageIdHash); return fresh; }) };
    const decisions = await Promise.all([new InboundIdempotencyService(unavailableRedis(), durable).claim('twilio', 'same', 'a', 'repeatable_external_effect'), new InboundIdempotencyService(unavailableRedis(), durable).claim('twilio', 'same', 'b', 'repeatable_external_effect')]);
    expect(decisions.sort()).toEqual(['duplicate', 'new']);
  });
  it('allows only one concurrent delivery to reach a repeatable external effect', async () => {
    const claims = new Set<string>();
    const durable = { claim: vi.fn(async ({ messageIdHash }: any) => {
      if (claims.has(messageIdHash)) return false;
      claims.add(messageIdHash);
      return true;
    }) };
    const effect = vi.fn(async () => undefined);
    const deliveries = await Promise.all(Array.from({ length: 8 }, async (_, index) => {
      const result = await new InboundIdempotencyService(unavailableRedis(), durable)
        .claim('meta', 'same-provider-event', `corr-${index}`, 'repeatable_external_effect');
      if (result === 'new') await effect();
      return result;
    }));
    expect(deliveries.filter((result) => result === 'new')).toHaveLength(1);
    expect(effect).toHaveBeenCalledTimes(1);
  });
  it('retains the claim after an application restart', async () => {
    const claims = new Set<string>(); const durable = { claim: async ({ messageIdHash }: any) => { const fresh = !claims.has(messageIdHash); claims.add(messageIdHash); return fresh; } };
    expect(await new InboundIdempotencyService(unavailableRedis(), durable).claim('twilio', 'restart', 'a', 'repeatable_external_effect')).toBe('new');
    expect(await new InboundIdempotencyService(unavailableRedis(), durable).claim('twilio', 'restart', 'b', 'repeatable_external_effect')).toBe('duplicate');
  });
  it('allows one provider redelivery only when the canonical event is retryable', async () => {
    const claims = new Set<string>();
    let canonicalStatus: 'absent' | 'retryable' | 'received' | 'accepted' = 'absent';
    const durable = { claim: vi.fn(async ({ messageIdHash }: any) => {
      if (!claims.has(messageIdHash)) { claims.add(messageIdHash); return true; }
      if (canonicalStatus === 'retryable') { canonicalStatus = 'received'; return true; }
      return false;
    }) };
    const service = () => new InboundIdempotencyService(unavailableRedis(), durable);

    expect(await service().claim('twilio', 'transient', 'first', 'repeatable_external_effect')).toBe('new');
    canonicalStatus = 'retryable';
    expect(await service().claim('twilio', 'transient', 'retry', 'repeatable_external_effect')).toBe('new');
    canonicalStatus = 'accepted';
    expect(await service().claim('twilio', 'transient', 'duplicate', 'repeatable_external_effect')).toBe('duplicate');
    expect(durable.claim).toHaveBeenCalledTimes(3);
  });
  it('reports unavailable when both stores fail', async () => { const durable = { claim: vi.fn().mockRejectedValue(new Error('down')) }; expect(await new InboundIdempotencyService(unavailableRedis(), durable).claim('twilio', 'x', 'c', 'repeatable_external_effect')).toBe('unavailable'); });
  it('logs only safe durable-claim failure metadata', async () => {
    const privateDetail = 'private database connection string';
    const failure = Object.assign(new Error(privateDetail), { code: '53300' });
    const durable = { claim: vi.fn().mockRejectedValue(failure) };
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(await new InboundIdempotencyService(unavailableRedis(), durable)
      .claim('openwa', 'provider-message-id', 'correlation-safe', 'repeatable_external_effect'))
      .toBe('unavailable');
    expect(diagnostic).toHaveBeenCalledWith('inbound_idempotency_claim_failed', expect.objectContaining({
      provider: 'openwa', correlationId: 'correlation-safe', effectClass: 'repeatable_external_effect',
      errorType: 'Error', errorCode: '53300', redacted: true,
    }));
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain(privateDetail);
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain('provider-message-id');
    diagnostic.mockRestore();
  });
  it('fails open only for explicitly read-only work', async () => { const durable = { claim: vi.fn().mockRejectedValue(new Error('down')) }; expect(await new InboundIdempotencyService(unavailableRedis(), durable).claim('internal', 'x', 'c', 'read_only')).toBe('new'); });
});
