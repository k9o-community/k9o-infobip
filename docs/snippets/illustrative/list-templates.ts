import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const infobip = k9o.extensions.get("infobip");

try {
  // List Infobip email templates, 20 a page.
  const page = await infobip.emailTemplates.list({ query: { page: 0, size: 20 } });
  for (const template of page.templates) console.log(template.id, template.name, template.subject);
} catch (error) {
  console.log(`Infobip call refused: ${error instanceof Error ? error.message : error}`);
}
