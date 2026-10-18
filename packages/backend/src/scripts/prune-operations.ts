import prisma from '../db/prisma';

export async function pruneOperations(now = new Date(), retentionDays = 90): Promise<number> {
  if (!Number.isSafeInteger(retentionDays) || retentionDays < 30 || retentionDays > 3650) {
    throw new Error('Operation retention must be an integer between 30 and 3650 days');
  }
  const cutoff = new Date(now.getTime() - retentionDays * 86_400_000);
  return prisma.$transaction(async tx => {
    const previews = await tx.commandPreview.findMany({
      where: { createdAt: { lt: cutoff }, expiresAt: { lt: now } },
      orderBy: { createdAt: 'asc' },
      take: 500,
      select: { id: true, consumedOperationId: true },
    });
    const operationIds = previews.flatMap(preview => preview.consumedOperationId ? [preview.consumedOperationId] : []);
    const retained = await tx.operation.findMany({
      where: { id: { in: operationIds }, createdAt: { gte: cutoff } },
      select: { id: true },
    });
    const retainedIds = new Set(retained.map(operation => operation.id));
    const ids = previews.filter(preview => !preview.consumedOperationId || !retainedIds.has(preview.consumedOperationId))
      .map(preview => preview.id);
    const expiredOperationIds = operationIds.filter(id => !retainedIds.has(id));
    await tx.operationAudit.deleteMany({ where: { operationId: { in: expiredOperationIds } } });
    await tx.operation.deleteMany({ where: { id: { in: expiredOperationIds } } });
    const deleted = await tx.commandPreview.deleteMany({ where: { id: { in: ids } } });
    return deleted.count;
  });
}

if (require.main === module) {
  const days = Number(process.env.OPERATION_RETENTION_DAYS ?? '90');
  pruneOperations(new Date(), days)
    .then(count => console.info('[operation retention]', { deletedPreviews: count }))
    .catch(error => {
      console.error('[operation retention failed]', { name: error instanceof Error ? error.name : 'UnknownError' });
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
