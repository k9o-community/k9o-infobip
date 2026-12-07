import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const infobip = k9o.extensions.get("infobip");

try {
  // Send one HTML email to one recipient.
  const sent = await infobip.email.send({
    body: {
      idempotency_key: "<send-id>",
      to: "<recipient-email>",
      subject: "Your appointment",
      html: "<p>Your appointment is confirmed.</p>",
      text: "Your appointment is confirmed.",
    },
  });
  // Accepted by Infobip: handed over, not delivered.
  console.log(sent.status, sent.sendId, sent.message_id, sent.bulk_id);
} catch (error) {
  // INFOBIP_ACCOUNT_HOST_INVALID: the Infobip host is not bound, nothing was sent.
  // INFOBIP_EMAIL_INVALID or INFOBIP_INVALID_PARAMETER: the request broke a rule; the message names it.
  // K9O_MESSAGING_PROVIDER_UNAVAILABLE: read the reason before sending again.
  console.log(`Infobip call refused: ${error instanceof Error ? error.message : error}`);
}
