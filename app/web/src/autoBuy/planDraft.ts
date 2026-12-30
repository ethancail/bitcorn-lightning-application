// The plan as the Strategy form shows it, and whether that is what the node holds.
//
// The page owns it, not the form: Enable stands above the tabs and must know what was
// typed, and a look at another tab must not drop it.

import { useEffect, useState } from "react";
import type { AutoBuyStatus } from "../api/client";
import { currencyChoiceOffered, exchangeName } from "./exchangeCopy";

type Config = NonNullable<AutoBuyStatus["config"]>;

export interface PlanOnScreen {
  provider: Config["provider"];
  /** As typed. */
  baseUnit: string;
  frequency: Config["frequency"];
  currencyPref: Config["currency_preference"];
}

type Edits = Partial<Omit<PlanOnScreen, "provider">>;

export function planOf(config: Config): PlanOnScreen {
  return {
    provider: config.provider,
    baseUnit: String(config.base_unit_usd),
    frequency: config.frequency,
    currencyPref: config.currency_preference,
  };
}

/** Does the node hold what the screen shows? The currency counts only where the exchange offers it. */
export function samePlan(shown: PlanOnScreen, config: Config): boolean {
  return exchangeName(shown.provider) === exchangeName(config.provider)
    && shown.baseUnit.trim() !== "" && Number(shown.baseUnit) === config.base_unit_usd
    && shown.frequency === config.frequency
    && (!currencyChoiceOffered(config.provider) || shown.currencyPref === config.currency_preference);
}

export interface PlanDraft {
  /** Null until the node's config has been read. */
  shown: PlanOnScreen | null;
  /** The member changed something that the page doesn't know to be saved. */
  unsaved: boolean;
  saving: boolean;
  setSaving: (saving: boolean) => void;
  edit: (change: Edits) => void;
}

/** What the member typed lies over what the node holds; a field they left alone follows the node. */
export function usePlanDraft(config: Config | null): PlanDraft {
  const [edits, setEdits] = useState<Edits>({});
  const [saving, setSaving] = useState(false);

  // A change the node now holds is no change any more. Compared as text: "50.0" may be on its way to "50.05".
  useEffect(() => {
    if (!config) return;
    const held = planOf(config);
    setEdits((now) => {
      const left = Object.entries(now).filter(([field, value]) => held[field as keyof Edits] !== value);
      return left.length === Object.keys(now).length ? now : Object.fromEntries(left);
    });
  }, [config]);

  const shown = config && { ...planOf(config), ...edits };
  // Not offered, so not shown: a choice made before the switch to Kraken neither counts nor is saved.
  if (shown && !currencyChoiceOffered(config.provider)) shown.currencyPref = config.currency_preference;
  return {
    shown,
    unsaved: !!shown && !samePlan(shown, config!),
    saving,
    setSaving,
    edit: (change) => setEdits((now) => ({ ...now, ...change })),
  };
}
