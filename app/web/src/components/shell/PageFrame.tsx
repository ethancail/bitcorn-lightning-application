// The page beside the menu. Its parts rise into place once, when it is opened
// (.arriving, styles.css); after that nothing plays it again, whatever is read
// anew. Another page is another frame, so it also opens at its top.

import { useEffect, useState, type ReactNode } from "react";
import { useLocation } from "react-router-dom";

/** Longer than the last part's delay and rise together. */
const ARRIVED_MS = 900;

function Frame({ children }: { children: ReactNode }) {
  const [arriving, setArriving] = useState(true);
  useEffect(() => {
    const id = setTimeout(() => setArriving(false), ARRIVED_MS);
    return () => clearTimeout(id);
  }, []);
  return <main className={arriving ? "main-content arriving" : "main-content"}>{children}</main>;
}

export default function PageFrame({ children }: { children: ReactNode }) {
  return <Frame key={useLocation().pathname}>{children}</Frame>;
}
