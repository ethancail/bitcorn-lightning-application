// The member's own names for addresses, kept on their node.
//
// A name is a convenience, never proof: the node's API has no login. It travels
// with the request, and the wallet's own window holds it against what that browser
// remembers (wallet/SECURITY.md, "A saved name").

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cleanName, likeAddress } from "../bitcorn-wallet/src/names.ts";
import { stablecoinApi, type SavedName } from "./client";

const REFRESH_MS = 30_000;

export interface Names {
  list: SavedName[];
  /** Read from the node at least once. Before that nobody can say that an address has no name. */
  loaded: boolean;
  of: (address: string) => string | null;
  /** What went wrong, for the member, or null. */
  save: (address: string, typed: string, place: boolean) => Promise<string | null>;
  remove: (address: string) => Promise<string | null>;
}

export function useNames(on: boolean): Names {
  const [list, setList] = useState<SavedName[]>([]);
  const [loaded, setLoaded] = useState(false);
  const newest = useRef(0);
  const refresh = useCallback(async () => {
    if (!on) return setList((was) => (was.length ? [] : was));
    const mine = ++newest.current;
    try {
      const { names } = await stablecoinApi.getNames();
      if (mine !== newest.current) return; // asked before something was saved here
      setList(names);
      setLoaded(true);
    } catch {
      // Keep those shown. Without any, addresses show instead.
    }
  }, [on]);
  useEffect(() => {
    void refresh();
    const id = setInterval(() => void refresh(), REFRESH_MS);
    return () => clearInterval(id);
  }, [refresh]);

  return useMemo(() => ({
    list, loaded,
    of: (address) => list.find((n) => n.address === address.toLowerCase())?.name ?? null,
    async save(address, typed, place) {
      const name = cleanName(typed);
      if (likeAddress(typed)) return "Part of that name reads like an address. Leave that part out.";
      if (name === null) return "Use plain letters and numbers for the name, 40 at most.";
      try {
        const saved = await stablecoinApi.saveName({ address: address.toLowerCase(), name, place });
        // At once, also when the list can't be read again right now: whoever pays next goes by it.
        setList((was) => [...was.filter((n) => n.address !== saved.address), saved]);
        await refresh();
        return null;
      } catch (err) {
        const { code } = err as { code?: string };
        if (code === "name_taken") return "You already use that name, or one that looks like it, for another address. Add a word, like the town, or remove the old one under Manage.";
        if (code === "too_many_names") return "Your node can't keep any more names. Remove one under Manage first.";
        return "Your node couldn't save the name. Try again.";
      }
    },
    async remove(address) {
      try {
        await stablecoinApi.removeName(address);
        await refresh();
        return null;
      } catch {
        return "Your node couldn't remove the name. Try again.";
      }
    },
  }), [list, loaded, refresh]);
}
