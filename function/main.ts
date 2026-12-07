/**
 * Packaged sandbox function for k9o-infobip (R18 signed function image).
 *
 * Serves the Console's BFF route `GET /sync/status` (reads this extension's own tables, calls Infobip nowhere) and the direct email
 * and template routes of src/routes.ts (`POST /email/send`, `/email/templates...`), which call Infobip through the platform's egress.
 *
 * Also serves the platform's `k9o.messaging.send` frames (function `host`, src/send-wiring.ts): one recipient per frame, only when the
 * dispatch context core minted says `messaging.send`. The request goes through `k9o.credentials.send` on the `infobip-api` role (core
 * adds the API key), and the install settings are read from the install's own config route with the dispatch's plugin token.
 *
 * Not served, and why:
 *   - the webhook path. `src/ingest.ts` is built and tested, but the manifest declares no `webhookIngress` because the gateway scheme
 *     `infobip-hmac` is not declarable yet, and a manifest naming it is rejected whole. When it is, the manifest declares the path
 *     `/infobip` (one path for all four channels; the gateway prepends `webhooks/`) and this file registers
 *     `registry.webhookIngress.handle("/infobip", ...)` to call `ingestDelivery`.
 *
 * The registry client below is built from an inert boot context and does no I/O; the plugin token is minted per dispatch and
 * arrives on the frame, so each handler call builds its own client from `ctx.client`.
 */
import { createExtensionClient, dispatchContextFromFrame, startInvokeServer } from "@k9o/extension-runtime";
import { registerBff } from "../src/bff.ts";
import { SENDER_VERIFY_PATH, verifySender } from "../src/sender-verify.ts";
import { registerRoutes, ROUTES } from "../src/routes.ts";
import { credentialsFetch, serveSend, type CredentialsClient } from "../src/send-wiring.ts";
import type { SendTables } from "../src/send.ts";
import { defaultSettingsFor, makeDepsFor } from "../src/wiring.ts";

const EXTENSION_SLUG = "infobip";

// Inert boot context: no I/O. The base URL is loopback, which the runtime accepts over plain http; a real one is https.
const registry = createExtensionClient({
  context: { pluginToken: "boot-inert", baseUrl: "http://127.0.0.1:0", projectId: "boot", projectSlug: "boot" },
});

const clientFromContext = (ctx: { client: Record<string, unknown> }) =>
  createExtensionClient({ context: { ...(ctx.client as object), extensionSlug: (ctx.client["extensionSlug"] as string | undefined) ?? EXTENSION_SLUG } as never });

// The send frame reaches the function by name and runs only for a dispatch context core minted as `messaging.send`.
// Each dispatch builds its own client from the frame's context (the plugin token is minted per call).
registry.functions.handle("host", async (req) =>
  serveSend(req, {
    depsFor: (context) => {
      const d = dispatchContextFromFrame(context);
      const k9o = clientFromContext(d as unknown as { client: Record<string, unknown> });
      return {
        fetch: credentialsFetch((k9o as unknown as { credentials: CredentialsClient }).credentials),
        tables: k9o.tables as unknown as SendTables,
        settings: defaultSettingsFor(EXTENSION_SLUG)(d),
      };
    },
  }),
);

registerBff(registry.bff, EXTENSION_SLUG);

// The check core runs when the From address is set (manifest `verify`): platform caller only, one read-only GET to Infobip.
registry.bff.handle(SENDER_VERIFY_PATH, async (req, ctx) => {
  const d = ctx as unknown as Parameters<ReturnType<typeof defaultSettingsFor>>[0];
  const client = clientFromContext(d as unknown as { client: Record<string, unknown> });
  const settings = (await defaultSettingsFor(EXTENSION_SLUG)(d).read().catch(() => undefined)) ?? { accountHostLabel: "", smsSenders: [], emailSenders: [] };
  return verifySender(req, { fetch: credentialsFetch((client as unknown as { credentials: CredentialsClient }).credentials), settings });
});

// The direct email and template routes (src/routes.ts). Each handler builds its own client from `ctx.client`.
registerRoutes(
  registry.bff,
  ROUTES,
  makeDepsFor((ctx) => createExtensionClient({ context: { ...ctx.client, extensionSlug: ctx.client.extensionSlug ?? EXTENSION_SLUG } })),
);

startInvokeServer(registry.functions, {
  bff: registry.bff,
  hooks: registry.hooks,
  webhookIngress: registry.webhookIngress,
});
