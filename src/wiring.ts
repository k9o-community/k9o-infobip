/**
 * k9o-infobip: the production dependencies of the served routes (src/routes.ts) and of the platform send (src/send-wiring.ts).
 *
 * Calls to Infobip go through `k9o.credentials.send` on the `infobip-api` role: core adds `Authorization: App <key>` and checks the
 * account host the operator bound. Nothing here builds a header for the key. The install's settings (account label, senders) are read
 * per request from the install's own config route with the dispatch's plugin token; when they cannot be read the settings stay
 * unconfigured, and a send answers INFOBIP_ACCOUNT_HOST_INVALID (409) with no call made. A request body never supplies any of them.
 */
import type { DispatchContext, ExtensionClient } from "@k9o/extension-runtime";
import type { InstallSettings, SendTables } from "./send.ts";
import type { DepsFor } from "./routes.ts";
import { configSettingsReader, credentialsFetch, type CredentialsClient, type FetchFn, type SettingsReader } from "./send-wiring.ts";

/** What a send sees when the install's settings could not be read: fail closed. */
export const UNCONFIGURED_SETTINGS: InstallSettings = { accountHostLabel: "", smsSenders: [], emailSenders: [] };

export type SettingsFor = (ctx: DispatchContext) => SettingsReader;

export const defaultSettingsFor = (extensionSlug: string, fetchFn?: FetchFn): SettingsFor => (ctx) =>
  configSettingsReader(
    {
      baseUrl: ctx.client.baseUrl ?? "",
      projectSlug: ctx.client.projectSlug ?? "",
      extensionSlug: ctx.client.extensionSlug ?? extensionSlug,
      pluginToken: ctx.client.pluginToken ?? "",
    },
    fetchFn,
  );

export function makeDepsFor(clientFor: (ctx: DispatchContext) => ExtensionClient, settingsFor: SettingsFor = defaultSettingsFor("infobip")): DepsFor {
  return async (ctx) => {
    const client = clientFor(ctx);
    const fetch = credentialsFetch((client as unknown as { credentials: CredentialsClient }).credentials);
    const settings = (await settingsFor(ctx).read().catch(() => undefined)) ?? UNCONFIGURED_SETTINGS;
    return {
      send: { tables: client.tables as unknown as SendTables, fetch, settings },
      templates: { fetch, settings },
    };
  };
}
