# Infobip

Infobip sends SMS, one-way voice and email from a project through the project's own Infobip account, and manages Infobip email templates. Email is sent through the platform's messaging API, from the Email From address you set when you install. It adds a read-only status page to the Console. It reaches Infobip through the platform's egress and holds no API key.

## Contents

1. [Quick start](#1-quick-start)
2. [What it does and does not do](#2-what-it-does-and-does-not-do)
3. [Requirements](#3-requirements)
4. [Install and configure](#4-install-and-configure)
5. [Troubleshooting](#5-troubleshooting)
6. [What it stores and where it sends data](#6-what-it-stores-and-where-it-sends-data)
7. [Limits](#7-limits)
8. [Placeholders](#8-placeholders)
9. [Where to go next](#9-where-to-go-next)

## 1. Quick start

1. Install the extension in your project and set the install settings ([section 4](#4-install-and-configure)).
2. Get an operator token with the role `PROJECT_VIEWER` or above ([section 3](#3-requirements)).
3. Install the client: `npm install @k9o/core`.

Read the connection state: `snippets/illustrative/get-sync-status.ts`, curl `snippets/illustrative/get-sync-status.sh`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```ts
import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const infobip = k9o.extensions.get("infobip");

try {
  // Read the Infobip connection state and message counts.
  const status = await infobip.sync.status();
  console.log(status.connection, status.lastDeliveryAt, status.messages, status.calls);
} catch (error) {
  // A refused call rejects, for example when the caller's role is too low.
  console.log(`Infobip call refused: ${error instanceof Error ? error.message : error}`);
}
```

`snippets/illustrative/get-sync-status.sh`

```sh
# Illustrative: shows the shape of the call. Replace the placeholders for your project.
curl -X GET "<gateway-url>/@<project-slug>/extensions/infobip/api/sync/status" \
  -H "Authorization: Bearer <operator-token>"
```

The call returns `connection` (`connected` or `reconnect`) and `messages`. It reads the extension's own tables and calls nothing outside. The [usage guide](usage-guide.md) manages templates and shows the email routes. More files are in [snippets/](snippets/).

## 2. What it does and does not do

It does:

- List, read, create, change and delete Infobip email templates (`/email/templates`).
- Send an email from an Infobip template through the platform's messaging API. List each template in the **Email templates** install setting as `<name>:<template id>` (for example `welcome_mail:123456`, up to 100 entries, one entry per name). A send names the template and gives its values by name. A numbered value is refused as `template_unsupported_positional`, a name that is not listed as `template_not_listed` (nothing is sent), and a template on a text or voice send as `template_unsupported`.
- Check the Email From address when you save it: its domain must be verified in your Infobip account, with every DNS record Infobip asks for in place and the domain active. The address is then accepted or refused; if Infobip can't be reached, the check says so and you can try again.
- Answer a repeated `idempotency_key` from the stored record, without calling Infobip again.
- Report connection state and message counts (`GET /sync/status` and the Console page **Connection and status**).
- Serve its routes at `<gateway-url>/@<project-slug>/extensions/infobip/api<path>`: `GET /sync/status`; `POST /email/send`; `GET` and `POST /email/templates`; `GET`, `PUT` and `DELETE /email/templates/:id`. The roles each route needs are in [section 3](#3-requirements). Requests, responses and errors are in the [API reference](api-reference.md).

It does not:

- Send email from `POST /email/send`. That route refuses with "No email sender is configured.", because a direct call has no sender address.
- Send until the Infobip account host and the senders are bound to the extension. Until then a request that passes validation is refused with `409 INFOBIP_ACCOUNT_HOST_INVALID`, and nothing is sent. A request body cannot supply the host, a sender or any other setting.
- Send WhatsApp. SMS, voice and email are sent through the platform's messaging API; WhatsApp messages are refused.
- Update a message record after Infobip accepts it. It registers no webhook, so records stay `accepted` or `failed`.
- Retry a send after a server error (a 5xx). The outcome is unknown, so the record is kept and the message is not sent again.
- Offer `sendAt`. A call that carries it is refused with `400 INVALID_REQUEST_BODY`.
- Fetch an attachment from a URL or a reference, return template HTML, or store message text, subjects, HTML, attachments or file names.

## 3. Requirements

- An operator token with the role `PROJECT_ADMIN` for `POST /email/send`, `GET` and `POST /email/templates`, and `GET`, `PUT` and `DELETE /email/templates/:id`, and with `PROJECT_VIEWER` for `GET /sync/status`.
- To deliver mail once sends are bound: an Infobip account with email enabled and a verified sending domain.
- `@k9o/core`, the client the Quick start example imports.

## 4. Install and configure

The extension has no setting you can change through its routes or its Console page. Installing asks you to consent to the extension creating and using its own four tables; it needs no access to your documents or collections. The API key, the account host label, the senders and the Email templates list belong to the install, not to this extension's routes. Call the routes at `<gateway-url>/@<project-slug>/extensions/infobip/api<path>` with `<operator-token>` (see [section 2](#2-what-it-does-and-does-not-do) for the list of routes).

## 5. Troubleshooting

| You see | Cause | Fix |
|---|---|---|
| `409 INFOBIP_ACCOUNT_HOST_INVALID` | The account host label is not bound to the extension. | Nothing in this extension sets it. The request was valid; nothing was sent. |
| `422 INFOBIP_EMAIL_INVALID` | A send rule is broken; `error.context.reason` names it. | See the reasons in the API reference. |
| `422 INFOBIP_INVALID_PARAMETER` | A field is malformed or missing; `error.message` says which. | Correct the field. |
| `400 INVALID_REQUEST_BODY` | No JSON object, no `idempotency_key` (1 to 200 characters), or `sendAt` present. | Fix the body. |
| `401 INFOBIP_KEY_INVALID`; status page "Reconnect needed" | Infobip refused the API key or its scope. | Replace the key in the install. |
| `502 K9O_MESSAGING_PROVIDER_UNAVAILABLE` | Infobip failed or could not be reached; `context.reason` says how. | See the reasons before sending again. |

## 6. What it stores and where it sends data

**Stores**: table `infobip_messages` holds one row per email: send id, channel, Infobip message id, bulk id, the recipient address, status, status time and failure code. Tables `infobip_calls`, `infobip_windows` and `infobip_dedupe` exist for other channels and hold no rows. No message text, subject, HTML, attachment or file name is written to a table, a log or an error.

**Sends**: to `https://<account-host-label>.api.infobip.com`, through the platform's egress, which adds the API key: `/email/4/messages` for sends and `/email/1/templates` for templates. The HTML, text and attachments build the request and go nowhere else.

## 7. Limits

| Limit | Value |
|---|---|
| Operator request body | 1 MiB (`413 REQUEST_TOO_LARGE`) |
| Whole send (HTML, text, base64 attachments, envelope) | 512 KiB, about 380 KiB of raw file data |
| Different addresses across `to`, `cc`, `bcc` | 50 |
| Attachments; subject; header value | 20 (name up to 255 characters); 1 to 200 characters; 998 bytes |
| Template list | `size` 1 to 100 (default 20), `page` from 0 |
| Infobip answers 429 | retried twice, after `Retry-After` (at most 5 s) or 0.5 s then 1 s |
| Status route message counts | exact up to 10,000 messages |

## 8. Placeholders

| Placeholder | Meaning | Where to find it |
|---|---|---|
| `<gateway-url>`, `<project-slug>` | The project's gateway URL and slug. | Given by the platform for your project. |
| `<org-slug>` | The slug of your organization. | Given by the platform for your project. |
| `K9O_API_KEY` | An API key of your project, read from the environment variable of that name. | Given by the platform for your project. |
| `<operator-token>` | An operator token. | Issued by the platform for your project. |
| `<account-host-label>` | The label of your Infobip account host, the part before `.api.infobip.com`. | Your Infobip account. |
| `<configured-sender-address>` | The Email From address set at install. | The install settings. |
| `<recipient-email>`, `<first-recipient-email>`, `<second-recipient-email>`, `<cc-email>`, `<bcc-email>`, `<reply-to-email>` | Email addresses of recipients and reply target. | Your own data. |
| `<template-id>` | An Infobip email template id. | The Infobip template list, or `GET /email/templates`. |
| `<name>` | A template name from the **Email templates** setting. | The install settings. |
| `<send-id>` | The id of a send. | Returned by the send call. |
| `<path-to-file>` | A local file to attach. | Your own file. |

## 9. Where to go next

- [Usage guide](usage-guide.md): read the status and manage templates. The direct email route refuses.
- [API reference](api-reference.md): every route, table and error.
- [Snippets](snippets/): the code files the pages quote.
