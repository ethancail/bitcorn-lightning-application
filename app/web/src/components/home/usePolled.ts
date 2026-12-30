// One read of the node, again and again, in the states every box must tell
// apart: still reading, couldn't read, and read. What was read last stays when a
// later read fails, and is "old" once three in a row have failed.

import { useCallback, useEffect, useRef, useState } from "react";
import { INITIAL_FRESHNESS, freshnessStatus, recordFailure, recordSuccess, type FreshnessState } from "../freshness";

export type Polled<T> = {
  /** undefined: nothing has been read yet. */
  data: T | undefined;
  state: "reading" | "failed" | "ok" | "old";
  freshness: FreshnessState;
  reload: () => Promise<void>;
};

/** While nothing could be read at all, it is tried again this often at least. */
const RETRY_MS = 15_000;

export function usePolled<T>(read: () => Promise<T>, everyMs: number, enabled = true): Polled<T> {
  const [data, setData] = useState<T | undefined>(undefined);
  const [freshness, setFreshness] = useState<FreshnessState>(INITIAL_FRESHNESS);
  const latest = useRef(read);
  latest.current = read;
  const gone = useRef(false);

  const reload = useCallback(
    () =>
      latest.current().then(
        (d) => {
          if (gone.current) return;
          setData(d);
          setFreshness((s) => recordSuccess(s, Date.now()));
        },
        () => {
          if (!gone.current) setFreshness(recordFailure);
        },
      ),
    [],
  );

  const state =
    data === undefined ? (freshness.consecutiveFailures > 0 ? "failed" : "reading")
    : freshnessStatus(freshness, true) === "stale" ? "old"
    : "ok";
  const wait = state === "failed" ? Math.min(everyMs, RETRY_MS) : everyMs;

  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
    };
  }, []);
  useEffect(() => {
    if (enabled) void reload();
  }, [enabled, reload]);
  useEffect(() => {
    if (!enabled) return;
    const id = setInterval(() => void reload(), wait);
    return () => clearInterval(id);
  }, [enabled, wait, reload]);

  return { data, state, freshness, reload };
}
