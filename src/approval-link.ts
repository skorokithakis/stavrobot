// The link of an approval notification, in the one place where it is built and
// where it is taken apart again. This module imports nothing, so that queue.ts
// can use it without a cycle back to the queue.

// The path of the approvals page. A page published by the agent is served under
// /pages/, so this path can never be a page.
export const APPROVALS_PATH = "/approvals";

// The link the notification sends to the owner. The secret sits in the
// fragment: a browser never sends the fragment to the server, so the secret is
// in no request to the app and in no request log.
export function approvalsLink(publicHostname: string, secret: string): string {
  return `${publicHostname}${APPROVALS_PATH}#${secret}`;
}

export const REDACTED_APPROVAL_SECRET = "[removed]";

// The link as it can appear in a text, with the host name left out on purpose.
// The match is not limited to the length of the secret: a channel that quotes
// the notification may cut it (Telegram keeps the first 300 characters of the
// quoted message), and a part of the secret is still worth redacting when the
// rest can be guessed. So any run of secret characters after the fragment is
// redacted, however long. The run must be unbroken, and redaction stops at the
// first character outside the alphabet. The alphabet is letters and digits, so
// it overlaps ordinary words: a pattern that bridged white space, line breaks
// or the ">" of a quoted mail line, as the one for the old hexadecimal secret
// did, would also take the words that follow the link on the next line or after
// a space. The cost is that a secret with a space or a line break inside it is
// redacted only up to that break. The secret is ten characters, and the link
// is the last line of the message, so this is accepted.
const LINK_IN_TEXT = /(\/approvals#)[1-9A-HJ-NP-Za-km-z]+/g;

// Takes the secret out of every approval link in a text, wherever the text goes
// next. The owner who answers a notification on the same channel quotes it:
// Telegram prefixes the answer with part of the quoted message, the Signal
// bridge and a mail program quote it in full. Without this, the secret would
// reach the agent with the owner's answer, and the agent could then approve
// its own call from a page it published.
export function redactApprovalLinks(text: string): string {
  return text.replace(LINK_IN_TEXT, `$1${REDACTED_APPROVAL_SECRET}`);
}
