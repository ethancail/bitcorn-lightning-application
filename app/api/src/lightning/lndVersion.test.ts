// guards: protocol
// node-version-alert: the check and the in-memory value.
//
// The comparison table is spec §(f)'s cases plus three Ethan added at Phase 1
// (item 4): 0.20.9 fires, 0.22.0 and 1.0.0 are quiet. Without those three, a
// comparison that looks at the PATCH number alone passes every spec case —
// 0.20.0 (0 < 2) fires, 0.21.1 fires, 0.21.2 and 0.21.8 are quiet — so the
// table could not tell a broken comparator from a working one. The member
// notice and the treasury alert are checked for presence, not wording.

import { beforeEach, describe, expect, it } from "vitest";
import {
  LND_MIN_VERSION,
  getLndVersion,
  isBelowMinimum,
  lndVersionAlert,
  nodeUpdateNoticeText,
  parseLndVersion,
  recordLndVersion,
  resetLndVersionForTests,
} from "./lndVersion";

// LND's own format, as getWalletInfo returns it.
const lnd = (v: string) => `${v}-beta commit=v${v}-beta`;

const FIRES = ["0.20.0", "0.21.1", "0.20.9"];
const QUIET = ["0.21.2", "0.21.8", "0.22.0", "1.0.0"];

beforeEach(() => resetLndVersionForTests());

describe("the minimum", () => {
  it("is 0.21.2 (R2)", () => {
    expect(LND_MIN_VERSION).toEqual([0, 21, 2]);
  });
});

describe("parseLndVersion", () => {
  it("reads major.minor.patch from LND's version string", () => {
    expect(parseLndVersion("0.20.0-beta commit=v0.20.0-beta")).toEqual([0, 20, 0]);
  });

  it("a -patch suffix parses (defensive: LND itself does not report Umbrel's suffix)", () => {
    expect(parseLndVersion("0.21.1-beta-patch.1")).toEqual([0, 21, 1]);
  });

  it("unparseable and missing are null", () => {
    for (const raw of ["", "beta", "unknown", "0.21", "v", "commit=v0.21.8-beta"]) {
      expect(parseLndVersion(raw), JSON.stringify(raw)).toBeNull();
    }
    expect(parseLndVersion(null)).toBeNull();
    expect(parseLndVersion(undefined)).toBeNull();
  });
});

describe("the comparison, through both surfaces", () => {
  for (const v of FIRES) {
    it(`${v} fires`, () => {
      expect(isBelowMinimum(parseLndVersion(lnd(v))!)).toBe(true);
      expect(nodeUpdateNoticeText(lnd(v))).not.toBeNull();
      expect(lndVersionAlert(lnd(v), 1)).not.toBeNull();
    });
  }

  for (const v of QUIET) {
    it(`${v} is quiet`, () => {
      expect(isBelowMinimum(parseLndVersion(lnd(v))!)).toBe(false);
      expect(nodeUpdateNoticeText(lnd(v))).toBeNull();
      expect(lndVersionAlert(lnd(v), 1)).toBeNull();
    });
  }

  it("a -patch suffix is compared on its LND version", () => {
    expect(nodeUpdateNoticeText("0.21.1-beta-patch.1")).not.toBeNull();
    expect(nodeUpdateNoticeText("0.21.2-beta-patch.1")).toBeNull();
  });

  it("unparseable is quiet", () => {
    expect(nodeUpdateNoticeText("garbage")).toBeNull();
    expect(lndVersionAlert("garbage", 1)).toBeNull();
  });

  it("missing is quiet", () => {
    expect(nodeUpdateNoticeText(null)).toBeNull();
    expect(lndVersionAlert(null, 1)).toBeNull();
  });
});

describe("the in-memory value", () => {
  it("is null before the first read", () => {
    expect(getLndVersion()).toBeNull();
  });

  it("holds the latest version recorded", () => {
    recordLndVersion(lnd("0.20.0"));
    recordLndVersion(lnd("0.21.8"));
    expect(getLndVersion()).toBe(lnd("0.21.8"));
  });

  it("keeps the last good version when a read carries none", () => {
    recordLndVersion(lnd("0.20.0"));
    recordLndVersion(undefined);
    recordLndVersion(null);
    recordLndVersion("");
    expect(getLndVersion()).toBe(lnd("0.20.0"));
  });
});
