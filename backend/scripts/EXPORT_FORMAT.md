# Sakina data-export format (for the D1 migration)

This document specifies the exact JSON file the parent agent must supply so
`scripts/import-data.mjs` can import the legacy app's data into the remote
Cloudflare D1 database `sakina-db` (database id
`f6ea0a94-3d42-4f85-bbd9-33e326f94aab`).

## How the export is produced

The export must come from the parent agent via the artifact-data route
(exported from the legacy ts-space app's SQLite database). **Do not run
anything against the ts-space `app.db` from this repo** — this repo only
consumes the finished export file.

## File shape

One JSON file, one top-level object: table name → array of row objects.

```json
{
  "users": [ { "id": 1, "name": "…", "email": "…", "password_hash": "…", "role": "doctor", "created_at": 1764000000000 } ],
  "sessions": [ { "id": 3, "audience": "adult", "kind": "video", "date": "2026-11-27", "time": "18:00", "duration_min": 45, "price_egp": 300, "status": "upcoming", "paid": false, "payment_claimed": false, "patient_id": 2, "created_at": 1764000000000 } ]
}
```

- Every table below must be present as a key, even if its array is empty
  (the import script tolerates a missing key, but an explicit empty array
  proves the table was exported, not forgotten).
- **Keep the original `id` values.** Cross-table references (`user_id`,
  `sender_id`, `receiver_id`, `session_id`, `call_id`, `doctor_id`,
  `patient_id`, …) point at those ids; the import preserves them so the
  references keep working. The only exception is `wallet.id`, which must
  be supplied (normally a single row with `id: 1`) because `wallet` has no
  auto-increment.
- Rows with no `id` are accepted but get a fresh auto-assigned id, which
  breaks references to them — avoid that.
- `created_at` / `updated_at` are epoch **milliseconds** (number, e.g.
  `1764000000000`). An ISO-8601 string (`"2026-11-25T10:00:00.000Z"`) or
  epoch seconds is also accepted. A missing timestamp is filled with the
  import time (with a warning) — prefer exporting the real value.
- Booleans (`paid`, `payment_claimed`, `booked`, `is_read`) may be
  `true`/`false` or `0`/`1`; they are stored as `0`/`1`.
- Text columns that hold JSON (`answers_json`, `colors`, `feelings`,
  `payload`) may be a JSON string or a JSON value (object/array) — a value
  is stringified on import. Prefer the string form exactly as stored in
  the legacy database.
- `null` is allowed only in the columns marked "nullable" below. Every
  other column must have a value (columns with a SQL default — `status`,
  `paid`, `kind` on slots, … — may be omitted and the default applies).

## Tables and columns

Column names are the exact SQLite column names from `src/schema.ts` and
`drizzle/*.sql` (18 tables). Types: `int`, `real`, `text`, `bool` (0/1),
`ts` (epoch-ms), `json` (text holding JSON).

### users
| column | type | notes |
|---|---|---|
| id | int | keep original id |
| name | text | required |
| email | text | required, unique |
| password_hash | text | required — **sensitive, see below** |
| role | text | required; `doctor` or `patient` |
| created_at | ts | |

### auth_tokens
| column | type | notes |
|---|---|---|
| id | int | keep original id |
| token | text | required, unique — **sensitive, see below** |
| user_id | int | required → `users.id` |
| created_at | ts | |

Importing the tokens keeps existing logins working (no forced re-login).

### assessments
| column | type | notes |
|---|---|---|
| id | int | keep original id |
| questionnaire_id | text | required |
| questionnaire_title | text | required |
| audience | text | required; `adult`, `child` or `family` |
| answers_json | json | required |
| total_score | int | required |
| max_score | int | required |
| band | text | required |
| feedback | text | required |
| user_id | int | **nullable (B3 owner column)** — see "Legacy rows" |
| created_at | ts | |

### image_analyses
| column | type | notes |
|---|---|---|
| id | int | keep original id |
| blob_key | text | required — key of the image object in R2 bucket `sakina-blobs`; the image bytes are **not** in this export (see "Images") |
| audience | text | required; `adult` or `child` |
| note | text | default `""` |
| description | text | required |
| colors | json | required |
| feelings | json | required |
| therapist_reply | text | required |
| user_id | int | **nullable (B3 owner column)** — see "Legacy rows" |
| created_at | ts | |

### chat_messages
| column | type | notes |
|---|---|---|
| id | int | keep original id |
| role | text | required; `user` or `specialist` |
| text | text | required |
| user_id | int | **nullable (B3 owner column)** — see "Legacy rows" |
| created_at | ts | |

### sessions
| column | type | notes |
|---|---|---|
| id | int | keep original id |
| audience | text | required; `adult`, `child` or `family` |
| kind | text | required; `video`, `voice` or `chat` |
| date | text | required; `YYYY-MM-DD` |
| time | text | required; `HH:MM` |
| duration_min | int | required |
| price_egp | real | required |
| status | text | default `upcoming`; `upcoming`, `done` or `cancelled` |
| paid | bool | default `false` — doctor confirmed receipt |
| payment_claimed | bool | default `false` — patient marked a real InstaPay transfer |
| patient_id | int | **nullable (B3 owner column)** — see "Legacy rows" |
| created_at | ts | |

### transactions
| column | type | notes |
|---|---|---|
| id | int | keep original id |
| kind | text | required; `transfer_out`, `session_payment` or `topup` |
| title | text | required |
| recipient | text | default `""` |
| amount_egp | real | required |
| created_at | ts | |

### wallet
| column | type | notes |
|---|---|---|
| id | int | **required** — normally a single row, `id: 1` |
| balance_egp | real | required |

### direct_messages
| column | type | notes |
|---|---|---|
| id | int | keep original id |
| sender_id | int | required → `users.id` |
| receiver_id | int | required → `users.id` |
| text | text | required |
| created_at | ts | |

### doctor_slots
| column | type | notes |
|---|---|---|
| id | int | keep original id |
| doctor_id | int | required → `users.id` |
| date | text | required; `YYYY-MM-DD` |
| time | text | required; `HH:MM` |
| kind | text | default `video`; `video`, `voice` or `chat` |
| price_egp | real | required |
| booked | bool | default `false` |
| created_at | ts | |

### session_notes
| column | type | notes |
|---|---|---|
| id | int | keep original id |
| session_id | int | required → `sessions.id` |
| doctor_id | int | required → `users.id` |
| note | text | required |
| created_at | ts | |

### notifications
| column | type | notes |
|---|---|---|
| id | int | keep original id |
| target_role | text | required; `doctor` or `patient` |
| kind | text | default `info` |
| text | text | required |
| is_read | bool | default `false` |
| created_at | ts | |

### calls
| column | type | notes |
|---|---|---|
| id | int | keep original id |
| caller_id | int | required → `users.id` |
| callee_id | int | required → `users.id` |
| kind | text | required; `video` or `voice` |
| session_id | int | nullable → `sessions.id` |
| status | text | default `ringing`; `ringing`, `active`, `ended`, `declined` or `missed` |
| created_at | ts | |
| updated_at | ts | |

### call_signals
| column | type | notes |
|---|---|---|
| id | int | keep original id |
| call_id | int | required → `calls.id` |
| sender_id | int | required → `users.id` |
| kind | text | required; `offer`, `answer` or `ice` |
| payload | json | required (SDP/ICE payload as stored) |
| created_at | ts | |

### ratings
| column | type | notes |
|---|---|---|
| id | int | keep original id |
| patient_id | int | required → `users.id` |
| patient_name | text | required |
| stars | int | required |
| comment | text | default `""` |
| session_id | int | nullable → `sessions.id` |
| created_at | ts | |

### mood_logs
| column | type | notes |
|---|---|---|
| id | int | keep original id |
| user_id | int | required → `users.id` |
| date | text | required; `YYYY-MM-DD` |
| mood | int | required; 1–5 |
| note | text | default `""` |
| created_at | ts | |

### journal_entries
| column | type | notes |
|---|---|---|
| id | int | keep original id |
| user_id | int | required → `users.id` |
| text | text | required |
| created_at | ts | |

### session_reminders
| column | type | notes |
|---|---|---|
| id | int | keep original id |
| session_id | int | required, unique → `sessions.id` |
| created_at | ts | |

## Legacy rows (B3 scoping)

The B3 owner columns — `assessments.user_id`, `image_analyses.user_id`,
`chat_messages.user_id`, `sessions.patient_id` — are nullable so legacy
rows created before login existed keep working. **A legacy row whose owner
column is `null` is visible to the doctor only**: patients only ever see
rows whose owner column equals their own user id (see the B3 list-scoping
helper in `src/actions.ts`: "doctor sees all rows, patient sees only
their own"). Export `null` for those columns exactly as stored — do not
guess an owner and do not drop the rows.

## Images

`image_analyses.blob_key` is only a key. The image bytes live in the R2
bucket `sakina-blobs` and are migrated separately (not by
`import-data.mjs`). After import, any `blob_key` without a matching R2
object will 404 when served via `GET /blobs/:key`.

## Sensitivity

The export contains `users.password_hash` and `auth_tokens.token` — it is
a credential-bearing file. Transfer it only through the artifact-data
route, never paste it in chat, and delete the file after the import is
verified. The import script itself never prints row contents or tokens.

## Running the import

```bash
CLOUDFLARE_API_TOKEN="<token with D1 edit permission>" \
  node scripts/import-data.mjs /path/to/sakina-export.json
```

Dry-run first to validate without touching D1:

```bash
node scripts/import-data.mjs /path/to/sakina-export.json --dry-run
```

The script refuses to import if any target table already holds rows
(re-run with `--force` to override). After import it prints expected vs
actual counts per table and exits non-zero on any mismatch. As verified
2026-11-26, the remote `sakina-db` currently holds **0 rows in all 18
tables**, so a plain run (no `--force`) is expected to succeed.
