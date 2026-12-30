// guards: money
// catches: a move through the browser's history while the page is about to leave for the wallet in the same tab,
// which could stop a payment halfway; and places of a closed form that Back would still have to go through.

import { act } from "react-dom/test-utils";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useBackSteps, usePassOverOldSteps } from "./useBackSteps";

function Form() {
  useBackSteps(2, () => true);
  return null;
}
function Page({ form, asking }: { form: boolean; asking: boolean }) {
  usePassOverOldSteps(asking);
  return form ? <Form /> : null;
}

it("leaves the history alone while the wallet is asked, and passes over the closed form's places after that", async () => {
  const start = history.length;
  const root = createRoot(document.createElement("div"));
  const draw = async (form: boolean, asking: boolean) => {
    await act(async () => root.render(<Page form={form} asking={asking} />));
    await act(async () => void (await new Promise((r) => setTimeout(r, 30))));
  };
  await draw(true, false);
  expect(history.length).toBe(start + 2);
  const go = vi.spyOn(history, "go");
  await draw(false, true); // "Pay" closes the form and asks the wallet with one tap
  expect(go).not.toHaveBeenCalled();
  await draw(false, false);
  expect(go.mock.calls).toEqual([[-2]]);
  await act(async () => root.unmount());
});
