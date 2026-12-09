import { afterEach, describe, expect, it, vi } from 'vitest';
import { LLMService } from './LLMService.js';

const provider = () => new LLMService({ provider: 'groq', apiKey: 'fixture-key',
  model: 'openai/gpt-oss-20b', baseUrl: 'https://api.groq.com/openai/v1' });
const context = { userMessage: 'Find anniversary dining in Colombo',
  pendingQuestion: { text: 'Which area should I search?', expectedAnswerType: 'location' } };
const decision = { contractVersion: '2.0', intent: 'search_restaurants',
  responseText: 'Colombo has some lovely dinner spots. Shall I show you options?',
  parameters: { location: 'Colombo' }, missingFields: [], suggestedAction: 'none', confidence: 0.92 };
const completion = (value: { content?: string | null; tool_calls?: unknown[] }) => ({ ok: true,
  json: async () => ({ choices: [{ message: value }] }),
});

afterEach(() => vi.unstubAllGlobals());

describe('Groq decision transport contract', () => {
  it('retries one invalid JSON model response before any CORE decision exists', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(completion({ content: '{malformed' }))
      .mockResolvedValueOnce(completion({ content: JSON.stringify(decision) }));
    vi.stubGlobal('fetch', fetchMock);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect((await provider().decide(context)).intent).toBe('search_restaurants');
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(warning).toHaveBeenCalledWith('llm_decision_parse_failed',
        { provider: 'groq', reason: 'invalid_json' });
      expect(warning).toHaveBeenCalledWith('llm_decision_invalid_json_retry',
        { provider: 'groq', stage: 'before_core_authorization', retryCount: 1 });
    } finally { warning.mockRestore(); }
  });

  it('advertises the CORE-validated lifecycle proposal in native function calling', async () => {
    const openai = new LLMService({ provider: 'openai', apiKey: 'fixture-key', model: 'gpt-test',
      baseUrl: 'https://api.openai.com/v1' });
    const fetchMock = vi.fn().mockResolvedValue(completion({ tool_calls: [{ type: 'function', function: {
      name: 'propose_yana_decision', arguments: JSON.stringify({ ...decision,
        structuredOperation: { action: 'workflow_transition', operation: 'create', intent: 'search_hotels',
          source: null, target: { workflow: 'hotel', id: null, expectedRevision: null,
            expectedLifecycleStatus: 'absent' }, criteria: { location: 'Colombo' } },
      }) } }] }));
    vi.stubGlobal('fetch', fetchMock);
    const parsed = await openai.decide(context);
    expect(parsed.structuredOperation).toMatchObject({ action: 'workflow_transition', operation: 'create' });
    const body = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body));
    expect(body.tools[0].function.parameters.properties.structuredOperation.properties.action.enum)
      .toContain('workflow_transition');
    expect(body.tools[0].function.parameters.properties.structuredOperation.properties.target.anyOf[0].required)
      .toContain('expectedLifecycleStatus');
  });

  it('disables tools and validates a conversational JSON response locally', async () => {
    const fetchMock = vi.fn().mockResolvedValue(completion({ content: JSON.stringify(decision) }));
    vi.stubGlobal('fetch', fetchMock);
    expect((await provider().decide(context)).responseText).toBe(decision.responseText);
    const body = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body));
    expect(body).toMatchObject({ model: 'openai/gpt-oss-20b', tool_choice: 'none',
      reasoning_effort: 'low', include_reasoning: false, max_completion_tokens: 2048 });
    expect(body).not.toHaveProperty('tools');
    expect(body).not.toHaveProperty('response_format');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('validates a contextual clarification against the existing decision contract', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(completion({ content: JSON.stringify({
      ...decision, responseText: 'Which area in Colombo suits you?', suggestedAction: 'clarify',
      clarificationRequired: true, clarificationQuestion: 'Which area in Colombo suits you?',
    }) })));
    expect(await provider().decide(context)).toMatchObject({ suggestedAction: 'clarify',
      clarificationQuestion: 'Which area in Colombo suits you?' });
  });

  it('accepts a registered search proposal as data for backend validation', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(completion({ content: JSON.stringify({
      ...decision, suggestedAction: 'execute_tool', recommendedSchema: 'search_restaurants',
      proposedAction: { name: 'search', arguments: { schemaId: 'search_restaurants' } },
    }) })));
    expect(await provider().decide(context)).toMatchObject({ proposedAction: {
      name: 'search', arguments: { schemaId: 'search_restaurants' },
    } });
  });

  it('ignores only redundant candidate fields in action arguments', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(completion({ content: JSON.stringify({
      ...decision, suggestedAction: 'execute_tool', proposedAction: {
        name: 'search', arguments: { location: 'Colombo' },
      },
    }) })));
    expect((await provider().decide(context)).proposedAction).toEqual({ name: 'search', arguments: {} });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(completion({ content: JSON.stringify({
      ...decision, suggestedAction: 'execute_tool', proposedAction: {
        name: 'search', arguments: { location: 'Galle' },
      },
    }) })));
    await expect(provider().decide(context)).rejects.toMatchObject({ code: 'PARSE_ERROR' });
  });

  it('uses the authoritative confidence when Groq duplicates it inconsistently', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(completion({ content: JSON.stringify({
      ...decision, confidence: 0.9, intentConfidence: 0.8,
    }) })));
    expect(await provider().decide(context)).toMatchObject({ confidence: 0.9, intentConfidence: 0.9 });
  });

  it('keeps a valid conversational reply when an optional structured operation is malformed', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(completion({ content: JSON.stringify({
      ...decision,
      responseText: 'Ella has several places to explore. What kind of experience interests you?',
      structuredOperation: { action: 'workflow_transition', operation: 'switch', intent: 'excursion_search',
        source: { workflow: 'hotel' }, target: { workflow: 'excursion', id: null }, criteria: {} },
    }) })));
    const parsed = await provider().decide(context);
    expect(parsed.responseText).toContain('Ella');
    expect(parsed.structuredOperation).toBeUndefined();
    expect(parsed.suggestedAction).toBe('none');
  });

  it('replaces an operation promise when the structured CORE proposal is malformed', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(completion({ content: JSON.stringify({
      ...decision,
      intent: 'search_hotels',
      responseText: 'Sure thing! I’ll look for hotels in Colombo for you.',
      structuredOperation: { action: 'workflow_transition', operation: 'switch', intent: 'hotel_search',
        source: { workflow: 'hotel' }, target: { workflow: 'hotel', id: null }, criteria: {} },
    }) })));

    const parsed = await provider().decide({ userMessage: 'Can you help me find a hotel in Colombo?' });
    expect(parsed.responseText).toBeFalsy();
    expect(parsed.structuredOperation).toBeUndefined();
    expect(parsed.suggestedAction).toBe('clarify');
    expect(parsed.clarificationRequired).toBe(true);
    expect(parsed.clarificationQuestion).toMatch(/haven’t started a hotel search yet/i);
    expect(parsed.proposedAction).toEqual({ name: 'none', arguments: {} });
  });

  it('preserves a valid structured operation for CORE authorization', async () => {
    const operation = { action: 'workflow_transition', operation: 'switch', intent: 'restaurant_search',
      source: { workflow: 'hotel', id: 'hotel-1', expectedRevision: 4, expectedLifecycleStatus: 'active' },
      target: { workflow: 'restaurant', id: null, expectedRevision: null, expectedLifecycleStatus: 'absent' },
      criteria: { location: 'Galle' } };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(completion({ content: JSON.stringify({
      ...decision, structuredOperation: operation,
    }) })));
    expect((await provider().decide(context)).structuredOperation).toEqual(operation);
  });

  it('drops malformed optional follow-up metadata without losing the validated reply', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(completion({ content: JSON.stringify({
      ...decision, responseText: 'Colombo has museums, markets and coastal walks.',
      followUpQuestion: { text: 'What would you enjoy?', type: 'location', unexpected: true },
    }) })));
    const parsed = await provider().decide(context);
    expect(parsed.responseText).toContain('museums');
    expect(parsed.followUpQuestion).toBeUndefined();
  });

  it('treats invalid confidence as zero so CORE rejects otherwise valid proposals', async () => {
    const invalid = completion({ content: JSON.stringify({
      ...decision, confidence: 'high', intentConfidence: 0.99,
      structuredOperation: { action: 'workflow_transition', operation: 'switch', intent: 'hotel_search',
        source: null, target: null, criteria: {} },
    }) });
    const fetchMock = vi.fn().mockResolvedValue(invalid);
    vi.stubGlobal('fetch', fetchMock);
    const parsed = await provider().decide(context);
    expect(parsed.confidence).toBe(0);
    expect(parsed.intentConfidence).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Keep the proposal as untrusted data; the zero confidence makes it
    // ineligible for the existing CORE authorization threshold.
    expect(parsed.structuredOperation).toMatchObject({ action: 'workflow_transition' });
  });

  it('does not spend a second model request to recover an unsafe zero-confidence proposal', async () => {
    const fetchMock = vi.fn().mockResolvedValue(completion({ content: JSON.stringify({
      ...decision, intent: 'search_hotels', confidence: 0, suggestedAction: 'none',
    }) }));
    vi.stubGlobal('fetch', fetchMock);
    const parsed = await provider().decide({ userMessage: 'Can you help me find a hotel in Colombo?' });
    expect(parsed).toMatchObject({ intent: 'search_hotels', confidence: 0, suggestedAction: 'none' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries a 429 once only when Retry-After explicitly allows an immediate retry', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 429, headers: { get: (name: string) => name.toLowerCase() === 'retry-after' ? '0' : null },
        text: async () => JSON.stringify({ error: { type: 'rate_limit_error', code: 'rate_limit_exceeded', message: 'rate limit exceeded' } }) })
      .mockResolvedValueOnce(completion({ content: JSON.stringify(decision) }));
    vi.stubGlobal('fetch', fetchMock);
    expect((await provider().decide(context)).intent).toBe('search_restaurants');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('waits for and retries one bounded 25-second Groq token cooldown before CORE authorization', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 429,
        headers: { get: (name: string) => name.toLowerCase() === 'retry-after' ? '25' : null },
        text: async () => JSON.stringify({ error: { type: 'tokens', code: 'rate_limit_exceeded', message: 'rate limit exceeded' } }) })
      .mockResolvedValueOnce(completion({ content: JSON.stringify(decision) }));
    vi.stubGlobal('fetch', fetchMock);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const pending = provider().decide(context);
      await vi.advanceTimersByTimeAsync(25_100);
      await expect(pending).resolves.toMatchObject({ intent: 'search_restaurants' });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(warning).toHaveBeenCalledWith('llm_bounded_rate_limit_retry',
        { provider: 'groq', status: 429, retryAfterMs: 25_000 });
    } finally {
      warning.mockRestore();
      vi.useRealTimers();
    }
  });

  it('does not retry a provider cooldown longer than the bounded decision retry window', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 429,
      headers: { get: (name: string) => name.toLowerCase() === 'retry-after' ? '31' : null },
      text: async () => JSON.stringify({ error: { type: 'rate_limit_error', code: 'rate_limit_exceeded', message: 'rate limit exceeded' } }) });
    vi.stubGlobal('fetch', fetchMock);
    try {
      await expect(provider().decide(context)).rejects.toMatchObject({
        code: 'PROVIDER_RATE_LIMITED', providerDetails: { retryAfterMs: 31_000 },
      });
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not retry a rate limit without a bounded provider cooldown', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 429,
      headers: { get: () => null },
      text: async () => JSON.stringify({ error: { type: 'rate_limit_error', code: 'rate_limit_exceeded', message: 'rate limit exceeded' } }) });
    vi.stubGlobal('fetch', fetchMock);
    await expect(provider().decide(context)).rejects.toMatchObject({ code: 'PROVIDER_RATE_LIMITED' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('treats Groq token-limit 413 as a transient provider limit and cools down safely', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 413,
      headers: { get: () => null },
      text: async () => JSON.stringify({ error: { type: 'tokens', code: 'rate_limit_exceeded' } }) });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const service = provider();
      await expect(service.decide(context)).rejects.toMatchObject({
        code: 'PROVIDER_RATE_LIMITED', providerDetails: { status: 413, type: 'tokens',
          code: 'rate_limit_exceeded', retryAfterMs: 5_000 },
      });
      await expect(service.decide(context)).rejects.toMatchObject({ code: 'PROVIDER_RATE_LIMITED' });
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('honors a long Groq Retry-After across subsequent turns without sending more requests', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 429,
        headers: { get: (name: string) => name.toLowerCase() === 'retry-after' ? '31' : null },
        text: async () => JSON.stringify({ error: { type: 'rate_limit_error', code: 'rate_limit_exceeded', message: 'rate limit exceeded' } }) })
      .mockResolvedValueOnce(completion({ content: JSON.stringify(decision) }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const service = provider();
      await expect(service.decide(context)).rejects.toMatchObject({
        code: 'PROVIDER_RATE_LIMITED', providerDetails: { retryAfterMs: 31_000 },
      });
      await expect(service.decide(context)).rejects.toMatchObject({
        code: 'PROVIDER_RATE_LIMITED', providerDetails: { retryAfterMs: 31_000 },
      });
      expect(fetchMock).toHaveBeenCalledOnce();
      vi.setSystemTime(new Date(Date.now() + 31_001));
      expect((await service.decide(context)).intent).toBe('search_restaurants');
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('discards an unused action payload on a clarification', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(completion({ content: JSON.stringify({
      ...decision, parameters: {}, suggestedAction: 'clarify', clarificationRequired: true,
      clarificationQuestion: 'Where would you like to dine?',
      proposedAction: { name: 'search', arguments: { unauthorized: 'not executed' } },
    }) })));
    expect(await provider().decide(context)).toMatchObject({ suggestedAction: 'clarify' });
    expect((await provider().decide(context)).proposedAction).toBeUndefined();
  });
  it('retries one empty Groq decision before any action is authorised', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(completion({ content: null }))
      .mockResolvedValueOnce(completion({ content: JSON.stringify(decision) }));
    vi.stubGlobal('fetch', fetchMock);
    expect((await provider().decide(context)).intent).toBe('search_restaurants');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects an undeclared JSON tool even if a provider returns HTTP 200', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(completion({ content: null,
      tool_calls: [{ type: 'function', function: { name: 'JSON', arguments: '{}' } }],
    })));
    await expect(provider().decide(context)).rejects.toMatchObject({ code: 'INVALID_TOOL_CALL' });
  });

  it('rejects malformed or unauthorised structured decisions', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(completion({ content: '{invalid' })));
    await expect(provider().decide(context)).rejects.toMatchObject({ code: 'PARSE_ERROR' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(completion({ content: JSON.stringify({
      ...decision, recommendedSchema: 'unknown_schema',
    }) })));
    await expect(provider().decide(context)).rejects.toMatchObject({ code: 'PARSE_ERROR' });
  });

  it('categorises a Groq tool-use 400 and logs only safe diagnostics', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 400,
      text: async () => JSON.stringify({ error: { type: 'invalid_request_error', code: 'tool_use_failed',
        message: "attempted to call tool 'JSON' which was not in request.tools",
        failed_generation: 'private traveller content',
      } }),
    }));
    await expect(provider().decide(context)).rejects.toMatchObject({ code: 'PROVIDER_TOOL_USE_FAILED',
      providerDetails: { status: 400, type: 'invalid_request_error', code: 'tool_use_failed',
        safeDetail: 'undeclared JSON tool call' },
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain('private traveller content');
    log.mockRestore();
  });

  it('categorises provider timeout and unavailability without leaking network errors', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new DOMException('private timeout detail', 'AbortError')));
    await expect(provider().decide(context)).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('private network detail')));
    await expect(provider().decide(context)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 503,
      text: async () => JSON.stringify({ error: { type: 'server_error', code: 'service_unavailable',
        message: 'internal provider detail' } }),
    }));
    await expect(provider().decide(context)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE',
      retryable: true, providerDetails: { status: 503, type: 'server_error', code: 'service_unavailable' },
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain('internal provider detail');
    log.mockRestore();
  });
});
