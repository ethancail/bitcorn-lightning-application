/** What a chart says in place of its plot. */
export default function ChartMessage({ text }: { text: string }) {
  return (
    <div
      style={{
        height: "100%",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        textAlign: "center",
        fontFamily: "var(--mono)",
        color: "var(--text-3)",
        fontSize: "0.8125rem",
      }}
    >
      {text}
    </div>
  );
}

/** Under two known prices there is no line to draw. */
export const NO_BTC_PRICE = "No Bitcoin prices for these dates right now.";
/** The USDA publishes a month's price weeks after the month, so a short period can hold none. */
export const NO_CORN_PRICE = "The USDA hasn't published a corn price for these dates yet.";
