import { describe, expect, it } from 'vitest';
import { UiActionIdentityService } from './UiActionIdentityService.js';

const binding = { userId: 'whatsapp:+94771234567', conversationId: 'conversation:user-1', workflow: 'hotel' as const,
  workflowId: 'hotel-session-1', workflowRevision: 7, resultId: 'place-abc', operation: 'request' as const };

describe('UiActionIdentityService', () => {
  it('binds a signed action to its user, workflow, revision, result and operation', () => {
    const signer = new UiActionIdentityService('x'.repeat(48), 60, () => 1_800_000_000_000);
    const token = signer.issue(binding)!;
    expect(token.length).toBeLessThan(256);
    expect(signer.verify(token, binding.userId, binding.conversationId)).toMatchObject({
      workflow: 'hotel', workflowRevision: 7, operation: 'request',
      workflowIdHash: signer.hashIdentity(binding.workflowId), resultIdHash: signer.hashIdentity(binding.resultId),
    });
    expect(signer.verify(token, 'whatsapp:+94770000000', binding.conversationId)).toBeNull();
    expect(signer.verify(token, binding.userId, 'another-conversation')).toBeNull();
  });

  it('rejects tampered, expired and unavailable-secret identities', () => {
    const now = 1_800_000_000_000;
    const signer = new UiActionIdentityService('x'.repeat(48), 1, () => now);
    const token = signer.issue(binding)!;
    expect(signer.verify(`${token.slice(0, -1)}A`, binding.userId, binding.conversationId)).toBeNull();
    const expired = new UiActionIdentityService('x'.repeat(48), 1, () => now + 2_000);
    expect(expired.verify(token, binding.userId, binding.conversationId)).toBeNull();
    expect(new UiActionIdentityService(undefined).issue(binding)).toBeNull();
  });

  it('keeps a token reusable for safe retry until its revision is changed by the authoritative service', () => {
    const signer = new UiActionIdentityService('x'.repeat(48), 60, () => 1_800_000_000_000);
    const token = signer.issue(binding)!;
    // Stateless verification permits retry after a transient failure. The
    // ControlPlane fences a successful mutation by requiring the same revision.
    expect(signer.verify(token, binding.userId, binding.conversationId)).not.toBeNull();
    expect(signer.verify(token, binding.userId, binding.conversationId)).not.toBeNull();
    expect(signer.verify(token, 'another-user', binding.conversationId)).toBeNull();
  });

  it('binds pending switch confirmations to the exact question, proposal, workflow and revision', () => {
    const signer = new UiActionIdentityService('x'.repeat(48), 60, () => 1_800_000_000_000);
    const pending = { userId: binding.userId, conversationId: binding.conversationId,
      workflow: 'hotel' as const, workflowId: 'hotel-session-1', workflowRevision: 7,
      pendingQuestion: 'Switch from hotel to excursion?',
      proposedTransition: { action: 'workflow_transition', operation: 'switch', target: { workflow: 'excursion' } },
      choice: 'confirm' as const };
    const token = signer.issuePendingSwitch(pending)!;
    expect(token.length).toBeLessThan(256);
    expect(signer.verifyPendingSwitch(token, pending.userId, pending.conversationId)).toMatchObject({
      workflow: 'hotel', workflowRevision: 7, choice: 'confirm',
      workflowIdHash: signer.hashIdentity(pending.workflowId),
      pendingQuestionHash: signer.hashIdentity(pending.pendingQuestion),
      transitionHash: signer.hashStructuredIdentity(pending.proposedTransition),
    });
    expect(signer.verifyPendingSwitch(token, 'another-user', pending.conversationId)).toBeNull();
    expect(signer.verifyPendingSwitch(token, pending.userId, 'another-conversation')).toBeNull();
    expect(signer.verifyPendingSwitch(`${token.slice(0, -1)}A`, pending.userId, pending.conversationId)).toBeNull();
  });
});
