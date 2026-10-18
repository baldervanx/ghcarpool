# MCP core extraction (without range calculations)

**Status:** Phase 0 done. Phases 1-2 done on `feature/mcp_v1_core` (uncommitted). Phase 3 is next.

## Background

`feature/mcp_v1` (commit `f17dbbf`) contains a working MCP and durable-operations
layer, but it is entangled with an over-complicated range calculation. The goal
is to keep the MCP and operations layer and remove range logic, then add a
simple remaining-range check later as a separate feature.

Branches:
- `feature/mcp_v1`: reference only, do not modify.
- `feature/firebase-to-postgres-migration`: reset to `3079a7d`, matches origin.
- Target: new branch `feature/mcp_v1_core` created from `3079a7d`.

Diff size `mcp_v1` vs base: 91 files, +9837 / -2240.

## Range coupling (what must be removed or deferred)

- `services/range-service.ts`, `routes/range.ts`, `lib/range-config.ts`,
  `lib/legacy-range-import.ts`, frontend `range-management.tsx`,
  `destination-range-review.tsx`, `api/range.ts`, `booking-warnings.tsx`.
- `services/booking-service.ts`: imports `evaluateRange`, `refreshRangeWarnings`.
  Fields `rangeStatus`, `rangeIssues`, `returnRangeKm`, `firstLegKm`,
  `chargingRequired`, `originAssumed` (check whether origin is range-only).
- `services/trip-service.ts`: `refreshRangeWarnings` calls and `rangeUpdate`
  result shape.
- `routes/bookings.ts`: `rangeCandidate`, `refreshRangeWarnings`, `rangeNotifications`.
- `services/mcp-service.ts`: `find_available_cars` ranking (`evaluateRange`,
  `rankRangeCandidates`), `tripSuitability`, `chargingPreference`, `returnRangeKm`.
- `app.ts`: `app.use('/api/v1/range', rangeRouter)`.
- Prisma: migration `20261017000000_range_and_durable_operations` mixes range
  (`CarEnergyObservation`, `CarChargingException`, Car/Settings/Booking/Trip range
  columns, check constraints) with operations (`CommandPreview`, `Operation`,
  `OperationAudit`).

## Keep (MCP and operations)

- `packages/backend/src/mcp/*` (auth, index, tools, contracts)
- `packages/backend/src/lib/mcp-config.ts`
- `packages/backend/src/services/mcp-service.ts` (after range removal)
- `packages/backend/src/services/operation-codec.ts`, `operation-service.ts`
- `packages/backend/src/routes/operations.ts`
- `packages/backend/src/scripts/prune-operations.ts`
- `docs/mcp.md` (strip range sections)
- MCP and operations tests (see the list in the phase 5 section below)

## Phases

### Phase 0: Classify the diff (no code changes)

- For each hunk in `booking-service.ts`, `trip-service.ts`, `routes/bookings.ts`,
  `routes/trips.ts`, `lib/serializers.ts`, `domain/*`: classify as
  `ops-required`, `range`, or `mixed`.
- Record the result in this plan file, under "Phase 0 result".
- Output: a list of what `operation-service` needs from `booking-service` and
  `trip-service` (`evaluateBooking`, `executeBooking`, `evaluateTrip`, `executeTrip`).

### Phase 1: New branch

- `git branch feature/mcp_v1_core 3079a7d` (or checkout from it).
- Do not push without asking.

### Phase 2: Schema and migration

- New migration with only `CommandPreview`, `Operation`, `OperationAudit`.
- Exclude `CarEnergyObservation`, `CarChargingException`, range columns and
  range check constraints.
- Update `schema.prisma` to match.

### Phase 3: Operations layer

- Port `operation-codec.ts`, `operation-service.ts`, `routes/operations.ts`,
  `scripts/prune-operations.ts`.
- Port `booking-service` and `trip-service` evaluate/execute functions with
  ops-required hunks only. Range calls are replaced with no-op or removed.

### Phase 4: MCP layer

- Port `mcp/*`, `lib/mcp-config.ts`, `services/mcp-service.ts`.
- Remove range parts from `mcp-service.ts`.
- Keep tools: `get_booking_context`, `find_available_cars` (without ranking),
  `get_my_bookings`, `preview_booking`, `commit_booking`,
  `get_trip_logging_context`, `preview_trip_log`, `commit_trip_log`,
  `get_operation_result`.
- Update `mcp/contracts.ts` tool names and `mcp/tools.ts` schemas accordingly.

### Phase 5: Tests and docs

- Keep: `mcp.integration.ts`, `mcp-domain.integration.test.ts`,
  `mcp-domain.protocol.integration.ts`, `operation-codec.test.ts`,
  `operations.integration.test.ts`, `booking-service.test.ts`,
  `trip-service.test.ts`, `trip-domain.test.ts`.
- Drop: `range-*.test.ts`, `booking-policy.test.ts` range assertions.
- Update `docs/mcp.md`, `README.md`, `AGENTS.md`, `.env.example`,
  `docker-compose.yml` to remove range references.
- Verify with backend typecheck, tests, and lint.

### Phase 6 (later): Simple remaining-range check

- Separate feature after the core branch is stable. Estimate remaining range for
  a second same-day booking. Not part of `feature/mcp_v1_core`.

## Open questions

- Should `originAssumed` and `chargingPreference` be kept as non-range fields?
- Is `find_available_cars` useful without ranking? Keep it as plain availability.

## Phase 0 result

Findings (base = `feature/firebase-to-postgres-migration`, `3079a7d`):

1. **New in mcp_v1, absent in base:** `services/booking-service.ts` (366 lines),
   `services/trip-service.ts` (490 lines), `services/operation-service.ts` (308 lines),
   `services/mcp-service.ts`, `services/booking-context.ts`, `domain/time.ts`,
   `domain/trip.ts`, `domain/contracts.ts`. Base has booking and trip logic inline
   in `routes/bookings.ts` (427 lines) and `routes/trips.ts`.
   So phase 3 is not a simple port. It means extracting logic from the routes
   into services, without range.

2. **booking-service.ts range lines (approx.):** 8 (import), 26-34 (types),
   56-67 and 107-116 (persisted field validation), 167 (`rangeCandidate` option),
   219-220 and 253-267 (`managed` range policy, `evaluateRange`), 275-289
   (snapshot includes `range`), 308-314 (`refreshRangeWarnings`), 331-336.
   Roughly 40% of the file. Ops-required logic: evaluate/execute structure,
   conflict checks, commit path.

3. **trip-service.ts range lines:** 14 (import), 255-258 (result shape
   `rangeUpdate`, `rangeReviewMessage`), 301-303, 417-418, 431-432, 461-462
   (`refreshRangeWarnings` in every mutation), 469-488 (notify after commit).
   Removing `rangeUpdate` is mechanical. The rest is ops-required.

4. **routes/bookings.ts:** range hunks at `rangeCandidate` (multi-day),
   `refreshRangeWarnings`, `rangeNotifications`, and `returnRangeKm`/`rangeStatus`
   in responses. Multi-day recurrence logic is ops-required, but it is partly
   entangled with `rangeCandidate`.

5. **Open:** `routes/trips.ts` (283 hunk lines) and `lib/serializers.ts`,
   `domain/trip.ts` (147 lines), `domain/contracts.ts` (76 lines) are not yet
   classified in detail.

**Decision needed before phase 3:** port the services as new files from
`mcp_v1` with range removed, or rewrite the logic in the base routes. The
first option is faster but keeps more of the risky code.

### Phase 3 result

- **Ported files:** `src/domain/contracts.ts`, `src/domain/time.ts`,
  `src/domain/trip.ts`, `src/services/operation-codec.ts`,
  `src/services/operation-service.ts`, `src/services/booking-service.ts`,
  `src/services/trip-service.ts`, `src/services/warning-service.ts`,
  `src/routes/operations.ts`, `src/scripts/prune-operations.ts`; `src/app.ts`
  updated to mount `/api/v1/operations`.
- **Removed from the port:** all booking/trip operations references to
  `evaluateRange`, `refreshRangeWarnings`, charging fields, booking/trip range
  payload fields, and the `origin`/`homeBase`/destination-origin branches that
  only existed to support range estimation.
- **Behavior changes:** booking previews/commits no longer accept or emit
  origin/charging/range metadata; new destinations only keep name+distance;
  trip previews/commits omit journey timing, currency, and stored rate fields
  because those columns are absent from the core schema. The non-range guards
  were restored: inactive users and cars are rejected by booking/trip
  evaluation, previews fingerprint `carActive` plus `carVersion`,
  `settingsVersion`, and `destinationVersion`, and operation responses now use
  the configured `Settings.timezone` with `DEFAULT_TIMEZONE` fallback. Booking
  and trip commits increment `car.version`; admin updates also increment
  `car.version`, `destination.version`, and `settings.version`. Legacy REST
  booking and trip routes remain separate, so logic is duplicated for now.
- **Verification:** backend Prisma schema/migration now include `User.active`,
  `Car.active`, `Car.version`, `Destination.version`, `Settings.version`, and
  `Settings.timezone`; typecheck/test status is recorded from the Phase 3 run.
- **Open issues:** legacy `routes/bookings.ts` and `routes/trips.ts` still keep
  duplicated inline logic and were intentionally left untouched in this phase.
