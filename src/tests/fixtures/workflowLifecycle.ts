/** Seed lifecycle state directly through the repository for a test fixture.
 * Production lifecycle changes must use a CORE-authorized ControlPlane event. */
export async function setWorkflowLifecycleFixture(service: any, userId: string,
  lifecycleStatus: 'active' | 'paused'): Promise<void> {
  const session = await service.getAuthoritative(userId);
  if (!session) throw new Error(`Missing workflow fixture for ${userId}`);
  await service.repository.upsert({ ...session, lifecycleStatus, updatedAt: new Date().toISOString() }, session.revision ?? 0);
  await service.invalidateAfterTransaction(userId);
}
