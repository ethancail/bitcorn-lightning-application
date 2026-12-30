// The one mark of the page you are on, in the menu. It stands where the
// current link stands (measured) and glides there when the page changes. Only
// `transform` moves. The first time, and whenever the menu itself changes size,
// it simply stands there.

import { useLayoutEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";

type Place = { top: number; height: number; glide: boolean };

export default function MenuMark() {
  const mark = useRef<HTMLSpanElement>(null);
  const [place, setPlace] = useState<Place | null>(null);
  const { pathname } = useLocation();

  useLayoutEffect(() => {
    const list = mark.current?.parentElement;
    if (!list) return;
    const measure = (glide: boolean) => {
      const here = list.querySelector<HTMLElement>('[aria-current="page"]');
      // Nothing is current, or it lies in a shut group: no mark.
      if (!here?.offsetHeight) return setPlace(null);
      const next = { top: here.offsetTop, height: here.offsetHeight };
      setPlace((was) => (was && was.top === next.top && was.height === next.height ? was : { ...next, glide: glide && was != null }));
    };
    measure(true);
    if (typeof ResizeObserver === "undefined") return;
    let first = true; // it answers once by itself
    const watch = new ResizeObserver(() => (first ? (first = false) : measure(false)));
    watch.observe(list);
    return () => watch.disconnect();
  }, [pathname]);

  return (
    <span
      ref={mark}
      aria-hidden
      className={`sidebar-here${place ? " is-shown" : ""}${place?.glide ? " is-gliding" : ""}`}
      style={place ? { height: place.height, transform: `translateY(${place.top}px)` } : undefined}
    />
  );
}
