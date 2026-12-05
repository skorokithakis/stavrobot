// This file is the single place that says which chat channels exist and how each
// one behaves. It must stay a leaf module (no imports from the project) so that
// any file can look a channel up without creating an import cycle.
//
// Every behaviour is a required field of ChannelBehaviour, so a channel added to
// the table without one of them does not compile.

export interface ChannelBehaviour {
  // Whether the queue runs the allowlist and interlocutor lookup before routing
  // a message from this channel. All other external sources route directly to
  // the main agent.
  gated: boolean;
  // Channels where the owner interacts in real-time. Used to decide whether an
  // incoming message while the agent is busy should steer the running turn
  // instead of being queued behind it.
  ownerMessagesSteer: boolean;
  // Whether the channel can tell us that a message addresses the bot, which
  // feeds the mentions-only gate.
  reportsMentions: boolean;
  // Whether a subagent that ends its turn without a send tool call is nudged to
  // send any reply it left in its final text.
  nudgesSilentSubagent: boolean;
  // Whether the main agent runs an automatic db_search over the message before
  // the turn.
  autoSearch: boolean;
  // Whether the [owner] section of config.toml has a field for the owner's
  // identity on this channel, which seedOwner reads.
  ownerIdentityInConfig: boolean;
  // The name of the tool that sends a message on this channel. The tool in
  // src/send-tools.ts takes its name from this field, so the two cannot differ.
  // A call to it, to any recipient, counts as a reply for the subagent nudge.
  sendToolName: string;
}

export const CHANNEL_BEHAVIOUR = {
  signal: {
    gated: true,
    ownerMessagesSteer: true,
    reportsMentions: true,
    nudgesSilentSubagent: true,
    autoSearch: true,
    ownerIdentityInConfig: true,
    sendToolName: "send_signal_message",
  },
  telegram: {
    gated: true,
    ownerMessagesSteer: true,
    reportsMentions: true,
    nudgesSilentSubagent: true,
    autoSearch: true,
    ownerIdentityInConfig: true,
    sendToolName: "send_telegram_message",
  },
  whatsapp: {
    gated: true,
    ownerMessagesSteer: true,
    // The app has no WhatsApp group support, so it never learns that a message
    // addressed the bot. (WhatsApp itself supports mentions; the limitation is
    // ours.)
    reportsMentions: false,
    nudgesSilentSubagent: true,
    autoSearch: true,
    ownerIdentityInConfig: true,
    sendToolName: "send_whatsapp_message",
  },
  email: {
    gated: true,
    ownerMessagesSteer: true,
    // Email has no concept of a mention.
    reportsMentions: false,
    // A forced reply can start a loop with an auto-responder, so email turns
    // are never nudged.
    nudgesSilentSubagent: false,
    autoSearch: true,
    ownerIdentityInConfig: true,
    // A send_email call counts as a reply even though email is not nudged.
    sendToolName: "send_email",
  },
  // Another owner's Stavrobot, reached over HTTPS by its host name. The peer
  // is never the owner: it is always an interlocutor, so its messages cannot
  // steer a running turn and the [owner] section holds no identity for it.
  bot: {
    gated: true,
    ownerMessagesSteer: false,
    // A bot message is always addressed to this bot, so there is no mention
    // flag for the peer to report.
    reportsMentions: false,
    // A subagent sometimes writes its reply in its final text and never calls
    // the send tool. The final text reaches only the main agent, so the peer
    // would never get the reply. The nudge asks the subagent to send what it
    // meant for the peer, or nothing; it does not demand a reply.
    nudgesSilentSubagent: true,
    autoSearch: true,
    ownerIdentityInConfig: false,
    sendToolName: "send_bot_message",
  },
} as const satisfies Record<string, ChannelBehaviour>;

export type ChannelName = keyof typeof CHANNEL_BEHAVIOUR;

export type ChannelRecord = (typeof CHANNEL_BEHAVIOUR)[ChannelName];

// Object.keys is typed as string[] even though every key of the table is a
// ChannelName, so the assertion only restates what the table guarantees.
export const CHANNEL_NAMES: readonly ChannelName[] = Object.keys(CHANNEL_BEHAVIOUR) as ChannelName[];

// Source strings arrive from POST /chat and can be any text. Looking the name
// up among the table's own keys (rather than indexing the table object) means a
// source such as "constructor" or "toString" matches nothing.
export function toChannelName(source: string | undefined): ChannelName | undefined {
  if (source === undefined) {
    return undefined;
  }
  return CHANNEL_NAMES.find((name): name is ChannelName => name === source);
}

export function getChannel(source: string | undefined): ChannelRecord | undefined {
  const channelName = toChannelName(source);
  if (channelName === undefined) {
    return undefined;
  }
  return CHANNEL_BEHAVIOUR[channelName];
}
