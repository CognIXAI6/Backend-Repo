# Contact Us messages

Public intake for the web and mobile Contact Us forms, delivered to the support inbox by email.

## Endpoint

`POST /api/v1/contact/messages`. Anonymous: no auth, and session cookies or tokens are ignored. Web and mobile use the same endpoint.

Headers: `Content-Type: application/json` and `Idempotency-Key: <UUID v4>`, both required.

| Field | Type | Rule (after trimming) |
| --- | --- | --- |
| `firstName` | string | 1 to 100 characters, single line |
| `lastName` | string | 1 to 100 characters, single line |
| `email` | string | valid address, at most 254 characters |
| `contactingAs` | string | `individual`, `business`, `partner` or `other` |
| `message` | string | 1 to 5,000 characters |

Characters are counted as Unicode code points (an emoji is one). Unknown fields are ignored.

`202 Accepted` once the submission and its pending delivery are stored, in the app-wide envelope:

```json
{ "status": "success", "data": { "id": "cm_01JXY3P94H3B5N0D4ZDG2P2F21", "status": "accepted" } }
```

Errors use the global exception filter's shape, `{ "statusCode": 400, "message": ["..."], "correlationId": "..." }`, and never echo submitted values. Field problems list one message per invalid field, like other validation errors in the API.

| Status | Message | When |
| --- | --- | --- |
| 400 | Send a JSON object with a UUID v4 Idempotency-Key header. | Unreadable JSON, a body that is not an object, missing or non-v4 `Idempotency-Key` |
| 400 | One message per field, e.g. "Enter a valid email address." | Missing, null or invalid fields |
| 403 | Origin not allowed. | Browser `Origin` outside the allowlist (preflight or POST) |
| 409 | This Idempotency-Key was already used for a different message. | Key already used with a different payload |
| 413 | Request body is too large. | Body over 96 KB (a valid submission is at most about 63 KB even fully escaped) |
| 415 | Content-Type must be application/json. | Not `application/json` (a charset other than UTF-8 counts) |
| 429 | Too many messages. Please try again later. | Limit reached; `Retry-After` in seconds |
| 503 | The contact form is temporarily unavailable. Please try again later. | Intake switched off, no support inbox configured, or the database is unavailable |

Checks run in this order: origin, content type, size, JSON, per-client rate limit, idempotency key, fields, replay or conflict, sender and global limits.

### Idempotency

An identical retry (same key, same payload after trimming, email compared case-insensitively) returns the original receipt with 202, including concurrent duplicates and retries after a lost response. Keys are kept with the message for as long as it exists, so the 24 hour window is always covered. Duplicates never create a second message, a second email, or count against the sender limit.

### CORS

The allowlist is `FRONTEND_URL` (with and without `www.`), `http://localhost:3000`, `http://localhost:3001` and `CORS_EXTRA_ORIGINS`. An allowed preflight gets `204` with `Access-Control-Allow-Methods: POST, OPTIONS` and `Access-Control-Allow-Headers: Content-Type, Idempotency-Key`. Every response for an allowed origin, errors included, carries `Access-Control-Allow-Origin` and `Vary: Origin`. Credentials are not allowed on this route. Native clients send no `Origin`.

### Abuse limits

Fixed windows in Postgres (`contact_rate_limits`), shared by every PM2 worker. Keys are HMACs, so no IP or email is stored there.

| Limit | Default | Env |
| --- | --- | --- |
| Requests per client IP, 10 min | 10 | `CONTACT_RATE_IP_10M` |
| Requests per client IP, day | 50 | `CONTACT_RATE_IP_DAY` |
| New messages per sender email, hour | 5 | `CONTACT_RATE_EMAIL_HOUR` |
| New messages overall, hour | 300 | `CONTACT_RATE_GLOBAL_HOUR` |

The client IP is the right-most `X-Forwarded-For` entry added by our own proxies (`CONTACT_TRUSTED_PROXY_HOPS`, default 1 for nginx).

## Delivery

Each message is an outbox row in `contact_messages`. Every API worker drains due rows every 15 seconds (and right after an accept), claiming them with `SKIP LOCKED` and a 2 minute lease. The email:

- goes to `CONTACT_SUPPORT_EMAIL` from the verified sender (`EMAIL_FROM`), with the sender's address as Reply-To;
- is plain text only;
- carries `X-Entity-Ref-ID: <id>` and the Resend idempotency key `contact-message/<id>`, so a worker crash between sending and recording cannot send it twice.

Failures retry after 30 s, 1, 2, 4, 8, 16 and 30 minutes. After `CONTACT_DELIVERY_MAX_ATTEMPTS` (8) the row becomes `failed`, Sentry gets an event, and the ops monitor posts **Contact Us messages not delivered** to Slack until the message is resolved. Rows still waiting after 30 minutes raise **Contact Us deliveries overdue**.

Logs carry the receipt id, contact role and attempt counts only, never names, emails or message text.

## Support readback (admin portal API)

All behind the admin token (`AdminGuard`).

| Call | Does |
| --- | --- |
| `GET /api/v1/admin/contact-messages?deliveryStatus=failed&unresolved=true&page=1&limit=20` | List, newest first (no message body) |
| `GET /api/v1/admin/contact-messages/:id` | One message by receipt id, with the body, delivery state and resolution |
| `POST /api/v1/admin/contact-messages/:id/retry-delivery` | Requeue a failed or pending delivery with a fresh set of attempts |
| `POST /api/v1/admin/contact-messages/:id/resolve` `{ "note"?: string }` | Mark handled, for example answered by hand after a failed delivery |

## Rollout

1. Run `npm run migrate:latest` (adds `contact_messages` and `contact_rate_limits`).
2. Set `CONTACT_SUPPORT_EMAIL`, and `CORS_EXTRA_ORIGINS` if the marketing site is not on `FRONTEND_URL`.
3. Deploy, then capture the staging evidence before the frontend turns the form on.
