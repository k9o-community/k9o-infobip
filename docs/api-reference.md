# Infobip API reference

Every route, table and error of Infobip. For orientation, see the [README](README.md).

URL of every route: `<gateway-url>/@<project-slug>/extensions/infobip/api<path>`. Every route takes `Authorization: Bearer <operator-token>`.

An error answer is `{ "error": { "code", "message", "retryable"?, "infobip_id"?, "context"? } }`. No answer carries HTML, attachment bytes, file names, subjects or addresses.

## Contents

1. [Functions](#1-functions)
2. [Routes](#2-routes)
3. [Tables](#3-tables)
4. [Schedules](#4-schedules)
5. [Settings](#5-settings)
6. [Events the extension writes](#6-events-the-extension-writes)
7. [Errors](#7-errors)

## 1. Functions

Infobip runs one function that receives every route request and dispatches it. It has no schedule and registers no webhook route.

Every route other than the status route checks, in this order: the method (`405 METHOD_NOT_ALLOWED`), a signed-in operator (`401 OPERATOR_REQUIRED`), the role `PROJECT_ADMIN` or higher (`403 FORBIDDEN`), and a body of at most 1 MiB on `POST` and `PUT` (`413 REQUEST_TOO_LARGE`). An unexpected failure answers `500 INTERNAL_ERROR` with no detail.

## 2. Routes

### `GET /sync/status`

Handle method: `sync.status`

Reports the connection state and the counts in the extension's own tables. It makes no call to Infobip and returns no recipient, message id or key.

| | |
|---|---|
| Called by | operator, the Console page |
| Needs | `PROJECT_VIEWER`, in the project of the URL |
| Idempotent | yes |
| Limits | counts are exact up to 10,000 messages |

**Input**: none.

**Output**

| Field | Type | Notes |
|---|---|---|
| `connection` | string | `connected`, or `reconnect` when the newest send failed with a 401 or 403 from Infobip. |
| `messages` | object | Counts by channel, then by status. |

**Errors**: none of its own.

**Example**: `snippets/illustrative/get-sync-status.ts`, curl `snippets/illustrative/get-sync-status.sh`

### `POST /email/send`

Handle method: `email.send`

Refuses. It answers `422 INFOBIP_INVALID_PARAMETER` with "No email sender is configured.", because a direct call has no sender address to send from. Email is sent through the platform's messaging API.

| | |
|---|---|
| Called by | operator |
| Needs | `PROJECT_ADMIN` |
| Idempotent | yes (key: `idempotency_key`) |
| Limits | 1 MiB body; 512 KiB for the whole send; 50 different addresses |

**Input**

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `idempotency_key` | string | yes | | 1 to 200 characters. The send id. |
| `to` | string or array of string | yes | | One address, or at least one address in an array. Each at most 256 characters. |
| `cc`, `bcc` | array of string | no | none | Addresses. At most 50 different addresses across `to`, `cc` and `bcc` (trimmed, case-insensitive; repeats count once and are sent once). |
| `subject` | string | yes without `template_id` | | 1 to 200 characters, no line break. |
| `html` | string | one of `html`, `text` without `template_id` | | Not parsed, rewritten, stored or logged. |
| `text` | string | one of `html`, `text` without `template_id` | | Infobip uses `html` when both are sent. |
| `template_id` | integer | no | | An Infobip template, 1 or more. Refused beside `html` or `text`. |
| `placeholders` | object | no | | Needs `template_id`. Keyed by an address in `to`; each value is an object of string values. At most 100 keys per object, values up to 10,000 characters. |
| `default_placeholders` | object | no | | Needs `template_id`. String values. |
| `attachments` | array of object | no | none | At most 20. Each has `file_name` (1 to 255 characters, no `/` or `\`), `content_type` (such as `application/pdf`) and `content` (base64). No other key is accepted. File types Infobip blocks are refused. |
| `reply_to` | string | no | | One address. |
| `headers` | object | no | none | At most 20. Only `List-Unsubscribe` and names starting `X-Custom-`; each once; value 1 to 998 bytes, no control character. |
| `track_opens`, `track_clicks` | boolean | no | `false` | Refused when `identity` is `true` and when there is no `html`. |
| `identity` | boolean | no | | `true` marks a sign-in or verification message, and only adds a refusal (tracking). Any other value is ignored. |

Any other field is ignored, including a sender, a host or a webhook URL. `sendAt` is refused.

**Output** (`200`)

| Field | Type | Notes |
|---|---|---|
| `status` | string | `accepted`: Infobip took the message. It is not a delivery. |
| `sendId` | string | The `idempotency_key`. |
| `message_id` | string | The id Infobip reports. |
| `bulk_id` | string | Infobip's bulk id; empty when Infobip gives none. |
| `results` | array of object | Only with several `to` recipients and no `cc` or `bcc`: one entry per message, `{ status, sendId, message_id, bulk_id }` or `{ error: { code, context? } }`. The send ids are `<idempotency_key>-r0`, `-r1` and so on. |

When one of several messages fails, the answer is that error with its status and `results`.

**Errors**

| Code | Status | When | What to do |
|---|---|---|---|
| `INVALID_REQUEST_BODY` | 400 | Not a JSON object, a missing or over-long `idempotency_key`, or `sendAt` present. | Fix the body. |
| `INFOBIP_EMAIL_INVALID` | 422 | A rule is broken. `context.reason` names it (section 7). | Fix the field the reason names. |
| `INFOBIP_INVALID_PARAMETER` | 422 | A field is malformed or missing: no recipient, a bad address, no subject, no body, placeholders without a template, an attachment with a URL or a reference, no email sender configured. | Read `message`. |
| `INFOBIP_ACCOUNT_HOST_INVALID` | 409 | The account host label is not bound or not valid. Nothing was sent. | Bind the host in the install. |
| other codes | | See section 7. | |

A repeated `idempotency_key` is answered from the stored record before the host and sender checks, and Infobip is not called. The request must still pass validation.

**Example**: `snippets/illustrative/send-email.ts`, `send-email-with-attachment.ts`, `send-email-from-template.ts`

### `GET /email/templates`

Handle method: `emailTemplates.list`

Lists Infobip email templates. The answer never carries their HTML.

| | |
|---|---|
| Called by | operator |
| Needs | `PROJECT_ADMIN` |
| Idempotent | yes |
| Limits | `size` 1 to 100 |

**Input** (query)

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `page` | integer | no | `0` | 0 or more. |
| `size` | integer | no | `20` | 1 to 100. |

**Output**

| Field | Type | Notes |
|---|---|---|
| `templates` | array of object | Each has `id` and, when Infobip gives them, `name`, `subject`, `image_preview_url`, `created_at`, `updated_at`. |
| `page`, `size` | integer | As asked. |
| `total_pages`, `total_results` | integer | When Infobip gives them. |

**Errors**: `400 INVALID_REQUEST` (`page` or `size` is not a whole number); `422 INFOBIP_INVALID_PARAMETER` (out of range); `409 INFOBIP_ACCOUNT_HOST_INVALID`; provider errors (section 7).

**Example**: `snippets/illustrative/list-templates.ts`, curl `snippets/illustrative/list-templates.sh`

### `POST /email/templates`

Handle method: `emailTemplates.create`

Creates an Infobip email template from HTML.

| | |
|---|---|
| Called by | operator |
| Needs | `PROJECT_ADMIN` |
| Idempotent | no |
| Limits | 512 KiB for the whole request |

**Input**

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `html` | string | yes | | At most 512 KiB. |
| `name` | string | no | | At most 255 characters. |
| `from` | string | no | | Must be one of the install's email senders. |
| `reply_to` | string | no | | One address. |
| `subject` | string | no | | At most 200 characters. |
| `preheader` | string | no | | At most 75 characters. |

Every text field is non-empty and has no line break. Other fields are ignored.

**Output** (`201`): the template summary: `id` and, when Infobip gives them, `name`, `subject`, `image_preview_url`, `created_at`, `updated_at`.

**Errors**: `422 INFOBIP_INVALID_PARAMETER` (a rule above is broken); `422 INFOBIP_EMAIL_INVALID` with `request_too_large`; `409 INFOBIP_ACCOUNT_HOST_INVALID`; provider errors (section 7).

**Example**: `snippets/illustrative/create-template.ts`, curl `snippets/illustrative/create-template.sh`

### `GET /email/templates/:id`

Handle method: `emailTemplates.get`

Reads one template. `:id` is a positive whole number (up to 16 digits).

| | |
|---|---|
| Called by | operator |
| Needs | `PROJECT_ADMIN` |
| Idempotent | yes |
| Limits | none |

**Output**: the template summary, without HTML.

**Errors**: `400 INVALID_REQUEST` (bad `:id`); `409 INFOBIP_ACCOUNT_HOST_INVALID`; provider errors (section 7).

### `PUT /email/templates/:id`

Handle method: `emailTemplates.update`

Changes a template. Send the fields to change; at least one is required. Fields and limits are those of `POST /email/templates`, with `html` optional.

| | |
|---|---|
| Called by | operator |
| Needs | `PROJECT_ADMIN` |
| Idempotent | yes |
| Limits | 512 KiB for the whole request |

**Output**: the template summary.

**Errors**: as `POST /email/templates`, plus `400 INVALID_REQUEST` (bad `:id`); `422 INFOBIP_INVALID_PARAMETER` when no field is sent.

### `DELETE /email/templates/:id`

Handle method: `emailTemplates.delete`

Deletes a template.

| | |
|---|---|
| Called by | operator |
| Needs | `PROJECT_ADMIN` |
| Idempotent | no |
| Limits | none |

**Output**: `{ "id": <integer> }`.

**Errors**: `400 INVALID_REQUEST` (bad `:id`); `409 INFOBIP_ACCOUNT_HOST_INVALID`; provider errors (section 7).

**Example**: `snippets/illustrative/delete-template.ts`, curl `snippets/illustrative/delete-template.sh`

## 3. Tables

Tables of the extension in your project. Rows are read and written by the extension only.

### `infobip_messages`

One row per email send. Written when a send is claimed and updated with the answer.

| Column | Type | Notes |
|---|---|---|
| `send_id` | text, primary key | The send id; a second claim of the same id is a repeat. |
| `channel` | text | `email`. |
| `message_id` | text, unique | The id Infobip reports; the send id until Infobip answers. |
| `bulk_id` | text | Default empty; set when Infobip accepts. |
| `recipient` | text | The recipient address. |
| `status` | text | `pending`, `accepted` or `failed`. |
| `status_rank` | integer | Orders statuses. |
| `status_at` | timestamp | Indexed, newest first. |
| `failure_code` | text | Infobip's numeric error id, or the HTTP status; empty when none. |
| `created_at` | timestamp | |

### `infobip_calls`, `infobip_windows`, `infobip_dedupe`

Created for voice and WhatsApp. No served route writes them, so they hold no rows.

## 4. Schedules

None.

## 5. Settings

None that you can change through the extension. The account host label and the senders are install settings that a request body cannot supply.

## 6. Events the extension writes

None.

## 7. Errors

An error answer is `{ "error": { "code", "message", ... } }`. `retryable` is `true` only after an explicit rate-limit answer from Infobip, when nothing was sent.

| Code | Status | Meaning | Retry |
|---|---|---|---|
| `OPERATOR_REQUIRED` | 401 | No signed-in operator. | After signing in. |
| `FORBIDDEN` | 403 | The role is below `PROJECT_ADMIN`. | No. |
| `METHOD_NOT_ALLOWED` | 405 | The method is not served on the path. | No. |
| `INVALID_REQUEST_BODY` | 400 | The body is not valid for the call. | After a fix. |
| `INVALID_REQUEST` | 400 | A path or query value is not a whole number. | After a fix. |
| `REQUEST_TOO_LARGE` | 413 | The body is over 1 MiB. | After a fix. |
| `INTERNAL_ERROR` | 500 | An unexpected failure. | Repeat a send with the same key. |
| `INFOBIP_INVALID_PARAMETER` | 422 | A request this extension refuses before calling Infobip. | After a fix. |
| `INFOBIP_ACCOUNT_HOST_INVALID` | 409 | The account host label is not bound or not valid. | After the host is bound. |
| `INFOBIP_KEY_INVALID` | 401 | Infobip answered 401 or 403: the key or its scope is refused. `context.reason` is `provider_unauthorized`. | After the key is replaced. |
| `INFOBIP_SENDER_REJECTED` | 403 | Infobip reports the sender is not registered or not allowed. | After a fix in Infobip. |
| `INFOBIP_SENDER_DOMAIN_UNVERIFIED` | 409 | Infobip reports the sending domain as not verified or not active. | After a fix in Infobip. |
| `K9O_MESSAGING_INVALID_RECIPIENT` | 422 | Infobip rejected the address as invalid. | No. |
| `K9O_MESSAGING_DESTINATION_SUPPRESSED` | 403 | The address has opted out or is suppressed. | No. |
| `K9O_MESSAGING_PROVIDER_UNAVAILABLE` | 502 | Infobip failed, refused or could not be reached. `context.reason` below. | See the reason. |
| `INFOBIP_EMAIL_INVALID` | 422 | A direct email broke a rule, refused before Infobip is called. `context.reason` below. | After a fix. |

**`INFOBIP_EMAIL_INVALID` reasons**

| `context.reason` | Meaning |
|---|---|
| `recipients_over_limit` | More than 50 different addresses across `to`, `cc` and `bcc`. |
| `subject_invalid` | Missing without a template, empty, over 200 characters or with a line break. |
| `html_too_large` | The HTML is over 512 KiB. |
| `attachment_too_large` | An attachment, or the attachments together, are over 512 KiB. |
| `attachment_count` | More than 20 attachments. |
| `attachment_type_blocked` | A file name has an extension Infobip blocks. |
| `template_with_content` | `template_id` was sent with `html` or `text`. |
| `header_not_allowed` | A header other than `List-Unsubscribe` or `X-Custom-*`, a repeat, more than 20 headers, or a bad value. |
| `reply_to_invalid` | `reply_to` is not one plain address. |
| `tracking_not_allowed` | Tracking on an identity message or without `html`, or a non-boolean tracking value. |
| `request_too_large` | The whole send is over 512 KiB, or the text body is. |

**`K9O_MESSAGING_PROVIDER_UNAVAILABLE` reasons**

| `context.reason` | Meaning | Retry |
|---|---|---|
| `provider_unreachable` | Transport error or timeout. Infobip may have the message. | Not with a new key. A repeat of the key answers `send_outcome_unknown`. |
| `provider_server_error` | Infobip answered 5xx. The send is not retried. | As above. |
| `provider_rate_limited` | Infobip answered 429 after two retries. Nothing was sent and the key is released; `retryable` is `true`. | Yes, with the same key. |
| `provider_rejected` | Infobip refused the request or the message, or a repeat of a key that failed. `context.provider_code` carries Infobip's id when there is one. | No. |
| `send_outcome_unknown` | A repeat of a key whose first attempt got no answer. | No. |
