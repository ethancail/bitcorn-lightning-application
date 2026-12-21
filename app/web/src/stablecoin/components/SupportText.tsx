// A message whose words "Contact support" link to SUPPORT_EMAIL (config/support.ts).
// Any other message, or no address set, shows as plain text.

import { SUPPORT_EMAIL } from "../../config/support";

const WORDS = "Contact support";

export default function SupportText({ message }: { message: string }) {
  const at = message.indexOf(WORDS);
  if (at === -1 || !SUPPORT_EMAIL) return <>{message}</>;
  return (
    <>
      {message.slice(0, at)}
      <a className="support-link" href={`mailto:${SUPPORT_EMAIL}`}>{WORDS}</a>
      {message.slice(at + WORDS.length)}
    </>
  );
}
