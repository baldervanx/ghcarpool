import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { DEFAULT_TIMEZONE } from '../domain/time';
import type { ActorContext } from '../domain/contracts';
import type { ApplicationToolName, Diagnostics, ExecuteApplicationTool } from './contracts';

const id = z.string().trim().min(1).max(128);
const query = z.string().trim().min(1).max(160);
const date = z.iso.date();
const minute = z.number().int().min(0).max(1440);
const distance = z.number().int().min(0).max(100000);
const participants = z.array(id).min(1).max(50).refine(values => new Set(values).size === values.length, 'Duplicate participants');
const car = { carId: id.optional(), carQuery: query.optional() };
const trip = { ...car, bookingId: id.optional(), userIds: participants.optional(), comment: z.string().max(2000).optional() };
const destination = {
  destinationId: id.optional(), destinationQuery: query.optional(), distance: distance.optional(),
  newDestination: z.strictObject({
    name: z.string().trim().min(1).max(200), distance,
  }).optional(),
};
const commit = z.strictObject({
  previewId: id, idempotencyKey: z.string().min(16).max(128).regex(/^[A-Za-z0-9_-]+$/),
  acknowledgementIds: z.array(id).max(50).default([]),
});

const issueSchema = z.strictObject({
  code: z.string(), severity: z.enum(['blocker', 'confirmation', 'advisory']),
  field: z.string().optional(), resourceId: z.string().optional(),
  messageKey: z.string(), parameters: z.record(z.string(), z.json()),
  message: z.string(), nextAction: z.string(),
});
const commonOutput = {
  schemaVersion: z.literal('1'), requestId: z.string().min(1),
  evaluatedAt: z.iso.datetime(), timezone: z.string().max(100),
  data: z.json(), assumptions: z.array(z.string()), issues: z.array(issueSchema),
  clarification: z.json().optional(),
  preview: z.strictObject({
    id: z.string(), expiresAt: z.iso.datetime(), summary: z.json(), requiredAcknowledgementIds: z.array(z.string()),
  }).optional(),
  operation: z.strictObject({
    id: z.string(), outcome: z.string(), committedAt: z.iso.datetime().nullable(),
    resourceIds: z.array(z.string()), appUrl: z.string(),
  }).optional(),
};
export const domainResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ ...commonOutput, status: z.literal('ready') }),
  z.strictObject({ ...commonOutput, status: z.literal('needs_input') }),
  z.strictObject({ ...commonOutput, status: z.literal('needs_confirmation') }),
  z.strictObject({ ...commonOutput, status: z.literal('rejected') }),
  z.strictObject({ ...commonOutput, status: z.literal('committed') }),
  z.strictObject({ ...commonOutput, status: z.literal('pending') }),
]);
// The released SDK requires an object-root output schema, not a union root.
const outputSchema = z.strictObject({
  ...commonOutput, status: z.enum(['ready', 'needs_input', 'needs_confirmation', 'rejected', 'committed', 'pending']),
});

export const toolDefinitions = {
  get_booking_context: {
    description: 'Read your user context, server date/time, Europe/Stockholm timezone and booking policy. Use this before interpreting "tomorrow". No mutation.',
    schema: z.strictObject({ locale: z.enum(['sv', 'en']).optional() }),
  },
  find_available_cars: {
    description: 'Find time availability on an absolute YYYY-MM-DD date. Minutes are local minutes after midnight (0..1440). Omitted interval means remaining today or the whole future day; wholeDay explicitly requests the whole day. Distance is TOTAL round-trip kilometres, never one-way. No mutation.',
    schema: z.strictObject({
      date, startTime: minute.optional(), endTime: minute.optional(), wholeDay: z.boolean().optional(),
      ...car, ...destination,
    }),
  },
  get_my_bookings: {
    description: 'Read only your bookings within an inclusive bounded date interval (at most 366 days / 200 results), with logging status. Example: {"startDate":"2026-10-17","endDate":"2026-10-18"}.',
    schema: z.strictObject({ startDate: date, endDate: date, ...car })
      .refine(value => {
        const days = (Date.parse(value.endDate) - Date.parse(value.startDate)) / 86400000;
        return days >= 0 && days <= 365;
      }, 'Date interval must be ordered and at most 366 days'),
  },
  preview_booking: {
    description: 'Preview a booking without reserving a car or creating a destination. Provide either date (single day) or startDate and endDate (multi-day, inclusive, at most 21 days). For multi-day, startTime applies to startDate and endTime to endDate; the middle days are full days and distance is charged on the last day only. Times are integer local minutes, dates are YYYY-MM-DD, distance is TOTAL round-trip km. Explicit newDestination requires name and distance and is not created until commit. Participants default to you if omitted. Return clarification or explicit warnings requiring real user acknowledgement; never invent acknowledgements. A preview can expire or become stale.',
    schema: z.strictObject({
      date: date.optional(), startDate: date.optional(), endDate: date.optional(),
      startTime: minute, endTime: minute, ...car, ...destination,
      userIds: participants.optional(), comment: z.string().max(2000).optional(),
    }).superRefine((value, ctx) => {
      const multiDay = value.startDate !== undefined || value.endDate !== undefined;
      if (multiDay) {
        if (value.date !== undefined) ctx.addIssue({ code: 'custom', path: ['date'], message: 'Use either date or startDate and endDate' });
        if (value.startDate === undefined || value.endDate === undefined) {
          ctx.addIssue({ code: 'custom', path: ['endDate'], message: 'Multi-day bookings require startDate and endDate' });
        }
        return;
      }
      if (value.date === undefined) ctx.addIssue({ code: 'custom', path: ['date'], message: 'Provide date or startDate and endDate' });
      if (value.startTime >= value.endTime) ctx.addIssue({ code: 'custom', path: ['endTime'], message: 'Start must precede end' });
    }),
    scope: 'carpool:bookings:write',
  },
  commit_booking: {
    description: 'Create exactly the immutable previewed booking after consent. Idempotent ONLY with the same durable idempotencyKey and payload; never use a new key after a timeout. Required acknowledgement IDs must reflect actual user confirmation. Recover using get_operation_result.',
    schema: commit, scope: 'carpool:bookings:write', mutates: true,
  },
  preview_booking_edit: {
    description: 'Preview changing the car of one of your bookings (action change_car with carId/carQuery), swapping the cars of two of your bookings (action swap with otherBookingId), or deleting one of your bookings (action delete). Only owners or admins may edit; logged and recurring-series bookings are blocked; the 21-day limit does not apply. Does not write. Missing information returns needs_input; real warnings need user confirmation.',
    schema: z.strictObject({
      action: z.enum(['change_car', 'swap', 'delete']),
      bookingId: id,
      carId: id.optional(),
      carQuery: z.string().min(1).max(160).optional(),
      otherBookingId: id.optional(),
    }),
    scope: 'carpool:bookings:write',
  },
  commit_booking_edit: {
    description: 'Atomically apply the exact previewed booking edit (change car, swap, or delete) after consent. Idempotent ONLY with the same durable key and payload; never use a new key after a timeout. Required acknowledgement IDs must reflect actual user confirmation. Recover using get_operation_result.',
    schema: commit, scope: 'carpool:bookings:write', mutates: true,
  },
  get_trip_logging_context: {
    description: 'Read authoritative latest odometer (km), eligible bookings, participant/comment requirements and warnings for a car (including unlogged predecessor bookings, even when several bookings are eligible). No recent-history cutoff. Supply a car ID/query or booking ID. No mutation.',
    schema: z.strictObject({ ...car, bookingId: id.optional() }),
  },
  preview_trip_log: {
    description: 'Preview trip logging without writing. Supply car/booking reference and exactly one full odo in km or finalDigits as a string preserving leading zeroes. Set unlinked:true only for an explicit choice to log without a booking; otherwise the service proposes a single eligible booking or asks when ambiguous. Unlogged predecessor bookings on the car produce warnings that need acknowledgement, even if the actor took part in them. Distance/cost are derived by the service, never supplied by the agent. Missing information returns needs_input; real warnings need user confirmation.',
    schema: z.strictObject({
      ...trip, odo: z.number().int().min(1).max(2147483647).optional(),
      finalDigits: z.string().regex(/^\d{1,9}$/).optional(),
      unlinked: z.boolean().optional(),
    }).refine(value => (value.odo === undefined) !== (value.finalDigits === undefined), 'Provide exactly one odometer representation')
      .refine(value => !(value.unlinked === true && value.bookingId !== undefined), 'Unlinked logging cannot specify a booking'),
    scope: 'carpool:trips:write',
  },
  commit_trip_log: {
    description: 'Atomically register the exact previewed trip and mark linked bookings logged. Idempotent ONLY with the same durable key and payload. Never fabricate warning acknowledgements. After a lost response recover by operation/key rather than making a new write.',
    schema: commit, scope: 'carpool:trips:write', mutates: true,
  },
  get_operation_result: {
    description: 'Recover an authoritative write receipt by operationId OR idempotencyKey, never both. Retrieval is restricted to your user AND OAuth client, and requires the original operation write scope. This query never retries or performs a mutation.',
    schema: z.strictObject({ operationId: id.optional(), idempotencyKey: z.string().min(16).max(128).optional() })
      .refine(value => Boolean(value.operationId) !== Boolean(value.idempotencyKey), 'Provide exactly one operation reference'),
  },
} satisfies Record<ApplicationToolName, { description: string; schema: z.ZodType<Record<string, unknown>>; scope?: string; mutates?: boolean }>;

export function createToolServer(options: {
  actor: ActorContext; writesEnabled: boolean; executeApplicationTool: ExecuteApplicationTool;
  requestId: string; diagnostics: Diagnostics;
}): McpServer {
  const server = new McpServer({ name: 'ghcarpool', version: '1.0.0' });
  for (const [name, definition] of Object.entries(toolDefinitions)) {
    const scope = 'scope' in definition ? definition.scope : undefined;
    if (scope && (!options.writesEnabled || !options.actor.permissions.includes(scope))) continue;
    const mutates = 'mutates' in definition && definition.mutates;
    server.registerTool(name, {
      description: definition.description, inputSchema: definition.schema, outputSchema,
      annotations: { readOnlyHint: !mutates, destructiveHint: false, idempotentHint: !mutates, openWorldHint: false },
    }, async (args: Record<string, unknown>): Promise<CallToolResult> => {
      try {
        const result = await options.executeApplicationTool(options.actor, name, args);
        const structuredContent = domainResultSchema.parse({ ...result, requestId: options.requestId });
        return { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent,
          isError: structuredContent.status === 'rejected' };
      } catch {
        options.diagnostics({ code: 'tool_execution_failed', requestId: options.requestId });
        const structuredContent = {
          schemaVersion: '1' as const, status: 'rejected' as const, requestId: options.requestId,
          evaluatedAt: new Date().toISOString(), timezone: DEFAULT_TIMEZONE, data: null, assumptions: [],
          issues: [{
            code: 'INTERNAL_ERROR', severity: 'blocker', messageKey: 'INTERNAL_ERROR', parameters: {},
            message: 'An unexpected error occurred. Use the request ID for support.',
            nextAction: 'For uncertain writes retrieve the operation result before retrying.',
          }],
        };
        return { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent, isError: true };
      }
    });
  }
  return server;
}
