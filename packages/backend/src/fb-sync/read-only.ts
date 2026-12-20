import type { Request, Response, NextFunction } from 'express';

export function guardFirebaseReadOnly(req: Request, res: Response, next: NextFunction): void {
  const write = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
  const protectedPath = /^\/(?:bookings|trips|admin)(?:\/|$)/.test(req.path)
    || /^\/operations\/(?:booking|booking_edit|trip)\/commit$/.test(req.path);
  if (write && protectedPath) {
    res.status(503).json({ error: 'Skrivningar är avstängda i Firebase-läsläget.' });
    return;
  }
  next();
}
