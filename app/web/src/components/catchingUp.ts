// While the node is catching up with the bitcoin network, bitcoin sent to it
// can't be seen here for hours or days. The shells read the node anyway and hand
// it down, so that every place that sends bitcoin to the node can say so.

import { createContext, useContext } from "react";

const CatchingUp = createContext(false);
export const CatchingUpProvider = CatchingUp.Provider;
export const useCatchingUp = (): boolean => useContext(CatchingUp);

/** Ethan, 2026-12-30 (W25). In place of any promise of when it arrives. */
export const CATCHING_UP_LINE =
  "Your node is still catching up with the bitcoin network. Bitcoin sent now is safe, but it shows here only when your node is done. That can take hours or days.";
