import { readFileSync } from "node:fs";
import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const infobip = k9o.extensions.get("infobip");

try {
  // Send an email with cc, bcc and one attachment read from disk.
  // The whole request, attachment as base64 included, must stay under 512 KiB.
  const content = readFileSync("<path-to-file>.pdf").toString("base64");

  const sent = await infobip.email.send({
    body: {
      idempotency_key: "<send-id>",
      to: ["<recipient-email>"],
      cc: ["<cc-email>"],
      bcc: ["<bcc-email>"],
      subject: "Your statement",
      html: "<p>Your statement is attached.</p>",
      attachments: [{ file_name: "statement.pdf", content_type: "application/pdf", content }],
      reply_to: "<reply-to-email>",
    },
  });
  console.log(sent.status, sent.sendId, sent.message_id);
} catch (error) {
  // INFOBIP_EMAIL_INVALID with reason attachment_type_blocked, attachment_too_large, attachment_count or request_too_large.
  console.log(`Infobip call refused: ${error instanceof Error ? error.message : error}`);
}
