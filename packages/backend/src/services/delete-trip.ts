import prisma from '../db/prisma';
import { bookingInclude, publishBookingParent, touchBookingParents } from '../lib/booking-events';
import { sendEvent } from '../lib/sse';

export class TripDeletionError extends Error {
  constructor(message: string, public httpStatus: number) {
    super(message);
  }
}

export async function deleteLatestTrip(id: string, actor: { id: string; isAdmin: boolean }) {
  const reference = await prisma.trip.findUnique({ where: { id }, select: { carId: true } });
  if (!reference) throw new TripDeletionError('Resa hittades inte', 404);

  const result = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "Car" WHERE id = ${reference.carId} FOR UPDATE`;
    const trip = await tx.trip.findUnique({ where: { id }, include: { users: true } });
    if (!trip) throw new TripDeletionError('Resa hittades inte', 404);
    if (trip.byUserId !== actor.id && !actor.isAdmin) throw new TripDeletionError('Åtkomst nekad', 403);

    const laterOrAmbiguous = await tx.trip.findFirst({
      where: { carId: trip.carId, id: { not: id }, odo: { gte: trip.odo } }, select: { id: true },
    });
    if (laterOrAmbiguous) {
      throw new TripDeletionError('Endast bilens senaste loggning kan raderas', 409);
    }

    const bookings = await tx.booking.findMany({ where: { logged: id }, include: { parent: true } });
    if (bookings.some(booking => booking.parent.carId !== trip.carId)) {
      throw new TripDeletionError('Loggningen är kopplad till en bokning på ett annat fordon', 409);
    }
    const parentIds = [...new Set(bookings.map(booking => booking.parentId))];
    await tx.booking.updateMany({ where: { logged: id }, data: { logged: null } });
    await touchBookingParents(tx, parentIds);
    await tx.trip.delete({ where: { id } });
    const parents = await tx.dateCarBooking.findMany({
      where: { id: { in: parentIds } }, include: bookingInclude,
    });
    return { trip, parents };
  });

  sendEvent('trips', 'remove', { id });
  for (const parent of result.parents) {
    publishBookingParent(parent, 'update', [actor.id, result.trip.byUserId, ...result.trip.users.map(user => user.userId)]);
  }
}
