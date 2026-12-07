import { CHANNEL_BEHAVIOUR, toChannelName, type ChannelName } from "./channels.js";
import type { Config } from "./config.js";
import { isOwnerIdentity } from "./database.js";

// Where the owner last sent a direct message. It is kept in memory only, so a
// restart forgets it and the fallback order below decides until the owner writes
// again.
let lastOwnerChannel: ChannelName | undefined;

// The order tried when nothing is recorded.
const FALLBACK_ORDER: readonly ChannelName[] = ["telegram", "signal", "whatsapp", "email"];

export interface OwnerChannel {
  channel: ChannelName;
  // The owner's identity on the channel, as configured under [owner].
  recipient: string;
}

// Called for every message that enters the queue. A group message carries the
// group's id as its sender, so it never matches an owner identity and never
// counts. A message with no source (web chat, CLI) is not on a channel.
export function recordOwnerChannel(source: string | undefined, sender: string | undefined): void {
  const channel = toChannelName(source);
  if (channel === undefined || sender === undefined || !CHANNEL_BEHAVIOUR[channel].ownerIdentityInConfig) {
    return;
  }
  if (isOwnerIdentity(channel, sender)) {
    lastOwnerChannel = channel;
  }
}

// Email is the one channel whose transport is optional inside its config
// section: the mail transport is only created when an SMTP host is set.
function isTransportConfigured(config: Config, channel: ChannelName): boolean {
  switch (channel) {
    case "telegram":
      return config.telegram !== undefined;
    case "signal":
      return config.signal !== undefined;
    case "whatsapp":
      return config.whatsapp !== undefined;
    case "email":
      return config.email !== undefined && config.email.smtpHost !== undefined;
    case "bot":
      // The peer bot is never the owner, so there is no owner notice to send it.
      return false;
    default:
      // Compile-time only: this fails to compile when a channel is added to the
      // table without a case above.
      channel satisfies never;
      return false;
  }
}

// Returns the recorded channel, or the first channel of the fallback order that
// has an owner identity and a transport. Null when no channel can reach the owner.
export function chooseOwnerChannel(config: Config): OwnerChannel | null {
  const recorded = lastOwnerChannel === undefined ? [] : [lastOwnerChannel];
  for (const channel of [...recorded, ...FALLBACK_ORDER]) {
    const recipient = config.owner[channel];
    if (recipient !== undefined && isTransportConfigured(config, channel)) {
      return { channel, recipient };
    }
  }
  return null;
}
