import { createHmac, createHash, timingSafeEqual } from 'node:crypto';

export type UiActionWorkflow = 'hotel' | 'restaurant' | 'excursion' | 'logistics';
export type UiSwitchWorkflow = UiActionWorkflow | 'itinerary';
export type UiResultOperation = 'details' | 'request';
export type PendingSwitchChoice = 'confirm' | 'decline';

export interface PendingSwitchActionBinding {
  userId: string;
  conversationId: string;
  workflow: UiSwitchWorkflow;
  workflowId: string;
  workflowRevision: number;
  pendingQuestion: string;
  proposedTransition: unknown;
  choice: PendingSwitchChoice;
}

export interface VerifiedPendingSwitchAction {
  workflow: UiSwitchWorkflow;
  workflowIdHash: string;
  workflowRevision: number;
  pendingQuestionHash: string;
  transitionHash: string;
  choice: PendingSwitchChoice;
  expiresAt: number;
}

export interface UiResultActionBinding {
  userId: string;
  conversationId: string;
  workflow: UiActionWorkflow;
  workflowId: string;
  workflowRevision: number;
  resultId: string;
  operation: UiResultOperation;
}

export interface VerifiedUiResultAction {
  workflow: UiActionWorkflow;
  workflowIdHash: string;
  workflowRevision: number;
  resultIdHash: string;
  operation: UiResultOperation;
  expiresAt: number;
}

interface TokenPayload {
  v: 1;
  u: string;
  c: string;
  w: UiActionWorkflow;
  i: string;
  r: number;
  x: string;
  a: UiResultOperation;
  e: number;
}

interface PendingSwitchTokenPayload {
  u: string;
  c: string;
  w: UiSwitchWorkflow;
  i: string;
  r: number;
  q: string;
  t: string;
  a: PendingSwitchChoice;
  e: number;
}

/** Short, signed, stateless identity for an explicit result-card action.
 * The receiver still has to compare every claim with the live authoritative
 * workflow and result snapshot. A signature alone never authorizes execution. */
export class UiActionIdentityService {
  constructor(private readonly signingSecret: string | undefined, private readonly ttlSeconds = 15 * 60,
    private readonly now: () => number = Date.now) {}

  issue(binding: UiResultActionBinding): string | null {
    if (!this.signingSecret || this.signingSecret.length < 32 || !isValidBinding(binding)) return null;
    const payload: TokenPayload = {
      v: 1, u: digest(binding.userId), c: digest(binding.conversationId), w: binding.workflow, i: digest(binding.workflowId),
      r: binding.workflowRevision, x: digest(binding.resultId), a: binding.operation,
      e: Math.floor(this.now() / 1000) + this.ttlSeconds,
    };
    const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `yana1.${encoded}.${this.signature(encoded)}`;
  }

  verify(token: string, userId: string, conversationId: string): VerifiedUiResultAction | null {
    if (!this.signingSecret || this.signingSecret.length < 32 || token.length > 256) return null;
    const match = /^yana1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{20,})$/.exec(token);
    if (!match) return null;
    const [, encoded, suppliedSignature] = match;
    const expected = this.signature(encoded);
    const left = Buffer.from(suppliedSignature);
    const right = Buffer.from(expected);
    if (left.length !== right.length || !timingSafeEqual(left, right)) return null;
    let value: unknown;
    try { value = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')); } catch { return null; }
    if (!isPayload(value) || value.e <= Math.floor(this.now() / 1000) ||
        value.u !== digest(userId) || value.c !== digest(conversationId)) return null;
    return { workflow: value.w, workflowIdHash: value.i, workflowRevision: value.r,
      resultIdHash: value.x, operation: value.a, expiresAt: value.e };
  }

  issuePendingSwitch(binding: PendingSwitchActionBinding): string | null {
    if (!this.signingSecret || this.signingSecret.length < 32 || !isValidPendingSwitchBinding(binding)) return null;
    const payload: PendingSwitchTokenPayload = {
      u: digest(binding.userId), c: digest(binding.conversationId), w: binding.workflow,
      i: digest(binding.workflowId), r: binding.workflowRevision, q: digest(binding.pendingQuestion),
      t: digest(stableJson(binding.proposedTransition)), a: binding.choice,
      e: Math.floor(this.now() / 1000) + this.ttlSeconds,
    };
    const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `yana2.${encoded}.${this.signature(encoded, 'pending-switch')}`;
  }

  verifyPendingSwitch(token: string, userId: string, conversationId: string): VerifiedPendingSwitchAction | null {
    if (!this.signingSecret || this.signingSecret.length < 32 || token.length > 256) return null;
    const match = /^yana2\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{20,})$/.exec(token);
    if (!match) return null;
    const [, encoded, suppliedSignature] = match;
    const expected = this.signature(encoded, 'pending-switch');
    const left = Buffer.from(suppliedSignature);
    const right = Buffer.from(expected);
    if (left.length !== right.length || !timingSafeEqual(left, right)) return null;
    let value: unknown;
    try { value = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')); } catch { return null; }
    if (!isPendingSwitchPayload(value) || value.e <= Math.floor(this.now() / 1000) ||
        value.u !== digest(userId) || value.c !== digest(conversationId)) return null;
    return { workflow: value.w, workflowIdHash: value.i, workflowRevision: value.r,
      pendingQuestionHash: value.q, transitionHash: value.t, choice: value.a, expiresAt: value.e };
  }

  hashIdentity(value: string): string { return digest(value); }
  hashStructuredIdentity(value: unknown): string { return digest(stableJson(value)); }

  private signature(encodedPayload: string, purpose = 'result-action'): string {
    return createHmac('sha256', this.signingSecret!).update(`yana-${purpose}.v1.${encodedPayload}`)
      .digest().subarray(0, 18).toString('base64url');
  }
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('base64url').slice(0, 16);
}

function isValidBinding(value: UiResultActionBinding): boolean {
  return Boolean(value.userId.trim() && value.conversationId.trim() && value.workflowId.trim() && value.resultId.trim()) &&
    Number.isSafeInteger(value.workflowRevision) && value.workflowRevision >= 0 &&
    ['hotel', 'restaurant', 'excursion', 'logistics'].includes(value.workflow) &&
    ['details', 'request'].includes(value.operation);
}

function isPayload(value: unknown): value is TokenPayload {
  if (!value || typeof value !== 'object') return false;
  const payload = value as Partial<TokenPayload>;
  return payload.v === 1 && typeof payload.u === 'string' && typeof payload.c === 'string' &&
    ['hotel', 'restaurant', 'excursion', 'logistics'].includes(payload.w ?? '') &&
    typeof payload.i === 'string' && Number.isSafeInteger(payload.r) && (payload.r ?? -1) >= 0 &&
    typeof payload.x === 'string' && ['details', 'request'].includes(payload.a ?? '') &&
    Number.isSafeInteger(payload.e);
}

function isValidPendingSwitchBinding(value: PendingSwitchActionBinding): boolean {
  return Boolean(value.userId.trim() && value.conversationId.trim() && value.workflowId.trim() &&
    value.pendingQuestion.trim() && value.proposedTransition && typeof value.proposedTransition === 'object') &&
    Number.isSafeInteger(value.workflowRevision) && value.workflowRevision >= 0 &&
    ['hotel', 'restaurant', 'excursion', 'logistics', 'itinerary'].includes(value.workflow) &&
    ['confirm', 'decline'].includes(value.choice);
}

function isPendingSwitchPayload(value: unknown): value is PendingSwitchTokenPayload {
  if (!value || typeof value !== 'object') return false;
  const payload = value as Partial<PendingSwitchTokenPayload>;
  return typeof payload.u === 'string' && typeof payload.c === 'string' &&
    ['hotel', 'restaurant', 'excursion', 'logistics', 'itinerary'].includes(payload.w ?? '') &&
    typeof payload.i === 'string' && Number.isSafeInteger(payload.r) && (payload.r ?? -1) >= 0 &&
    typeof payload.q === 'string' && typeof payload.t === 'string' &&
    ['confirm', 'decline'].includes(payload.a ?? '') && Number.isSafeInteger(payload.e);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map(key => `${JSON.stringify(key)}:${stableJson(object[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function getUiActionIdentityService(): UiActionIdentityService {
  return new UiActionIdentityService(process.env.META_WHATSAPP_ACTION_SIGNING_SECRET);
}
