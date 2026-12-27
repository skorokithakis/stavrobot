import type pg from "pg";
import type { Agent, AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { Config } from "./config.js";
import { handlePrompt, formatUserMessage } from "./agent/index.js";
import type { TextDeltaCallback } from "./agent/index.js";
import { AbortError, TurnProgressPersistedError } from "./errors.js";
import { AuthError, invalidateCredentials } from "./auth.js";
import { isInAllowlist, recordRejectedSender } from "./allowlist.js";
import { sendSignalMessage } from "./signal.js";
import { sendTelegramMessage } from "./telegram-api.js";
import { sendWhatsappTextMessage } from "./whatsapp-api.js";
import type { FileAttachment } from "./uploads.js";
import { getMainAgentId, isOwnerIdentity, resolveInterlocutor, loadAgent } from "./database.js";
import { log } from "./log.js";
import { getChannel, toChannelName } from "./channels.js";
import { shouldForwardSubagentFinalText } from "./subagent-report.js";
import { startTypingIndicator } from "./typing.js";
import { recordOwnerChannel } from "./owner-channel.js";
import { redactApprovalLinks } from "./approval-link.js";

export { NOTHING_TO_REPORT } from "./subagent-report.js";

export const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 30_000;

function isInteractiveOwnerMessage(source: string | undefined, sender: string | undefined): boolean {
  if (source === undefined) {
    // CLI calls have no source and are always from the owner.
    return true;
  }
  return getChannel(source)?.ownerMessagesSteer === true && sender !== undefined && isOwnerIdentity(source, sender);
}

// Whether the message currently being processed belongs to the owner's
// conversation. Used to guard steering so owner messages don't get injected
// into subagent conversations.
function isCurrentEntryOwnerConversation(): boolean {
  if (currentEntry === undefined) return false;
  if (currentEntry.source === undefined) return true;
  if (currentEntry.sender === undefined) return false;
  return isOwnerIdentity(currentEntry.source, currentEntry.sender);
}

export interface RoutingResult {
  agentId: number;
  senderIdentityId: number | undefined;
  senderAgentId: number | undefined;
  senderLabel: string;
  isMainAgent: boolean;
}

export interface Participant {
  id: string;
  name: string;
}

// A routing outcome that deliberately drops the message without treating it as
// an error. The mentions-only drop is a cost-saving feature that can fire for
// every message in a busy group, so it must not share the warn-level unresolved
// path.
interface DroppedRouting {
  dropReason: "mentions_only";
}

// A handle for an opted-in OpenAI API stream. The queue uses it to check whether
// the request that opened the turn is still connected, to tell a correction's
// stream that Pi delivered it or stopped it, and to tell the running stream that
// a correction was applied to its turn.
export interface ClientSteeringHandle {
  streamId: string;
  isOpen(): boolean;
  onSteered(intoStreamId: string): void;
  onSteeringApplied(requestStreamId: string): void;
  onStopped(): void;
}

interface QueueEntry {
  message: string | undefined;
  source: string | undefined;
  sender: string | undefined;
  attachments: FileAttachment[] | undefined;
  // Tools that exist for this message's turn only. A retry keeps them in the
  // spread copy processQueue re-queues, because a retry runs the same message.
  extraTools: AgentTool[] | undefined;
  // A retry keeps this too, so the caller receives the new attempt's text.
  onTextDelta: TextDeltaCallback | undefined;
  targetAgentId: number | undefined;
  participant: Participant | undefined;
  senderLabel: string | undefined;
  addressedToBot: boolean | undefined;
  // Set only when the request opted in to OpenAI API steering. Its presence is
  // what makes this turn eligible to receive later corrections.
  clientSteeringHandle: ClientSteeringHandle | undefined;
  // Set by a scoped stop request. A cancelled entry must never be retried and
  // must not accept new corrections.
  cancelled: boolean;
  retries: number;
  // The user message this turn saved, reported by handlePrompt through
  // onUserMessageSaved, with the agent it was saved for. A retry spreads the
  // entry, so it carries the message forward and can prompt that exact object
  // instead of saving a duplicate or skipping a save that never happened. The
  // agent ID is stored because routing runs again on the retry and an
  // interlocutor may have been reassigned in the meantime.
  savedUserMessage: { agentId: number; message: AgentMessage } | undefined;
  resolve: (value: string) => void;
  reject: (reason: unknown) => void;
}

interface SteeredMessage {
  text: string;
  source: string | undefined;
  sender: string | undefined;
  participant: Participant | undefined;
  // Present only for an opted-in OpenAI API correction. Its promise stays
  // pending until Pi delivers the correction or the turn ends, so a correction
  // that is never delivered can be re-queued with the callbacks that make its
  // own turn answer its requesting stream.
  client: {
    handle: ClientSteeringHandle;
    onTextDelta: TextDeltaCallback | undefined;
    resolve: (value: string) => void;
    reject: (reason: unknown) => void;
  } | undefined;
}

const queue: QueueEntry[] = [];
let processing = false;
let currentEntry: QueueEntry | undefined;

// Messages steered into the turn currently running, in steering order, and how
// many of them Pi has delivered to the model. Pi drains its steering queue
// first-in-first-out, so the delivered messages are always a prefix of this
// list. Whatever is left was steered after the turn's last steering poll (or
// before a /stop aborted it) and would otherwise sit in Pi's queue until the
// next prompt, which may well belong to another conversation.
let steeredMessages: SteeredMessage[] = [];
let deliveredSteeredMessageCount = 0;

let queueAgent: Agent | undefined;
let queuePool: pg.Pool | undefined;
let queueConfig: Config | undefined;

export function initializeQueue(agent: Agent, pool: pg.Pool, config: Config): void {
  queueAgent = agent;
  queuePool = pool;
  queueConfig = config;
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

// Passed to handlePrompt, which calls it once per steered user message Pi
// actually injects into the turn.
function recordSteeredMessageDelivered(): void {
  // Checked before the increment so the count stays valid for the re-queue in
  // processQueue even when this throws.
  if (deliveredSteeredMessageCount >= steeredMessages.length) {
    throw new Error(`Pi delivered more steered messages than the ${steeredMessages.length} the queue recorded; steering bookkeeping is out of sync.`);
  }
  const steered = steeredMessages[deliveredSteeredMessageCount];
  deliveredSteeredMessageCount += 1;
  if (steered.client === undefined) {
    return;
  }
  const runningHandle = currentEntry?.clientSteeringHandle;
  if (runningHandle === undefined) {
    throw new Error("Pi delivered an opted-in steering correction but the running queue entry has no steering handle; steering bookkeeping is out of sync.");
  }
  runningHandle.onSteeringApplied(steered.client.handle.streamId);
  steered.client.handle.onSteered(runningHandle.streamId);
  steered.client.resolve("Message received, steering the current request.");
}

// Pi's steering queue outlives a single run, so a message steered too late for
// this turn must be taken back out and run as its own turn; otherwise it is
// injected into whatever conversation prompts next. Every steer the queue makes
// is recorded above, so clearing the rest is safe. An owner-steered message's
// sender already received the steering acknowledgement, so its re-queued entry's
// promise is never observed. An opted-in OpenAI API correction still owns a
// waiting stream, so its entry keeps the real callbacks and streams its own
// reply when it runs.
function reclaimUndeliveredSteeredMessages(): void {
  const undelivered = steeredMessages.slice(deliveredSteeredMessageCount);
  steeredMessages = [];
  deliveredSteeredMessageCount = 0;
  queueAgent!.clearSteeringQueue();
  if (undelivered.length === 0) {
    return;
  }
  log.info(`[stavrobot] Re-queueing ${undelivered.length} steered message(s) the finished turn did not receive.`);
  const entries: QueueEntry[] = undelivered.map((steered) => ({
    message: steered.text,
    source: steered.source,
    sender: steered.sender,
    attachments: undefined,
    // Steering only accepts text-only messages, so a steered message never
    // carries extra tools.
    extraTools: undefined,
    onTextDelta: steered.client?.onTextDelta,
    targetAgentId: undefined,
    participant: steered.participant,
    senderLabel: undefined,
    addressedToBot: undefined,
    clientSteeringHandle: steered.client?.handle,
    cancelled: false,
    retries: 0,
    savedUserMessage: undefined,
    resolve: steered.client?.resolve ?? (() => undefined),
    reject: steered.client?.reject ?? (() => undefined),
  }));
  queue.unshift(...entries);
}

// Internal sources are system-generated (not from external interlocutors) and
// always route to the owner conversation.
function isInternalSource(source: string): boolean {
  return source === "cli" || source === "cron" || source === "coder" || source === "upload" || source.startsWith("plugin:");
}

async function resolveTargetAgent(
  pool: pg.Pool,
  source: string | undefined,
  sender: string | undefined,
  targetAgentId: number | undefined,
  senderLabel: string | undefined,
  addressedToBot: boolean | undefined,
): Promise<RoutingResult | DroppedRouting | null> {
  const mainAgentId = getMainAgentId();

  // Agent-to-agent message: targetAgentId must be set.
  if (source === "agent") {
    if (targetAgentId === undefined) {
      return null;
    }
    const senderAgentId = sender !== undefined ? Number(sender) : undefined;
    let senderLabel = "agent";
    if (senderAgentId !== undefined) {
      const senderAgent = await loadAgent(pool, senderAgentId);
      if (senderAgent !== null) {
        senderLabel = `${senderAgent.name} (ID: ${senderAgentId})`;
      }
    }
    return {
      agentId: targetAgentId,
      senderIdentityId: undefined,
      senderAgentId,
      senderLabel,
      isMainAgent: targetAgentId === mainAgentId,
    };
  }

  // If targetAgentId is set on a non-agent source, use it directly.
  if (targetAgentId !== undefined) {
    return {
      agentId: targetAgentId,
      senderIdentityId: undefined,
      senderAgentId: undefined,
      senderLabel: source ?? "unknown",
      isMainAgent: targetAgentId === mainAgentId,
    };
  }

  // Pure CLI call: no source and no sender. Route to main agent.
  if (source === undefined && sender === undefined) {
    return {
      agentId: mainAgentId,
      senderIdentityId: undefined,
      senderAgentId: undefined,
      senderLabel: "owner",
      isMainAgent: true,
    };
  }

  // Named internal sources (cli, cron, coder, plugin:*) always go to main agent.
  if (source !== undefined && isInternalSource(source)) {
    return {
      agentId: mainAgentId,
      senderIdentityId: undefined,
      senderAgentId: undefined,
      senderLabel: source,
      isMainAgent: true,
    };
  }

  // The OpenAI-compatible API's sender is the name of the device whose token
  // matched, not an identity. A device name must never be looked up as an owner
  // identity or an allowlist entry, so this case comes before both checks.
  // The handler always supplies a name; the source is the fallback label for a
  // senderless call, which would otherwise carry no name at all.
  if (source === "openai-api") {
    return {
      agentId: mainAgentId,
      senderIdentityId: undefined,
      senderAgentId: undefined,
      senderLabel: sender ?? source,
      isMainAgent: true,
    };
  }

  // External messages require both source and sender. Drop if either is missing.
  if (source === undefined) {
    return null;
  }
  if (sender === undefined) {
    return null;
  }

  // If the sender matches the owner's configured identities, route to main agent
  // without a DB lookup.
  if (isOwnerIdentity(source, sender)) {
    return {
      agentId: mainAgentId,
      senderIdentityId: undefined,
      senderAgentId: undefined,
      senderLabel: "owner",
      isMainAgent: true,
    };
  }

  // Non-gated external sources (e.g. pendant) route directly to the main agent
  // without allowlist or interlocutor checks.
  if (getChannel(source)?.gated !== true) {
    return {
      agentId: mainAgentId,
      senderIdentityId: undefined,
      senderAgentId: undefined,
      senderLabel: source,
      isMainAgent: true,
    };
  }

  // Hard gate: sender must be in the allowlist. Owner messages bypass this
  // check above, and internal sources are handled earlier in this function.
  if (!isInAllowlist(source, sender)) {
    // The rejected-sender list is a view of people who tried to message this
    // bot, so a peer bot is never added to it. The bot route handler refuses
    // an unlisted peer before anything reaches the queue; this covers a
    // "bot" source passed in through POST /chat.
    if (source !== "bot") {
      recordRejectedSender(source, sender, senderLabel);
    }
    log.info(`[stavrobot] Dropping message from sender not in allowlist: source=${source}, sender=${sender}`);
    return null;
  }

  // Look up the sender in the interlocutor_identities table (soft gate).
  const interlocutor = await resolveInterlocutor(pool, source, sender);
  if (interlocutor === null) {
    return null;
  }

  // Mentions-only is a cost-saving measure, not a security boundary, so it sits
  // next to the interlocutor lookup rather than in the allowlist. The gate only
  // applies to channels that report that a message addresses the bot; on any
  // other source the flag would drop every message, so it has no effect there.
  if (interlocutor.mentionsOnly && getChannel(source)?.reportsMentions === true && addressedToBot !== true) {
    return { dropReason: "mentions_only" };
  }

  return {
    agentId: interlocutor.agentId,
    senderIdentityId: interlocutor.identityId,
    senderAgentId: undefined,
    senderLabel: interlocutor.displayName,
    isMainAgent: interlocutor.agentId === mainAgentId,
  };
}

// Extracts the human-readable message from a provider error string like:
// `Agent error: "400 {"type":"error","error":{"type":"...","message":"..."}}"`.
// Falls back to the raw error string if parsing fails.
export function parseProviderErrorMessage(errorMessage: string): string {
  const jsonMatch = /\d{3} (\{.+\})"?$/.exec(errorMessage);
  if (jsonMatch !== null) {
    try {
      const parsed = JSON.parse(jsonMatch[1]) as unknown;
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        "error" in parsed &&
        parsed.error !== null &&
        typeof parsed.error === "object" &&
        "message" in parsed.error &&
        typeof (parsed.error as Record<string, unknown>).message === "string"
      ) {
        return (parsed.error as Record<string, unknown>).message as string;
      }
    } catch {
      // Fall through to return the raw error message.
    }
  }
  return errorMessage;
}

async function sendErrorToSource(
  source: string | undefined,
  sender: string | undefined,
  config: Config,
  message: string,
): Promise<void> {
  // A source that is not a channel in the table, or a missing sender, sends
  // nothing.
  const channelName = toChannelName(source);
  if (channelName === undefined || sender === undefined) {
    return;
  }
  switch (channelName) {
    case "signal":
      try {
        await sendSignalMessage(sender, message);
      } catch (sendError) {
        log.error(`[stavrobot] Failed to send Signal error notification: ${sendError instanceof Error ? sendError.message : String(sendError)}`);
      }
      break;
    case "telegram":
      try {
        await sendTelegramMessage(config.telegram!.botToken, sender, message);
      } catch (sendError) {
        log.error(`[stavrobot] Failed to send Telegram error notification: ${sendError instanceof Error ? sendError.message : String(sendError)}`);
      }
      break;
    case "whatsapp":
      try {
        await sendWhatsappTextMessage(sender, message);
      } catch (sendError) {
        log.error(`[stavrobot] Failed to send WhatsApp error notification: ${sendError instanceof Error ? sendError.message : String(sendError)}`);
      }
      break;
    case "email":
      // No notice. Email has never been sent an error notification, and this
      // switch only preserves that; adding one means writing a transport here.
      break;
    case "bot":
      // No notice. The text can start a reply loop between two bots and can
      // leak internal details to another owner's bot.
      break;
    default:
      // Compile-time only: this line fails to compile when a channel is added
      // to the table without a case above. TypeScript does not narrow a
      // switched value after cases that break, so the check has to be a case of
      // its own. It is deliberately not a throw: this function runs inside
      // the catch block of processQueue, and a throw here would end the queue
      // loop with `processing` still true, so the queue would never run again.
      channelName satisfies never;
  }
}

// Forwards a subagent's final text to the main agent as an agent message, the
// same way send_agent_message does. The enqueue is deliberately not awaited:
// the main agent's turn runs behind this one in the same queue, so awaiting
// would deadlock.
function forwardSubagentFinalMessage(routing: RoutingResult, response: string): void {
  if (routing.isMainAgent) {
    return;
  }
  if (!shouldForwardSubagentFinalText(response)) {
    log.info(`[stavrobot] Subagent ${routing.agentId} has nothing to report, not forwarding.`);
    return;
  }
  log.info(`[stavrobot] Forwarding subagent ${routing.agentId} final message to main agent.`);
  void enqueueMessage(response.trim(), "agent", String(routing.agentId), undefined, getMainAgentId());
}

async function processQueue(): Promise<void> {
  processing = true;
  while (queue.length > 0) {
    const entry = queue.shift()!;
    currentEntry = entry;
    try {
      const routing = await resolveTargetAgent(queuePool!, entry.source, entry.sender, entry.targetAgentId, entry.senderLabel, entry.addressedToBot);
      if (routing === null) {
        log.warn(`[stavrobot] Dropping message: could not resolve target agent. source=${entry.source}, sender=${entry.sender}`);
        entry.resolve("");
        continue;
      }
      if ("dropReason" in routing) {
        // Deliberately quiet and text-free: a busy mentions-only group would
        // otherwise flood the log with message previews and warnings.
        log.info(`[stavrobot] Dropping message from mentions-only interlocutor: source=${entry.source}, sender=${entry.sender}`);
        entry.resolve("");
        continue;
      }
      // Logged after routing so messages dropped above never print their text.
      const preview = (entry.message ?? "").slice(0, 200);
      log.info(`[stavrobot] message in: ${entry.source} - ${entry.sender} - ${preview}`);
      // The indicator is stopped in a finally around the attempt rather than in
      // the outer catch, so it is cleared before the 30 s retry sleep instead of
      // staying on for the whole backoff.
      const stopTyping = startTypingIndicator(entry.source, entry.sender, queueConfig!, entry.participant, entry.addressedToBot);
      // handlePrompt reports the stored user message back here once it is
      // committed, so a retry can prompt that exact object instead of saving a
      // duplicate or, when the first attempt never got that far, skipping the
      // save altogether. A row saved for a different agent is unusable, because
      // a reassigned interlocutor can route the retry elsewhere.
      const recordSavedUserMessage = (savedMessage: AgentMessage): void => {
        entry.savedUserMessage = { agentId: routing.agentId, message: savedMessage };
      };
      const savedUserMessage = entry.savedUserMessage !== undefined && entry.savedUserMessage.agentId === routing.agentId
        ? entry.savedUserMessage.message
        : undefined;
      let response: string;
      try {
        // Pi drains steering "all" at once before the next model request, so
        // corrections that pile up during a tool run reach the model together.
        // Every other turn keeps Pi's default so owner steering is unchanged.
        queueAgent!.steeringMode = entry.clientSteeringHandle !== undefined ? "all" : "one-at-a-time";
        response = await handlePrompt(queueAgent!, queuePool!, entry.message, queueConfig!, routing, entry.source, entry.attachments, savedUserMessage, entry.participant, recordSteeredMessageDelivered, entry.extraTools, recordSavedUserMessage, entry.onTextDelta);
      } finally {
        stopTyping();
        // The re-queue lives here, not after the outer catch, so it runs on
        // success, abort and error alike, and before the retry sleep rather
        // than after it.
        reclaimUndeliveredSteeredMessages();
        queueAgent!.steeringMode = "one-at-a-time";
      }
      forwardSubagentFinalMessage(routing, response);
      entry.resolve(response);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      if (entry.cancelled) {
        log.info("[stavrobot] Cancelled entry ended, resolving without retrying or reporting.");
        entry.resolve("Aborted.");
      } else if (error instanceof AbortError) {
        log.info("[stavrobot] Agent was aborted, resolving cleanly.");
        entry.resolve("Aborted.");
      } else if (error instanceof AuthError) {
        log.error(`[stavrobot] Auth failure, not retrying: ${errorMessage}`);
        const loginMessage = `Authentication required. Visit ${queueConfig!.publicHostname}/login to log in.`;
        await sendErrorToSource(entry.source, entry.sender, queueConfig!, loginMessage);
        entry.resolve(loginMessage);
      } else if (error instanceof TurnProgressPersistedError) {
        // The turn already persisted assistant/toolResult messages before
        // failing. Retrying would reload them and replay every tool side
        // effect, so treat this as terminal like retry exhaustion. A wrapped
        // 401 is handled the same as the plain 401 branch below: invalidate the
        // stale credentials and prompt re-login, without retrying.
        if (errorMessage.includes("401 ")) {
          log.error(`[stavrobot] Auth failure (401) after progress was persisted, not retrying: ${errorMessage}`);
          invalidateCredentials(queueConfig!);
          const loginMessage = `Authentication required. Visit ${queueConfig!.publicHostname}/login to log in.`;
          await sendErrorToSource(entry.source, entry.sender, queueConfig!, loginMessage);
          entry.resolve(loginMessage);
        } else {
          log.error(`[stavrobot] Turn failed after progress was persisted, not retrying: ${errorMessage}`);
          const userMessage = `Something went wrong: ${parseProviderErrorMessage(errorMessage)}`;
          await sendErrorToSource(entry.source, entry.sender, queueConfig!, userMessage);
          entry.resolve(userMessage);
        }
      } else if (errorMessage.includes("401 ")) {
        log.error(`[stavrobot] Auth failure (401), not retrying: ${errorMessage}`);
        invalidateCredentials(queueConfig!);
        const loginMessage = `Authentication required. Visit ${queueConfig!.publicHostname}/login to log in.`;
        await sendErrorToSource(entry.source, entry.sender, queueConfig!, loginMessage);
        entry.resolve(loginMessage);
      } else if (errorMessage.includes("400 {")) {
        log.error(`[stavrobot] Non-retryable API error (400 client error), not retrying: ${errorMessage}`);
        const userMessage = `Something went wrong: ${parseProviderErrorMessage(errorMessage)}`;
        await sendErrorToSource(entry.source, entry.sender, queueConfig!, userMessage);
        entry.resolve(userMessage);
      } else if (entry.retries < MAX_RETRIES) {
        const attempt = entry.retries + 1;
        log.info(`[stavrobot] Message failed (attempt ${attempt}/${MAX_RETRIES + 1}), retrying in ${RETRY_DELAY_MS / 1000}s: ${errorMessage}`);
        await sleep(RETRY_DELAY_MS);
        queue.push({ ...entry, retries: attempt });
      } else {
        log.error(`[stavrobot] Message failed after ${MAX_RETRIES + 1} attempts, giving up: ${errorMessage}`);
        const userMessage = `Something went wrong: ${parseProviderErrorMessage(errorMessage)}`;
        await sendErrorToSource(entry.source, entry.sender, queueConfig!, userMessage);
        entry.resolve(userMessage);
      }
    } finally {
      currentEntry = undefined;
    }
  }
  processing = false;
}

export function enqueueMessage(
  message: string | undefined,
  source?: string,
  sender?: string,
  attachments?: FileAttachment[],
  targetAgentId?: number,
  participant?: Participant,
  senderLabel?: string,
  addressedToBot?: boolean,
  extraTools?: AgentTool[],
  onTextDelta?: TextDeltaCallback,
  clientSteeringHandle?: ClientSteeringHandle,
): Promise<string> {
  // Recorded before the /stop and steering paths, which return without queueing
  // anything, so every message from the owner counts, whatever it says.
  recordOwnerChannel(source, sender);

  // The secret of an approval link must never travel towards the agent, so it is
  // taken out here, before the text is steered into a running turn or queued.
  // Both paths take this one text.
  if (message !== undefined) {
    message = redactApprovalLinks(message);
  }

  const isStopText = message !== undefined && message.trim().toLowerCase() === "/stop";
  // Agent-to-agent messages are data, not owner commands, so a subagent that
  // happens to reply "/stop" must be delivered literally instead of aborting.
  // Only the owner may stop a turn either: this check runs before routing and
  // before the Signal allowlist, so accepting /stop from anyone would let an
  // arbitrary external sender abort the main agent's running turn.
  const isOwnerStop =
    source !== "agent" &&
    isStopText &&
    (isInteractiveOwnerMessage(source, sender) ||
      (participant !== undefined && source !== undefined && isOwnerIdentity(source, participant.id)));
  if (isOwnerStop) {
    if (processing) {
      log.info("[stavrobot] /stop received, aborting running agent.");
      queueAgent!.abort();
    } else {
      log.info("[stavrobot] /stop received but agent is idle, no-op.");
    }
    return Promise.resolve("Aborted.");
  }

  // A steered message carries text only, so a message with attachments must take
  // the queue path, where handlePrompt receives the attachments, instead of being
  // injected into the running turn and losing its files.
  //
  // Extra tools are bound to handlePrompt's single call for this message, and the
  // steering path never reaches it, so a message with extra tools must be queued
  // as its own turn or the tools would be silently lost.
  //
  // Steering also requires a Pi run to actually be streaming. Without that check
  // `processing` stays true while no run exists, and the steer would sit in Pi's
  // queue until some later conversation's prompt drained it.
  const hasAttachments = attachments !== undefined && attachments.length > 0;
  const hasExtraTools = extraTools !== undefined && extraTools.length > 0;
  if (processing && queueAgent!.state.isStreaming && message !== undefined && !hasAttachments && !hasExtraTools && isCurrentEntryOwnerConversation() && isInteractiveOwnerMessage(source, sender)) {
    const formatted = formatUserMessage(message, source, "owner");
    const agentMessage: AgentMessage = {
      role: "user",
      content: [{ type: "text", text: formatted }],
      timestamp: Date.now(),
    };
    steeredMessages.push({ text: message, source, sender, participant, client: undefined });
    queueAgent!.steer(agentMessage);
    log.info(`[stavrobot] Steering agent with message from ${source ?? "cli"}.`);
    return Promise.resolve("Message received, steering the current request.");
  }

  // OpenAI API clients opt in to steering with a request header, so only an
  // opted-in request whose device matches the opted-in turn it would join may
  // steer. The running request must still be connected: if its client is gone
  // nobody would see the correction applied, so the message takes the normal
  // queue path instead.
  if (
    clientSteeringHandle !== undefined &&
    sender !== undefined &&
    message !== undefined &&
    processing &&
    queueAgent!.state.isStreaming &&
    !hasAttachments &&
    !hasExtraTools &&
    source === "openai-api" &&
    currentEntry !== undefined &&
    currentEntry.clientSteeringHandle !== undefined &&
    !currentEntry.cancelled &&
    currentEntry.source === "openai-api" &&
    currentEntry.sender === sender &&
    currentEntry.clientSteeringHandle.isOpen()
  ) {
    const formatted = formatUserMessage(message, "openai-api", sender);
    const agentMessage: AgentMessage = {
      role: "user",
      content: [{ type: "text", text: formatted }],
      timestamp: Date.now(),
    };
    const steeredText = message;
    const steeredSender = sender;
    const steeredHandle = clientSteeringHandle;
    const promise = new Promise<string>((resolve, reject) => {
      steeredMessages.push({
        text: steeredText,
        source,
        sender: steeredSender,
        participant,
        client: { handle: steeredHandle, onTextDelta, resolve, reject },
      });
    });
    queueAgent!.steer(agentMessage);
    log.info(`[stavrobot] Steering OpenAI API turn with correction from ${sender}.`);
    return promise;
  }

  return new Promise<string>((resolve, reject) => {
    queue.push({ message, source, sender, attachments, extraTools, onTextDelta, targetAgentId, participant, senderLabel, addressedToBot, clientSteeringHandle, cancelled: false, retries: 0, savedUserMessage: undefined, resolve, reject });
    if (!processing) {
      void processQueue();
    }
  });
}

export function stopClientRequest(targetStreamId: string, deviceName: string): "stopped" | "stop_ignored" {
  const entry = currentEntry;
  if (
    entry === undefined ||
    entry.clientSteeringHandle === undefined ||
    entry.source !== "openai-api" ||
    entry.sender !== deviceName ||
    entry.clientSteeringHandle.streamId !== targetStreamId ||
    !entry.clientSteeringHandle.isOpen() ||
    entry.cancelled ||
    !queueAgent!.state.isStreaming
  ) {
    return "stop_ignored";
  }
  entry.cancelled = true;
  queueAgent!.abort();
  queueAgent!.clearSteeringQueue();
  const undelivered = steeredMessages.slice(deliveredSteeredMessageCount);
  const keptUndelivered: SteeredMessage[] = [];
  for (const steered of undelivered) {
    if (steered.client !== undefined) {
      steered.client.handle.onStopped();
      steered.client.resolve("Aborted.");
    } else {
      keptUndelivered.push(steered);
    }
  }
  steeredMessages = [...steeredMessages.slice(0, deliveredSteeredMessageCount), ...keptUndelivered];
  entry.clientSteeringHandle.onStopped();
  log.info(`[stavrobot] Stopped OpenAI API stream ${targetStreamId} for client ${deviceName}.`);
  return "stopped";
}
