import { z } from 'zod';

export interface SourceDocument {
  id: string;
  data: unknown;
  createTime?: unknown;
}

export class ImportError extends Error {
  constructor(readonly code: string, readonly documentId: string) {
    super(code);
  }
}

export function reference(value: unknown, collection: string): string | null {
  if (value == null || value === '') return null;
  if (typeof value === 'string') return value;
  const parsed = z.object({ id: z.string().min(1), path: z.string() }).safeParse(value);
  if (!parsed.success || parsed.data.path !== `${collection}/${parsed.data.id}`) return null;
  return parsed.data.id;
}

export function sourceDate(value: unknown): Date | null {
  if (value && typeof value === 'object' && 'toDate' in value
    && typeof value.toDate === 'function') {
    value = value.toDate();
  }
  if (typeof value === 'string' || typeof value === 'number') value = new Date(value);
  return value instanceof Date && Number.isFinite(value.getTime()) ? value : null;
}

export function importErrorDetails(error: unknown): {
  code: string; documentId?: string; errorType?: string; origin?: string;
} {
  if (error instanceof ImportError) return { code: error.code, documentId: error.documentId };
  if (error instanceof Error && 'code' in error && typeof error.code === 'string'
    && /^P\d{4}$/.test(error.code)) return { code: error.code };
  if (error instanceof Error) {
    const type = /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.name) ? error.name : 'Error';
    const frame = error.stack?.match(
      /(?:^|\n)\s+at\s+[^\n]*[\\/]fb-sync[\\/]([a-z0-9-]+\.(?:ts|js)):(\d+):(\d+)\)?(?:\n|$)/i,
    );
    return {
      code: 'IMPORT_FAILED', errorType: type,
      ...(frame ? { origin: `${frame[1]}:${frame[2]}:${frame[3]}` } : {}),
    };
  }
  return { code: 'IMPORT_FAILED' };
}
