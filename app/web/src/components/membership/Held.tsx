// settings-layout-shift: a line that holds the height of a longer sentence it
// could have been, so the Membership panel is one height whichever lands.

import React from "react";

/** The children, in a box at least as tall as `ruler` would be here, at this
 *  width. The parent carries .sub-held (one grid cell for both); the ruler is
 *  invisible and, drawn by CSS from data-text, not in the page's text. */
export function Held({ ruler, children }: { ruler: string; children: React.ReactNode }) {
  return (
    <>
      <span>{children}</span>
      <span className="sub-held-ruler" aria-hidden data-text={ruler} />
    </>
  );
}
