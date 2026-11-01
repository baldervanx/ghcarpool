export type { ActorContext, DomainResult } from '../domain/contracts';

export type ApplicationToolName =
  | 'get_booking_context' | 'find_available_cars' | 'get_my_bookings'
  | 'preview_booking' | 'commit_booking' | 'get_trip_logging_context'
  | 'preview_trip_log' | 'commit_trip_log' | 'get_operation_result'
  | 'preview_booking_edit' | 'commit_booking_edit';

export type ExecuteApplicationTool = typeof import('../services/mcp-service').executeApplicationTool;

export type DiagnosticCode = 'authentication_unavailable' | 'tool_execution_failed' | 'transport_failed' | 'request_timeout';
export type Diagnostics = (event: { code: DiagnosticCode; requestId: string }) => void;
