// Illustrative: shows the shape of the call. Replace the placeholders for your project.
// Read one Infobip email template.

import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const infobip = k9o.extensions.get("infobip");

try {
  const result = await infobip.emailTemplates.get({
    id: "<id>",
  });
  console.log(result);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
}
