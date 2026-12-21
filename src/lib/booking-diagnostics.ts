export interface BookingTrace {
  log(message: string): void;
  error(message: string, error: unknown): void;
}

export interface BookingDiagnosticEntry {
  id: number;
  text: string;
}

export interface BookingDiagnosticState {
  entries: BookingDiagnosticEntry[];
  persistenceWarning: string | null;
}

const eventName = 'booking-diagnostics-changed';
const storageKey = 'booking-diagnostics-v1';
const maxEntries = 1000;
let state: BookingDiagnosticState = { entries: [], persistenceWarning: null };
let loaded = false;
let storageAvailable = true;
let nextEntryId = 0;
let nextOperationId = 0;

export const bookingDiagnosticsEnabled = () => import.meta.env.VITE_BOOKING_DIAGNOSTICS === 'true';

function isStoredEntry(value: unknown): value is BookingDiagnosticEntry {
  return value !== null && typeof value === 'object'
    && 'id' in value && typeof value.id === 'number' && Number.isSafeInteger(value.id) && value.id > 0
    && 'text' in value && typeof value.text === 'string' && value.text.length <= 512;
}

function loadDiagnostics(): void {
  if (loaded || !bookingDiagnosticsEnabled()) return;
  loaded = true;
  try {
    const stored = window.localStorage.getItem(storageKey);
    if (!stored) return;
    const parsed: unknown = JSON.parse(stored);
    if (!Array.isArray(parsed) || !parsed.every(isStoredEntry)) throw new Error('Invalid diagnostic log');
    const entries = parsed.slice(-maxEntries);
    state = { entries, persistenceWarning: null };
    for (const entry of entries) {
      nextEntryId = Math.max(nextEntryId, entry.id);
      const match = entry.text.match(/ #(\d+) \+/);
      if (match) nextOperationId = Math.max(nextOperationId, Number(match[1]));
    }
  } catch {
    storageAvailable = false;
    state = { ...state, persistenceWarning: 'Kunde inte läsa den sparade loggen. Nya händelser sparas bara i minnet.' };
  }
}

export function getBookingDiagnosticState(): BookingDiagnosticState {
  loadDiagnostics();
  return state;
}

export const getBookingDiagnostics = () => getBookingDiagnosticState().entries;

function appendDiagnostic(text: string): void {
  loadDiagnostics();
  const entries = [...state.entries, { id: ++nextEntryId, text }].slice(-maxEntries);
  state = { ...state, entries };
  if (storageAvailable) {
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(entries));
    } catch {
      storageAvailable = false;
      state = { ...state, persistenceWarning: 'Loggen kunde inte sparas. Nya händelser finns bara i minnet.' };
    }
  }
  window.dispatchEvent(new Event(eventName));
}

export function recordBookingDiagnostic(message: string): void {
  if (!bookingDiagnosticsEnabled()) return;
  appendDiagnostic(`${new Date().toISOString()} ${message}`);
}

function errorCode(error: unknown): string {
  return error && typeof error === 'object' && 'code' in error
    && typeof error.code === 'string' && /^[a-z0-9/-]{1,60}$/i.test(error.code)
    ? error.code : 'okänt';
}

export function recordBookingDiagnosticError(message: string, error: unknown): void {
  recordBookingDiagnostic(`${message} (felkod=${errorCode(error)})`);
}

export function subscribeToBookingDiagnostics(listener: () => void): () => void {
  window.addEventListener(eventName, listener);
  return () => window.removeEventListener(eventName, listener);
}

export function clearBookingDiagnostics(): void {
  loadDiagnostics();
  let persistenceWarning: string | null = null;
  try {
    window.localStorage.removeItem(storageKey);
    storageAvailable = true;
  } catch {
    storageAvailable = false;
    persistenceWarning = 'Loggen kunde inte rensas från lagringen och kan visas igen efter omladdning.';
  }
  state = { entries: [], persistenceWarning };
  window.dispatchEvent(new Event(eventName));
}

const disabledTrace: BookingTrace = { log: () => {}, error: () => {} };

export function startBookingTrace(operation: string): BookingTrace {
  if (!bookingDiagnosticsEnabled()) return disabledTrace;

  loadDiagnostics();
  const operationId = ++nextOperationId;
  const start = performance.now();
  const log = (message: string) => {
    const elapsed = Math.round(performance.now() - start);
    appendDiagnostic(`${new Date().toISOString()} #${operationId} +${elapsed} ms ${message}`);
  };
  log(`${operation} startar (online=${navigator.onLine}, sida=${document.visibilityState})`);

  return {
    log,
    error: (message, error) => log(`${message} (felkod=${errorCode(error)})`),
  };
}
