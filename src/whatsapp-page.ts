import type http from "http";
import qrcode from "qrcode-generator";
import type { Config } from "./config.js";
import { renderPageShell } from "./shell.js";
import { getUptime } from "./uptime.js";
import { getWhatsappLinkState } from "./whatsapp.js";

// In SVG units. The QR specification asks for a quiet zone of four modules.
const MODULE_SIZE = 4;
const QUIET_ZONE = 4 * MODULE_SIZE;

function renderQrSvg(code: string): string {
  const qr = qrcode(0, "L");
  qr.addData(code);
  qr.make();
  return qr.createSvgTag({ cellSize: MODULE_SIZE, margin: QUIET_ZONE, scalable: true });
}

export function handleGetWhatsappRequest(response: http.ServerResponse): void {
  const state = getWhatsappLinkState();
  const body = state.status === "waiting_for_scan"
    ? { status: state.status, qrSvg: renderQrSvg(state.code) }
    : { status: state.status };
  response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}

const WHATSAPP_PAGE_CONTENT = `<div class="sb-page-h">
  <div>
    <h1 class="sb-h1">WhatsApp</h1>
    <p>Link Stavrobot to your WhatsApp account. The status updates by itself.</p>
  </div>
</div>

<section class="sb-card" id="whatsapp-body" aria-live="polite"></section>

<script>
(function () {
  var REFRESH_MS = 3000;
  var TIMEOUT_MS = 10000;
  var body = document.getElementById("whatsapp-body");
  var shownStatus = "";
  var loading = false;

  function icon(paths) {
    return '<span class="sb-state-icon"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + '</svg></span>';
  }
  var CHECK = icon('<path d="m5 12 5 5 9-10"></path>');
  var WARN = icon('<circle cx="12" cy="12" r="9"></circle><path d="M12 8v5M12 16v.5"></path>');
  var SPINNER = '<span class="sb-spinner sb-spinner-lg"></span>';
  var CONFIG_LINK = '<a class="sb-btn sb-btn-secondary" href="/settings/config">Open the config page</a>';
  var RESTART_LINK = '<a class="sb-btn sb-btn-secondary" href="/settings/config/text">Open the config text editor</a>';

  function stateBlock(modifier, symbol, title, text, action) {
    return '<div class="sb-state' + modifier + '">' + symbol + "<strong>" + title + "</strong><p>" + text + "</p>" + (action || "") + "</div>";
  }

  var VIEWS = {
    loading: stateBlock("", SPINNER, "Loading status...", "Asking the server."),
    unreachable: stateBlock(" is-error", WARN, "Could not load the status", "The server did not answer. Trying again."),
    not_configured: stateBlock("", WARN, "WhatsApp is not set up", "Switch on WhatsApp on the config page, then save.", CONFIG_LINK),
    connecting: stateBlock("", SPINNER, "Connecting to WhatsApp...", "A QR code appears here if this device needs to be linked."),
    connected: stateBlock(" is-success", CHECK, "WhatsApp is connected", "There is nothing else to do."),
    logged_out: stateBlock(" is-error", WARN, "WhatsApp logged this device out", "Delete the files in <span class=\\"sb-mono\\">./data/whatsapp</span> (the default location) on the server. Then save in the config text editor to restart the app and link again.", RESTART_LINK),
    gave_up: stateBlock(" is-error", WARN, "Stopped trying to connect", "The connection failed too many times, or no code was scanned in time. Save in the config text editor to restart the app and try again.", RESTART_LINK),
    waiting_for_scan: '<div class="sb-card-b sb-stack">' +
      '<div class="sb-qr" id="whatsapp-qr" role="img" aria-label="QR code to link WhatsApp"></div>' +
      '<ol class="sb-steps" style="align-self:center">' +
      "<li>Open WhatsApp on your phone.</li>" +
      "<li>Go to Linked devices and choose to link a device.</li>" +
      "<li>Scan this code. It is replaced often.</li>" +
      "</ol></div>"
  };

  function show(status) {
    if (status === shownStatus) { return; }
    shownStatus = status;
    body.innerHTML = VIEWS[status];
  }

  function load() {
    if (loading) { return; }
    loading = true;
    // The timeout keeps a hung request from leaving an expired code on screen.
    fetch("/api/settings/whatsapp", { cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS) }).then(function (response) {
      if (!response.ok) { throw new Error("Could not load the status."); }
      return response.json();
    }).then(function (data) {
      show(data.status);
      if (data.status === "waiting_for_scan") {
        document.getElementById("whatsapp-qr").innerHTML = data.qrSvg;
      }
    }).catch(function () {
      show("unreachable");
    }).finally(function () {
      loading = false;
    });
  }

  show("loading");
  load();
  setInterval(load, REFRESH_MS);
})();
</script>`;

export function serveWhatsappPage(response: http.ServerResponse, config: Config): void {
  const html = renderPageShell({
    title: "WhatsApp",
    content: WHATSAPP_PAGE_CONTENT,
    // Reached from Settings, with no main navigation item of its own.
    nav: { active: "settings", model: config.model, uptime: getUptime() },
  });
  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  response.end(html);
}
