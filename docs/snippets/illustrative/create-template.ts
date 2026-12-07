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
