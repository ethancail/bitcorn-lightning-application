// guards: trust, money
import { describe, expect, it } from "vitest";
import crypto from "crypto";
import {
  CONFIRMATION_HEADER,
  CONFIRMED_ROUTES,
  EXEMPT_MUTATIONS,
  classifyMutation,
  deriveConfirmation,
  findConfirmedRoute,
  verifyConfirmation,
  type ConfirmedRoute,
} from "./action-confirmation";

const sha = (s: string) => crypto.createHash("sha256").update(s, "utf8").digest("hex");
const route = (method: string, url: string) => {
  const r = findConfirmedRoute(method, url);
  if (!r) throw new Error(`no confirmed route for ${method} ${url}`);
  return r;
};

// SYNTHETIC descriptor for the optional-NUMBER rules. The only live route with
// an optional number field (rebalance/circular's max_fee_sats) was deleted by
// ruling D1 of decisions/2026-10-13-dormant-money-paths-dispositions-d1-d4.md;
// the derivation still supports one, so its rules are pinned against a
// test-only route of the same shape.
const SYNTH_OPTIONAL_NUMBER: ConfirmedRoute = {
  method: "POST",
  match: { kind: "exact", url: "/api/test-only/optional-number" },
  shape: 1,
  fields: [
    { name: "from_channel", from: "body", kind: "text" },
    { name: "to_channel", from: "body", kind: "text" },
    { name: "amount_sats", from: "body", kind: "number" },
    { name: "fee_cap_sats", from: "body", kind: "number", optional: true },
  ],
  note: "test-only",
};

describe("derivation", () => {
  it("hashes name=value pairs in MAP ORDER, not object-key order", () => {
    const r = route("POST", "/api/treasury/expansion/execute");
    // Body deliberately supplies the keys in a different order than the map.
    const d = deriveConfirmation(r, {
      url: "/api/treasury/expansion/execute",
      body: { capacity_sats: 2000000, peer_pubkey: "02ab" },
    });
    expect(d.ok).toBe(true);
    if (!d.ok) return;
    expect(d.canonical).toBe("peer_pubkey=02ab&capacity_sats=2000000");
    expect(d.value).toBe(sha("peer_pubkey=02ab&capacity_sats=2000000"));
  });

  it("treats a numeric field the same whether sent as number or string", () => {
    const r = route("POST", "/api/treasury/expansion/execute");
    const asNum = deriveConfirmation(r, {
      url: "/api/treasury/expansion/execute",
      body: { peer_pubkey: "02ab", capacity_sats: 1000000 },
    });
    const asStr = deriveConfirmation(r, {
      url: "/api/treasury/expansion/execute",
      body: { peer_pubkey: "02ab", capacity_sats: "1000000" },
    });
    expect(asNum.ok && asStr.ok).toBe(true);
    if (!asNum.ok || !asStr.ok) return;
    expect(asNum.value).toBe(asStr.value);
  });

  it("does NOT trim text — a padded value is a different value", () => {
    const r = route("POST", "/api/pay");
    const a = deriveConfirmation(r, { url: "/api/pay", body: { payment_request: "lnbc1" } });
    const b = deriveConfirmation(r, { url: "/api/pay", body: { payment_request: " lnbc1" } });
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.value).not.toBe(b.value);
  });

  it("covers PRESENCE of an optional field: omitting it changes the value", () => {
    const r = route("POST", "/api/admin/swaps/loop-out");
    // The route's required ceilings (loop-fee-ceilings F4), the same in both.
    const ceilings = {
      max_swap_fee_sat: 835, max_prepay_amt_sat: 30000, max_miner_fee_sat: 1200,
      max_swap_routing_fee_sat: 2500, max_prepay_routing_fee_sat: 300,
    };
    const without = deriveConfirmation(r, {
      url: "/api/admin/swaps/loop-out",
      body: { swap_request_id: "abc", ...ceilings },
    });
    const with_ = deriveConfirmation(r, {
      url: "/api/admin/swaps/loop-out",
      body: { swap_request_id: "abc", destination_address: "bc1qxyz", ...ceilings },
    });
    expect(without.ok && with_.ok).toBe(true);
    if (!without.ok || !with_.ok) return;
    expect(without.value).not.toBe(with_.value);
  });

  it("reads a Shape 2 path field out of the URL", () => {
    // SYNTHETIC descriptor. The only live route with a path field
    // (member-liquidity …/approve) was deleted by ruling D2 of
    // decisions/2026-10-13-dormant-money-paths-dispositions-d1-d4.md, but the
    // derivation still supports `from: "path"` on a `wrap` matcher, so the
    // property is pinned here against the derivation itself.
    const r: ConfirmedRoute = {
      method: "POST",
      match: { kind: "wrap", prefix: "/api/test-only/things/", suffix: "/act" },
      shape: 2,
      fields: [{ name: "thing_id", from: "path", kind: "text" }],
      note: "test-only",
    };
    const d = deriveConfirmation(r, { url: "/api/test-only/things/42/act", body: {} });
    expect(d.ok).toBe(true);
    if (!d.ok) return;
    expect(d.canonical).toBe("thing_id=42");
  });

  it("refuses a value containing a framing character rather than escaping it", () => {
    const r = route("POST", "/api/pay");
    const d = deriveConfirmation(r, { url: "/api/pay", body: { payment_request: "ln&bc=1" } });
    expect(d).toEqual({ ok: false, reason: "unsafe_value", field: "payment_request" });
  });

  it("refuses a non-object body", () => {
    const r = route("POST", "/api/pay");
    expect(deriveConfirmation(r, { url: "/api/pay", body: null })).toEqual({
      ok: false,
      reason: "not_an_object",
    });
    expect(deriveConfirmation(r, { url: "/api/pay", body: ["x"] })).toEqual({
      ok: false,
      reason: "not_an_object",
    });
  });

  it("refuses a non-finite number rather than hashing NaN", () => {
    const r = route("POST", "/api/treasury/expansion/execute");
    const d = deriveConfirmation(r, {
      url: "/api/treasury/expansion/execute",
      body: { peer_pubkey: "02ab", capacity_sats: "not-a-number" },
    });
    expect(d).toEqual({ ok: false, reason: "bad_number", field: "capacity_sats" });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// THE EMPTY CASE. env.ts's `|| ""` idiom plus a naive `===` gives `"" === ""`
// -> pass. That exact bug was live in sync.ts:15 until two commits ago. These
// assert the behaviour directly instead of trusting the argument in the header
// comment — the comment is what would rot.
// ─────────────────────────────────────────────────────────────────────────────
describe("empty is rejected on BOTH sides", () => {
  const r = route("POST", "/api/pay");
  const ctx = { url: "/api/pay", body: { payment_request: "lnbc1" } };

  it("empty supplied header -> 400, never a pass", () => {
    const v = verifyConfirmation(r, ctx, "");
    expect(v.ok).toBe(false);
    if (v.ok) return;
    expect(v.status).toBe(400);
    expect(v.error).toBe("confirmation_required");
  });

  it("absent supplied header -> 400", () => {
    for (const supplied of [undefined, null]) {
      const v = verifyConfirmation(r, ctx, supplied);
      expect(v.ok).toBe(false);
    }
  });

  it("a REPEATED header (string[]) is refused, not coerced", () => {
    const v = verifyConfirmation(r, ctx, ["a", "b"]);
    expect(v.ok).toBe(false);
    if (v.ok) return;
    expect(v.status).toBe(400);
  });

  it("empty field value -> 400, and cannot be matched by any header", () => {
    const emptyCtx = { url: "/api/pay", body: { payment_request: "" } };
    // Even supplying the hash of the empty canonical string must not pass.
    const v = verifyConfirmation(r, emptyCtx, sha("payment_request="));
    expect(v.ok).toBe(false);
    if (v.ok) return;
    expect(v.status).toBe(400);
  });

  it("BOTH empty -> 400. This is the `\"\" === \"\"` case, stated explicitly", () => {
    const v = verifyConfirmation(r, { url: "/api/pay", body: { payment_request: "" } }, "");
    expect(v.ok).toBe(false);
    if (v.ok) return;
    expect(v.status).toBe(400);
    expect(v.error).toBe("confirmation_required");
  });

  it("an empty NUMERIC field is caught before String(Number(\"\")) turns it into \"0\"", () => {
    const rr = route("POST", "/api/treasury/expansion/execute");
    const d = deriveConfirmation(rr, {
      url: "/api/treasury/expansion/execute",
      body: { peer_pubkey: "02ab", capacity_sats: "" },
    });
    expect(d).toEqual({ ok: false, reason: "bad_number", field: "capacity_sats" });
  });

  it("an empty OPTIONAL numeric field is refused too, not silently hashed as 0", () => {
    // `Number("")` is 0, so a lax rule would let an empty fee cap read as a
    // deliberate zero. Synthetic route: see SYNTH_OPTIONAL_NUMBER.
    const d = deriveConfirmation(SYNTH_OPTIONAL_NUMBER, {
      url: "/api/test-only/optional-number",
      body: { from_channel: "111", to_channel: "222", amount_sats: 1, fee_cap_sats: "" },
    });
    expect(d).toEqual({ ok: false, reason: "bad_number", field: "fee_cap_sats" });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// OPTIONAL-FIELD CANONICALISATION, PINNED BY EXACT STRING.
//
// These assert the canonical form ITSELF, not merely that two cases differ.
// "they differ" is satisfied by any rule at all, including a wrong one that
// changes next month — and the way that surfaces in production is a 409 on a
// legitimate treasury command, which reads exactly like tampering. If the rule
// is ever changed, these fail loudly and immediately, next to the comment block
// that states it.
// ─────────────────────────────────────────────────────────────────────────────
describe("absent vs present-and-empty", () => {
  const canonicalOf = (r: ReturnType<typeof route>, body: unknown, url?: string) => {
    const d = deriveConfirmation(r, { url: url ?? (r.match.kind === "exact" ? r.match.url : ""), body });
    return d.ok ? d.canonical : `REFUSED:${d.reason}`;
  };

  describe("optional BOOLEAN (is_force_close on rotation/execute)", () => {
    const r = route("POST", "/api/treasury/rotation/execute");

    it("ABSENT contributes NO TOKEN — exact string", () => {
      expect(canonicalOf(r, { channel_id: "842391119757312" })).toBe("channel_id=842391119757312");
    });

    it("explicit null is ABSENT — exact string, same as omitting", () => {
      expect(canonicalOf(r, { channel_id: "842391119757312", is_force_close: null })).toBe(
        "channel_id=842391119757312"
      );
    });

    it("PRESENT false contributes a token — exact string", () => {
      expect(canonicalOf(r, { channel_id: "842391119757312", is_force_close: false })).toBe(
        "channel_id=842391119757312&is_force_close=false"
      );
    });

    it("PRESENT true contributes a token — exact string", () => {
      expect(canonicalOf(r, { channel_id: "842391119757312", is_force_close: true })).toBe(
        "channel_id=842391119757312&is_force_close=true"
      );
    });

    // index.ts does `parsed.is_force_close === true`, so ONLY the boolean true
    // is a force close. The hash must bind what the route acts on, not what was
    // typed — otherwise a confirmation could commit to "true" while the route
    // performs a cooperative close, and the two would disagree about what was
    // authorised. Table-driven because a single case is thin cover for the
    // property that separates a force close from a coop close.
    it.each([
      ["the STRING \"true\"", "true"],
      ["the number 1", 1],
      ["the string \"1\"", "1"],
      ["an empty string", ""],
      ["the STRING \"false\"", "false"],
    ])("mirrors `=== true`: %s hashes as false", (_label, value) => {
      expect(canonicalOf(r, { channel_id: "1", is_force_close: value })).toBe("channel_id=1&is_force_close=false");
    });

    it("and ONLY the boolean true hashes as true", () => {
      expect(canonicalOf(r, { channel_id: "1", is_force_close: true })).toBe("channel_id=1&is_force_close=true");
    });

    it("and therefore absent and present-false are DIFFERENT confirmations", () => {
      const absent = deriveConfirmation(r, { url: "/api/treasury/rotation/execute", body: { channel_id: "1" } });
      const present = deriveConfirmation(r, {
        url: "/api/treasury/rotation/execute",
        body: { channel_id: "1", is_force_close: false },
      });
      expect(absent.ok && present.ok).toBe(true);
      if (!absent.ok || !present.ok) return;
      expect(absent.value).not.toBe(present.value);
    });
  });

  describe("optional NUMBER (synthetic — see SYNTH_OPTIONAL_NUMBER)", () => {
    const r = SYNTH_OPTIONAL_NUMBER;
    const url = "/api/test-only/optional-number";
    const base = { from_channel: "111", to_channel: "222", amount_sats: 250000 };

    it("ABSENT contributes NO TOKEN — exact string", () => {
      expect(canonicalOf(r, base)).toBe("from_channel=111&to_channel=222&amount_sats=250000");
    });

    it("PRESENT contributes a token in FIELD-LIST order — exact string", () => {
      expect(canonicalOf(r, { ...base, fee_cap_sats: 500 })).toBe(
        "from_channel=111&to_channel=222&amount_sats=250000&fee_cap_sats=500"
      );
    });

    it("PRESENT zero is a real value, not an absence — exact string", () => {
      // A zero fee cap is the most restrictive value a route could default to.
      // It must still hash as a supplied value, or a caller could send 0 under
      // a confirmation computed without it.
      expect(canonicalOf(r, { ...base, fee_cap_sats: 0 })).toBe(
        "from_channel=111&to_channel=222&amount_sats=250000&fee_cap_sats=0"
      );
    });

    it("PRESENT-and-EMPTY is REFUSED, never coerced to 0", () => {
      expect(canonicalOf(r, { ...base, fee_cap_sats: "" })).toBe("REFUSED:bad_number");
    });

    it("a fee cap cannot be raised after the fact: a confirmation computed without it is refused once it appears", () => {
      // Positive half first, so the refusal below cannot be a broken hash.
      const without = sha("from_channel=111&to_channel=222&amount_sats=250000");
      expect(verifyConfirmation(r, { url, body: base }, without)).toEqual({ ok: true });
      const v = verifyConfirmation(r, { url, body: { ...base, fee_cap_sats: 999999 } }, without);
      expect(v.ok).toBe(false);
      if (v.ok) return;
      expect(v.status).toBe(409);
    });
  });

  describe("optional TEXT (partner_socket on member/open-channel)", () => {
    const r = route("POST", "/api/member/open-channel");

    it("ABSENT contributes NO TOKEN — exact string", () => {
      // fee_rate is required on member open since fee-estimates (O5, P16).
      expect(canonicalOf(r, { capacity_sats: 1_000_000, fee_rate: 3 })).toBe("capacity_sats=1000000&fee_rate=3");
    });

    it("PRESENT-and-EMPTY contributes a BARE token — exact string", () => {
      // Text may legitimately be empty, so unlike a number it is hashed rather
      // than refused — as the empty token, distinct from absent.
      expect(canonicalOf(r, { capacity_sats: 1_000_000, fee_rate: 3, partner_socket: "" })).toBe(
        "capacity_sats=1000000&fee_rate=3&partner_socket="
      );
    });

    it("PRESENT with a value — exact string", () => {
      expect(canonicalOf(r, { capacity_sats: 1_000_000, fee_rate: 3, partner_socket: "1.2.3.4:9735" })).toBe(
        "capacity_sats=1000000&fee_rate=3&partner_socket=1.2.3.4:9735"
      );
    });

    it("all three cases hash to three DIFFERENT values", () => {
      const vals = [
        { capacity_sats: 1_000_000, fee_rate: 3 },
        { capacity_sats: 1_000_000, fee_rate: 3, partner_socket: "" },
        { capacity_sats: 1_000_000, fee_rate: 3, partner_socket: "1.2.3.4:9735" },
      ].map((b) => {
        const d = deriveConfirmation(r, { url: "/api/member/open-channel", body: b });
        return d.ok ? d.value : "refused";
      });
      expect(new Set(vals).size).toBe(3);
    });
  });

  it("REQUIRED fields never take part in this: absent and empty both refuse", () => {
    const r = route("POST", "/api/pay");
    expect(canonicalOf(r, {})).toBe("REFUSED:missing_field");
    expect(canonicalOf(r, { payment_request: "" })).toBe("REFUSED:missing_field");
    expect(canonicalOf(r, { payment_request: null })).toBe("REFUSED:missing_field");
  });

  // ───────────────────────────────────────────────────────────────────────────
  // dry_run. Before it was hashed, a confirmation for a PREVIEW was
  // byte-identical to one for the real act — the largest parameter flip in the
  // table. These assert both halves: that adding the field broke nothing, and
  // that it actually binds.
  // ───────────────────────────────────────────────────────────────────────────
  describe("optional BOOLEAN dry_run, on both routes that accept it", () => {
    const ROUTES: Array<[url: string, body: Record<string, unknown>, canonicalWithout: string]> = [
      [
        "/api/treasury/expansion/execute",
        { peer_pubkey: "02ab", capacity_sats: 2000000 },
        "peer_pubkey=02ab&capacity_sats=2000000",
      ],
      [
        "/api/treasury/rotation/execute",
        { channel_id: "842391119757312" },
        "channel_id=842391119757312",
      ],
    ];

    for (const [url, body, canonicalWithout] of ROUTES) {
      const r = route("POST", url);

      it(`${url}: ABSENT dry_run leaves the canonical string UNCHANGED — exact`, () => {
        // The byte-identical claim, asserted rather than assumed: this string is
        // what the route hashed before dry_run joined its field list.
        expect(canonicalOf(r, body, url)).toBe(canonicalWithout);
      });

      it(`${url}: and therefore the pre-existing confirmation still verifies`, () => {
        expect(verifyConfirmation(r, { url, body }, sha(canonicalWithout))).toEqual({ ok: true });
      });

      it(`${url}: dry_run TRUE appends a token — exact`, () => {
        expect(canonicalOf(r, { ...body, dry_run: true }, url)).toBe(`${canonicalWithout}&dry_run=true`);
      });

      it(`${url}: dry_run FALSE appends a token too — present is present`, () => {
        expect(canonicalOf(r, { ...body, dry_run: false }, url)).toBe(`${canonicalWithout}&dry_run=false`);
      });

      it(`${url}: mirrors the route's \`=== true\`: "true" hashes as false`, () => {
        expect(canonicalOf(r, { ...body, dry_run: "true" }, url)).toBe(`${canonicalWithout}&dry_run=false`);
      });

      it(`${url}: a PREVIEW confirmation does not verify the real act`, () => {
        const previewHash = sha(`${canonicalWithout}&dry_run=true`);
        const v = verifyConfirmation(r, { url, body }, previewHash);
        expect(v.ok).toBe(false);
        if (v.ok) return;
        expect(v.status).toBe(409);
      });

      it(`${url}: and the real act's confirmation does not verify a preview`, () => {
        const realHash = sha(canonicalWithout);
        const v = verifyConfirmation(r, { url, body: { ...body, dry_run: true } }, realHash);
        expect(v.ok).toBe(false);
        if (v.ok) return;
        expect(v.status).toBe(409);
      });
    }
  });

  it("adding an optional field does not change existing callers' values", () => {
    // The backwards-compatibility property of "absent contributes nothing":
    // callers who never sent is_force_close keep the confirmation they had
    // before it was added to the field list.
    const r = route("POST", "/api/treasury/rotation/execute");
    const d = deriveConfirmation(r, {
      url: "/api/treasury/rotation/execute",
      body: { channel_id: "842391119757312" },
    });
    expect(d.ok).toBe(true);
    if (!d.ok) return;
    expect(d.value).toBe(sha("channel_id=842391119757312"));
  });
});

describe("verification, three states", () => {
  const r = route("POST", "/api/pay");
  const ctx = { url: "/api/pay", body: { payment_request: "lnbc1xyz" } };
  const correct = sha("payment_request=lnbc1xyz");

  it("no confirmation -> 400 confirmation_required", () => {
    const v = verifyConfirmation(r, ctx, undefined);
    expect(v.ok).toBe(false);
    if (v.ok) return;
    expect([v.status, v.error]).toEqual([400, "confirmation_required"]);
  });

  it("wrong confirmation -> 409 confirmation_mismatch", () => {
    const v = verifyConfirmation(r, ctx, sha("payment_request=SOMETHING_ELSE"));
    expect(v.ok).toBe(false);
    if (v.ok) return;
    expect([v.status, v.error]).toEqual([409, "confirmation_mismatch"]);
  });

  it("correct confirmation -> ok", () => {
    expect(verifyConfirmation(r, ctx, correct)).toEqual({ ok: true });
  });

  it("a confirmation correct for DIFFERENT parameters -> 409 (replay with changed params)", () => {
    // Caller computed a valid confirmation for a 1k invoice, then swapped the body.
    const forOther = sha("payment_request=lnbc1_ONE_THOUSAND");
    const v = verifyConfirmation(r, { url: "/api/pay", body: { payment_request: "lnbc1_ONE_MILLION" } }, forOther);
    expect(v.ok).toBe(false);
    if (v.ok) return;
    expect(v.status).toBe(409);
  });

  it("a truncated-but-prefix-correct value -> 409, not a pass", () => {
    const v = verifyConfirmation(r, ctx, correct.slice(0, 32));
    expect(v.ok).toBe(false);
    if (v.ok) return;
    expect(v.status).toBe(409);
  });
});

describe("route classification fails closed", () => {
  it("classifies every confirmed route as confirm", () => {
    for (const r of CONFIRMED_ROUTES) {
      const url = r.match.kind === "exact" ? r.match.url : r.match.kind === "prefix" ? `${r.match.url}X` : `${r.match.prefix}1${r.match.suffix}`;
      expect(classifyMutation(r.method, url), `${r.method} ${url}`).toBe("confirm");
    }
  });

  it("classifies every exempt route as exempt", () => {
    for (const e of EXEMPT_MUTATIONS) {
      const url = e.match.kind === "exact" ? e.match.url : e.match.kind === "prefix" ? `${e.match.url}X` : `${e.match.prefix}1${e.match.suffix}`;
      expect(classifyMutation(e.method, url), `${e.method} ${url}`).toBe("exempt");
    }
  });

  it("an UNKNOWN mutation classifies as unknown, so the caller can fail closed", () => {
    expect(classifyMutation("POST", "/api/some/route/added/tomorrow")).toBe("unknown");
  });

  it("a query string does not sneak a capital route past the matcher", () => {
    // Dispatch compares req.url === "/api/pay", so "/api/pay?x=1" is NOT that
    // route there either. The two must agree, or the gate reads one route while
    // dispatch runs another.
    expect(classifyMutation("POST", "/api/pay?x=1")).toBe("unknown");
  });

  it("the header name is stable, since the shell idiom and the modal both hardcode it", () => {
    expect(CONFIRMATION_HEADER).toBe("x-bitcorn-confirm");
  });
});
