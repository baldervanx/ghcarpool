export interface ActorContext {
  userId: string;
  clientId: string;
  transport: 'rest' | 'mcp';
  permissions: string[];
  isAdmin: boolean;
}

export interface DomainIssue {
  code: string;
  severity: 'blocker' | 'confirmation' | 'advisory';
  field?: string;
  resourceId?: string;
  messageKey: string;
  parameters: Record<string, string | number | boolean | null>;
  message: string;
  nextAction: string;
}

export type DomainStatus = 'ready' | 'needs_input' | 'needs_confirmation' | 'rejected' | 'committed' | 'pending';

export interface DomainResult {
  schemaVersion: '1';
  status: DomainStatus;
  requestId: string;
  evaluatedAt: string;
  timezone: string;
  data: unknown;
  assumptions: string[];
  issues: DomainIssue[];
  clarification?: unknown;
  preview?: {
    id: string;
    expiresAt: string;
    summary: unknown;
    requiredAcknowledgementIds: string[];
  };
  operation?: {
    id: string;
    outcome: string;
    committedAt: string | null;
    resourceIds: string[];
    appUrl: string;
  };
}

export interface CommandEvaluation {
  command: Record<string, unknown>;
  data: unknown;
  issues: DomainIssue[];
  assumptions: string[];
  fingerprint: unknown;
  carIds: string[];
}

export interface CommandExecution {
  data: unknown;
  resourceIds: string[];
  afterCommit?: () => void;
}

export function domainIssue(
  code: string,
  message: string,
  nextAction: string,
  severity: DomainIssue['severity'] = 'blocker',
  field?: string,
): DomainIssue {
  return { code, severity, messageKey: code, parameters: {}, message, nextAction, ...(field ? { field } : {}) };
}
