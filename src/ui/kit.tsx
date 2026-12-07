/**
 * Console-matching components for extension iframes. Styling lives in ui.css and uses the Console's tokens only.
 * Shapes follow the Console's own components (k9o-console src/components/ui): Button, Pill, Panel, Banner (here `Notice`),
 * EmptyState. Outcomes of an action go to a Console toast (host.toast), not to a notice on the page.
 */
import type { ReactNode } from "react";
import { Inbox } from "./icons.tsx";

const cx = (...c: (string | false | undefined)[]): string => c.filter(Boolean).join(" ");

export function Button(p: {
  children: ReactNode;
  variant?: "primary" | "secondary" | "ghost" | "destructive";
  block?: boolean;
  loading?: boolean;
  disabled?: boolean;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      className={cx("k9o-btn", `k9o-btn--${p.variant ?? "primary"}`, p.block && "k9o-btn--block")}
      disabled={p.disabled || p.loading}
      onClick={p.onClick}
    >
      {p.loading && <Spinner />}
      {p.children}
    </button>
  );
}

export type PillVariant = "default" | "primary" | "success" | "warning" | "danger" | "info";

export function Pill(p: { variant?: PillVariant; children: ReactNode }) {
  return <span className={cx("k9o-pill", `k9o-pill--${p.variant ?? "default"}`)}>{p.children}</span>;
}

export function Panel(p: { title?: ReactNode; description?: ReactNode; actions?: ReactNode; flush?: boolean; children: ReactNode }) {
  return (
    <section className="k9o-panel">
      {(p.title || p.description || p.actions) && (
        <header className="k9o-panel-head">
          <div>
            {p.title && <h2 className="k9o-panel-title">{p.title}</h2>}
            {p.description && <p className="k9o-panel-desc">{p.description}</p>}
          </div>
          {p.actions}
        </header>
      )}
      <div className={cx("k9o-panel-body", p.flush && "k9o-panel-body--flush")}>{p.children}</div>
    </section>
  );
}

export function Notice(p: { variant?: "info" | "success" | "warning" | "danger"; title: string; children?: ReactNode }) {
  const v = p.variant ?? "info";
  return (
    <div className={cx("k9o-notice", `k9o-notice--${v}`)} role={v === "danger" ? "alert" : "status"}>
      <div>
        <p className="k9o-notice-title">{p.title}</p>
        {p.children && <div className="k9o-notice-body">{p.children}</div>}
      </div>
    </div>
  );
}

export function Stat(p: { label: string; value: ReactNode; text?: boolean }) {
  return (
    <div className="k9o-stat">
      <p className="k9o-stat-label">{p.label}</p>
      <p className={cx("k9o-stat-value", p.text && "k9o-stat-value--text")}>{p.value}</p>
    </div>
  );
}

export function EmptyState(p: { title: string; description?: string; action?: ReactNode }) {
  return (
    <div className="k9o-empty">
      <span style={{ color: "var(--color-text-tertiary)", marginBottom: "var(--space-3)" }}><Inbox /></span>
      <h3 className="k9o-empty-title">{p.title}</h3>
      {p.description && <p className="k9o-empty-desc">{p.description}</p>}
      {p.action && <div style={{ marginTop: "var(--space-4)" }}>{p.action}</div>}
    </div>
  );
}

export function Spinner() {
  return <span className="k9o-spinner" role="status" aria-label="Loading" />;
}

export function Loading(p: { children: ReactNode }) {
  return <div className="k9o-loading"><Spinner />{p.children}</div>;
}

export function PageHeader(p: { title: string; sub?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="k9o-page-header">
      <div>
        <h1 className="k9o-page-title">{p.title}</h1>
        {p.sub && <p className="k9o-page-sub">{p.sub}</p>}
      </div>
      {p.actions}
    </div>
  );
}
