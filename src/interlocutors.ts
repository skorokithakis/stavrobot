import pg from "pg";
import { Type } from "@earendil-works/pi-ai";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { getOwnerInterlocutorId } from "./database.js";
import { encodeToToon } from "./toon.js";
import { log } from "./log.js";
import { toolError, toolSuccess } from "./tool-result.js";

const HELP_TEXT = `manage_interlocutors tool — full documentation

Actions:

help — Show this documentation.

create — Create a new interlocutor.
  display_name (required): Human-readable name. Must be unique.
  agent_id (optional): ID of the agent that handles inbound messages from this interlocutor. Required unless enabled is false.
  enabled (optional): Boolean. Whether the interlocutor is enabled. Defaults to true. An enabled interlocutor must have an agent_id.
  mentions_only (optional): Boolean. Only act on messages that address the bot. Defaults to false.
  service (optional): Channel name, e.g. "signal", "telegram", "email", or "bot".
  identifier (optional): Channel-native ID, e.g. a Signal phone number or UUID, a
    Telegram chat or group ID, a Signal group ID, or an email address. For the service "bot"
    (another owner's Stavrobot), the identifier is the host name of that bot, e.g. "bot.example.com".
  If service and identifier are provided, the identity is created along with the interlocutor.
  Both must be present or both absent.
  Returns the created interlocutor record.

update — Update an existing interlocutor's fields. Only provided fields are updated. Refuses to modify the owner record.
  id (required): Interlocutor ID.
  display_name (optional): New display name.
  agent_id (optional): New agent assignment. Use 0 to clear the agent assignment (inbound messages will be dropped).
  enabled (optional): Boolean. Set to false to disable the interlocutor (inbound messages dropped, outbound blocked). Set to true to re-enable.
  mentions_only (optional): Boolean. Set to true to only act on messages that address the bot.

delete — Remove all channel identities from an interlocutor (the interlocutor row is kept). Refuses to operate on the owner.
  id (required): Interlocutor ID.

add_identity — Add a channel identity to an existing interlocutor. Refuses to modify the owner's identities (those are managed by the config file).
  id (required): Interlocutor ID.
  service (required): Channel name, e.g. "signal", "telegram", "email", or "bot".
  identifier (required): Channel-native ID, e.g. a Signal phone number or UUID, a
    Telegram chat or group ID, a Signal group ID, or an email address. For the service "bot"
    (another owner's Stavrobot), the identifier is the host name of that bot, e.g. "bot.example.com".

remove_identity — Soft-delete a channel identity (nulls out the identifier, keeps the row). Refuses to modify the owner's identities.
  id (required): Interlocutor ID.
  service (required): Channel name.
  identifier (required): Channel-native ID.

list — List all interlocutors with their identities. Shows owner: true/false, enabled: true/false, and mentions_only: true/false. No parameters.

---

Guidance on talking to people:

Interlocutors are contact records — people the bot can communicate with. Each has a display name, optional channel identities (service + identifier), and an optional agent assignment. An identity is basically a way to communicate with an interlocutor on a given service (e.g. their Signal username).

A group chat is also an interlocutor, but its identity is the group's channel ID rather than a person's: a Telegram group uses the negative chat ID and a Signal group uses the group ID. Messages are routed by that ID, so the whole group is a single interlocutor. Group messages carry a "Participant" line with the individual sender's name and ID; an "[owner]" marker after it means the sender matched one of the owner's identities. On Signal a person may be identified by a phone number or a UUID, and one interlocutor can hold both, so either can be used to reach them.

Mentions only: an interlocutor can be marked mentions_only, which only has an effect on Signal and Telegram, the channels that can detect whether a message addresses the bot. With the flag on, a message passes only if it mentions the bot or replies to one of the bot's messages. Everything else is dropped silently and never seen by any agent. This is a cost-saving measure, not a security boundary, so you may turn it on and off yourself. The owner's own messages in such a group also need a mention or a reply. Direct chats with the owner are unaffected because those skip the interlocutor lookup entirely.

To talk to another person to complete some task:
1. Create an interlocutor record with their display name and channel identity (service + identifier).
2. Create a subagent via manage_agents with instructions for the task (language, topic, context, constraints). Give it only the bare minimum of tools it needs to complete the task (e.g. send_telegram_message, google_calendar).
3. Assign the subagent to the interlocutor by setting agent_id on the interlocutor. This allows messages from the person to be routed to the agent.
4. Send the subagent its first message via send_agent_message. The subagent will handle the conversation in its own context and its final responses are delivered to you.
5. When the task is done, disable the interlocutor (set enabled: false). This stops both inbound and outbound messages. The agent assignment stays in place, so you can re-enable the interlocutor later to resume.

The agent_id determines which agent handles inbound messages from this interlocutor. If agent_id is null or the interlocutor is disabled, inbound messages are dropped.

Messaging service allowlists: Creating an interlocutor with a channel identity is NOT enough to allow an agent to message that person. Each messaging service (Signal, Telegram, email, etc.) has its own allowlist/whitelist that must be configured by Stavros manually. If an agent gets "not in allowlist" errors when trying to send a message, ask Stavros to add the identifier (phone number, chat ID, email address, etc.) to the relevant service's whitelist. The email allowlist supports glob wildcards: *@example.com allows any address at that domain, and user+*@gmail.com allows any plus-tag for that user.`;

interface InterlocutorRecord {
  id: number;
  display_name: string;
  agent_id: number | null;
  owner: boolean;
  enabled: boolean;
  mentions_only: boolean;
  created_at: Date;
  identities: Array<{ service: string; identifier: string }>;
}

async function fetchInterlocutorById(
  pool: pg.Pool,
  id: number,
): Promise<InterlocutorRecord | undefined> {
  const result = await pool.query<{
    id: number;
    display_name: string;
    agent_id: number | null;
    owner: boolean;
    enabled: boolean;
    mentions_only: boolean;
    created_at: Date;
    service: string | null;
    identifier: string | null;
  }>(
    `SELECT i.id, i.display_name, i.agent_id, i.owner, i.enabled, i.mentions_only, i.created_at,
            ii.service, ii.identifier
     FROM interlocutors i
     LEFT JOIN interlocutor_identities ii ON ii.interlocutor_id = i.id AND ii.identifier IS NOT NULL
     WHERE i.id = $1
     ORDER BY ii.id`,
    [id],
  );

  if (result.rows.length === 0) {
    return undefined;
  }

  const ownerInterlocutorId = getOwnerInterlocutorId();
  const first = result.rows[0];
  const record: InterlocutorRecord = {
    id: first.id,
    display_name: first.display_name,
    agent_id: first.agent_id,
    owner: first.id === ownerInterlocutorId,
    enabled: first.enabled,
    mentions_only: first.mentions_only,
    created_at: first.created_at,
    identities: [],
  };

  for (const row of result.rows) {
    if (row.service !== null && row.identifier !== null) {
      record.identities.push({ service: row.service, identifier: row.identifier });
    }
  }

  return record;
}

export function createManageInterlocutorsTool(pool: pg.Pool): AgentTool {
  return {
    name: "manage_interlocutors",
    label: "Manage interlocutors",
    description: `Manage interlocutors — contact records for people the bot can communicate with. Each interlocutor has a display name, one or more channel identities (service + identifier), and an optional agent assignment that determines which agent handles their inbound messages. Use the "help" action to learn how to use this tool.`,
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("help"),
        Type.Literal("create"),
        Type.Literal("update"),
        Type.Literal("delete"),
        Type.Literal("add_identity"),
        Type.Literal("remove_identity"),
        Type.Literal("list"),
      ]),
      display_name: Type.Optional(Type.String()),
      agent_id: Type.Optional(Type.Number()),
      enabled: Type.Optional(Type.Boolean()),
      mentions_only: Type.Optional(Type.Boolean()),
      id: Type.Optional(Type.Number()),
      service: Type.Optional(Type.String()),
      identifier: Type.Optional(Type.String()),
    }),
    execute: async (
      toolCallId: string,
      params: unknown
    ): Promise<AgentToolResult<{ message: string } | InterlocutorRecord>> => {
      const raw = params as {
        action: string;
        display_name?: string;
        agent_id?: number;
        enabled?: boolean;
        mentions_only?: boolean;
        id?: number;
        service?: string;
        identifier?: string;
      };

      const { action } = raw;

      if (action === "help") {
        return toolSuccess(HELP_TEXT);
      }

      if (action === "create") {
        if (raw.display_name === undefined || raw.display_name.trim() === "") {
          return toolError("Error: display_name is required for create.");
        }
        const hasService = raw.service !== undefined && raw.service.trim() !== "";
        const hasIdentifier = raw.identifier !== undefined && raw.identifier.trim() !== "";
        if (hasService !== hasIdentifier) {
          return toolError("Error: service and identifier must both be provided or both absent.");
        }

        // The DB default for enabled is true, so omitting it means the interlocutor
        // will be enabled. Reject the combination of enabled=true (explicit or default)
        // with no agent_id, since inbound messages would be silently dropped.
        const willBeEnabled = raw.enabled !== false;
        const agentId = raw.agent_id ?? null;
        if (willBeEnabled && agentId === null) {
          return toolError("Error: cannot create an enabled interlocutor without an agent_id. Either provide an agent_id or set enabled to false.");
        }

        const client = await pool.connect();
        let newId: number;
        try {
          await client.query("BEGIN");

          // Only include optional columns that were explicitly provided so the DB
          // defaults (enabled TRUE, mentions_only FALSE) apply when they are omitted.
          const insertColumns = ["display_name", "agent_id"];
          const insertValues: unknown[] = [raw.display_name.trim(), raw.agent_id ?? null];
          if (raw.enabled !== undefined) {
            insertColumns.push("enabled");
            insertValues.push(raw.enabled);
          }
          if (raw.mentions_only !== undefined) {
            insertColumns.push("mentions_only");
            insertValues.push(raw.mentions_only);
          }
          const placeholders = insertColumns.map((_, index) => `$${index + 1}`).join(", ");
          const insertQuery = `INSERT INTO interlocutors (${insertColumns.join(", ")}) VALUES (${placeholders}) RETURNING id`;

          const result = await client.query<{ id: number }>(insertQuery, insertValues);
          newId = result.rows[0].id;
          if (hasService && hasIdentifier) {
            const identityResult = await client.query(
              `INSERT INTO interlocutor_identities (interlocutor_id, service, identifier) VALUES ($1, $2, $3)
               ON CONFLICT (service, identifier) WHERE identifier IS NOT NULL DO NOTHING`,
              [newId, raw.service!.trim(), raw.identifier!.trim()],
            );
            if (identityResult.rowCount === 0) {
              await client.query("ROLLBACK");
              return toolError(`Error: identity (${raw.service!.trim()}, ${raw.identifier!.trim()}) is already assigned to another interlocutor.`);
            }
          }
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }

        log.info(`[stavrobot] Interlocutor ${newId} created.`);
        const record = await fetchInterlocutorById(pool, newId);
        if (record === undefined) {
          return toolError(`Error: interlocutor ${newId} not found.`);
        }
        const text = encodeToToon(record);
        return {
          content: [{ type: "text" as const, text }],
          details: record,
        };
      }

      if (action === "update") {
        if (raw.id === undefined) {
          return toolError("Error: id is required for update.");
        }
        if (raw.id === getOwnerInterlocutorId()) {
          return toolError("Error: Cannot modify the owner interlocutor.");
        }

        const setClauses: string[] = [];
        const values: unknown[] = [];
        let paramIndex = 1;

        if (raw.display_name !== undefined) {
          setClauses.push(`display_name = $${paramIndex++}`);
          values.push(raw.display_name.trim());
        }
        if (raw.agent_id !== undefined) {
          setClauses.push(`agent_id = $${paramIndex++}`);
          // 0 is a sentinel meaning "clear the agent assignment".
          values.push(raw.agent_id === 0 ? null : raw.agent_id);
        }
        if (raw.enabled !== undefined) {
          setClauses.push(`enabled = $${paramIndex++}`);
          values.push(raw.enabled);
        }
        if (raw.mentions_only !== undefined) {
          setClauses.push(`mentions_only = $${paramIndex++}`);
          values.push(raw.mentions_only);
        }

        if (setClauses.length === 0) {
          return toolError("Error: no fields to update. Provide at least one of display_name, agent_id, enabled, or mentions_only.");
        }

        // Fetch the current row to determine the resulting enabled/agent_id state
        // after the update, so we can reject the enabled=true + agent_id=null combination
        // before it reaches the database.
        const currentResult = await pool.query<{ enabled: boolean; agent_id: number | null }>(
          "SELECT enabled, agent_id FROM interlocutors WHERE id = $1",
          [raw.id],
        );
        if (currentResult.rows.length > 0) {
          const current = currentResult.rows[0];
          const resultingEnabled = raw.enabled !== undefined ? raw.enabled : current.enabled;
          let resultingAgentId: number | null;
          if (raw.agent_id === 0) {
            resultingAgentId = null;
          } else if (raw.agent_id !== undefined) {
            resultingAgentId = raw.agent_id;
          } else {
            resultingAgentId = current.agent_id;
          }
          if (resultingEnabled && resultingAgentId === null) {
            return toolError("Error: cannot enable an interlocutor without an agent_id. Either provide an agent_id or set enabled to false.");
          }
        }

        values.push(raw.id);
        await pool.query(
          `UPDATE interlocutors SET ${setClauses.join(", ")} WHERE id = $${paramIndex}`,
          values,
        );

        log.info(`[stavrobot] Interlocutor ${raw.id} updated.`);
        const record = await fetchInterlocutorById(pool, raw.id);
        if (record === undefined) {
          return toolError(`Error: interlocutor ${raw.id} not found.`);
        }
        const text = encodeToToon(record);
        return {
          content: [{ type: "text" as const, text }],
          details: record,
        };
      }

      if (action === "delete") {
        if (raw.id === undefined) {
          return toolError("Error: id is required for delete.");
        }
        if (raw.id === getOwnerInterlocutorId()) {
          return toolError("Error: Cannot modify the owner interlocutor.");
        }

        await pool.query(
          "UPDATE interlocutor_identities SET identifier = NULL WHERE interlocutor_id = $1",
          [raw.id],
        );

        log.info(`[stavrobot] Identities removed from interlocutor ${raw.id}.`);
        const record = await fetchInterlocutorById(pool, raw.id);
        if (record === undefined) {
          return toolError(`Error: interlocutor ${raw.id} not found.`);
        }
        const text = encodeToToon(record);
        return {
          content: [{ type: "text" as const, text }],
          details: record,
        };
      }

      if (action === "add_identity") {
        if (raw.id === undefined) {
          return toolError("Error: id is required for add_identity.");
        }
        if (raw.id === getOwnerInterlocutorId()) {
          return toolError("Error: Cannot modify the owner interlocutor.");
        }
        if (raw.service === undefined || raw.service.trim() === "") {
          return toolError("Error: service is required for add_identity.");
        }
        if (raw.identifier === undefined || raw.identifier.trim() === "") {
          return toolError("Error: identifier is required for add_identity.");
        }

        const identityResult = await pool.query(
          `INSERT INTO interlocutor_identities (interlocutor_id, service, identifier) VALUES ($1, $2, $3)
           ON CONFLICT (service, identifier) WHERE identifier IS NOT NULL DO NOTHING`,
          [raw.id, raw.service.trim(), raw.identifier.trim()],
        );
        if (identityResult.rowCount === 0) {
          return toolError(`Error: identity (${raw.service.trim()}, ${raw.identifier.trim()}) is already assigned to another interlocutor.`);
        }

        log.info(`[stavrobot] Identity added to interlocutor ${raw.id}.`);
        const record = await fetchInterlocutorById(pool, raw.id);
        if (record === undefined) {
          return toolError(`Error: interlocutor ${raw.id} not found.`);
        }
        const text = encodeToToon(record);
        return {
          content: [{ type: "text" as const, text }],
          details: record,
        };
      }

      if (action === "remove_identity") {
        if (raw.id === undefined) {
          return toolError("Error: id is required for remove_identity.");
        }
        if (raw.id === getOwnerInterlocutorId()) {
          return toolError("Error: Cannot modify the owner interlocutor.");
        }
        if (raw.service === undefined || raw.service.trim() === "") {
          return toolError("Error: service is required for remove_identity.");
        }
        if (raw.identifier === undefined || raw.identifier.trim() === "") {
          return toolError("Error: identifier is required for remove_identity.");
        }

        await pool.query(
          "UPDATE interlocutor_identities SET identifier = NULL WHERE interlocutor_id = $1 AND service = $2 AND identifier = $3",
          [raw.id, raw.service.trim(), raw.identifier.trim()],
        );

        log.info(`[stavrobot] Identity removed from interlocutor ${raw.id}.`);
        const record = await fetchInterlocutorById(pool, raw.id);
        if (record === undefined) {
          return toolError(`Error: interlocutor ${raw.id} not found.`);
        }
        const text = encodeToToon(record);
        return {
          content: [{ type: "text" as const, text }],
          details: record,
        };
      }

      if (action === "list") {
        const result = await pool.query<{
          id: number;
          display_name: string;
          agent_id: number | null;
          owner: boolean;
          enabled: boolean;
          mentions_only: boolean;
          created_at: Date;
          service: string | null;
          identifier: string | null;
        }>(
          `SELECT i.id, i.display_name, i.agent_id, i.owner, i.enabled, i.mentions_only, i.created_at,
                  ii.service, ii.identifier
           FROM interlocutors i
           LEFT JOIN interlocutor_identities ii ON ii.interlocutor_id = i.id AND ii.identifier IS NOT NULL
           ORDER BY i.id, ii.id`,
        );

        const ownerInterlocutorId = getOwnerInterlocutorId();

        // Group identities by interlocutor.
        const interlocutorMap = new Map<number, {
          id: number;
          display_name: string;
          agent_id: number | null;
          owner: boolean;
          enabled: boolean;
          mentions_only: boolean;
          created_at: Date;
          identities: Array<{ service: string; identifier: string }>;
        }>();

        for (const row of result.rows) {
          if (!interlocutorMap.has(row.id)) {
            interlocutorMap.set(row.id, {
              id: row.id,
              display_name: row.display_name,
              agent_id: row.agent_id,
              owner: row.id === ownerInterlocutorId,
              enabled: row.enabled,
              mentions_only: row.mentions_only,
              created_at: row.created_at,
              identities: [],
            });
          }
          if (row.service !== null && row.identifier !== null) {
            interlocutorMap.get(row.id)!.identities.push({
              service: row.service,
              identifier: row.identifier,
            });
          }
        }

        const interlocutors = Array.from(interlocutorMap.values());
        return toolSuccess(encodeToToon(interlocutors));
      }

      return toolError(`Error: unknown action '${action}'. Valid actions: help, create, update, delete, add_identity, remove_identity, list.`);
    },
  };
}
