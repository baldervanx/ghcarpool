import { configureStore, createSlice, createAsyncThunk, PayloadAction } from '@reduxjs/toolkit';
import { mergeAndRemoveDuplicates } from "@/lib/utils";
import { api } from '@/api/client';
import { usersApi, carsApi, destinationsApi, settingsApi } from '@/api/general';

const CACHE_DURATION = 2 * 24 * 60 * 60 * 1000; // 2 days in milliseconds

interface CachedData<T> {
    data: T;
    isStale: boolean;
    timestamp: number;
}

const getCachedData = <T>(key: string): CachedData<T> | null => {
    const cached = localStorage.getItem(key);
    if (!cached) return null;

    const { data, timestamp } = JSON.parse(cached);
    const age = Date.now() - timestamp;

    return {
        data,
        isStale: age > CACHE_DURATION,
        timestamp
    };
};

const setCachedData = <T>(key: string, data: T): void => {
    localStorage.setItem(key, JSON.stringify({
        data,
        timestamp: Date.now()
    }));
};

const createCachedThunk = <T>(key: string, fetchFunction: () => Promise<T>) => {
    return createAsyncThunk(`${key}/fetch`, async (_, { dispatch }) => {
        const cached = getCachedData<T>(key);

        if (cached) {
            // If cache exists, dispatch it immediately
            dispatch({
                type: `${key}/fetch/fulfilled`,
                payload: cached.data
            });

            // If cache is stale, fetch new data in background
            if (cached.isStale) {
                const freshData = await fetchFunction();
                setCachedData(key, freshData);
                return freshData;
            }

            return cached.data;
        }

        // If no cache exists, fetch and cache the data
        const freshData = await fetchFunction();
        setCachedData(key, freshData);
        return freshData;
    });
};

interface UserDb {
  id: string;
  name: string;
  email: string;
  isAdmin: boolean;
}
// Updated fetch functions using REST API
export const fetchUsers = createCachedThunk('user', async () => {
    return usersApi.list();
});

export const fetchCars = createCachedThunk('car', async () => {
    return carsApi.list();
});

export const fetchDestinations = createCachedThunk('destination', async () => {
    return destinationsApi.list();
});

export const fetchSettings = createCachedThunk('settings', async () => {
    return settingsApi.get();
});

const CATALOG_VERSIONS_KEY = 'catalog-versions';

// Katalognyckel (från backend CatalogVersion) → localStorage-nyckel för cachen
const CATALOG_CACHE_KEYS: Record<string, string> = {
    users: 'user',
    cars: 'car',
    destinations: 'destination',
    settings: 'settings',
};

/**
 * Jämför katalogversioner från GET /bookings med de lagrade. Vid skillnad
 * markeras cachen som inaktuell och katalogen hämtas om (visas först från cache).
 */
export const syncCatalogVersions = createAsyncThunk(
    'catalog/sync',
    async (versions: Record<string, number> | undefined, { dispatch }) => {
        if (!versions) return;

        const prevRaw = localStorage.getItem(CATALOG_VERSIONS_KEY);
        const prev: Record<string, number> | null = prevRaw ? JSON.parse(prevRaw) : null;
        localStorage.setItem(CATALOG_VERSIONS_KEY, JSON.stringify(versions));

        const refetch = [
            { catalog: 'users', thunk: fetchUsers },
            { catalog: 'cars', thunk: fetchCars },
            { catalog: 'destinations', thunk: fetchDestinations },
            { catalog: 'settings', thunk: fetchSettings },
        ] as const;

        for (const { catalog, thunk } of refetch) {
            if (prev?.[catalog] === versions[catalog]) continue;
            const cacheKey = CATALOG_CACHE_KEYS[catalog];
            const raw = localStorage.getItem(cacheKey);
            if (raw) {
                // timestamp 0 → isStale i getCachedData
                localStorage.setItem(cacheKey, JSON.stringify({ ...JSON.parse(raw), timestamp: 0 }));
            }
            dispatch(thunk());
        }
    }
);

// Modified auth state handling
export const fetchAuthState = createAsyncThunk(
    'auth/fetchAuthState',
    async (_, { dispatch }) => {
        try {
            // /auth/me returnerar alltid 200:
            //   inloggad  → { id, email, isAdmin, ... }
            //   ej inloggad → { user: null }
            const response = await api.get<
                { id: string; email: string; isAdmin: boolean } | { user: null }
            >('/auth/me');

            if (!response || 'user' in response && response.user === null) {
                dispatch(setAuthState({ user: null, isMember: false, loading: false }));
                return;
            }

            const user = response as { id: string; email: string; isAdmin: boolean };
            const config = await api.get<{ allowPastBookings: boolean; firebaseReadOnly: boolean }>('/config');
            const users = await dispatch(fetchUsers()).unwrap();
            await Promise.all([
                dispatch(fetchCars()),
                dispatch(fetchSettings()),
                dispatch(fetchDestinations()),
            ]);

            const matchedUser = users.find((u: { email: string }) => u.email === user.email);
            dispatch(setAuthState({
                user: {
                    uid: user.id,
                    email: user.email,
                    user_id: user.id,
                    isAdmin: user.isAdmin,
                },
                isMember: Boolean(matchedUser),
                loading: false,
                allowPastBookings: config.allowPastBookings === true,
                firebaseReadOnly: config.firebaseReadOnly === true,
            }));
        } catch (error) {
            console.error('Session initialization failed:', error);
            dispatch(setAuthState({ user: null, isMember: false, loading: false }));
        }
    }
);

// Auth Slice
interface AuthState {
    allowPastBookings?: boolean;
    firebaseReadOnly?: boolean;
    user: {
        uid: string;
        email: string;
        user_id: string;
        isAdmin: boolean;
    } | null;
    isMember: boolean;
    loading: boolean;
}

const authSlice = createSlice({
    name: 'auth',
    initialState: {
        user: null,
        isMember: false,
        loading: true,
        allowPastBookings: false,
        firebaseReadOnly: false,
    } as AuthState,
    reducers: {
        setAuthState: (state, action: PayloadAction<AuthState>) => {
            return {
                ...state, ...action.payload,
                allowPastBookings: action.payload.allowPastBookings === true,
                firebaseReadOnly: action.payload.firebaseReadOnly === true,
            };
        }
    },
    extraReducers: (builder) => {
        builder
            .addCase(fetchAuthState.pending, (state) => {
                state.loading = true;
            })
            .addCase(fetchAuthState.fulfilled, (state) => {
                state.loading = false;
            });
    }
});

export interface Car {
    id: string;
    name: string;
    range: number;
    order: number;
    hasLog: boolean;
}

// Car Slice
interface CarState {
    cars: Car[];
    selectedCar: string;
    lastOdometer: string;
}

const carSlice = createSlice({
    name: 'car',
    initialState: {
        cars: [],
        selectedCar: '',
        lastOdometer: ''
    } as CarState,
    reducers: {
        setCarState: (state, action: PayloadAction<Partial<CarState>>) => {
            return { ...state, ...action.payload };
        },
        setSelectedCar: (state, action: PayloadAction<string>) => {
            state.selectedCar = action.payload;
        }
    },
    extraReducers: (builder) => {
        builder.addCase(fetchCars.fulfilled, (state, action) => {
            state.cars = action.payload;
        });
    }
});

interface UserDb {
  id: string;
  name: string;
  email: string;
  isAdmin: boolean;
  commentMandatory?: boolean;
  shortName: string;
}
// User Slice
interface UserState {
    users: UserDb[];
    selectedUsers: string[];
}

const userSlice = createSlice({
    name: 'user',
    initialState: {
        users: [],
        selectedUsers: []
    } as UserState,
    reducers: {
        setUsers: (state, action: PayloadAction<UserDb[]>) => {
            state.users = action.payload;
        },
        setSelectedUsers: (state, action: PayloadAction<string[]>) => {
            state.selectedUsers = action.payload;
        }
    },
    extraReducers: (builder) => {
        builder.addCase(fetchUsers.fulfilled, (state, action) => {
            state.users = action.payload;
        });
    }
});

export interface Destination {
    id: string,
    distance?: number,
    name: string,
    shortName: string,
    temporary?: boolean,   // true = skapad automatiskt vid bokning, ej granskad av admin
}
// Destination Slice
interface DestinationState {
    destinations: Destination[];
}

const destinationSlice = createSlice({
    name: 'destination',
    initialState: {
        destinations: [],
    } as DestinationState,
    reducers: {
        setDestinations: (state, action: PayloadAction<Destination[]>) => {
            state.destinations = action.payload;
        },
        addDestination: (state, action: PayloadAction<Destination>) => {
            // Lägg till om den inte redan finns (undvik dubletter vid snabba bokningar)
            if (!state.destinations.some(d => d.id === action.payload.id)) {
                state.destinations.push(action.payload);
            }
        },
    },
    extraReducers: (builder) => {
        builder.addCase(fetchDestinations.fulfilled, (state, action) => {
            state.destinations = action.payload;
        });
    }
});

// Settings Slice
interface SettingsState {
    data: Record<string, unknown> | null;
    loading: boolean;
    error: string | null;
}

const settingsSlice = createSlice({
    name: 'settings',
    initialState: {
        data: null,
        loading: false,
        error: null
    } as SettingsState,
    reducers: {},
    extraReducers: (builder) => {
        builder
            .addCase(fetchSettings.pending, (state) => {
                state.loading = true;
            })
            .addCase(fetchSettings.fulfilled, (state, action) => {
                state.data = action.payload;
                state.loading = false;
            })
            .addCase(fetchSettings.rejected, (state, action) => {
                state.loading = false;
                state.error = action.error.message || 'Failed to fetch settings';
            });
    }
});

interface Trip {
    id: string,
    byUser: IdObject,
    car: IdObject,
    comment?: string,
    cost: number,
    distance: number,
    odo: number,
    timestamp: string,
    timestampISO: string,
    users: IdObject[]
}

// Trips Slice
interface TripState {
    trips: Trip[];
    loading: boolean;
}

const tripSorter = (a:Trip,b:Trip) => b.odo - a.odo;
const tripSlice = createSlice({
    name: 'trip',
    initialState: {
        trips: [],
        loading: false,
    } as TripState,
    reducers: {
        setTrips: (state, action: PayloadAction<Trip[]>) => {
            state.trips = action.payload.slice().sort(tripSorter);
        },
        setTripsLoading: (state, action: PayloadAction<boolean>) => {
            state.loading = action.payload;
        },
        addMultipleTrips: (state, action) => {
            if (state.trips.length > 0) {
                // Unfortunately happens that this is called on trips that are already stored.
                // Must merge over id and sort over odo.
                state.trips = mergeAndRemoveDuplicates(state.trips, action.payload, "id", tripSorter);
            } else {
                state.trips = action.payload.sort(tripSorter);
        }
        },
        addOrUpdateTrip: (state, action: PayloadAction<Trip>) => {
            const index = state.trips.findIndex(t => t.id === action.payload.id);
            if (index >= 0) {
                state.trips[index] = action.payload;
                state.trips = state.trips.slice().sort(tripSorter);
            } else {
                // Should typically be coming in at the end anyway
                state.trips = [...state.trips, action.payload].sort(tripSorter);
            }
        },
        removeTrip: (state, action) => {
            state.trips = state.trips.filter(trip => trip.id !== action.payload.id);
        }
    }
});

interface IdObject {
    id: string;
}

export interface Recurrence {
    id: string;
    isMultiDay: boolean | null;
    recurringStartDate: string;
    recurringEndDate: string;
    recurringDays: number[];
}

export interface Booking {
    parent_id?: string; // Optional when
    id: string;
    users: IdObject[];
    startTime: number; // Minutes from midnight
    endTime: number; // Minutes from midnight
    distance: number;
    destination: string;
    destinationName?: string; // Server-provided name, so a stale destination cache can't show raw ids
    logged?: string; // The id of the logged entry.
    byUser: IdObject;
    recurrenceId?: string; // For recurring entries
    recurrence?: Recurrence | null;
    comment?: string;
}

export interface DateCarBooking {
    id: string;
    date: string;
    car: IdObject;
    updatedAt?: string; // ISO 8601 — satt av backend sedan migrering
    bookings: Array<Booking>;
}

// Booking Slice
interface BookingState {
    bookings: DateCarBooking[];
    bookingsByDate: Record<string, DateCarBooking[]>; // Lookup map by date
    loading: boolean;
    syncReady: boolean;
    range: Record<string, any>;
    /** Månader (format "yyyy-MM") som har laddats från backend sedan appen startades */
    loadedMonths: string[];
    /** Månader (format "yyyy-MM") som håller på att laddas just nu */
    loadingMonths: string[];
}

const initialState: BookingState = {
    bookings: [],
    bookingsByDate: {},
    loading: false,
    syncReady: false,
    range: {},
    loadedMonths: [],
    loadingMonths: [],
};

const bookingsMapRebuilder = (bookings: DateCarBooking[]): Record<string, DateCarBooking[]> => {
    let bookingsByDate: Record<string, DateCarBooking[]> = {};
    bookings.forEach(bcd => {
        if (!bookingsByDate[bcd.date]) {
            bookingsByDate[bcd.date] = [];
        }
        bookingsByDate[bcd.date].push(bcd);
    });
    return bookingsByDate;
};

const bookingSlice = createSlice({
    name: 'booking',
    initialState,
    reducers: {
        setBookingsRange: (state, action: PayloadAction<Record<string, any>>) => {
            state.range = action.payload;
        },
        setBookings: (state, action: PayloadAction<DateCarBooking[]>) => {
            state.bookings = action.payload;
            // Rebuild the lookup map
            state.bookingsByDate = bookingsMapRebuilder(state.bookings);
        },
        setBookingsLoading: (state, action: PayloadAction<boolean>) => {
            state.loading = action.payload;
        },
        setBookingSyncReady: (state, action: PayloadAction<boolean>) => {
            state.syncReady = action.payload;
        },
        addMultipleBookings: (state, action: PayloadAction<DateCarBooking[]>) => {
            state.bookings = mergeAndRemoveDuplicates(state.bookings, action.payload, "id");
            state.bookingsByDate = bookingsMapRebuilder(state.bookings);
        },
        replaceBookingsForMonth: (state, action: PayloadAction<{ month: string; bookings: DateCarBooking[] }>) => {
            const { month, bookings } = action.payload;
            state.bookings = [
                ...state.bookings.filter(booking => !booking.date.startsWith(month)),
                ...bookings.filter(booking => booking.date.startsWith(month)),
            ];
            state.bookingsByDate = bookingsMapRebuilder(state.bookings);
        },
        addOrUpdateBooking: (state, action: PayloadAction<DateCarBooking>) => {
            const index = state.bookings.findIndex(b => b.id === action.payload.id);
            if (index >= 0) {
                state.bookings[index] = action.payload;
            } else {
                state.bookings.push(action.payload);
            }
            // Update the lookup map
            if (!state.bookingsByDate[action.payload.date]) {
                state.bookingsByDate[action.payload.date] = [];
            }
            const dateIndex = state.bookingsByDate[action.payload.date].findIndex(b => b.id === action.payload.id);
            if (dateIndex >= 0) {
                state.bookingsByDate[action.payload.date][dateIndex] = action.payload;
            } else {
                state.bookingsByDate[action.payload.date].push(action.payload);
            }
        },
        removeBooking: (state, action: PayloadAction<Pick<DateCarBooking, 'id' | 'date'>>) => {
            state.bookings = state.bookings.filter(b => b.id !== action.payload.id);
            // Update the lookup map
            if (state.bookingsByDate[action.payload.date]) {
                state.bookingsByDate[action.payload.date] = state.bookingsByDate[action.payload.date].filter(
                    b => b.id !== action.payload.id
                );
            }
        },
        /**
         * Markera en eller flera månader ("yyyy-MM") som fullständigt laddade.
         * Används av lazy-load-hooken efter lyckad fetch.
         */
        markMonthsLoaded: (state, action: PayloadAction<string[]>) => {
            const incoming = action.payload;
            state.loadedMonths = [
                ...state.loadedMonths.filter(m => !incoming.includes(m)),
                ...incoming,
            ];
            // Rensa från loadingMonths
            state.loadingMonths = state.loadingMonths.filter(m => !incoming.includes(m));
        },
        /**
         * Sätt/avmarkera en månad ("yyyy-MM") som håller på att laddas.
         */
        setLoadingMonth: (state, action: PayloadAction<{ month: string; loading: boolean }>) => {
            const { month, loading } = action.payload;
            if (loading) {
                if (!state.loadingMonths.includes(month)) {
                    state.loadingMonths.push(month);
                }
            } else {
                state.loadingMonths = state.loadingMonths.filter(m => m !== month);
            }
        },
    }
});

// Accessor method to get bookings by date
export const findBookingsByDate = (state: { booking: BookingState }, date: string): DateCarBooking[] => {
    return state.booking.bookingsByDate[date] || [];
};

// Accessor method to get bookings by date and car
export const findDateCarBooking = (state: { booking: BookingState }, date: string, car: string): DateCarBooking => {
    let dateBookings = state.booking.bookingsByDate[date] || [];
    return dateBookings.find(db => db.car.id === car);
};


const store = configureStore({
    reducer: {
        auth: authSlice.reducer,
        car: carSlice.reducer,
        user: userSlice.reducer,
        destination: destinationSlice.reducer,
        settings: settingsSlice.reducer,
        trip: tripSlice.reducer,
        booking: bookingSlice.reducer,
    },
    middleware: (getDefaultMiddleware) =>
        getDefaultMiddleware({
            serializableCheck: {
                ignoredPaths: ['payload.user']
            }
        })
});

export const { setAuthState } = authSlice.actions;
export const { setCarState, setSelectedCar } = carSlice.actions;
export const { setUsers, setSelectedUsers } = userSlice.actions;
export const { setTrips,
    setTripsLoading,
    addMultipleTrips,
    addOrUpdateTrip,
    removeTrip
} = tripSlice.actions;
export const {
    setBookings,
    setBookingsRange,
    setBookingsLoading,
    setBookingSyncReady,
    addMultipleBookings,
    replaceBookingsForMonth,
    addOrUpdateBooking,
    removeBooking,
    markMonthsLoaded,
    setLoadingMonth,
} = bookingSlice.actions;

export const { setDestinations, addDestination } = destinationSlice.actions;

export type AppStore = ReturnType<typeof store.getState>;
export type AppDispatch = typeof store.dispatch;
export default store;
