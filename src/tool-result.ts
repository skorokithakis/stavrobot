import type { AgentToolResult } from "@earendil-works/pi-agent-core";

export interface ToolResultDetails {
  message: string;
  logMessage?: string;
}

function resultDetails(message: string, logMessage?: string): ToolResultDetails {
  return logMessage === undefined ? { message } : { message, logMessage };
}

export function toolError(message: string, logMessage?: string): AgentToolResult<ToolResultDetails> {
  return {
    content: [{ type: "text" as const, text: message }],
    details: resultDetails(message, logMessage),
  };
}

export function toolSuccess(text: string, logMessage?: string): AgentToolResult<ToolResultDetails> {
  return {
    content: [{ type: "text" as const, text }],
    details: resultDetails(text, logMessage),
  };
}
