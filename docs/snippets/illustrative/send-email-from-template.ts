import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const infobip = k9o.extensions.get("infobip");

try {
  // Send one email per recipient from an Infobip template, with per-recipient values.
  const sent = await infobip.email.send({
    body: {
      idempotency_key: "<send-id>",
      to: ["<first-recipient-email>", "<second-recipient-email>"],
      template_id: 1,
      default_placeholders: { greeting: "Hello" },
      placeholders: { "<first-recipient-email>": { name: "First" }, "<second-recipient-email>": { name: "Second" } },
    },
  });
  // With several recipients and no cc or bcc, results holds one entry per message, in the order of `to`.
  // An entry is { status, sendId, message_id, bulk_id } or { error: { code, context? } }.
  console.log(sent.results ?? sent);
} catch (error) {
  console.log(`Infobip call refused: ${error instanceof Error ? error.message : error}`);
}
