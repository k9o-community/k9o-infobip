/**
 * k9o-infobip: manifest (slug: "infobip").
 *
 * Infobip as the provider for the `sms`, `voice` and `email` channels behind `k9o.messaging.send`, and as an extension a
 * project can call directly.
 *
 * Declared here: the `messaging_provider` declaration (sms, voice, email; email templates by name, named values only), the one
 * credential role `infobip-api` (a bearer API key on the account's own host, which core sends as `Authorization: App <key>`), the
 * non-secret install settings the send reads per dispatch, the egress `authenticated_send` grant for the role, the extension's own
 * tables with their personal-data declaration, and the read-only Console status route.
 *
 * Not sent: WhatsApp free text (refused as `whatsapp_unsupported`) and a named template on sms or voice (refused as `template_unsupported`). Not retried: a send after a 5xx.
 *
 * NOT declared, because the platform piece is not declarable yet and a manifest naming it is rejected whole:
 *   - `webhookIngress`: needs the gateway scheme `infobip-hmac`. One path, `/infobip`, for all four channels; never `/webhooks/...`,
 *     the gateway prepends `webhooks/`.
 * The API key and the signing secret are the Console's and core's; this extension holds neither.
 */

import type { Manifest } from "@k9o/extension-manifest";
import { MANIFEST_VERSION_V2_LAUNCH } from "@k9o/extension-manifest";

type InfobipManifest = Omit<Manifest, "requires"> & {
  readonly requires: ReadonlyArray<{ readonly role: string; readonly shape: "bearer"; readonly issuer: "infobip"; readonly destination_hosts: readonly string[] }>;
  readonly messaging_provider: {
    readonly channels: readonly ["sms", "voice", "email"];
    readonly send_function: string;
    readonly limits: { readonly templates: boolean };
  };
};

export const INFOBIP_ROLE = "infobip-api";

export const manifest: InfobipManifest = {
  manifest_version: MANIFEST_VERSION_V2_LAUNCH,
  slug: "infobip",
  name: "Infobip",
  version: "0.3.11",

  publisher: {
    name: "Kilimanjaro",
    url: "https://kilimanjaro.dev",
  },

  description:
    "Send SMS, one-way voice and email through your Infobip account. Direct email takes HTML, attachments from the call, cc and bcc. Your project's tables hold ids, statuses, times and the recipient identifier.",

  // One send per recipient: core calls this extension's function, and the function makes one `authenticated_send` to the account's host.
  messaging_provider: { channels: ["sms", "voice", "email"], send_function: "host", limits: { templates: true } },

  // A bearer API key, bound to one account host by the operator in the Console. The extension names the host in each request and sets no authorization header.
  requires: [{ role: INFOBIP_ROLE, shape: "bearer", issuer: "infobip", destination_hosts: ["{account}.api.infobip.com"] }],

  // Read per send from this install's own settings (`GET /config`); a missing or unreadable setting refuses the send.
  install_config: [
    {
      key: "account_label",
      label: "Account label",
      description: "The lowercase letters and digits that start your Infobip account's API address, for example abc123.",
      type: "string",
      default: "",
      max_length: 31,
      pattern: "^(?!localhost$)[a-z0-9]{0,31}$",
    },
    {
      key: "sms_sender",
      label: "SMS sender",
      description: "The sender id or number your texts come from, as registered in Infobip. Leave empty to turn texts off.",
      type: "string",
      default: "",
      max_length: 15,
      pattern: "^(?!localhost$)[A-Za-z0-9]{0,15}$",
    },
    {
      key: "voice_sender",
      label: "Voice sender",
      description: "The number your calls come from, digits only with the country code, as registered in Infobip. Leave empty to turn calls off.",
      type: "string",
      default: "",
      max_length: 15,
      pattern: "^[0-9]{0,15}$",
    },
    // The From address for email. Core reads it, re-checks it as one plain address and puts it on each email frame as `from`; it is
    // never served through the config read, so nothing here reads it. Declared with the `email_address` type and `email_from` sink.
    {
      key: "email_sender",
      label: "Email From address",
      description: "The address your emails are sent from, written as name@example.com. Your Infobip account must already be set up to send from it; the address is checked when you save it.",
      type: "email_address",
      sink: "email_from",
      default: null,
      required: true,
      verify: "POST:/email-sender/verify",
    },
    {
      key: "email_templates",
      label: "Email templates",
      description: "One entry per Infobip email template you send, written <name>:<template id>, for example welcome_mail:123456. Use the number Infobip shows for the template. A template that is not listed is refused. Two entries for one name are refused.",
      type: "list",
      default: [],
      max_items: 100,
      item_max_length: 100,
      item_pattern: "^[a-z][a-z0-9_]{0,79}:[1-9][0-9]{0,17}$",
      sink: "header_value",
    },
    {
      key: "whatsapp_sender",
      label: "WhatsApp sender",
      description: "The WhatsApp number your messages come from, digits only with the country code, as registered in Infobip. Leave empty to turn WhatsApp off.",
      type: "string",
      default: "",
      max_length: 15,
      pattern: "^[0-9]{0,15}$",
    },
  ],

  permissions: [
    // The one outbound call per recipient: core adds the API key and checks the account host.
    { domain: "egress", action: "authenticated_send", qualifier: [INFOBIP_ROLE] },
    // No documents, collections, attributes or webhooks grants; no named reads; no `tables create`.
    { domain: "tables", action: "read", qualifier: "_self" },
    { domain: "tables", action: "write", qualifier: "_self" },
    { domain: "tables", action: "schema", qualifier: "_self" },
  ],

  external_endpoints: [
    {
      method: "GET",
      path: "/sync/status",
      auth: "operator-jwt",
      min_role: "PROJECT_VIEWER",
      description: "Connection state and message counts by channel and status for the Console page. Makes no Infobip call.",
    },
    // Called by core when the From address is set: checks that the address's domain is verified on the Infobip account. Platform only.
    {
      method: "POST",
      path: "/email-sender/verify",
      auth: "platform",
      description: "Checks that the domain of the From address is verified on the Infobip account. One read-only call to Infobip.",
    },
    {
      method: "POST",
      path: "/email/send",
      auth: "operator-jwt",
      min_role: "PROJECT_ADMIN",
      description: "Refuses with \"No email sender is configured.\": a direct call has no sender address. The platform's messaging API sends email through this extension's function instead.",
    },
    {
      method: "GET",
      path: "/email/templates",
      auth: "operator-jwt",
      min_role: "PROJECT_ADMIN",
      description: "List the Infobip email templates (id, name, preview, times).",
    },
    {
      method: "POST",
      path: "/email/templates",
      auth: "operator-jwt",
      min_role: "PROJECT_ADMIN",
      description: "Create an Infobip email template from html.",
    },
    {
      method: "GET",
      path: "/email/templates/:id",
      auth: "operator-jwt",
      min_role: "PROJECT_ADMIN",
      description: "Read one Infobip email template (id, name, subject, times; never its html).",
    },
    {
      method: "PUT",
      path: "/email/templates/:id",
      auth: "operator-jwt",
      min_role: "PROJECT_ADMIN",
      description: "Change an Infobip email template.",
    },
    {
      method: "DELETE",
      path: "/email/templates/:id",
      auth: "operator-jwt",
      min_role: "PROJECT_ADMIN",
      description: "Delete an Infobip email template.",
    },
  ],

  surfaces: {
    // One Console page, framed from the extension's static bundle (`bun run build:iframe` -> static/iframe/console/).
    //   /extensions-admin/infobip/state -> Connection and status (read only)
    // The API key, the senders and the install settings belong to the Console.
    console: {
      routes: ["/extensions-admin/infobip/state"],
      // The SDK type requires `bundle`; the iframe at `iframe_path` is what the Console serves (same as twilio).
      bundle: "./dist/console.js",
      iframe_path: "iframe/console/index.html",
    },
    runtime_api: { spec: "./openapi.yaml", function: "host" },
    background_logic: {
      runtime_tier: "wasm",
      functions: [
        {
          name: "host",
          runtime: "bun",
          tier: "sandbox",
          entry_point: "function/main.ts",
          description: "Serves the Console's status route and the direct email and template routes; reads and writes only infobip_* tables and calls Infobip only through the platform egress.",
        },
      ],
    },
  },

  schema: {
    tables: [
      "infobip_messages", // one row per SMS, email or WhatsApp send: ids, recipient, status, failure code. No text, no subject.
      "infobip_calls", // one row per call: ids, recipient, outcome. No call text.
      "infobip_windows", // per recipient: time of the last inbound WhatsApp message (the 24-hour window)
      "infobip_dedupe", // delivery keys seen, for replay protection. No payload.
    ],
    migrations: "./migrations/",
  },

  // Personal data: the recipient columns, by class and subject column. No message text, subject, call text or
  // payload is stored anywhere; the message ids, bulk ids and failure codes are provider ids and codes.
  personal_data: [
    { table: "infobip_messages", subject_kind: "contact", subject_column: "recipient", columns: [{ name: "recipient", class: "contact" }] },
    { table: "infobip_calls", subject_kind: "contact", subject_column: "recipient", columns: [{ name: "recipient", class: "contact" }] },
    { table: "infobip_windows", subject_kind: "contact", subject_column: "recipient", columns: [{ name: "recipient", class: "contact" }] },
    { table: "infobip_dedupe", no_personal_data: true },
  ],

  attribution: {
    built_by: "kilimanjaro",
  },

  listing: {
    tagline: "SMS, voice and email through Infobip.",
    description: `**Send SMS, one-way voice calls and email from your project through your own Infobip account.** You enter an Infobip API key in the Console; the extension never holds it. At install you also set the address your emails come from.

Email through the extension's own API takes an HTML body or plain text, cc and bcc, a reply-to, attachments you put in the call (up to 20 files; the whole send, HTML and attachments as base64 included, is at most 512 KiB, which leaves about 380 KiB of file data; file types Infobip blocks are refused, and a file is never fetched from a link), Infobip Broadcast templates with per-recipient values, and a small set of headers (List-Unsubscribe and X-Custom-*). Open and click tracking are off unless you set them, and refused on sign-in and verification mail. Email sent through the platform's messaging API stays plain text with a subject. Template list, get, create, update and delete are available from the same extension.

Email sent through the platform's messaging API can use an Infobip email template you list in the Email templates setting; values are given by name only, and a numbered value is refused. A template on a text or voice send is refused. WhatsApp messages aren't sent through this extension. A message is recorded as accepted when Infobip takes it, and is not updated afterwards; a send that fails with a server error is not repeated.

Your tables hold message ids, statuses, times and the recipient identifier. They do not hold message text, subjects, HTML, attachments, file names or call text. You set up your Infobip sender registration and sending domain in Infobip, and you own consent: only message people who agreed to hear from you.`,
    categories_secondary: ["messaging", "sms", "voice", "email", "communications"],
    keywords: ["infobip", "sms", "voice", "email", "messaging", "notifications"],
  },
};
