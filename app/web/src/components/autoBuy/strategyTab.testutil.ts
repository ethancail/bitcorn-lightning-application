// The master control and the Strategy tab together, as pages/AutoBuy.tsx puts them on
// the screen, for the tests that read or press both.

import React from "react";
import type { AutoBuyModel, AutoBuyStatus } from "../../api/client";
import { usePlanDraft } from "../../autoBuy/planDraft";
import StrategyTab, { MasterControl } from "./StrategyTab";

export default function StrategyOnPage({ status, onRefresh, model }: {
  status: AutoBuyStatus | null; onRefresh: () => Promise<unknown>; model?: AutoBuyModel | null;
}) {
  const plan = usePlanDraft(status?.config ?? null);
  return React.createElement(React.Fragment, null,
    status && React.createElement(MasterControl, { status, onRefresh, onRan: () => {}, plan, planInView: true }),
    React.createElement(StrategyTab, { status, onRefresh, model, plan, ranNow: 0 }));
}
