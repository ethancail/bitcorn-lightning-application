// The parts that every box of My Dashboard is made of: a box, a row with an
// amount, a state with its dot, a notice, and the two words for "still reading" and
// "couldn't read". The looks are styles.css, MY DASHBOARD.

import type { ReactNode } from "react";
import { formatSats, formatUsd, UNKNOWN_AMOUNT } from "../amount/amountDescriptor";
import { Icon } from "../icons";

/** Dollars per bitcoin, or null while there is no price: then the sats stand alone. */
export type Price = number | null;

/** A box. `tile`: the one thing on the page that you act on. */
export function Box({ title, state, tile = false, className = "", children }: {
  title: ReactNode;
  /** At the right of the title. */
  state?: ReactNode;
  tile?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section className={`panel fade-in home-box${tile ? " tile" : ""} ${className}`.trimEnd()}>
      <div className="panel-body">
        <div className="home-head"><h2 className="home-label">{title}</h2>{state}</div>
        {children}
      </div>
    </section>
  );
}

/** A state in a word, with its dot: green when it is well, grey otherwise. */
export function State({ good = false, children }: { good?: boolean; children: ReactNode }) {
  return <p className="home-state"><span className={good ? "dot good" : "dot"} aria-hidden />{children}</p>;
}

/** Still reading: a grey bar as high as what comes in its place. */
export function Reading({ width = "8rem", figure = false }: { width?: string; figure?: boolean }) {
  return <span className={`loading-shimmer home-reading${figure ? " is-figure" : ""}`} style={{ width }} role="img" aria-label="Loading…" />;
}

/** An amount in a row: dollars, the sats beneath. null: still reading, or not known (`unread`). */
export function AmountCell({ sats, price, note, unread = false, testId }: {
  sats: number | null;
  price: Price;
  note?: ReactNode;
  unread?: boolean;
  testId?: string;
}) {
  return (
    <div className="home-amount" data-testid={testId}>
      {sats === null ? (
        unread ? <strong>{UNKNOWN_AMOUNT}</strong> : <Reading width="5.5rem" />
      ) : (
        <>
          <strong>{price === null ? formatSats(sats) : formatUsd(sats, price).text}</strong>
          {price !== null && <span className="home-small">{formatSats(sats)}</span>}
        </>
      )}
      {note && <span className="home-small">{note}</span>}
    </div>
  );
}

/** A name at the left, an amount at the right; under each other when there is no room. */
export function Row({ label, children }: { label: ReactNode; children: ReactNode }) {
  return <div className="home-row"><div className="home-row-label">{label}</div>{children}</div>;
}

export function Notice({ severity, title, action, onAction, children }: {
  severity: "critical" | "warning" | "info";
  title?: string;
  action?: string;
  onAction?: () => void;
  children: ReactNode;
}) {
  return (
    <div className={`alert ${severity}`}>
      <span className="alert-icon" aria-hidden><Icon name={severity === "critical" ? "stop" : severity === "warning" ? "warn" : "info"} /></span>
      <div className="alert-body">
        {title && <div className="alert-type">{title}</div>}
        <div className="alert-msg">{children}</div>
        {action && <button type="button" className="btn btn-outline alert-action" onClick={onAction}>{action}</button>}
      </div>
    </div>
  );
}
