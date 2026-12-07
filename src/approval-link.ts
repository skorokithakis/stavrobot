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
// The secret is 64 hex characters, but the match is not limited to that length:
// a channel that quotes the notification cuts it (Telegram keeps the first 300
// characters of the quoted message), a mail program may break a long line, and a
// part of the secret is still worth redacting when the rest can be guessed. So
// any run of hex characters after the fragment is redacted, however long, and
// the characters a quoting program puts between two parts of it (white space,
// or the ">" of a quoted mail line) do not hide it.
const LINK_IN_TEXT = /(\/approvals#)(?:[0-9a-f][ \t\r\n>]*(?=[0-9a-f]))*[0-9a-f]/g;

// Takes the secret out of every approval link in a text, wherever the text goes
// next. The owner who answers a notification on the same channel quotes it:
// Telegram prefixes the answer with part of the quoted message, the Signal
// bridge and a mail program quote it in full. Without this, the secret would
// reach the agent with the owner's answer, and the agent could then approve
// its own call from a page it published.
export function redactApprovalLinks(text: string): string {
  return text.replace(LINK_IN_TEXT, `$1${REDACTED_APPROVAL_SECRET}`);
}
