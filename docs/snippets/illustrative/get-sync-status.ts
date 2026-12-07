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
