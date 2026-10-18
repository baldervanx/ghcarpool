import { createHash } from 'node:crypto';
import type { Prisma } from '../generated/prisma/client';

export function jsonValue(value: unknown): Prisma.InputJsonValue {
  if (value instanceof Date) return value.toISOString();
  if (value === null) throw new Error('A top-level JSON value cannot be null');
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(entry => entry === null ? null : jsonValue(entry));
  if (typeof value === 'object' && value !== null) {
    const result: Record<string, Prisma.InputJsonValue | null> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = Reflect.get(value, key);
      if (entry !== undefined) {
        Object.defineProperty(result, key, {
          value: entry === null ? null : jsonValue(entry),
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    }
    return result;
  }
  throw new Error('Unsupported JSON value');
}

export function commandHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(jsonValue(value))).digest('hex');
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
