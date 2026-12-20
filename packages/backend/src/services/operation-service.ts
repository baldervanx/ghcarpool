import { randomUUID } from 'node:crypto';
import prisma from '../db/prisma';
import type { Prisma } from '../generated/prisma/client';
import type { ActorContext, CommandEvaluation, CommandExecution, DomainIssue, DomainResult } from '../domain/contracts';
import { domainIssue } from '../domain/contracts';
import { DEFAULT_TIMEZONE } from '../domain/time';
import { commandHash, isRecord, jsonValue } from './operation-codec';
import { evaluateBooking, executeBooking } from './booking-service';
import { evaluateBookingEdit, executeBookingEdit } from './booking-edit-service';
import { evaluateTrip, executeTrip } from './trip-service';
import { isFirebaseReadOnly } from '../fb-sync/config';

export type OperationKind = 'booking' | 'booking_edit' | 'trip';

const PREVIEW_TTL_MS = 10 * 60_000;
const POLICY_VERSION = 'booking-trip-v1';

type Evaluator = (
  tx: Prisma.TransactionClient,
  actor: ActorContext,
  input: Record<string, unknown>,
) => Promise<CommandEvaluation>;

type Executor = (
  tx: Prisma.TransactionClient,
  actor: ActorContext,
  input: Record<string, unknown>,
) => Promise<CommandExecution>;

const handlers: Record<OperationKind, { evaluate: Evaluator; execute: Executor }> = {
  booking: { evaluate: evaluateBooking, execute: executeBooking },
  booking_edit: { evaluate: evaluateBookingEdit, execute: executeBookingEdit },
  trip: { evaluate: evaluateTrip, execute: executeTrip },
};

export function applicationResult(
  status: DomainResult['status'],
  data: unknown = null,
  issues: DomainIssue[] = [],
  assumptions: string[] = [],
  timezone = DEFAULT_TIMEZONE,
): DomainResult {
  return {
    schemaVersion: '1',
    status,
    requestId: randomUUID(),
    evaluatedAt: new Date().toISOString(),
    timezone,
    data,
    issues,
    assumptions,
  };
}

function rejected(code: string, message: string, nextAction: string): DomainResult {
  return applicationResult('rejected', null, [domainIssue(code, message, nextAction)]);
}

async function withConfiguredTimezone(tx: Prisma.TransactionClient, result: DomainResult): Promise<DomainResult> {
  const settings = await tx.settings.findUnique({ where: { id: 'main' }, select: { timezone: true } });
  result.timezone = settings?.timezone ?? DEFAULT_TIMEZONE;
  return result;
}

async function refreshActor(tx: Prisma.TransactionClient, actor: ActorContext, kind: OperationKind, lock = false) {
  if (lock) await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${actor.userId} FOR SHARE`;
  const user = await tx.user.findUnique({ where: { id: actor.userId } });
  if (!user?.active) return null;
  const scope = kind === 'trip' ? 'carpool:trips:write' : 'carpool:bookings:write';
  if (actor.transport === 'mcp' && !actor.permissions.includes(scope)) return null;
  return { ...actor, isAdmin: user.isAdmin };
}

function evaluationHash(evaluation: CommandEvaluation): string {
  return commandHash({
    version: POLICY_VERSION,
    command: evaluation.command,
    fingerprint: evaluation.fingerprint,
    issues: evaluation.issues,
    assumptions: evaluation.assumptions,
  });
}

function acknowledgementIds(issues: DomainIssue[], previewId: string, contextHash: string): string[] {
  return issues.filter(issue => issue.severity === 'confirmation').map(issue =>
    `${issue.code}:${commandHash({ issue, previewId, contextHash }).slice(0, 16)}`)
    .sort();
}

function isDomainResult(value: unknown): value is DomainResult {
  if (!isRecord(value) || value.schemaVersion !== '1'
    || !['ready', 'needs_input', 'needs_confirmation', 'rejected', 'committed', 'pending'].includes(String(value.status))
    || typeof value.requestId !== 'string'
    || typeof value.evaluatedAt !== 'string'
    || typeof value.timezone !== 'string'
    || !Array.isArray(value.issues)
    || !Array.isArray(value.assumptions)
    || !value.assumptions.every(entry => typeof entry === 'string')) {
    return false;
  }
  if (!value.issues.every(issue => isRecord(issue) && typeof issue.code === 'string'
    && ['blocker', 'confirmation', 'advisory'].includes(String(issue.severity))
    && typeof issue.messageKey === 'string'
    && isRecord(issue.parameters)
    && Object.values(issue.parameters).every(parameter => parameter === null
      || ['string', 'number', 'boolean'].includes(typeof parameter))
    && typeof issue.message === 'string'
    && typeof issue.nextAction === 'string')) {
    return false;
  }
  if (value.preview !== undefined) {
    const preview = value.preview;
    if (!isRecord(preview) || typeof preview.id !== 'string' || typeof preview.expiresAt !== 'string'
      || !Array.isArray(preview.requiredAcknowledgementIds)
      || !preview.requiredAcknowledgementIds.every(entry => typeof entry === 'string')) {
      return false;
    }
  }
  if (value.operation !== undefined) {
    const operation = value.operation;
    if (!isRecord(operation) || typeof operation.id !== 'string' || typeof operation.outcome !== 'string'
      || (operation.committedAt !== null && typeof operation.committedAt !== 'string')
      || typeof operation.appUrl !== 'string'
      || !Array.isArray(operation.resourceIds)
      || !operation.resourceIds.every(entry => typeof entry === 'string')) {
      return false;
    }
  }
  return true;
}

function decodeResult(value: unknown): DomainResult {
  if (!isDomainResult(value)) throw new Error('Invalid persisted operation receipt');
  return value;
}

export function canonicalResult(result: DomainResult): DomainResult {
  return decodeResult(jsonValue(result));
}

function inputError(error: unknown): DomainResult | null {
  if (error instanceof Error && 'httpStatus' in error && typeof error.httpStatus === 'number'
    && error.httpStatus >= 400 && error.httpStatus < 500) {
    const code = 'code' in error && typeof error.code === 'string' ? error.code : 'COMMAND_REJECTED';
    return applicationResult(error.httpStatus === 400 ? 'needs_input' : 'rejected', null, [
      domainIssue(code, error.message, 'Rätta uppgifterna och förhandsgranska igen.'),
    ]);
  }
  return null;
}

export async function createPreview(
  actor: ActorContext,
  kind: OperationKind,
  command: Record<string, unknown>,
): Promise<DomainResult> {
  if (Buffer.byteLength(JSON.stringify(command), 'utf8') > 32_768) {
    return withConfiguredTimezone(prisma, rejected('COMMAND_TOO_LARGE', 'Förfrågan är för stor.', 'Minska antalet deltagare eller kommentaren.'));
  }
  try {
    const result = await prisma.$transaction(async tx => {
      const currentActor = await refreshActor(tx, actor, kind);
      if (!currentActor) return withConfiguredTimezone(tx, rejected('FORBIDDEN', 'Åtgärden är inte tillåten.', 'Kontrollera konto och behörigheter.'));
      const evaluation = await handlers[kind].evaluate(tx, currentActor, command);
      if (!await refreshActor(tx, actor, kind, true)) {
        return withConfiguredTimezone(tx, rejected('FORBIDDEN', 'Åtgärden är inte tillåten.', 'Kontrollera konto och behörigheter.'));
      }
      const settings = await tx.settings.findUnique({ where: { id: 'main' }, select: { timezone: true } });
      const timezone = settings?.timezone ?? DEFAULT_TIMEZONE;
      if (evaluation.issues.some(issue => issue.severity === 'blocker')) {
        return applicationResult('needs_input', evaluation.data, evaluation.issues, evaluation.assumptions, timezone);
      }
      const previewId = randomUUID();
      const contextHash = evaluationHash(evaluation);
      const ids = acknowledgementIds(evaluation.issues, previewId, contextHash);
      const preview = await tx.commandPreview.create({
        data: {
          id: previewId,
          actorId: actor.userId,
          clientId: actor.clientId,
          kind,
          command: jsonValue({ input: evaluation.command, carIds: [...new Set(evaluation.carIds)].sort() }),
          contextHash,
          acknowledgementIds: jsonValue(ids),
          expiresAt: new Date(Date.now() + PREVIEW_TTL_MS),
        },
      });
      const result = applicationResult(ids.length ? 'needs_confirmation' : 'ready',
        evaluation.data, evaluation.issues, evaluation.assumptions, timezone);
      result.preview = {
        id: preview.id,
        expiresAt: preview.expiresAt.toISOString(),
        summary: evaluation.data,
        requiredAcknowledgementIds: ids,
      };
      return result;
    }, { isolationLevel: 'RepeatableRead' });
    return canonicalResult(result);
  } catch (error) {
    const result = inputError(error);
    if (result) return withConfiguredTimezone(prisma, result);
    throw error;
  }
}

export async function commitPreview(
  actor: ActorContext,
  kind: OperationKind,
  previewId: string,
  idempotencyKey: string,
  acknowledgements: string[],
): Promise<DomainResult> {
  if (isFirebaseReadOnly()) {
    return rejected('FIREBASE_READ_ONLY', 'Skrivningar är avstängda i Firebase-läsläget.',
      'Använd den gamla appen för ändringar.');
  }
  if (!/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey)
    || typeof previewId !== 'string' || !previewId || previewId.length > 128
    || !Array.isArray(acknowledgements) || acknowledgements.length > 50
    || acknowledgements.some(value => typeof value !== 'string' || value.length > 200)
    || new Set(acknowledgements).size !== acknowledgements.length) {
    return withConfiguredTimezone(prisma, rejected('INVALID_COMMIT', 'Ogiltig förhandsgranskning, kvittensnyckel eller bekräftelse.',
      'Använd en giltig förhandsgranskning och samma nyckel vid återförsök.'));
  }
  const hash = commandHash({ kind, previewId, acknowledgements: [...acknowledgements].sort() });
  let notification: (() => void) | undefined;
  let replayed = false;
  const result = await prisma.$transaction(async tx => {
    let currentActor = await refreshActor(tx, actor, kind);
    if (!currentActor) return withConfiguredTimezone(tx, rejected('FORBIDDEN', 'Åtgärden är inte tillåten.', 'Kontrollera konto och behörigheter.'));

    const keyLock = JSON.stringify(['operation', actor.userId, actor.clientId, idempotencyKey]);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${keyLock}, 0))`;
    const previous = await tx.operation.findUnique({
      where: { actorId_clientId_idempotencyKey: { actorId: actor.userId, clientId: actor.clientId, idempotencyKey } },
    });
    if (previous) {
      replayed = previous.commandHash === hash;
      return replayed
        ? decodeResult(previous.result)
        : withConfiguredTimezone(tx, rejected('IDEMPOTENCY_CONFLICT', 'Nyckeln har redan använts för ett annat kommando.',
          'Återanvänd bara nyckeln för exakt samma kommando.'));
    }

    const previewLock = JSON.stringify(['preview', previewId]);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${previewLock}, 0))`;
    const preview = await tx.commandPreview.findUnique({ where: { id: previewId } });
    if (!preview || preview.actorId !== actor.userId || preview.clientId !== actor.clientId || preview.kind !== kind) {
      return withConfiguredTimezone(tx, rejected('PREVIEW_NOT_FOUND', 'Förhandsgranskningen hittades inte.', 'Skapa en ny förhandsgranskning.'));
    }
    if (preview.consumedOperationId) {
      const operation = await tx.operation.findUniqueOrThrow({ where: { id: preview.consumedOperationId } });
      replayed = true;
      return decodeResult(operation.result);
    }
    if (!isRecord(preview.command) || !isRecord(preview.command.input)
      || !Array.isArray(preview.command.carIds)
      || !preview.command.carIds.every((id): id is string => typeof id === 'string')) {
      throw new Error('Invalid persisted preview command');
    }
    for (const carId of [...new Set(preview.command.carIds)].sort()) {
      await tx.$queryRaw`SELECT id FROM "Car" WHERE id = ${carId} FOR UPDATE`;
    }
    currentActor = await refreshActor(tx, actor, kind, true);
    if (!currentActor) return withConfiguredTimezone(tx, rejected('FORBIDDEN', 'Åtgärden är inte tillåten.', 'Kontrollera konto och behörigheter.'));
    let evaluation: CommandEvaluation | undefined;
    let outcome: DomainResult | undefined;
    const settings = await tx.settings.findUnique({ where: { id: 'main' }, select: { timezone: true } });
    const timezone = settings?.timezone ?? DEFAULT_TIMEZONE;
    if (preview.expiresAt.getTime() <= Date.now()) {
      outcome = rejected('PREVIEW_EXPIRED', 'Förhandsgranskningen har gått ut.', 'Förhandsgranska på nytt.');
    } else {
      try {
        evaluation = await handlers[kind].evaluate(tx, currentActor, preview.command.input);
        if (evaluationHash(evaluation) !== preview.contextHash
          || evaluation.issues.some(issue => issue.severity === 'blocker')) {
          outcome = rejected('STALE_PREVIEW', 'Förutsättningarna har ändrats sedan förhandsgranskningen.',
            'Förhandsgranska och bekräfta de aktuella uppgifterna igen.');
        }
      } catch (error) {
        outcome = inputError(error) ?? undefined;
        if (!outcome) throw error;
      }
    }
    if (!outcome && evaluation) {
      const required = acknowledgementIds(evaluation.issues, preview.id, preview.contextHash);
      if (commandHash([...acknowledgements].sort()) !== commandHash(required)) {
        const confirmation = applicationResult('needs_confirmation',
          evaluation.data, evaluation.issues, evaluation.assumptions, timezone);
        confirmation.preview = {
          id: preview.id,
          expiresAt: preview.expiresAt.toISOString(),
          summary: evaluation.data,
          requiredAcknowledgementIds: required,
        };
        return confirmation;
      }
    }
    const operationId = randomUUID();
    let resourceIds: string[] = [];
    if (!outcome && evaluation) {
      const execution = await handlers[kind].execute(tx, currentActor, evaluation.command);
      resourceIds = execution.resourceIds;
      notification = execution.afterCommit;
      outcome = applicationResult('committed', execution.data, evaluation.issues, evaluation.assumptions, timezone);
    }
    if (!outcome) throw new Error('Missing operation outcome');
    outcome.timezone = timezone;
    outcome.operation = {
      id: operationId,
      outcome: outcome.status === 'committed' ? 'committed' : 'rejected',
      committedAt: outcome.status === 'committed' ? new Date().toISOString() : null,
      resourceIds,
      appUrl: kind === 'trip' ? '/register-trip' : '/booking-overview',
    };
    const persisted = canonicalResult(outcome);
    await tx.operation.create({
      data: {
        id: operationId,
        actorId: actor.userId,
        clientId: actor.clientId,
        idempotencyKey,
        commandHash: hash,
        previewId,
        outcome: outcome.operation.outcome,
        result: jsonValue(persisted),
      },
    });
    await tx.commandPreview.update({ where: { id: previewId }, data: { consumedOperationId: operationId } });
    await tx.operationAudit.create({
      data: {
        operationId,
        actorId: actor.userId,
        clientId: actor.clientId,
        action: kind,
        resourceIds: jsonValue(resourceIds),
        acknowledgementIds: jsonValue([...acknowledgements].sort()),
      },
    });
    return persisted;
  }, { maxWait: 10_000, timeout: 20_000 }).catch((error: unknown) => {
    const rejection = inputError(error);
    if (!rejection) throw error;
    notification = undefined;
    return withConfiguredTimezone(prisma, rejection);
  });
  if (notification) {
    try {
      notification();
    } catch {
      console.error('[operation notification failed]', { operationId: result.operation?.id });
    }
  }
  console.info('[domain operation]', {
    kind,
    status: result.status,
    operationId: result.operation?.id,
    replayed,
    issueCodes: result.issues.map(issue => issue.code),
  });
  return canonicalResult(result);
}

export async function getOperationResult(
  actor: ActorContext,
  query: { operationId?: string; idempotencyKey?: string },
): Promise<DomainResult> {
  if (Boolean(query.operationId) === Boolean(query.idempotencyKey)) {
    return withConfiguredTimezone(prisma, rejected('INVALID_OPERATION_REFERENCE', 'Ange antingen operationens ID eller kvittensnyckeln.',
      'Använd referensen från den tidigare förfrågan.'));
  }
  const user = await prisma.user.findUnique({ where: { id: actor.userId }, select: { active: true } });
  if (!user?.active) return withConfiguredTimezone(prisma, rejected('FORBIDDEN', 'Kontot är inte aktivt.', 'Kontakta administratören.'));
  const operation = await prisma.operation.findFirst({
    where: {
      actorId: actor.userId,
      clientId: actor.clientId,
      ...(query.operationId ? { id: query.operationId } : { idempotencyKey: query.idempotencyKey }),
    },
  });
  if (!operation) {
    return withConfiguredTimezone(prisma, rejected('OPERATION_NOT_FOUND', 'Ingen beständig kvittens hittades.',
      'Återförsök med samma förhandsgranskning och samma kvittensnyckel; skapa inte en ny bokning.'));
  }
  if (actor.transport === 'mcp') {
    const audit = await prisma.operationAudit.findFirst({ where: { operationId: operation.id }, select: { action: true } });
    const requiredScope = audit?.action === 'booking' || audit?.action === 'booking_edit'
      ? 'carpool:bookings:write'
      : audit?.action === 'trip'
        ? 'carpool:trips:write'
        : null;
    if (!requiredScope || !actor.permissions.includes(requiredScope)) {
      return withConfiguredTimezone(prisma, rejected('INSUFFICIENT_SCOPE', 'Behörighet för den ursprungliga åtgärden saknas.',
        'Begär samma behörighet som användes för åtgärden.'));
    }
  }
  return decodeResult(operation.result);
}
