import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const infobip = k9o.extensions.get("infobip");

try {
  // Delete an Infobip email template by its numeric id.
  const deleted = await infobip.emailTemplates.delete({ id: "<template-id>" });
  console.log(`Deleted template ${deleted.id}`);
} catch (error) {
  console.log(`Infobip call refused: ${error instanceof Error ? error.message : error}`);
}
