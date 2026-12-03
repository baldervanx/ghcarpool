import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RegisterTrip } from './register-trip';

const mocks = vi.hoisted(() => ({
  deleteTrip: vi.fn(),
  navigate: vi.fn(),
  dispatch: vi.fn(),
  state: {
    car: { selectedCar: 'car1' },
    auth: { user: { user_id: 'user1' } },
    user: { selectedUsers: ['user1'], users: [{ id: 'user1' }] },
    settings: { data: { cost_per_km: 1 } },
    booking: { bookings: [] },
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

beforeEach(() => {
  vi.clearAllMocks();
  mocks.state.trip.trips[0].byUser.id = 'user1';
  mocks.deleteTrip.mockResolvedValue(undefined);
});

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

  it('does not offer editing or deletion for another user’s latest trip', () => {
    mocks.state.trip.trips[0].byUser.id = 'other';
    render(<MemoryRouter><RegisterTrip /></MemoryRouter>);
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
