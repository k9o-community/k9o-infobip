# Infobip usage guide

Tasks, in the order you do them. The calls are in the [API reference](api-reference.md); the placeholders are in the [README](README.md#8-placeholders). The calls need the `PROJECT_ADMIN` role. A handle method sends one request to the extension's declared route, with the caller's credential, and the gateway admits operator sessions only.

| Placeholder | Meaning |
|---|---|
| `<send-id>` | Your own id for one send, 1 to 200 characters. The same id is the same send. |
| `<recipient-email>`, `<cc-email>`, `<bcc-email>`, `<reply-to-email>` | Plain email addresses. |
| `<template-id>` | The numeric id of an Infobip email template. |
| `<configured-sender-address>` | One of the install's email sender addresses. |
| `<path-to-file>` | The path of a file on your machine. |
| `<first-recipient-email>`, `<second-recipient-email>` | Plain email addresses. |

Every send and template call reaches Infobip only when the Infobip account host is bound to the extension. While it is not, a request that passes validation answers `409 INFOBIP_ACCOUNT_HOST_INVALID`, and nothing is sent.

## Contents

1. [Read the connection status](#1-read-the-connection-status)
2. [Send an email](#2-send-an-email)
3. [Manage templates](#3-manage-templates)

## 1. Read the connection status

**Goal**: see whether Infobip accepted the key and how many messages the extension has recorded.

**Before you start**: an operator token with `PROJECT_VIEWER` or higher.

1. In the Console, open the Infobip page **Connection and status**. It shows a pill (**Connected** or **Reconnect needed**) and counts per channel and status.
2. From code, call `sync.status` on the extension's handle (the route `GET /sync/status`).

`snippets/illustrative/get-sync-status.ts`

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

**Check**: `connection` is `connected`. `messages` maps a channel (`email`) to counts per status (`accepted`, `failed`).

**When it goes wrong**: `connection` is `reconnect` when the newest send failed with a 401 or 403 from Infobip: replace the API key in the install.

**Next**: task 3.

## 2. Send an email

The extension's direct email route, `POST /email/send`, refuses: it answers `422 INFOBIP_INVALID_PARAMETER` with "No email sender is configured.", because it has no sender address to send from. Email is sent through the platform's messaging API, which supplies the sender. Template create refuses for the same reason, since its `from` must be a configured sender.

## 3. Manage templates

**Goal**: list, create, change and delete Infobip email templates.

1. List with `emailTemplates.list({ page: 0, size: 20 })` (`snippets/illustrative/list-templates.ts`, curl `snippets/illustrative/list-templates.sh`).
2. Create with `emailTemplates.create`. `html` is required; `from` must be one of the install's email senders (`snippets/illustrative/create-template.ts`, curl `snippets/illustrative/create-template.sh`).
3. Read one with `emailTemplates.get({ id })`; change it with `emailTemplates.update` and the fields to change; remove it with `emailTemplates.delete({ id })` (`snippets/illustrative/delete-template.ts`, curl `snippets/illustrative/delete-template.sh`).

`snippets/illustrative/create-template.ts`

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
  // Create an Infobip email template from HTML. `from` must be one of the email senders configured for the install.
  const template = await infobip.emailTemplates.create({
    body: {
      name: "appointment-reminder",
      subject: "Your appointment",
      preheader: "Details inside",
      from: "<configured-sender-address>",
      html: "<p>Hello {{name}}, your appointment is confirmed.</p>",
    },
  });
  // The answer never carries the html.
  console.log(template.id, template.name, template.subject);
} catch (error) {
  // INFOBIP_INVALID_PARAMETER: html missing, a field too long, or `from` is not a configured sender.
  console.log(`Infobip call refused: ${error instanceof Error ? error.message : error}`);
}
```

`snippets/illustrative/create-template.sh`

```sh
# Illustrative: shows the shape of the call. Replace the placeholders for your project.
curl -X POST "<gateway-url>/@<project-slug>/extensions/infobip/api/email/templates" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "appointment-reminder",
    "subject": "Your appointment",
    "preheader": "Details inside",
    "from": "<configured-sender-address>",
    "html": "<p>Hello {{name}}, your appointment is confirmed.</p>"
  }'
```

**Check**: create returns the template with its `id`; every template answer omits the HTML.

**When it goes wrong**: `422 INFOBIP_INVALID_PARAMETER` (a field too long, or `from` is not a configured sender); `400 INVALID_REQUEST` (the id in the path is not a positive whole number).

## More operations

| Operation | Route | Platform SDK | curl |
|---|---|---|---|
| `email.send` | `POST /email/send` | see above | [curl](snippets/illustrative/email-send.sh) |
| `emailTemplates.get` | `GET /email/templates/{id}` | [SDK](snippets/illustrative/email-templates-get.ts) | see above |
| `emailTemplates.update` | `PUT /email/templates/{id}` | [SDK](snippets/illustrative/email-templates-update.ts) | see above |
