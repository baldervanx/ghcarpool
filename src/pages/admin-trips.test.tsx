import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { format } from 'date-fns';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AdminTrips from './admin-trips';

const firestore = vi.hoisted(() => ({
  collections: {} as Record<string, Record<string, Record<string, unknown>>>,
  updates: [] as Array<{ id: string; bookings: Record<string, unknown>[] }>
}));

vi.mock('@/db/firebase', () => ({ db: {} }));
vi.mock('firebase/firestore', () => ({
  collection: (_db: unknown, name: string) => ({ name }),
  query: (ref: { name: string }) => ref,
  where: () => ({}),
  doc: (_db: unknown, name: string, id: string) => ({ name, id }),
  getDocs: async (ref: { name: string }) => ({
    docs: Object.entries(firestore.collections[ref.name] || {}).map(([id, data]) => ({
      id, data: () => data
    }))
  }),
  runTransaction: async (_db: unknown, callback: (transaction: {
    get: (ref: { name: string; id: string }) => Promise<unknown>;
    update: (ref: { name: string; id: string }, data: { bookings: Record<string, unknown>[] }) => void;
  }) => Promise<void>) => {
    const updates: typeof firestore.updates = [];
    await callback({
      get: async ref => {
        const data = firestore.collections[ref.name]?.[ref.id];
        return { id: ref.id, ref, exists: () => !!data, data: () => data };
      },
      update: (ref, data) => updates.push({ id: ref.id, bookings: data.bookings })
    });
    firestore.updates.push(...updates);
  }
}));

const today = format(new Date(), 'yyyy-MM-dd');

beforeEach(() => {
  firestore.updates = [];
  firestore.collections = {
    'date-car-bookings': {
      day: {
        date: today,
        car: { id: 'car' },
        bookings: [
          { id: 'wrong', recurrenceId: 'recurring', logged: { id: 'trip1' }, startTime: 480, endTime: 540, byUser: { id: 'user' } },
          { id: 'correct', recurrenceId: 'recurring', logged: { id: 'trip2' }, startTime: 600, endTime: 660, byUser: { id: 'user' } },
          { id: 'multi', recurrenceId: 'multi', logged: { id: 'trip3' }, startTime: 720, endTime: 780, byUser: { id: 'user' } }
        ]
      }
    },
    recurrence: { recurring: { isMultiDay: false }, multi: { isMultiDay: true } },
    cars: { car: { name: 'Bil' } },
    users: { user: { shortName: 'Användare' } }
  };
});

describe('AdminTrips', () => {
  it('repairs only selected bookings, preserving a correctly logged booking in the same document', async () => {
    render(<AdminTrips />);
    fireEvent.click(screen.getByRole('button', { name: /sök igen/i }));
    const correct = await screen.findByRole('checkbox', { name: /10:00–11:00/ });
    expect(screen.getAllByRole('checkbox')).toHaveLength(2);
    fireEvent.click(correct);
    expect(screen.getByText(/1 markerade/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /reparera hittade bokningar/i }));
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByText(/1 markerade recurring-bokningar/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reparera' }));

    await waitFor(() => expect(firestore.updates).toHaveLength(1));
    const bookings = firestore.updates[0].bookings;
    expect(bookings[0]).not.toHaveProperty('logged');
    expect(bookings[1].logged).toEqual({ id: 'trip2' });
    expect(bookings[2].logged).toEqual({ id: 'trip3' });
  });

  it('does not write when a selected booking changes after the scan', async () => {
    render(<AdminTrips />);
    fireEvent.click(screen.getByRole('button', { name: /sök igen/i }));
    await screen.findByRole('checkbox', { name: /08:00–09:00/ });
    const bookings = firestore.collections['date-car-bookings'].day.bookings as Array<Record<string, unknown>>;
    bookings[0].logged = { id: 'another-trip' };

    fireEvent.click(screen.getByRole('button', { name: /reparera hittade bokningar/i }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Reparera' }));
    expect(await screen.findByText(/inga ändringar genomfördes/i)).toBeInTheDocument();
    expect(firestore.updates).toHaveLength(0);
  });
});
