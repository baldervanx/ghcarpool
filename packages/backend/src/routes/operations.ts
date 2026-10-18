import { randomUUID } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { requireAuth } from '../middleware/auth';
import type { ActorContext, DomainResult } from '../domain/contracts';
import { domainIssue } from '../domain/contracts';
import {
  applicationResult,
  commitPreview,
  createPreview,
  getOperationResult,
  type OperationKind,
} from '../services/operation-service';
import { isRecord } from '../services/operation-codec';

const router = Router();

router.use(requireAuth);

export function browserActor(req: Request): ActorContext {
  return {
    userId: req.user!.id,
    clientId: 'web',
    transport: 'rest',
    isAdmin: req.user!.isAdmin,
    permissions: ['carpool:read', 'carpool:bookings:write', 'carpool:trips:write'],
  };
}

async function respond(res: Response, action: () => Promise<DomainResult>) {
  try {
    res.set('Cache-Control', 'no-store').json(await action());
  } catch (error) {
    const requestId = randomUUID();
    console.error('[operation error]', { requestId, name: error instanceof Error ? error.name : 'UnknownError' });
    const result = applicationResult('rejected', null, [domainIssue('INTERNAL_ERROR',
      'Åtgärdens resultat kunde inte hämtas.', 'Kontrollera kvittensen med samma nyckel innan du försöker igen.')]);
    result.requestId = requestId;
    res.status(500).json(result);
  }
}

function operationKind(value: string): value is OperationKind {
  return value === 'booking' || value === 'trip';
}

router.post('/:kind/preview', async (req, res) => {
  if (!operationKind(req.params.kind) || !isRecord(req.body)) {
    res.status(400).json({ error: 'Ogiltigt kommando' });
    return;
  }
  const kind = req.params.kind;
  await respond(res, () => createPreview(browserActor(req), kind, req.body));
});

router.post('/:kind/commit', async (req, res) => {
  if (!operationKind(req.params.kind) || !isRecord(req.body)
    || Object.keys(req.body).some(key => !['previewId', 'idempotencyKey', 'acknowledgementIds'].includes(key))
    || typeof req.body.previewId !== 'string'
    || typeof req.body.idempotencyKey !== 'string'
    || !Array.isArray(req.body.acknowledgementIds)
    || !req.body.acknowledgementIds.every((value): value is string => typeof value === 'string')) {
    res.status(400).json({ error: 'Ogiltig förhandsgranskning eller bekräftelse' });
    return;
  }
  const { previewId, idempotencyKey, acknowledgementIds } = req.body;
  const kind = req.params.kind;
  await respond(res, () =>
    commitPreview(browserActor(req), kind, previewId, idempotencyKey, acknowledgementIds));
});

router.get('/result', async (req, res) => {
  if ((req.query.operationId !== undefined && typeof req.query.operationId !== 'string')
    || (req.query.idempotencyKey !== undefined && typeof req.query.idempotencyKey !== 'string')) {
    res.status(400).json({ error: 'Ogiltig kvittensreferens' });
    return;
  }
  const operationId = typeof req.query.operationId === 'string' ? req.query.operationId : undefined;
  const idempotencyKey = typeof req.query.idempotencyKey === 'string' ? req.query.idempotencyKey : undefined;
  await respond(res, () => getOperationResult(browserActor(req), { operationId, idempotencyKey }));
});

export default router;
