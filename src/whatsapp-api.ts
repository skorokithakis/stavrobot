import type { WASocket } from "@whiskeysockets/baileys";
import { log } from "./log.js";

let whatsappSocket: WASocket | undefined;

export function setWhatsappSocket(socket: WASocket | undefined): void {
  whatsappSocket = socket;
}

export function getWhatsappSocket(): WASocket | undefined {
  return whatsappSocket;
}

export function jidToE164(jid: string): string {
  if (!jid.endsWith("@s.whatsapp.net")) {
    throw new Error(`jidToE164 called with non-PN JID: ${jid}`);
  }
  const raw = jid.split("@")[0];
  // LID-resolved JIDs can include a device suffix (e.g. "306947899292:0"), strip it.
  const number = raw.split(":")[0];
  return `+${number}`;
}

export function e164ToJid(phoneNumber: string): string {
  const number = phoneNumber.startsWith("+") ? phoneNumber.slice(1) : phoneNumber;
  return `${number}@s.whatsapp.net`;
}

export async function sendWhatsappTextMessage(recipient: string, text: string): Promise<void> {
  const socket = getWhatsappSocket();
  if (socket === undefined) {
    log.warn("[stavrobot] sendWhatsappTextMessage: WhatsApp socket not connected, dropping message.");
    return;
  }
  const jid = e164ToJid(recipient);
  await socket.sendMessage(jid, { text });
}

export async function sendWhatsappPresence(recipient: string, presence: "composing" | "paused"): Promise<void> {
  log.debug("[stavrobot] sendWhatsappPresence called:", { recipient, presence });

  const socket = getWhatsappSocket();
  if (socket === undefined) {
    // Presence is cosmetic, so a missing socket is not worth a warning, unlike a
    // dropped message.
    log.debug("[stavrobot] sendWhatsappPresence: WhatsApp socket not connected, skipping.");
    return;
  }
  // The presence expires after about 10 s, which is why the indicator refreshes on
  // an interval. Baileys does not require 'available' to be sent first.
  await socket.sendPresenceUpdate(presence, e164ToJid(recipient));
  // Baileys presence updates have no HTTP response; log completion in its place.
  log.debug("[stavrobot] sendWhatsappPresence completed:", { recipient, presence });
}
