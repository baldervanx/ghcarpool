import React from 'react';
import type { PropsWithChildren } from 'react';
import { useSelector } from 'react-redux';
import { Navigate, useLocation } from 'react-router-dom';
import type { AppStore } from '@/store';

export function ProtectedRoute({ children }: PropsWithChildren) {
  const { user, isMember, firebaseReadOnly } = useSelector((state: AppStore) => state.auth);
  const location = useLocation();
  if (!user || !isMember) {
    const returnTo = location.pathname + location.search + location.hash;
    return <Navigate to={`/login?returnTo=${encodeURIComponent(returnTo)}`} replace />;
  }
  return <>
    {firebaseReadOnly && <div role="status" className="mb-4 rounded border border-amber-500 bg-amber-50 p-3 text-amber-950">
      Bokningar, resor och administration är skrivskyddade. Gör ändringar i den gamla appen.
      Uppgifterna kan vara fördröjda.
    </div>}
    {children}
  </>;
}
