import React, { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';

type VersionStatus = 'checking' | 'current' | 'available' | 'error';

export function AppUpdateNotice() {
  const [status, setStatus] = useState<VersionStatus>('checking');
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    if (!__APP_VERSION_CHECK_ENABLED__) return;

    let active = true;
    let controller: AbortController | null = null;
    const check = async () => {
      if (document.visibilityState !== 'visible' || controller) return;
      const request = new AbortController();
      controller = request;
      const timeout = window.setTimeout(() => request.abort(), 10000);
      try {
        const response = await fetch(`${import.meta.env.BASE_URL}version.json`, {
          cache: 'no-store',
          signal: request.signal,
        });
        if (!response.ok) throw new Error(`Version check failed: ${response.status}`);
        const version: unknown = await response.json();
        if (!version || typeof version !== 'object' || !('id' in version) ||
            typeof version.id !== 'string' || !version.id) {
          throw new Error('Invalid version response');
        }
        if (active) setStatus(version.id === __APP_BUILD_ID__ ? 'current' : 'available');
      } catch (error) {
        if (active) {
          console.warn('Kunde inte kontrollera appversionen:', error);
          setStatus(previous => previous === 'available' ? previous : 'error');
        }
      } finally {
        window.clearTimeout(timeout);
        controller = null;
      }
    };

    void check();
    const interval = window.setInterval(check, 5 * 60 * 1000);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      active = false;
      controller?.abort();
      window.clearInterval(interval);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [retry]);

  if (status !== 'available' && status !== 'error') return null;

  return (
    <Card>
      <CardHeader className="py-4">
        <CardTitle className="text-xl">
          {status === 'available' ? 'Ny version finns' : 'Versionskontrollen misslyckades'}
        </CardTitle>
      </CardHeader>
      <CardContent className="py-4 space-y-2 text-sm">
        {status === 'available' ? (
          <>
            <p>Kontrollera att alla sparningar är klara innan du uppdaterar. Appen laddas om.</p>
            <Button variant="outline" onClick={() => window.location.reload()}>Uppdatera appen</Button>
          </>
        ) : (
          <>
            <p>Det gick inte att kontrollera om en ny version finns. Försök igen när du har kontakt med nätverket.</p>
            <Button variant="outline" onClick={() => setRetry(value => value + 1)}>Försök igen</Button>
          </>
        )}
      </CardContent>
    </Card>
  );
}
