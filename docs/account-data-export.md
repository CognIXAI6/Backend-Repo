# Account data export

Signed-in users can request a ZIP of the personal data CognixAI holds for their
account (web Settings, mobile Privacy & Data). Module: `src/modules/account-export`.

## Endpoints

All three need `Authorization: Bearer <access token>`. The account always comes
from the token; nothing in the path or body names an account. Successful
responses carry `Cache-Control: no-store`.

| Method and path | Success | Behaviour |
| --- | --- | --- |
| `POST /api/v1/account/data-exports` | `202` | Body `{}` (or empty). Required `Idempotency-Key` header, a UUID v4. Records and queues an export. |
| `GET /api/v1/account/data-exports/{id}` | `200` | The export's status. |
| `GET /api/v1/account/data-exports/{id}/download` | `200` | The archive: `Content-Type: application/zip`, `Content-Disposition: attachment; filename="cognix-account-data.zip"`. |

Responses use the app-wide envelope. POST (`202`) and status (`200`):

```json
{
  "status": "success",
  "data": { "id": "exp_01JXY3P94H3B5N0D4ZDG2P2F21", "status": "queued", "createdAt": "2026-12-18T08:00:00.000Z", "expiresAt": null }
}
```

`data.status` is `queued`, `processing`, `ready`, `failed` or `expired`.
`data.expiresAt` is set once an archive exists (and stays set after it
expires), otherwise `null`. The download returns the ZIP itself, not JSON.

Errors use the global exception filter's shape:

```json
{ "statusCode": 404, "message": ["Data export not found."], "correlationId": "..." }
```

| Status | Message | When |
| --- | --- | --- |
| 400 | Send an empty JSON object with a UUID v4 Idempotency-Key header. | Missing or non-v4 `Idempotency-Key`, a body other than `{}`, or a non-JSON content type (unreadable JSON gets the parser's message) |
| 401 | Invalid or expired token / User not found | Missing, invalid or expired token, or a deleted account |
| 404 | Data export not found. | Unknown id, or an id that belongs to another account |
| 409 | This data export is not ready to download. | Download of a `queued`, `processing` or `failed` export |
| 410 | This data export has expired. Request a new one. | Download of an expired archive |
| 429 | Too many data export requests. Please try again later. | Over the per-account limit; `Retry-After` gives seconds |
| 503 | Data export is temporarily unavailable. Please try again later. | Storage failure |

## Behaviour

- **Idempotency.** The same key from the same account within 24 hours returns
  the same job (whatever its status now) and never queues a second archive.
  Requests are serialised per account with a Postgres advisory lock, so
  concurrent duplicates also produce one job. The same key from another account
  is unrelated. After 24 hours a key can be used again.
- **Queue.** The `data_exports` row is both the job and the queue entry, written
  in one INSERT. Every API worker polls (and the POST nudges the local one);
  jobs are claimed with `SKIP LOCKED` and a lease, and the archive and `ready`
  status are saved in one transaction only while the claim is still held.
- **Failures.** A failed build retries with backoff (1, 2, 4 ... minutes) up to
  `ACCOUNT_EXPORT_MAX_ATTEMPTS`, then becomes `failed`, is reported to Sentry,
  and stays readable. The user can request a fresh export with a new key.
- **Expiry.** Archives can be downloaded for `ACCOUNT_EXPORT_ARCHIVE_TTL_HOURS`.
  A sweep every 5 minutes marks them `expired` and deletes the archive bytes;
  status reads and downloads treat a past `expiresAt` as expired even before
  the sweep. Expired and failed job details are deleted after
  `ACCOUNT_EXPORT_RETENTION_DAYS`. Deleting a user deletes their exports.
- **Storage.** The ZIP is stored in Postgres (`data_export_archives`, separate
  from the job row) and only ever read joined to the owner's job.
- **Logs.** Only export ids, attempt counts, sizes and short error codes are
  logged. No exported content, email address or error message text.
- **CORS.** The app-wide CORS settings apply (the configured web origins with
  credentials). `Retry-After` and `Content-Disposition` are exposed to browsers.

## Archive contents (format version 1)

| File | Contents |
| --- | --- |
| `README.txt` | What each file holds |
| `manifest.json` | Export id, account id, generation time, file list and counts |
| `account/profile.json` | Email, name, sign-in method, avatar link, onboarding and plan tier, saved AI memory, dates |
| `account/preferences.json` | Response length, tone, language, custom instructions |
| `account/fields.json` | Selected fields and custom fields |
| `account/professional-verifications.json` | Verification submissions, status and reviewer outcome |
| `billing/subscriptions.json` | Subscription history (plan, cycle, status, periods, cancellation) |
| `billing/usage.json` | Monthly usage counters |
| `voice/speakers.json` | Saved speakers |
| `voice/voice-samples.json` | Voice sample details and audio links |
| `library/resources.json` | Resources with extracted text and tags |
| `library/generated-documents.json` | Generated document details and download links |
| `conversations/index.json` | All conversations, including deleted ones still stored |
| `conversations/<id>.json` | Messages, transcript segments, summary parts, participants, recording sessions, attached documents (with their text) and image details |

Excluded: password hashes, refresh, verification and password reset tokens,
push tokens, Stripe and Clerk identifiers, internal voice recognition ids, raw
image data held alongside image links, and internal job and telemetry columns.
Audio, images and uploaded or generated files are listed with their storage
links, not embedded in the ZIP.

The export scope above is pending agreement with the privacy team. Adding a
category means a new section in `account-export.collector.ts`, a line in the
README text and this table, and a `EXPORT_FORMAT_VERSION` bump if an existing
file changes shape.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `ACCOUNT_EXPORT_RATE_PER_DAY` | 5 | New exports per account in a rolling 24 hours |
| `ACCOUNT_EXPORT_ARCHIVE_TTL_HOURS` | 168 | How long a ready archive can be downloaded |
| `ACCOUNT_EXPORT_RETENTION_DAYS` | 30 | How long expired and failed job details stay readable |
| `ACCOUNT_EXPORT_MAX_ATTEMPTS` | 3 | Build attempts before `failed` |
| `ACCOUNT_EXPORT_MAX_ARCHIVE_BYTES` | 262144000 | Larger archives fail with `archive_too_large` |
| `ACCOUNT_EXPORT_POLL_MS` | 15000 | Worker poll interval |
| `ACCOUNT_EXPORT_LEASE_MS` | 600000 | How long a worker holds a job before another may retry it |
| `ACCOUNT_EXPORT_WORKER_ENABLED` | true | Set `false` to stop building and sweeping on this process |

## Rollout

1. Run `npm run migrate:latest` (adds `data_exports` and `data_export_archives`; additive).
2. Deploy. No new secrets are needed.
3. On staging, run the checks below with a synthetic account and keep the captures.

## Verification

`npx jest src/modules/account-export` runs the ZIP writer tests. With a local
Postgres (`TIMING_IT_DB_PORT=5432`, database `cognix_test`, password `x`), the
integration spec also covers: request, status and download of a ZIP checked
against the table above, with the standard envelope and error shape; eight concurrent requests with one key giving one job
and one archive; a generation that fails three times then a fresh request that
succeeds; 404 for another account's status and download; 410 and archive
deletion after expiry; 401, 400 and 429 shapes; and CORS on preflight, success
and error responses.

Staging smoke test (replace `$TOKEN` and `$API`):

```sh
KEY=$(uuidgen | tr A-Z a-z)
curl -si -X POST "$API/api/v1/account/data-exports" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -H "Idempotency-Key: $KEY" -d '{}'
curl -si "$API/api/v1/account/data-exports/$ID" -H "Authorization: Bearer $TOKEN"
curl -s -D - -o cognix-account-data.zip "$API/api/v1/account/data-exports/$ID/download" -H "Authorization: Bearer $TOKEN"
unzip -l cognix-account-data.zip
```
