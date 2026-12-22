import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addDays, format } from 'date-fns';
import { setSelectedUsers, type DateCarBooking } from '@/store';
import { doc, runTransaction } from 'firebase/firestore';
import * as firestore from 'firebase/firestore';
import { db } from '@/db/firebase';
import { getCollectionDocs, resetMockData } from '@/test/mocks';
import { RegisterTrip } from './register-trip';

const mocks = vi.hoisted(() => ({
  deleteTrip: vi.fn(),
  navigate: vi.fn(),
  dispatch: vi.fn(),
  saveTrip: vi.fn(),
  tripRef: { id: 'new-trip' },
  state: {
    car: { selectedCar: 'car1' },
    auth: { user: { user_id: 'user1' } },
    user: { selectedUsers: ['user1'], users: [{ id: 'user1' }] },
    settings: { data: { cost_per_km: 1 } },
    booking: { bookings: [] as DateCarBooking[], loading: false },
    trip: {
      loading: false,
      trips: [
        { id: 'trip1', car: { id: 'car1' }, byUser: { id: 'user1' }, users: [{ id: 'user1' }], odo: 110, distance: 10, cost: 10 },
        { id: 'older', car: { id: 'car1' }, byUser: { id: 'user1' }, users: [{ id: 'user1' }], odo: 100, distance: 10, cost: 10 }
      ]
    }
  }
}));

vi.mock('react-redux', () => ({
  useDispatch: () => mocks.dispatch,
  useSelector: (selector: (state: typeof mocks.state) => unknown) => selector(mocks.state)
}));
vi.mock('react-router-dom', async importOriginal => ({
  ...await importOriginal<typeof import('react-router-dom')>(),
  useNavigate: () => mocks.navigate
}));
vi.mock('@/components/CarSelector', () => ({ CarSelector: () => null }));
vi.mock('@/components/UserSelector', () => ({ default: () => null }));
vi.mock('@/db/delete-trip', () => ({ deleteLatestTrip: mocks.deleteTrip }));
vi.mock('@/db/save-trip', async importOriginal => ({
  ...await importOriginal<typeof import('@/db/save-trip')>(),
  createTripReference: () => mocks.tripRef,
  saveTrip: mocks.saveTrip,
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.dispatch.mockReset();
  mocks.state.car.selectedCar = 'car1';
  mocks.state.user.selectedUsers = ['user1'];
  mocks.state.user.users = [{ id: 'user1' }];
  mocks.state.trip.trips[0].byUser.id = 'user1';
  mocks.state.trip.trips[0].odo = 110;
  mocks.state.booking.bookings = [];
  resetMockData();
  mocks.deleteTrip.mockResolvedValue(undefined);
  mocks.saveTrip.mockReset();
});
afterEach(() => vi.restoreAllMocks());

describe('RegisterTrip deletion', () => {
  it('requires edit mode and confirmation before deleting', async () => {
    render(<MemoryRouter><RegisterTrip /></MemoryRouter>);
    expect(screen.queryByRole('button', { name: 'Radera loggning' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Redigera din senaste resa'));
    fireEvent.click(screen.getByRole('button', { name: 'Radera loggning' }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Avbryt' }));
    expect(mocks.deleteTrip).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Radera loggning' }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'OK' }));
    await waitFor(() => expect(mocks.deleteTrip).toHaveBeenCalledWith('car1', 'trip1', 'user1'));
    expect(mocks.navigate).toHaveBeenCalledWith('/trip-log');
  });

  describe('RegisterTrip booking selection and saving', () => {
    it('does not accept fractional or negative odometer input', async () => {
      render(<MemoryRouter><RegisterTrip /></MemoryRouter>);
      await screen.findByText(/Ingen ologgad bokning hittades/);
      const input = document.querySelectorAll('input[type="number"]')[2] as HTMLInputElement;
      fireEvent.change(input, { target: { value: '12' } });
      fireEvent.change(input, { target: { value: '12.5' } });
      expect(input.value).toBe('12');
      fireEvent.change(input, { target: { value: '-1' } });
      expect(input.value).toBe('12');
    });

    it('does not save an odometer value outside the sync database integer range', async () => {
      mocks.state.trip.trips[0].odo = 2147483640;
      render(<MemoryRouter><RegisterTrip /></MemoryRouter>);
      await screen.findByText(/Ingen ologgad bokning hittades/);
      fireEvent.change(document.querySelectorAll('input[type="number"]')[2], { target: { value: '48' } });
      fireEvent.click(screen.getByRole('button', { name: 'Spara resa' }));
      expect(await screen.findByText(/Mätarställning och sträcka måste vara giltiga heltal/)).toBeTruthy();
      expect(mocks.saveTrip).not.toHaveBeenCalled();
    });

    it('uses the earliest eligible booking even when opened from a different booking', async () => {
      const date = format(addDays(new Date(), -1), 'yyyy-MM-dd');
      const laterDate = format(new Date(), 'yyyy-MM-dd');
      const makeBooking = (id: string, endTime: number, logged?: string, user = 'user1') => ({
        id, startTime: endTime - 60, endTime, distance: 10, destination: '',
        users: [{ id: user }], byUser: { id: user }, ...(logged ? { logged } : {}),
      });
      const day = {
        id: 'day', date, car: { id: 'car1' },
        bookings: [makeBooking('stale', 540), makeBooking('logged', 600, 'old-trip'), makeBooking('eligible', 660, undefined, 'user2')],
      };
      const today = { id: 'today', date: laterDate, car: { id: 'car1' }, bookings: [makeBooking('clicked', 720, undefined, 'user3')] };
      mocks.state.booking.bookings = [day, today];
      render(<MemoryRouter initialEntries={[{
        pathname: '/register-trip',
        state: { booking: { ...today.bookings[0], parent_id: today.id, date: today.date, car: today.car } },
      }]}><RegisterTrip /></MemoryRouter>);

      expect(await screen.findByLabelText(/För bokning.*sluttid 11:00/)).toBeTruthy();
      expect(screen.getByText(/Observera: Du loggar en bokning från/)).toBeTruthy();
      expect(screen.getByText(/Den valda bokningen är inte nästa ologgade/)).toBeTruthy();
      expect(mocks.dispatch).toHaveBeenLastCalledWith(setSelectedUsers(['user2']));
    });

    it('defaults to the connected booking users, and resets them when the connection changes', async () => {
      mocks.dispatch.mockImplementation(action => {
        if (setSelectedUsers.match(action)) mocks.state.user.selectedUsers = action.payload;
      });
      const date = format(new Date(), 'yyyy-MM-dd');
      mocks.state.booking.bookings = [{
        id: 'day', date, car: { id: 'car1' }, bookings: [{
          id: 'booking', startTime: 480, endTime: 540, distance: 10, destination: '',
          users: [{ id: 'user2' }, { id: 'user3' }], byUser: { id: 'user2' },
        }],
      }];
      mocks.saveTrip.mockResolvedValue(undefined);
      const { rerender } = render(<MemoryRouter><RegisterTrip /></MemoryRouter>);
      const checkbox = await screen.findByLabelText(/För bokning.*sluttid 09:00/);
      expect(mocks.state.user.selectedUsers).toEqual(['user2', 'user3']);

      fireEvent.click(checkbox);
      expect(mocks.state.user.selectedUsers).toEqual(['user1']);
      fireEvent.click(checkbox);
      expect(mocks.state.user.selectedUsers).toEqual(['user2', 'user3']);

      mocks.state.user.selectedUsers = ['user3'];
      mocks.dispatch.mockClear();
      mocks.state.booking.bookings = [...mocks.state.booking.bookings];
      mocks.state.user.users = [...mocks.state.user.users, { id: 'user2' }];
      rerender(<MemoryRouter><RegisterTrip /></MemoryRouter>);
      await screen.findByLabelText(/För bokning.*sluttid 09:00/);
      expect(mocks.dispatch).not.toHaveBeenCalledWith(setSelectedUsers(['user2', 'user3']));
      expect(mocks.state.user.selectedUsers).toEqual(['user3']);

      fireEvent.click(screen.getByLabelText(/För bokning.*sluttid 09:00/));
      fireEvent.click(screen.getByLabelText(/För bokning.*sluttid 09:00/));
      fireEvent.change(document.querySelectorAll('input[type="number"]')[2], { target: { value: '120' } });
      fireEvent.click(screen.getByRole('button', { name: 'Spara resa' }));
      await waitFor(() => expect(mocks.saveTrip).toHaveBeenCalled());
      expect(mocks.saveTrip.mock.calls[0][1].users.map((ref: { id: string }) => ref.id))
        .toEqual(['user2', 'user3']);
    });

    it('uses the current user when switching to a car without a booking', async () => {
      const date = format(new Date(), 'yyyy-MM-dd');
      mocks.state.booking.bookings = [{
        id: 'day', date, car: { id: 'car1' }, bookings: [{
          id: 'booking', startTime: 480, endTime: 540, distance: 10, destination: '',
          users: [{ id: 'user2' }], byUser: { id: 'user2' },
        }],
      }];
      const { rerender } = render(<MemoryRouter><RegisterTrip /></MemoryRouter>);
      await screen.findByLabelText(/För bokning.*sluttid 09:00/);
      expect(mocks.dispatch).toHaveBeenLastCalledWith(setSelectedUsers(['user2']));

      mocks.state.car.selectedCar = 'car2';
      rerender(<MemoryRouter><RegisterTrip /></MemoryRouter>);
      await screen.findByText(/Ingen ologgad bokning hittades/);
      expect(mocks.dispatch).toHaveBeenLastCalledWith(setSelectedUsers(['user1']));

      mocks.dispatch.mockClear();
      mocks.state.car.selectedCar = 'car3';
      rerender(<MemoryRouter><RegisterTrip /></MemoryRouter>);
      await waitFor(() => expect(mocks.dispatch).toHaveBeenCalledWith(setSelectedUsers(['user1'])));
    });

    it('restores booking users when leaving edit mode, or the current user if disconnected', async () => {
      const date = format(new Date(), 'yyyy-MM-dd');
      mocks.state.booking.bookings = [{
        id: 'day', date, car: { id: 'car1' }, bookings: [{
          id: 'booking', startTime: 480, endTime: 540, distance: 10, destination: '',
          users: [{ id: 'user2' }], byUser: { id: 'user2' },
        }],
      }];
      render(<MemoryRouter><RegisterTrip /></MemoryRouter>);
      await screen.findByLabelText(/För bokning.*sluttid 09:00/);
      fireEvent.click(screen.getByLabelText('Redigera din senaste resa'));
      expect(mocks.dispatch).toHaveBeenLastCalledWith(setSelectedUsers(['user1']));
      fireEvent.click(screen.getByLabelText('Redigera din senaste resa'));
      await screen.findByLabelText(/För bokning.*sluttid 09:00/);
      expect(mocks.dispatch).toHaveBeenLastCalledWith(setSelectedUsers(['user2']));
      fireEvent.click(screen.getByLabelText(/För bokning.*sluttid 09:00/));
      fireEvent.click(screen.getByLabelText('Redigera din senaste resa'));
      fireEvent.click(screen.getByLabelText('Redigera din senaste resa'));
      await screen.findByLabelText(/För bokning.*sluttid 09:00/);
      expect(mocks.dispatch).toHaveBeenLastCalledWith(setSelectedUsers(['user1']));
    });

    it('does not replace trip users when the suggested booking changes during editing', async () => {
      const date = format(new Date(), 'yyyy-MM-dd');
      const booking = {
        id: 'booking', startTime: 480, endTime: 540, distance: 10, destination: '',
        users: [{ id: 'user2' }], byUser: { id: 'user2' },
      };
      mocks.state.booking.bookings = [{ id: 'day', date, car: { id: 'car1' }, bookings: [booking] }];
      const { rerender } = render(<MemoryRouter><RegisterTrip /></MemoryRouter>);
      await screen.findByLabelText(/För bokning.*sluttid 09:00/);
      fireEvent.click(screen.getByLabelText('Redigera din senaste resa'));
      mocks.dispatch.mockClear();

      mocks.state.booking.bookings = [{
        id: 'day', date, car: { id: 'car1' },
        bookings: [{ ...booking, id: 'other', users: [{ id: 'user3' }] }],
      }];
      rerender(<MemoryRouter><RegisterTrip /></MemoryRouter>);
      await act(async () => {});
      expect(mocks.dispatch).not.toHaveBeenCalledWith(setSelectedUsers(['user3']));
      fireEvent.click(screen.getByLabelText('Redigera din senaste resa'));
      await screen.findByLabelText(/För bokning.*sluttid 09:00/);
      expect(mocks.dispatch).toHaveBeenLastCalledWith(setSelectedUsers(['user3']));
    });

    it('reuses the same trip reference after an uncertain save failure', async () => {
      const date = format(new Date(), 'yyyy-MM-dd');
      mocks.state.booking.bookings = [{
        id: 'day', date, car: { id: 'car1' }, bookings: [{
          id: 'booking', startTime: 480, endTime: 540, distance: 10, destination: '',
          users: [{ id: 'user1' }], byUser: { id: 'user1' },
        }],
      }];
      mocks.saveTrip.mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce(undefined);
      vi.spyOn(console, 'error').mockImplementation(() => {});
      render(<MemoryRouter><RegisterTrip /></MemoryRouter>);
      await screen.findByLabelText(/För bokning.*sluttid 09:00/);
      const odometerInputs = document.querySelectorAll('input[type="number"]');
      fireEvent.change(odometerInputs[2], { target: { value: '120' } });
      fireEvent.click(screen.getByRole('button', { name: 'Spara resa' }));
      expect(await screen.findByText(/Kunde inte bekräfta att resan sparades/)).toBeTruthy();
      expect(mocks.navigate).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Spara resa' }));
      await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/trip-log'));
      expect(mocks.saveTrip).toHaveBeenCalledTimes(2);
      expect(mocks.saveTrip.mock.calls[0][0]).toBe(mocks.saveTrip.mock.calls[1][0]);
      expect(mocks.saveTrip.mock.calls[0][2].id).toBe('booking');
    });

    it('uses the last day of a multi-day series when finding the latest logged booking', async () => {
      const yesterday = format(addDays(new Date(), -1), 'yyyy-MM-dd');
      const today = format(new Date(), 'yyyy-MM-dd');
      const makeBooking = (id: string, startTime: number, endTime: number, recurrenceId?: string, logged?: string) => ({
        id, startTime, endTime, distance: 10, destination: '', users: [{ id: 'user1' }],
        byUser: { id: 'user1' }, ...(recurrenceId ? { recurrenceId } : {}), ...(logged ? { logged } : {}),
      });
      mocks.state.booking.bookings = [
        { id: 'day-1', date: yesterday, car: { id: 'car1' }, bookings: [makeBooking('first', 480, 1440, 'series', 'trip')] },
        { id: 'day-2', date: today, car: { id: 'car1' }, bookings: [
          makeBooking('last', 0, 600, 'series'), makeBooking('next', 600, 660),
        ] },
      ];
      await runTransaction(db, async transaction => {
        transaction.set(doc(db, 'recurrence', 'series'), { isMultiDay: true, recurringEndDate: today });
      });
      render(<MemoryRouter><RegisterTrip /></MemoryRouter>);
      expect(await screen.findByLabelText(/För bokning.*sluttid 11:00/)).toBeTruthy();
    });

    it('does not silently guess when recurrence metadata cannot be loaded', async () => {
      const date = format(new Date(), 'yyyy-MM-dd');
      mocks.state.booking.bookings = [{
        id: 'day', date, car: { id: 'car1' }, bookings: [{
          id: 'booking', startTime: 480, endTime: 540, distance: 10, destination: '',
          users: [{ id: 'user1' }], byUser: { id: 'user1' }, recurrenceId: 'series',
        }],
      }];
      vi.spyOn(firestore, 'getDoc').mockRejectedValueOnce(new Error('network'));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      render(<MemoryRouter><RegisterTrip /></MemoryRouter>);
      expect((await screen.findByRole('alert')).textContent).toContain('Kunde inte avgöra vilken bokning');
      expect(screen.getByRole('button', { name: 'Spara resa' }).hasAttribute('disabled')).toBe(true);
      expect(mocks.saveTrip).not.toHaveBeenCalled();
    });

    it('does not attach the suggested booking when editing an existing trip', async () => {
      const date = format(new Date(), 'yyyy-MM-dd');
      mocks.state.booking.bookings = [{
        id: 'day', date, car: { id: 'car1' }, bookings: [{
          id: 'booking', startTime: 480, endTime: 540, distance: 10, destination: '',
          users: [{ id: 'user1' }], byUser: { id: 'user1' },
        }],
      }];
      await runTransaction(db, async transaction => {
        transaction.set(doc(db, 'trips', 'trip1'), { odo: 110 });
      });
      render(<MemoryRouter><RegisterTrip /></MemoryRouter>);
      await screen.findByLabelText(/För bokning.*sluttid 09:00/);
      fireEvent.click(screen.getByLabelText('Redigera din senaste resa'));
      expect(screen.queryByLabelText(/För bokning/)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Uppdatera resa' }));
      await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/trip-log'));
      expect(mocks.saveTrip).not.toHaveBeenCalled();
      expect(getCollectionDocs('trips')[0].odo).toBe(110);
    });
  });

  it('does not offer editing or deletion for another user’s latest trip', async () => {
    mocks.state.trip.trips[0].byUser.id = 'other';
    render(<MemoryRouter><RegisterTrip /></MemoryRouter>);
    await screen.findByText(/Ingen ologgad bokning hittades/);
    expect(screen.queryByLabelText('Redigera din senaste resa')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Radera loggning' })).not.toBeInTheDocument();
  });

  it('shows a failure without navigating when deletion fails', async () => {
    mocks.deleteTrip.mockRejectedValue(new Error('permission-denied'));
    render(<MemoryRouter><RegisterTrip /></MemoryRouter>);
    fireEvent.click(screen.getByLabelText('Redigera din senaste resa'));
    fireEvent.click(screen.getByRole('button', { name: 'Radera loggning' }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'OK' }));
    expect(await screen.findByText(/kunde inte bekräfta att loggningen raderades/i)).toBeInTheDocument();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });
});
