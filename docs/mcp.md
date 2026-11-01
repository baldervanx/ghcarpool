# MCP protected resource

MCP and writes are disabled by default. The adapter uses the official MCP SDK
1.32.1 and stateless Streamable HTTP at `/mcp`, with protected-resource metadata
at `/.well-known/oauth-protected-resource/mcp`. Requests use bearer tokens, not
browser sessions. Provider and client interoperability must be verified before
enabling a deployment.

## Tools

Dates are absolute `YYYY-MM-DD`; times are local minutes after midnight
(0–1440); distances are total round-trip kilometres. Use `get_booking_context`
to obtain the server date and configured timezone before interpreting relative
dates.

| Tool | Purpose |
| --- | --- |
| `get_booking_context` | Read user, date, timezone and booking policy. |
| `find_available_cars` | Find cars available for a date and optional time interval. No ranking is returned. |
| `get_my_bookings` | Read your bookings in a bounded date interval. |
| `preview_booking` | Preview a single-day booking (`date`) or a multi-day booking (`startDate` and `endDate`, inclusive, at most 21 days); specify a car ID or query. For multi-day, `startTime` applies to the first day and `endTime` to the last; middle days are full days and distance is charged on the last day only. Missing details return `needs_input`. |
| `commit_booking` | Commit the exact preview using an idempotency key and required acknowledgements. |
| `preview_booking_edit` | Preview changing the car of your booking (`action: change_car`, `bookingId`, and `carId` or `carQuery`), swapping cars with another of your bookings (`action: swap`, `otherBookingId`), or deleting a booking (`action: delete`). Only the booking creator or an admin may edit. Logged bookings and series/recurring bookings are blocked. |
| `commit_booking_edit` | Commit the exact edit preview using an idempotency key and required acknowledgements. A swap is applied atomically. |
| `get_trip_logging_context` | Read a car's odometer, eligible bookings and warnings. Warnings include an unlogged predecessor booking on the car, even when several bookings are eligible. |
| `preview_trip_log` | Preview logging with an odometer reading or final digits. With exactly one eligible booking it is matched automatically; otherwise `needs_input` lists the choices. Unlogged predecessor bookings return a warning that must be acknowledged. |
| `commit_trip_log` | Commit the exact trip preview. |
| `get_operation_result` | Recover a receipt by operation ID or idempotency key. |

Previews do not reserve resources. They can expire or become stale; obtain a new
preview when rejected. Acknowledgements must reflect actual user consent. Retry
a lost commit response with the same idempotency key, or recover its receipt.
New destinations require a name and total distance and are created only on commit.
A booking may omit the destination and give only `distance`; it is stored with no destination (`null`), the same as in the web client.
Operation responses use the configured timezone, or Europe/Stockholm when it is
unset. A recovered receipt retains the timezone recorded at the original operation.

## Configuration and authorization

Set `MCP_ENABLED=true` only after configuring the following values:

| Variable | Requirement |
| --- | --- |
| `MCP_WRITES_ENABLED` | Defaults to `false`; explicitly enable write workflows. |
| `MCP_RESOURCE` | Canonical HTTPS URL ending in `/mcp`. |
| `MCP_AUDIENCE` | Equal to `MCP_RESOURCE`. |
| `MCP_ISSUER`, `MCP_JWKS_URI` | Trusted HTTPS issuer and signing-key endpoint. |
| `MCP_JWT_ALGORITHMS` | Comma-separated asymmetric algorithm allowlist, e.g. `RS256`. |
| `MCP_ACCESS_TOKEN_MARKER` | `typ:at+jwt` or `token_use:access`, verified for the provider. |
| `MCP_ALLOWED_HOSTS` | Exact lowercase `host[:port]` values, including the resource host. |
| `MCP_ALLOWED_ORIGINS` | Exact HTTPS origins allowed for browser clients. |
| `MCP_MAX_BODY_BYTES`, `MCP_REQUEST_TIMEOUT_MS`, `MCP_MAX_CONCURRENT_REQUESTS` | Optional limits; defaults are 32768 bytes, 15000 ms, and 32 requests per process. |

All tools require `carpool:read`; booking and trip write workflows additionally
require `carpool:bookings:write` and `carpool:trips:write` respectively.
JWT signatures, issuer, audience, expiry, client ID and the selected access-token
marker are validated. Issuer and subject must already map through `OidcIdentity`
to an active local user; email and token admin claims do not grant identity or
privileges. There is no token introspection; use short-lived access tokens.
Configure TLS, trusted proxy handling, rate limits and request limits upstream.

## Verification

From `packages/backend`, `pnpm test:mcp` runs the isolated HTTP/SDK tests.
`pnpm test:mcp:domain` exercises the official SDK, authentication and real
domain services against a migrated disposable PostgreSQL database. The latter
requires an explicit `DATABASE_URL` with host `127.0.0.1` and `_test_` in the
database name. `pnpm test` runs both scripts before Jest.

Before a pilot, verify discovery, bearer challenges, authorization-code PKCE,
resource-bound access tokens, scopes, ID-token rejection, proxy host/origin
handling and lost-response recovery with the actual provider and client.
Passing fixture tests does not certify external interoperability.

## Connect an agent locally

1. Start the stack with MCP enabled in `.env` (see `.env.example`), then `podman compose up -d --build`.
2. Use the MCP endpoint `http://localhost:3001/mcp` (Streamable HTTP).
3. Send `Authorization: Bearer <token>` on every request. The local dev token is in `.mcp-dev/token.txt` (git-ignored). Regenerate it if it has expired.
4. Send `accept: application/json, text/event-stream` and `mcp-protocol-version: 2025-06-18`. Keep the `mcp-session-id` returned by `initialize`.

Example MCP client config (adjust to your agent's format):

```json
{
  "mcpServers": {
    "ghcarpool": {
      "type": "http",
      "url": "http://localhost:3001/mcp",
      "headers": { "Authorization": "Bearer <contents of .mcp-dev/token.txt>" }
    }
  }
}
```

Start with `get_booking_context`, then `find_available_cars`, then `preview_booking`. Commit only after explicit user approval.