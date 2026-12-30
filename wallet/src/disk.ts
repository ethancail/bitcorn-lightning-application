// What left has to be remembered by a browser that dies the moment after. localStorage (money.ts) isn't enough for that: Chrome and Firefox keep what is written
// there in memory at first, so after a crash the wallet still knew that a payment was asked for, and not that it went, and said "This payment hasn't gone" (review
// F, 1). So the record also goes into IndexedDB, by the one kind of write that is only done when it is on the disk, and it is there BEFORE the payment leaves.
// When this page is loaded, a record that localStorage has lost comes back from here.
//
// The two can't disagree in a way that calls a payment unsent. Only that something is about to leave is kept here, never how it ended: a record from here is
// one that nobody has said the end of, and its end is looked up like any other's. How it ended is in localStorage alone, and what is there is never changed from here.
import type { Hex } from "viem";
import { storeName } from "./config.ts";
import { putBack, type SentRecord } from "./money.ts";

/** `read`: every record on the disk is known here now. `writes`: this page has just seen a strict write done. Without one or the other the wallet still works, and says less (`askedBefore`, `knowsAll`). */
export interface Disk { read: boolean; writes: boolean }

const DAY_MS = 24 * 60 * 60 * 1000;
/** A write takes some 10 ms. A browser that hasn't answered by then is one without a disk, as far as anybody can tell: the member doesn't wait for it. */
const READY_MS = 3_000;
/** Longer than that, so that a disk that was only just good enough when the window opened still is. Coinbase's yes lasts, with half a minute to spare (`TOO_LONG_MS` in window.ts). */
const WRITE_MS = 8_000;
const inTime = async <T>(what: Promise<T>, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error("too slow")), ms); });
  return Promise.race([what, late]).finally(() => clearTimeout(timer));
};

async function run<T>(store: "sent" | "try", mode: IDBTransactionMode, what: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await new Promise<IDBDatabase>((ok, no) => {
    const r = indexedDB.open(storeName("bitcorn-wallet"), 1);
    r.onupgradeneeded = () => { r.result.createObjectStore("sent", { keyPath: "hash" }); r.result.createObjectStore("try"); };
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
  try {
    return await new Promise<T>((ok, no) => {
      const t = db.transaction(store, mode, { durability: "strict" });
      // An older browser doesn't know the word, and may say that it is done before it is on the disk.
      if (mode === "readwrite" && t.durability !== "strict") return no(new Error("not strict"));
      const r = what(t.objectStore(store));
      t.oncomplete = () => ok(r.result);
      t.onabort = () => no(t.error);
    });
  } finally {
    db.close();
  }
}

/** Before anything is said about what left from here: what the disk has comes back, and it is tried whether it takes a record. */
export async function openDisk(store: Storage): Promise<Disk> {
  const disk: Disk = { read: false, writes: false };
  const look = async () => {
    const kept = await run<SentRecord[]>("sent", "readonly", (s) => s.getAll());
    const lost = await putBack(store, kept);
    disk.read = true;
    // More than any record takes, so that one that follows fits.
    await run("try", "readwrite", (s) => s.put("x".repeat(4_000), 1));
    disk.writes = true;
    // What localStorage still had a day later is on the disk there too.
    for (const r of kept) if (!lost.includes(r) && (r.at ?? 0) < Date.now() - DAY_MS) void unkeep(r.hash);
  };
  await inTime(look(), READY_MS).catch(() => {});
  return { ...disk };
}

/** True: it is on the disk. False: nobody knows, so it is taken away again (`unkeep`) or the member has been told what that means. */
export const keep = (r: SentRecord): Promise<boolean> => inTime(run("sent", "readwrite", (s) => s.put(r)), WRITE_MS).then(() => true, () => false);
/** It never left. One that this misses comes back as a payment that may have gone, until the network's record says that it didn't. */
export const unkeep = (hash: Hex): Promise<void> => run("sent", "readwrite", (s) => s.delete(hash)).then(() => {}, () => {});
