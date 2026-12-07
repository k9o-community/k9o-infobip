/**
 * infobip: Console UI, served as an iframe from the extension's static bundle (`iframe/console/index.html`).
 *
 * One page, "Connection and status", read only. Connecting, the credentials, the senders and the Infobip subscription steps belong
 * to the Console's install page, not to this page. Calls to this extension's API go through the Console (`host.api`), which makes
 * them as the operator; the iframe holds no token. The look is the Console's (src/ui: tokens, Button, Pill, Panel, Stat, EmptyState).
 */
import { useCallback, useEffect, useState, type FC } from "react";
import type { Host } from "./ui/host.ts";
import { Button, EmptyState, Loading, Notice, PageHeader, Panel, Pill, Stat } from "./ui/kit.tsx";
import type { StatusView } from "./bff.ts";

export type ConsoleRouteProps = { host: Host; params: Record<string, string> };

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const num = (n: number): string => n.toLocaleString();

export function _fmtEpoch(ts?: number): string {
  if (!ts) return "—";
  return new Date(ts * 1000).toLocaleString();
}

type State = { status: "loading" } | { status: "loaded"; data: StatusView } | { status: "error"; message: string };

const CHANNELS = ["sms", "voice", "email", "whatsapp"] as const;
export const CHANNEL_LABEL: Record<(typeof CHANNELS)[number], string> = { sms: "SMS", voice: "Voice", email: "Email", whatsapp: "WhatsApp" };

/** Status words in the order a message moves through them; anything else sorts after. */
const ORDER = ["pending", "accepted", "sent", "delivered", "read", "failed"];
export function _orderedCounts(counts: Record<string, number>): Array<[string, number]> {
  return Object.entries(counts).sort((a, b) => {
    const x = ORDER.indexOf(a[0]);
    const y = ORDER.indexOf(b[0]);
    return (x === -1 ? ORDER.length : x) - (y === -1 ? ORDER.length : y) || a[0].localeCompare(b[0]);
  });
}

/** True when calls exist but none has a verified outcome: the page says "no outcome" rather than implying the calls failed. */
export function _noOutcome(calls: Record<string, number>): boolean {
  const placed = Object.values(calls).reduce((a, b) => a + b, 0);
  return placed > 0 && placed === (calls["none"] ?? 0);
}

const StatusPage: FC<ConsoleRouteProps> = ({ host }) => {
  const [state, setState] = useState<State>({ status: "loading" });

  const load = useCallback(async () => {
    setState({ status: "loading" });
    try {
      const r = await host.api<StatusView>("GET", "/sync/status");
      setState({ status: "loaded", data: r.data });
    } catch (e) {
      setState({ status: "error", message: errorText(e) });
    }
  }, [host]);

  useEffect(() => {
    void load();
  }, [load]);

  const d = state.status === "loaded" ? state.data : null;

  return (
    <main className="k9o-page">
      <PageHeader
        title="Connection and status"
        sub="SMS, voice, email and WhatsApp through Infobip"
        actions={<Button variant="secondary" loading={state.status === "loading"} onClick={load}>Refresh</Button>}
      />

      {state.status === "error" && <Notice variant="danger" title="Couldn't load the status">{state.message}</Notice>}
      {state.status === "loading" && <Loading>Loading status…</Loading>}

      {d && (
        <>
          <div className="k9o-row">
            <Pill variant={d.connection === "connected" ? "success" : "danger"}>{d.connection === "connected" ? "Connected" : "Reconnect needed"}</Pill>
          </div>

          {d.connection === "reconnect" && (
            <Notice variant="danger" title="Infobip refused the API key or its scope">
              Sends fail until the key is replaced. Reconnect Infobip from the extension's settings in the Console.
            </Notice>
          )}

          <div className="k9o-stats">
            <Stat text label="Last verified delivery" value={_fmtEpoch(d.lastDeliveryAt)} />
            <Stat text label="Inbound messages" value={d.inboundSeen ? "Arriving" : "None yet"} />
          </div>

          {CHANNELS.filter((c) => c !== "voice").map((c) => {
            const counts = d.messages[c] ?? {};
            const total = Object.values(counts).reduce((a, b) => a + b, 0);
            return (
              <Panel key={c} title={CHANNEL_LABEL[c]} description={d.channelsSeen.includes(c) ? "Verified deliveries are arriving." : "No verified delivery yet. Check the Infobip subscription for this channel."} flush>
                {total === 0 ? (
                  <EmptyState title="No messages yet" description="Messages sent on this channel are counted here." />
                ) : (
                  <div className="k9o-stats">
                    <Stat label="Messages" value={num(total)} />
                    {_orderedCounts(counts).map(([status, n]) => (
                      <Stat key={status} label={status} value={num(n)} />
                    ))}
                  </div>
                )}
              </Panel>
            );
          })}

          <Panel title={CHANNEL_LABEL.voice} description="Calls are one-way. The outcome of a call arrives only in a verified report." flush>
            {Object.keys(d.calls).length === 0 ? (
              <EmptyState title="No calls yet" description="Calls placed through Infobip are counted here." />
            ) : (
              <>
                {_noOutcome(d.calls) && (
                  <Notice variant="warning" title="No outcome">
                    Calls were placed, but no verified report has carried an outcome. Check that voice reports reach the Infobip subscription and arrive signed.
                  </Notice>
                )}
                <div className="k9o-stats">
                  {Object.entries(d.calls).map(([outcome, n]) => (
                    <Stat key={outcome} label={outcome === "none" ? "No outcome" : outcome.replace("_", " ")} value={num(n)} />
                  ))}
                </div>
              </>
            )}
          </Panel>
        </>
      )}
    </main>
  );
};

export const CONSOLE_ROUTES_MAP: Record<string, FC<ConsoleRouteProps>> = {
  "/extensions-admin/infobip/state": StatusPage,
};

export { StatusPage };
