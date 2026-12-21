import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Button } from '@/components/ui/button';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';
import {
  bookingDiagnosticsEnabled,
  clearBookingDiagnostics,
  getBookingDiagnosticState,
  subscribeToBookingDiagnostics,
} from '@/lib/booking-diagnostics';

export function BookingDiagnosticsPanel() {
  const { entries, persistenceWarning } = useSyncExternalStore(subscribeToBookingDiagnostics, getBookingDiagnosticState);
  const [copyStatus, setCopyStatus] = useState('');
  const [open, setOpen] = useState('');
  const logRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [entries, open]);

  if (!bookingDiagnosticsEnabled()) return null;

  const copyLog = async () => {
    try {
      await navigator.clipboard.writeText(entries.map(entry => entry.text).join('\n'));
      setCopyStatus('Loggen kopierades.');
    } catch {
      setCopyStatus('Kopiering misslyckades. Markera och kopiera texten manuellt.');
    }
  };

  return (
    <Accordion type="single" collapsible value={open} onValueChange={setOpen}>
      <AccordionItem value="booking-diagnostics" className="rounded border px-3">
        <AccordionTrigger>
          <span>Bokningsdiagnostik{persistenceWarning ? ' – problem med lagringen' : ''}</span>
        </AccordionTrigger>
        <AccordionContent className="space-y-2 text-sm">
          <p>De senaste 1 000 händelserna sparas lokalt på enheten, utan bokningsinnehåll.</p>
          {persistenceWarning && <p role="alert">{persistenceWarning}</p>}
          <pre ref={logRef} aria-live="polite" className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-muted p-2 text-xs">
            {entries.length ? entries.map(entry => entry.text).join('\n') : 'Inga bokningshändelser ännu.'}
          </pre>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" size="sm" onClick={copyLog} disabled={!entries.length}>Kopiera logg</Button>
            <Button type="button" variant="outline" size="sm" onClick={() => { clearBookingDiagnostics(); setCopyStatus(''); }} disabled={!entries.length && !persistenceWarning}>Rensa logg</Button>
          </div>
          {copyStatus && <p role="status">{copyStatus}</p>}
        </AccordionContent>
      </AccordionItem>
    </Accordion>
  );
}
