import crypto, { timingSafeEqual } from "crypto";
import fs from "fs";
import type { ChannelName } from "./channels.js";
import { log } from "./log.js";

const APPROVALS_PATH = process.env.APPROVALS_PATH ?? "approvals.json";

const ONCE_GRANT_LIFETIME_MS = 10 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
// How long a notification to the owner may take before it counts as failed.
const NOTIFICATION_DEADLINE_MS = 30 * 1000;

// The secret of a pending request is a fixed number of characters drawn
// uniformly at random from the base58 alphabet, with crypto.randomInt picking
// each one. Ten characters are about 58 bits. That is far less than a random
// 32-byte value, and still enough: the secret cannot be worked out offline, so
// the only way to guess it is to send guesses online. Each guess is checked
// against every pending request at once, whether it reaches
// /api/approvals/request or /api/approvals/approve, so one guess is one try
// against all pending secrets and not one try per request. A wrong guess
// approves nothing. A short secret
// keeps the approval link, which the owner may have to type or copy, short.
// The alphabet leaves out 0, O, I and l, which are easy to confuse when read.
const SECRET_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const SECRET_LENGTH = 10;

export type ApprovalDuration = "once" | "hour" | "day" | "always";

const DURATIONS: readonly ApprovalDuration[] = ["once", "hour", "day", "always"];

// The HTTP handlers check the duration with this before approving, so a bad
// value is answered as a bad request rather than as the exception approve throws.
export function isApprovalDuration(value: unknown): value is ApprovalDuration {
  return typeof value === "string" && DURATIONS.includes(value as ApprovalDuration);
}

export interface ApprovalGrant {
  id: string;
  plugin: string;
  tool: string;
  // The name of the manifest parameter the approval is scoped to, or null for a
  // whole-tool grant.
  parameter: string | null;
  // The exact value of the scope parameter, or null for a whole-tool grant.
  scope: string | null;
  // Stored apart from the expiry time because a whole-tool call whose parameters
  // are JSON null would otherwise be indistinguishable from a grant for any call.
  duration: ApprovalDuration;
  // Epoch milliseconds, or null for a grant that never expires.
  expiresAt: number | null;
  // The parameters of the approved call. Only a "once" grant holds them.
  parameters: unknown | null;
}

// Where a gated call came from: the agent's run_plugin_tool or a script's run.
// A script repeats the call itself, so approving a script's call must not ask
// the agent to call the tool again.
export type ApprovalOrigin =
  | { kind: "agent" }
  | { kind: "script"; scriptName: string };

// A pending request as everything but the notification sees it. It has no
// secret, so it can be listed on the approvals page and shown to the owner
// without giving away what approves the call.
export interface PendingApprovalRequest {
  id: string;
  plugin: string;
  tool: string;
  // The name of the manifest parameter the approval is scoped to, or null for a
  // whole-tool approval.
  parameter: string | null;
  scope: string | null;
  parameters: unknown;
  agentId: number;
  origin: ApprovalOrigin;
  createdAt: number;
}

// A pending request as the notification gets it. The secret is the only thing
// that lets the owner approve the call on the web: a page the agent published
// runs on the same origin as the approvals page and with the owner's login, so
// it could call every authenticated route as the owner if the request id were
// enough. The secret must therefore leave the process only inside the link of
// the notification. It is never listed, never logged and never written to the
// agent.
export interface NotifiedApprovalRequest extends PendingApprovalRequest {
  secret: string;
}

// A pending request as the approval check keeps it. The notification state is
// kept here, apart from NotifiedApprovalRequest, so that nothing but the check
// needs to know about it.
interface PendingRequest extends NotifiedApprovalRequest {
  // Resolves to the decision the call that made the request got, once the
  // owner has been notified or that has failed. A repeated identical call
  // awaits it, so it is told to wait only after the notification has in fact
  // been sent, and gets the same decision as the first call. Null between
  // adding the request and starting its notification, which no other call
  // can observe because both happen in one synchronous step.
  settlement: Promise<ApprovalDecision> | null;
}

// How a channel is named in the text the agent reads. The peer bot is never
// the owner, so it has no entry: chooseOwnerChannel never names it.
const CHANNEL_LABELS: Partial<Record<ChannelName, string>> = { telegram: "Telegram", signal: "Signal", whatsapp: "WhatsApp", email: "email" };

export type ApprovalDecision =
  | { outcome: "run" }
  | { outcome: "wait"; text: string }
  | { outcome: "other_call"; text: string }
  // The call was refused, or the owner could not be asked. The text is a tool error.
  | { outcome: "error"; text: string };

export type ApproveResult =
  | { approved: true; grant: ApprovalGrant }
  | { approved: false; reason: "not_pending" };

export type RevokeResult = { revoked: true } | { revoked: false; reason: "not_found" };

// The queue module is not imported here, because queue -> agent ->
// plugin-tools -> approvals -> queue is a cycle. index.ts registers these two
// functions at startup instead.
export type ApprovalMessageSender = (message: string, targetAgentId: number) => Promise<unknown>;
// Returns the channel the request was sent on, or throws when the owner could
// not be asked.
export type ApprovalNotifier = (request: NotifiedApprovalRequest) => Promise<ChannelName>;

let messageSender: ApprovalMessageSender | undefined;
let notifier: ApprovalNotifier | undefined;

// Pending requests are kept in memory only, so a restart forgets them and the
// agent has to ask again.
const pendingRequests: PendingRequest[] = [];

export function registerApprovalMessageSender(sender: ApprovalMessageSender): void {
  messageSender = sender;
}

export function registerApprovalNotifier(newNotifier: ApprovalNotifier): void {
  notifier = newNotifier;
}

// The secret is left out by naming every other field: a copy of the whole
// object would hand the secret to the approvals page and to every test.
function publicRequest(request: PendingRequest): PendingApprovalRequest {
  return {
    id: request.id,
    plugin: request.plugin,
    tool: request.tool,
    parameter: request.parameter,
    scope: request.scope,
    parameters: request.parameters,
    agentId: request.agentId,
    origin: request.origin,
    createdAt: request.createdAt,
  };
}

export function listPendingApprovalRequests(): PendingApprovalRequest[] {
  return pendingRequests.map(publicRequest);
}

// Finds the pending request a secret belongs to, for the approvals page to show
// that one call. Returns the request without its secret.
export function findPendingApprovalRequest(secret: string): PendingApprovalRequest | null {
  const request = pendingRequests.find((candidate) => secretMatches(candidate, secret));
  if (request === undefined) {
    return null;
  }
  return publicRequest(request);
}

export function listApprovalGrants(): ApprovalGrant[] {
  const now = Date.now();
  return readGrants().filter((grant) => grant.expiresAt === null || grant.expiresAt > now);
}

function randomId(): string {
  return crypto.randomBytes(16).toString("hex");
}

function randomSecret(): string {
  return Array.from({ length: SECRET_LENGTH }, () => SECRET_ALPHABET[crypto.randomInt(SECRET_ALPHABET.length)] as string).join("");
}

// The secret is compared in constant time. A wrong length is answered as "no
// match" before the comparison, because timingSafeEqual throws on buffers of
// different lengths; the length of a secret is fixed, so that answer tells
// nothing that is not already known.
function secretMatches(request: PendingRequest, candidate: string): boolean {
  const given = Buffer.from(candidate, "utf-8");
  const expected = Buffer.from(request.secret, "utf-8");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// Removes the secret from a text that is about to be logged or sent to the
// agent. A transport's error message may echo the message it could not send,
// and that message holds the link with the secret.
function withoutSecret(text: string, secret: string): string {
  return text.split(secret).join("[secret]");
}

function isExpired(grant: ApprovalGrant, now: number): boolean {
  return grant.expiresAt !== null && grant.expiresAt <= now;
}

// Two parameter objects describe the same call whatever their key order, so
// keys are sorted at every depth before the two are compared.
function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (typeof value === "object" && value !== null) {
    // A plain object takes an assignment to "__proto__" as a change of its
    // prototype instead of a key, so that key would be missing from the sorted
    // form and two different calls would compare equal. A null-prototype object
    // holds it as an ordinary key.
    const sorted: Record<string, unknown> = Object.create(null);
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record).sort()) {
      sorted[key] = sortKeys(record[key]);
    }
    return sorted;
  }
  return value;
}

// The file is read on every check so a hand edit takes effect at once. A
// missing file means no grants. A file that cannot be parsed throws, so the
// call fails instead of running.
function readGrants(): ApprovalGrant[] {
  if (!fs.existsSync(APPROVALS_PATH)) {
    return [];
  }
  const content = fs.readFileSync(APPROVALS_PATH, "utf-8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(content) as unknown;
  } catch (error) {
    // JSON.parse names neither the file nor the reason it was read, and the
    // error reaches the owner only through the failed agent turn.
    throw new Error(`${APPROVALS_PATH} is not valid JSON, so no approval can be checked: ${error instanceof Error ? error.message : String(error)}`);
  }
  return validateGrantsFile(parsed);
}

// Every field is validated strictly. Treating a damaged grant as absent would
// be safe for that one grant, but a grant that is read as something other than
// what the owner wrote (for example a "once" grant read as an unlimited one)
// would not be.
function validateGrantsFile(value: unknown): ApprovalGrant[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${APPROVALS_PATH} must hold a JSON object`);
  }
  const grants = (value as Record<string, unknown>)["grants"];
  if (!Array.isArray(grants)) {
    throw new Error(`${APPROVALS_PATH}: "grants" must be an array`);
  }
  return grants.map(validateGrant);
}

function validateGrant(value: unknown, index: number): ApprovalGrant {
  const where = `${APPROVALS_PATH}: grant ${index}`;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${where} must be an object`);
  }
  const grant = value as Record<string, unknown>;
  if (typeof grant["id"] !== "string") {
    throw new Error(`${where}: "id" must be a string`);
  }
  if (typeof grant["plugin"] !== "string") {
    throw new Error(`${where}: "plugin" must be a string`);
  }
  if (typeof grant["tool"] !== "string") {
    throw new Error(`${where}: "tool" must be a string`);
  }
  if (grant["parameter"] !== null && typeof grant["parameter"] !== "string") {
    throw new Error(`${where}: "parameter" must be a string or null`);
  }
  if (grant["scope"] !== null && typeof grant["scope"] !== "string") {
    throw new Error(`${where}: "scope" must be a string or null`);
  }
  // A grant is scoped to a parameter's value or covers the whole tool; there is
  // no third kind, so a file that names a parameter without a value (or the
  // other way round) describes something approve() could not have written.
  if ((grant["parameter"] === null) !== (grant["scope"] === null)) {
    throw new Error(`${where}: "parameter" and "scope" must both be null or both be set`);
  }
  const duration = grant["duration"];
  if (typeof duration !== "string" || !DURATIONS.includes(duration as ApprovalDuration)) {
    throw new Error(`${where}: "duration" must be one of ${DURATIONS.join(", ")}`);
  }
  const expiresAt = grant["expiresAt"];
  if (expiresAt !== null && typeof expiresAt !== "number") {
    throw new Error(`${where}: "expiresAt" must be a number or null`);
  }
  // Only "always" never expires. A timed grant read without an expiry time, or
  // with one that is not a finite number (JSON has no way to write NaN or
  // Infinity, so such a value can only come from a damaged file), would never
  // be found expired and would last as long as an "always" grant.
  if (duration === "always" ? expiresAt !== null : typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) {
    throw new Error(`${where}: "expiresAt" must be ${duration === "always" ? "null for an \"always\" grant" : "a finite number for a grant that expires"}`);
  }
  if (duration === "once" && !("parameters" in grant)) {
    throw new Error(`${where}: a "once" grant must hold "parameters"`);
  }
  if (duration !== "once" && grant["parameters"] !== undefined && grant["parameters"] !== null) {
    throw new Error(`${where}: only a "once" grant may hold "parameters"`);
  }
  return {
    id: grant["id"],
    plugin: grant["plugin"],
    tool: grant["tool"],
    parameter: grant["parameter"] as string | null,
    scope: grant["scope"] as string | null,
    duration: duration as ApprovalDuration,
    expiresAt: expiresAt as number | null,
    parameters: duration === "once" ? grant["parameters"] : null,
  };
}

// Expired grants are dropped here rather than by a timer, so the file is only
// rewritten when it changes anyway. The rename is what makes the write atomic:
// a reader sees either the old file or the new one, never a half-written one.
function writeGrants(grants: ApprovalGrant[]): void {
  const now = Date.now();
  const live = grants.filter((grant) => !isExpired(grant, now));
  const temporaryPath = `${APPROVALS_PATH}.tmp-${randomId()}`;
  fs.writeFileSync(temporaryPath, JSON.stringify({ grants: live }, null, 2) + "\n");
  fs.renameSync(temporaryPath, APPROVALS_PATH);
}

// The scope parameter's name is part of what a grant covers. The owner approved
// calls grouped by that parameter, so a grant must not cover the tool once its
// manifest names another parameter, nor a scoped tool when it was given for the
// whole tool, or the other way round.
function findGrant(grants: ApprovalGrant[], plugin: string, tool: string, parameter: string | null, scope: string | null, parameters: unknown): ApprovalGrant | undefined {
  const now = Date.now();
  const canonicalParameters = canonicalJson(parameters);
  return grants.find(
    (grant) =>
      grant.plugin === plugin &&
      grant.tool === tool &&
      grant.parameter === parameter &&
      grant.scope === scope &&
      !isExpired(grant, now) &&
      (grant.duration !== "once" || canonicalJson(grant.parameters) === canonicalParameters),
  );
}

interface ApprovalScope {
  parameter: string | null;
  scope: string | null;
}

function scopePhrase(request: ApprovalScope): string {
  return request.parameter === null ? "" : ` for ${request.parameter} "${request.scope}"`;
}

function waitText(request: ApprovalScope, firstLine: string, lastLine: string): string {
  const phrase = scopePhrase(request);
  return [
    firstLine,
    "This is a wait, not a refusal.",
    `- Do not call this tool again${phrase} until you get the approval message.`,
    "- Do not try to do this task in another way.",
    "- End your turn now. Tell the person who asked that you are waiting for the owner's approval.",
    lastLine,
  ].join("\n");
}

function newRequestText(request: ApprovalScope, channel: ChannelName): string {
  return waitText(
    request,
    `Not run yet. This call needs the owner's approval, and the owner has been asked on ${CHANNEL_LABELS[channel]}.`,
    "When the owner approves, you will get a message. Then make the same call again with the same parameters.",
  );
}

// The approval the agent will get is for the call that is already waiting, not
// for this one. That approval cannot let this call through unless it covers any
// call for the scope, so repeating this call is safe and is the only way to
// have it run.
function otherCallText(request: ApprovalScope): string {
  const waitingFor = request.parameter === null ? "A different call of this tool" : `A different call${scopePhrase(request)}`;
  return waitText(
    request,
    `Not run yet. ${waitingFor} is already waiting for the owner's approval. This call was not shown to the owner.`,
    "When the owner approves, you will get a message. Then make this call again with the same parameters.",
  );
}

export interface ApprovalCheck {
  // The agent the call belongs to. It is passed explicitly because a script can
  // call a tool from an HTTP handler outside any agent turn, where there is no
  // current turn context to take it from.
  agentId: number;
  // Where the call came from. Required like agentId so a caller cannot forget
  // it and get the agent-directed approval message for a script's call.
  origin: ApprovalOrigin;
  plugin: string;
  tool: string;
  // The raw "approval" field of the tool manifest.
  approval: unknown;
  // The names of the parameters the tool manifest declares.
  declaredParameters: string[];
  // True when one of the declared parameters has type "file".
  declaresFileParameter: boolean;
  // The parameters exactly as the agent sent them, before any file parameter
  // is resolved, because this is what the agent must send again.
  parameters: unknown;
}

// Decides whether one call of a tool that has an "approval" field may run.
// Only "run" lets the call reach plugin-runner.
export async function checkApproval(check: ApprovalCheck): Promise<ApprovalDecision> {
  const parameter = readScopeParameter(check);
  if (parameter instanceof Error) {
    return { outcome: "error", text: `Error: tool "${check.tool}" (plugin "${check.plugin}") was not run: ${parameter.message}` };
  }
  // The approval is for the call as it was shown to the owner, and that call
  // holds the path of a file parameter. The file itself is read again when the
  // tool runs, and the agent can rewrite it in between, so the tool would run
  // with content the owner never saw. Until the file can be part of what is
  // approved, such a tool is refused.
  if (check.declaresFileParameter) {
    return {
      outcome: "error",
      text:
        `Error: tool "${check.tool}" (plugin "${check.plugin}") was not run: its "approval" field cannot be used yet, because the tool has a "file" parameter and approvals do not support file parameters yet.`,
    };
  }

  let scope: string | null = null;
  if (parameter !== null) {
    const value = readScopeValue(check.parameters, parameter);
    if (value instanceof Error) {
      return { outcome: "error", text: `Error: tool "${check.tool}" (plugin "${check.plugin}") was not run: ${value.message}` };
    }
    scope = value;
  }

  // A "once" grant is spent here, before the call is made, whether or not the
  // run then succeeds. A failed run must not be able to reuse the approval.
  const grants = readGrants();
  const grant = findGrant(grants, check.plugin, check.tool, parameter, scope, check.parameters);
  if (grant !== undefined) {
    if (grant.duration === "once") {
      writeGrants(grants.filter((candidate) => candidate.id !== grant.id));
    }
    log.info(`[stavrobot] approvals: '${check.plugin}/${check.tool}' allowed by ${grant.duration} grant ${grant.id}`);
    return { outcome: "run" };
  }

  // The scope parameter's name is part of what a request covers, as it is for
  // a grant. A request made before the manifest changed its approval parameter
  // must not block the scope that the tool has now.
  const existing = pendingRequests.find(
    (request) => request.plugin === check.plugin && request.tool === check.tool && request.parameter === parameter && request.scope === scope,
  );
  if (existing !== undefined) {
    if (canonicalJson(existing.parameters) === canonicalJson(check.parameters)) {
      log.info(`[stavrobot] approvals: '${check.plugin}/${check.tool}' is still waiting on request ${existing.id}`);
      if (existing.settlement === null) {
        throw new Error(`Pending request ${existing.id} has no notification to settle.`);
      }
      // The first call may still be notifying the owner. Answering now would
      // tell the agent to wait for an approval that cannot come if that
      // notification then fails, so the same decision is awaited instead.
      return existing.settlement;
    }
    log.info(`[stavrobot] approvals: '${check.plugin}/${check.tool}' called with other parameters while request ${existing.id} is pending`);
    return { outcome: "other_call", text: otherCallText(existing) };
  }

  const request: PendingRequest = {
    id: randomId(),
    secret: randomSecret(),
    plugin: check.plugin,
    tool: check.tool,
    parameter,
    scope,
    parameters: check.parameters,
    agentId: check.agentId,
    origin: check.origin,
    createdAt: Date.now(),
    settlement: null,
  };
  // The request is on the list before its notification starts, so that the
  // owner can approve it on the page while it is being sent.
  pendingRequests.push(request);
  log.info(`[stavrobot] approvals: new request ${request.id} for '${check.plugin}/${check.tool}' (agent ${request.agentId})`);
  request.settlement = settleNotification(check, request);
  return request.settlement;
}

// Notifies the owner of a request and resolves to the decision for the call
// that made it.
async function settleNotification(check: ApprovalCheck, request: PendingRequest): Promise<ApprovalDecision> {
  // Without a notifier the secret never leaves the process, so the owner
  // could not approve the request and it would block the scope. That only
  // happens when startup did not register one, so it is handled like a failed
  // notification.
  if (notifier === undefined) {
    return notificationFailed(check, request, new Error("no approval notifier is registered"));
  }

  // The check runs inside the agent's turn, and the queue runs one turn at a
  // time, so a transport that never answers would hold every other message.
  // A notification slower than this counts as failed.
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const expired = new Promise<never>((_resolve, reject) => {
      deadline = setTimeout(() => reject(new Error(`the notification did not finish within ${NOTIFICATION_DEADLINE_MS / 1000} seconds`)), NOTIFICATION_DEADLINE_MS);
    });
    const channel = await Promise.race([notifier(request), expired]);
    return { outcome: "wait", text: newRequestText(request, channel) };
  } catch (error) {
    return notificationFailed(check, request, error);
  } finally {
    clearTimeout(deadline);
  }
}

// The request is dropped so that the next call asks the owner again. It is
// looked up by identity and only removed when still pending: while the
// notification was being sent the owner may already have approved the
// request on the page, which took it off the list, and removing by position
// would then drop another agent's request.
function notificationFailed(check: ApprovalCheck, request: PendingRequest, error: unknown): ApprovalDecision {
  const index = pendingRequests.indexOf(request);
  if (index === -1) {
    // approve() is what takes a request off the list while its notification
    // is still being sent, and it has already told the agent to call again.
    // The notification did not return, so no channel can be named.
    log.info(`[stavrobot] approvals: request ${request.id} stopped pending while its notification was being sent`);
    return {
      outcome: "wait",
      text: waitText(
        request,
        "Not run yet. This call needs the owner's approval.",
        "When the owner approves, you will get a message. Then make the same call again with the same parameters.",
      ),
    };
  }
  pendingRequests.splice(index, 1);
  const reason = withoutSecret(error instanceof Error ? error.message : String(error), request.secret);
  log.error(`[stavrobot] approvals: owner not notified about request ${request.id}, request dropped: ${reason}`);
  return {
    outcome: "error",
    text:
      `Error: tool "${check.tool}" (plugin "${check.plugin}") needs the owner's approval, but the owner could not be asked: ${reason}. ` +
      "The call was not run and the approval request was dropped, so calling the tool again asks the owner again.",
  };
}

// Returns the name of the parameter the approval is scoped to, null for a
// whole-tool approval, or an Error when the "approval" field is malformed. A
// malformed field must refuse the call: guessing its meaning could turn a
// narrowly scoped approval into one for the whole tool.
function readScopeParameter(check: ApprovalCheck): string | null | Error {
  const prefix = `its "approval" field is malformed`;
  if (typeof check.approval !== "object" || check.approval === null || Array.isArray(check.approval)) {
    return new Error(`${prefix} (it must be an object).`);
  }
  const approval = check.approval as Record<string, unknown>;
  const unknownKey = Object.keys(approval).find((key) => key !== "parameter");
  if (unknownKey !== undefined) {
    return new Error(`${prefix} ("${unknownKey}" is not a known key).`);
  }
  const parameter = approval["parameter"];
  if (parameter === undefined) {
    return null;
  }
  if (typeof parameter !== "string") {
    return new Error(`${prefix} ("parameter" must be a string).`);
  }
  if (!check.declaredParameters.includes(parameter)) {
    return new Error(`${prefix} ("${parameter}" is not a parameter of the tool).`);
  }
  return parameter;
}

function readScopeValue(parameters: unknown, parameter: string): string | Error {
  if (typeof parameters !== "object" || parameters === null || Array.isArray(parameters)) {
    return new Error(`the call has no parameters, so "${parameter}" is missing.`);
  }
  const value = (parameters as Record<string, unknown>)[parameter];
  if (typeof value !== "string") {
    return new Error(`"${parameter}" must be a string, because the owner's approval is scoped to its exact value.`);
  }
  return value;
}

function describeCoverage(request: Pick<PendingApprovalRequest, "scope" | "parameter">, duration: ApprovalDuration): string {
  const scoped = request.parameter === null ? "any call of this tool" : `any call${scopePhrase(request)}`;
  const period = duration === "hour" ? ", for 1 hour" : duration === "day" ? ", for 1 day" : ", with no expiry";
  return duration === "once"
    ? "this exact call once, and is valid for 10 minutes."
    : `${scoped}${period}.`;
}

function approvedMessage(
  request: Pick<PendingApprovalRequest, "tool" | "plugin" | "parameter" | "scope" | "parameters" | "origin">,
  duration: ApprovalDuration,
): string {
  const coverage = `The owner approved tool "${request.tool}" (plugin "${request.plugin}"). This approval covers ${describeCoverage(request, duration)}`;
  if (request.origin.kind === "script") {
    return (
      `${coverage}\n` +
      `The call was made by script "${request.origin.scriptName}". Do not make this call yourself: the script makes it on its next run. ` +
      "If you were testing the script with manage_scripts run, you can run it again now."
    );
  }
  return (
    `${coverage}\n` +
    "Make the call again now with exactly these parameters:\n" +
    `${JSON.stringify(request.parameters, null, 2)}\n` +
    "Then continue the task that was waiting."
  );
}

// The two ways to approve are two functions, so that a handler for one path
// cannot reach the other by mistake. The request id is known to the agent: the
// approvals page lists it, and a page the agent published can read that list as
// the owner. An approval by id is therefore accepted only from the Telegram
// callback, which proves that the owner tapped a button in the owner's own
// private chat. The web path takes the secret instead, which reaches the owner
// only in the notification.

export async function approve(requestId: string, duration: ApprovalDuration): Promise<ApproveResult> {
  checkDuration(duration);
  const index = pendingRequests.findIndex((request) => request.id === requestId);
  if (index === -1) {
    log.info(`[stavrobot] approvals: approve called for request ${requestId}, which is not pending`);
    return { approved: false, reason: "not_pending" };
  }
  return approvePending(index, duration);
}

export async function approveWithSecret(secret: string, duration: ApprovalDuration): Promise<ApproveResult> {
  checkDuration(duration);
  // Every pending request is compared, so the time taken does not show how close
  // a wrong secret is to the right one. A wrong secret is never logged, because
  // a log line must not hold a secret that is close to the right one either.
  const index = pendingRequests.findIndex((request) => secretMatches(request, secret));
  if (index === -1) {
    log.info("[stavrobot] approvals: approve called with a secret that matches no pending request");
    return { approved: false, reason: "not_pending" };
  }
  return approvePending(index, duration);
}

// The Telegram callback parses the duration from untrusted data, so it is
// checked again here, before anything is looked up or written.
function checkDuration(duration: ApprovalDuration): void {
  if (!DURATIONS.includes(duration)) {
    throw new Error(`Unknown approval duration "${duration}".`);
  }
}

async function approvePending(index: number, duration: ApprovalDuration): Promise<ApproveResult> {
  // Checked before anything changes, so a missing registration cannot leave a
  // grant written and the agent never told about it.
  if (messageSender === undefined) {
    throw new Error("No approval message sender is registered; call registerApprovalMessageSender at startup.");
  }
  // The grant is written before the request leaves the pending list, so a
  // write that fails leaves the request waiting: the owner can then approve
  // it again once the file can be written.
  const request = pendingRequests[index];

  const now = Date.now();
  const grant: ApprovalGrant = {
    id: randomId(),
    plugin: request.plugin,
    tool: request.tool,
    parameter: request.parameter,
    scope: request.scope,
    duration,
    expiresAt:
      duration === "once" ? now + ONCE_GRANT_LIFETIME_MS : duration === "hour" ? now + HOUR_MS : duration === "day" ? now + DAY_MS : null,
    parameters: duration === "once" ? request.parameters : null,
  };
  writeGrants([...readGrants(), grant]);
  pendingRequests.splice(index, 1);
  log.info(`[stavrobot] approvals: request ${request.id} approved as ${duration} grant ${grant.id}`);

  // The message holds the call and what the approval covers, and nothing about
  // how the owner approved it, so the secret never reaches the agent.
  const message = approvedMessage(request, duration);
  // The agent's turn runs on the queue, which may be busy with the request that
  // is being approved right now, so the caller must not wait for the turn.
  void messageSender(message, request.agentId).catch((error: unknown) => {
    log.error(`[stavrobot] approvals: approval message for grant ${grant.id} was not delivered: ${error instanceof Error ? error.message : String(error)}`);
  });
  return { approved: true, grant };
}

export function revoke(grantId: string): RevokeResult {
  const grants = readGrants();
  if (!grants.some((grant) => grant.id === grantId)) {
    return { revoked: false, reason: "not_found" };
  }
  writeGrants(grants.filter((grant) => grant.id !== grantId));
  log.info(`[stavrobot] approvals: grant ${grantId} revoked`);
  return { revoked: true };
}

// Called when a plugin is installed or removed through the app. The grants the
// owner gave belong to the plugin they saw, and a plugin that is installed later
// under the same name is different code, so it starts with none. A pending
// request for the name is dropped for the same reason.
export function deletePluginApprovals(plugin: string): void {
  for (let index = pendingRequests.length - 1; index >= 0; index--) {
    if (pendingRequests[index].plugin === plugin) {
      pendingRequests.splice(index, 1);
    }
  }
  const grants = readGrants();
  if (grants.some((grant) => grant.plugin === plugin)) {
    writeGrants(grants.filter((grant) => grant.plugin !== plugin));
  }
  log.info(`[stavrobot] approvals: grants and pending requests of plugin '${plugin}' deleted`);
}
