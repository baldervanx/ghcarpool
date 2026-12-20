import { describe, expect, it } from 'vitest';
import type { DateCarBooking } from '@/store';
import { beginBookingSnapshot, finishBookingSnapshot, recordBookingEvent } from './booking-snapshot';

const booking = (id: string, updatedAt?: string): DateCarBooking => ({
  id, date: '2032-03-01', car: { id: 'car' }, bookings: [], updatedAt,
});

describe('overlapping booking snapshots', () => {
  it('discards older responses and replays events on the latest snapshot', () => {
    const older = beginBookingSnapshot(['2032-03']);
    const newer = beginBookingSnapshot(['2032-03']);
    recordBookingEvent({ type: 'remove', data: { id: 'deleted', date: '2032-03-01' } });
    recordBookingEvent({ type: 'update', data: booking('changed', 'new') });
    expect(finishBookingSnapshot(older, [booking('deleted')])).toEqual([]);
    expect(finishBookingSnapshot(newer, [booking('deleted'), booking('changed', 'old')]))
      .toEqual([{ month: '2032-03', bookings: [booking('changed', 'new')] }]);
  });
});
