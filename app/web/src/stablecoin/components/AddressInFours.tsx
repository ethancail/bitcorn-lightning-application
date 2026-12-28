import { inFours } from "../address";

/** A full address in groups of four, no part bolder than another: a look-alike
 *  address copies the first and last characters. */
export default function AddressInFours({
  address,
  label,
  boxed = false,
}: {
  address: string;
  /** What this address is, for a screen reader: "Paying", "Your address". */
  label: string;
  boxed?: boolean;
}) {
  const fours = (
    <div className="addr" role="img" aria-label={`${label} ${address}`} data-address={address}>
      {inFours(address).map((four, i) => <span key={i}>{four}</span>)}
    </div>
  );
  return boxed ? <div className="addrbox">{fours}</div> : fours;
}
