import http from "http";
import type pg from "pg";
import type { Config } from "./config.js";
import { log } from "./log.js";
import { escapeHtml, renderPageShell } from "./shell.js";
import { getUptime } from "./uptime.js";

interface MessageStats {
  total: string;
  web: string;
  owner: string;
  others: string;
  agents: string;
}

type ServiceStatus = "enabled" | "disabled" | "inbound" | "outbound";

function getEmailStatus(config: Config): ServiceStatus {
  if (config.email === undefined) return "disabled";
  const hasInbound = config.email.webhookSecret !== undefined;
  const hasOutbound = config.email.smtpHost !== undefined;
  if (hasInbound && hasOutbound) return "enabled";
  if (hasInbound) return "inbound";
  if (hasOutbound) return "outbound";
  return "disabled";
}

function renderServiceStatus(status: ServiceStatus): string {
  switch (status) {
    case "enabled":
      return '<span class="sb-status is-on"><span class="sb-dot sb-dot-on"></span>Enabled</span>';
    case "disabled":
      return '<span class="sb-status is-off"><span class="sb-dot"></span>Disabled</span>';
    case "inbound":
      return '<span class="sb-status is-warn"><span class="sb-dot sb-dot-half"></span>Inbound only</span>';
    case "outbound":
      return '<span class="sb-status is-warn"><span class="sb-dot sb-dot-half" style="transform: scaleX(-1)"></span>Outbound only</span>';
  }
}

function formatCount(value: string): string {
  return value.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function renderBotInfoCard(config: Config, uptime: string): string {
  return `<section class="sb-card">
    <div class="sb-card-h"><h2 class="sb-h2">Bot info</h2></div>
    <div class="sb-card-b" style="padding-top: 4px; padding-bottom: 4px">
      <div class="sb-kv"><span>Provider</span><span class="sb-mono">${escapeHtml(config.provider)}</span></div>
      <div class="sb-kv"><span>Model</span><span class="sb-mono">${escapeHtml(config.model)}</span></div>
      <div class="sb-kv"><span>Uptime</span><span>${escapeHtml(uptime)}</span></div>
    </div>
  </section>`;
}

function renderServicesCard(config: Config): string {
  const services: Array<{ name: string; status: ServiceStatus }> = [
    { name: "Signal", status: config.signal !== undefined ? "enabled" : "disabled" },
    { name: "Telegram", status: config.telegram !== undefined ? "enabled" : "disabled" },
    { name: "WhatsApp", status: config.whatsapp !== undefined ? "enabled" : "disabled" },
    { name: "Email", status: getEmailStatus(config) },
    { name: "Coder", status: config.coder !== undefined ? "enabled" : "disabled" },
    { name: "Embeddings", status: config.embeddings !== undefined ? "enabled" : "disabled" },
  ];

  const rows = services
    .map(
      (service) =>
        `\n    <div class="sb-row"><span style="flex: 1">${service.name}</span>${renderServiceStatus(service.status)}</div>`,
    )
    .join("");

  return `<section class="sb-card">
    <div class="sb-card-h"><h2 class="sb-h2">Services</h2><a href="/settings/config" class="sb-small">Change in Config</a></div>${rows}
  </section>`;
}

function renderStatisticsCard(stats: MessageStats): string {
  const rows: Array<{ label: string; value: string; total?: boolean }> = [
    { label: "From the web chat and internal", value: stats.web },
    { label: "From the owner", value: stats.owner },
    { label: "From other people", value: stats.others },
    { label: "From agents", value: stats.agents },
    { label: "Total", value: stats.total, total: true },
  ];

  const rowsHtml = rows
    .map((row) => {
      const label = row.total
        ? `<span style="color: var(--text)">${row.label}</span>`
        : `<span>${row.label}</span>`;
      const attributes = row.total ? ' style="font-weight: 600"' : "";
      return `\n      <div class="sb-kv"${attributes}>${label}<span class="sb-mono sb-num">${formatCount(row.value)}</span></div>`;
    })
    .join("");

  return `<section class="sb-card">
    <div class="sb-card-h"><h2 class="sb-h2">Message statistics</h2><span class="sb-small sb-muted">All time</span></div>
    <div class="sb-card-b" style="padding-top: 4px; padding-bottom: 4px">${rowsHtml}
    </div>
  </section>`;
}

function renderChatCard(): string {
  return `<section class="sb-card sb-chat" id="chat-card" aria-label="Chat with Stavrobot">
    <div class="sb-card-h"><h2 class="sb-h2">Chat</h2><span class="sb-small sb-muted">Talks to the main agent</span></div>
    <div class="sb-chat-log" id="chat-log" role="log" aria-live="polite">
      <div class="sb-state" id="chat-empty" style="margin: auto">
        <div class="sb-state-icon"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 11.5a8.5 8.5 0 0 1-12.3 7.6L3 21l1.9-5.8A8.5 8.5 0 1 1 21 11.5z"></path></svg></div>
        <strong>No messages yet</strong>
        <p>Send a message to talk to the main agent.</p>
      </div>
    </div>
    <div class="sb-chat-files" id="chat-files" hidden></div>
    <div class="sb-composer">
      <label for="chat-input" class="sb-sr">Message</label>
      <textarea id="chat-input" class="sb-input" placeholder="Message Stavrobot" rows="1"></textarea>
      <button id="chat-attach" class="sb-btn sb-btn-ghost sb-btn-icon sb-btn-lg" type="button" aria-label="Attach files"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"></path></svg></button>
      <button id="chat-send" class="sb-btn sb-btn-primary sb-btn-icon sb-btn-lg" type="button" aria-label="Send"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12 20 4l-6 16-3-7z"></path></svg></button>
    </div>
    <div class="sb-composer-hint"><span>Enter to send, Shift+Enter for a new line</span><span class="sb-feedback is-error" id="chat-file-error" role="alert" hidden></span></div>
    <input type="file" id="chat-file-input" multiple hidden>
  </section>`;
}

function renderChatScript(): string {
  return `<script>
    (function () {
      var log = document.getElementById("chat-log");
      var empty = document.getElementById("chat-empty");
      var input = document.getElementById("chat-input");
      var send = document.getElementById("chat-send");
      var card = document.getElementById("chat-card");
      var attach = document.getElementById("chat-attach");
      var fileInput = document.getElementById("chat-file-input");
      var fileList = document.getElementById("chat-files");
      var fileError = document.getElementById("chat-file-error");
      var files = [];
      var pending = false;

      // The server accepts 10 MB per decoded file and a 25 MB request body. Base64
      // makes the payload a third larger, so the total is capped below what the body
      // limit would suggest. The server only skips oversized files after logging them,
      // which would look to the user like the bot ignored the file, so the limits are
      // enforced here as well.
      var MAX_FILE_BYTES = 10 * 1024 * 1024;
      var MAX_TOTAL_BYTES = 18 * 1024 * 1024;
      var MAX_BODY_BYTES = 25 * 1024 * 1024;
      var FALLBACK_MIME_TYPE = "application/octet-stream";

      var SEND_ICON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12 20 4l-6 16-3-7z"></path></svg>';
      var ERROR_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M12 8v5M12 16v.5"></path></svg>';

      function scrollToBottom() {
        log.scrollTop = log.scrollHeight;
      }

      function hideEmpty() {
        empty.style.display = "none";
      }

      function pad(value) {
        return value < 10 ? "0" + value : String(value);
      }

      function formatTime(date) {
        var hours = pad(date.getHours());
        var minutes = pad(date.getMinutes());
        var now = new Date();
        var startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        if (date.getTime() >= startOfToday.getTime()) {
          return hours + ":" + minutes;
        }
        var startOfYesterday = new Date(startOfToday.getTime() - 86400000);
        if (date.getTime() >= startOfYesterday.getTime()) {
          return "Yesterday " + hours + ":" + minutes;
        }
        var months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
        return months[date.getMonth()] + " " + date.getDate() + " " + hours + ":" + minutes;
      }

      function makeMeta(name, time) {
        var meta = document.createElement("div");
        meta.className = "sb-msg-meta";
        var label = document.createElement("b");
        label.textContent = name;
        meta.appendChild(label);
        if (time) {
          meta.appendChild(document.createTextNode(time));
        }
        return meta;
      }

      function makeFileChip(name, onRemove) {
        var chip = document.createElement("span");
        chip.className = "sb-badge sb-chat-file";
        var label = document.createElement("span");
        label.className = "sb-chat-file-name";
        label.textContent = name;
        chip.appendChild(label);
        if (onRemove) {
          var remove = document.createElement("button");
          remove.type = "button";
          remove.className = "sb-chat-file-remove";
          remove.setAttribute("aria-label", "Remove " + name);
          remove.textContent = "×";
          remove.addEventListener("click", onRemove);
          chip.appendChild(remove);
        }
        return chip;
      }

      function appendUserMessage(text, attachments) {
        hideEmpty();
        var wrapper = document.createElement("div");
        wrapper.className = "sb-msg sb-msg-user";
        wrapper.appendChild(makeMeta("You", formatTime(new Date())));
        if (text) {
          var bubble = document.createElement("div");
          bubble.className = "sb-bubble";
          bubble.textContent = text;
          wrapper.appendChild(bubble);
        }
        if (attachments.length > 0) {
          var sentFiles = document.createElement("div");
          sentFiles.className = "sb-chat-files";
          attachments.forEach(function (entry) {
            sentFiles.appendChild(makeFileChip(entry.name, null));
          });
          wrapper.appendChild(sentFiles);
        }
        log.appendChild(wrapper);
        scrollToBottom();
      }

      function appendBotMessage(text) {
        hideEmpty();
        var wrapper = document.createElement("div");
        wrapper.className = "sb-msg sb-msg-bot";
        wrapper.appendChild(makeMeta("Stavrobot", formatTime(new Date())));
        var bubble = document.createElement("div");
        bubble.className = "sb-bubble sb-md";
        if (typeof marked !== "undefined" && typeof DOMPurify !== "undefined") {
          bubble.innerHTML = DOMPurify.sanitize(marked.parse(text));
        } else {
          bubble.textContent = text;
        }
        wrapper.appendChild(bubble);
        log.appendChild(wrapper);
        scrollToBottom();
      }

      function appendErrorMessage(message, failedText, failedFiles) {
        hideEmpty();
        var wrapper = document.createElement("div");
        wrapper.className = "sb-msg sb-msg-bot sb-msg-error";
        wrapper.appendChild(makeMeta("Stavrobot", formatTime(new Date())));
        var bubble = document.createElement("div");
        bubble.className = "sb-bubble";
        bubble.innerHTML = ERROR_ICON;
        var body = document.createElement("div");
        var title = document.createElement("strong");
        title.style.display = "block";
        title.textContent = "The bot did not reply";
        var detail = document.createElement("span");
        detail.className = "sb-muted";
        detail.textContent = message;
        var again = document.createElement("button");
        again.type = "button";
        again.className = "sb-btn sb-btn-ghost sb-btn-sm";
        again.style.margin = "4px 0 0 -12px";
        again.textContent = "Send again";
        again.addEventListener("click", function () {
          void sendMessage(failedText, false, failedFiles);
        });
        body.appendChild(title);
        body.appendChild(detail);
        body.appendChild(document.createElement("br"));
        body.appendChild(again);
        bubble.appendChild(body);
        wrapper.appendChild(bubble);
        log.appendChild(wrapper);
        scrollToBottom();
      }

      function showTyping() {
        var wrapper = document.createElement("div");
        wrapper.className = "sb-msg sb-msg-bot";
        wrapper.id = "chat-typing";
        wrapper.setAttribute("aria-live", "polite");
        var meta = document.createElement("div");
        meta.className = "sb-msg-meta";
        var label = document.createElement("b");
        label.textContent = "Stavrobot";
        meta.appendChild(label);
        meta.appendChild(document.createTextNode("is thinking"));
        wrapper.appendChild(meta);
        var bubble = document.createElement("div");
        bubble.className = "sb-bubble sb-typing";
        bubble.setAttribute("aria-label", "Stavrobot is thinking");
        bubble.innerHTML = "<i></i><i></i><i></i>";
        wrapper.appendChild(bubble);
        log.appendChild(wrapper);
        scrollToBottom();
      }

      function hideTyping() {
        var element = document.getElementById("chat-typing");
        if (element) {
          element.remove();
        }
      }

      function setPending(value) {
        pending = value;
        input.disabled = value;
        attach.disabled = value;
        if (value) {
          input.placeholder = "Waiting for the reply...";
          send.classList.add("is-loading");
          send.setAttribute("aria-busy", "true");
          send.setAttribute("aria-label", "Sending");
          send.innerHTML = '<span class="sb-spinner"></span>';
        } else {
          input.placeholder = "Message Stavrobot";
          send.classList.remove("is-loading");
          send.setAttribute("aria-busy", "false");
          send.setAttribute("aria-label", "Send");
          send.innerHTML = SEND_ICON;
        }
      }

      function renderFiles() {
        fileList.textContent = "";
        files.forEach(function (entry, index) {
          fileList.appendChild(makeFileChip(entry.name, function () {
            files.splice(index, 1);
            renderFiles();
          }));
        });
        fileList.hidden = files.length === 0;
      }

      function showFileError(message) {
        fileError.textContent = message;
        fileError.hidden = message === "";
      }

      function addFiles(selection) {
        if (pending) {
          return;
        }
        var rejected = [];
        var total = 0;
        files.forEach(function (entry) {
          total += entry.size;
        });
        Array.prototype.forEach.call(selection, function (file) {
          // Browsers give pasted images an empty name, so one is derived from the type.
          var name = file.name || "pasted-" + (file.type || "file").replace("/", ".");
          if (file.size > MAX_FILE_BYTES || total + file.size > MAX_TOTAL_BYTES) {
            rejected.push(name);
            return;
          }
          total += file.size;
          files.push({ file: file, name: name, type: file.type, size: file.size });
        });
        renderFiles();
        showFileError(rejected.length > 0
          ? "Cannot attach " + rejected.join(", ") + ". Each file can be up to 10 MB and one message up to 18 MB in total."
          : "");
        input.focus();
      }

      function readBase64(file) {
        return new Promise(function (resolve, reject) {
          var reader = new FileReader();
          reader.onload = function () {
            resolve(String(reader.result).split(",")[1]);
          };
          reader.onerror = function () {
            reject(reader.error || new Error("Could not read " + file.name));
          };
          reader.readAsDataURL(file);
        });
      }

      function clearComposer() {
        files = [];
        renderFiles();
        showFileError("");
        input.value = "";
        input.style.height = "";
      }

      function setDragging(value) {
        card.classList.toggle("is-dragging", value);
      }

      function carriesFiles(event) {
        return Array.prototype.indexOf.call(event.dataTransfer.types, "Files") !== -1;
      }

      // Left alone, the browser opens a file dropped outside the chat card in place of
      // the page, which loses the conversation on screen. Only drags that carry files
      // are cancelled, because cancelling text drags would stop text being dragged
      // into the composer.
      ["dragover", "drop"].forEach(function (type) {
        document.addEventListener(type, function (event) {
          if (carriesFiles(event)) {
            event.preventDefault();
          }
        });
      });

      // dragenter and dragleave fire once per child element crossed, so counting the
      // entries is the only way to know when the pointer has actually left the card.
      var dragDepth = 0;

      // Drops are ignored while a reply is pending, so the drop target is not offered then.
      // Text drags are ignored here so selected text can still be dropped into the
      // composer; the document handlers above already cancel the default for file drags.
      card.addEventListener("dragenter", function (event) {
        if (!carriesFiles(event)) {
          return;
        }
        dragDepth += 1;
        setDragging(!pending);
      });
      card.addEventListener("dragleave", function (event) {
        if (!carriesFiles(event)) {
          return;
        }
        dragDepth -= 1;
        if (dragDepth === 0) {
          setDragging(false);
        }
      });
      card.addEventListener("drop", function (event) {
        if (!carriesFiles(event)) {
          return;
        }
        dragDepth = 0;
        setDragging(false);
        addFiles(event.dataTransfer.files);
      });

      fileInput.addEventListener("change", function () {
        addFiles(fileInput.files);
        // Clearing the selection lets picking the same file again raise a change event.
        fileInput.value = "";
      });

      attach.addEventListener("click", function () {
        fileInput.click();
      });

      input.addEventListener("paste", function (event) {
        var pasted = event.clipboardData.files;
        if (pasted.length === 0) {
          return;
        }
        event.preventDefault();
        addFiles(pasted);
      });

      async function sendMessage(text, appendUser, retryFiles) {
        if (pending) {
          return;
        }
        var trimmed = text.trim();
        // A retry passes the files of the failed message, otherwise the composer's own
        // pending files are sent.
        var outgoing = retryFiles || files;
        if (!trimmed && outgoing.length === 0) {
          return;
        }
        // The request body is built before anything is cleared or shown in the log,
        // because the server refuses bodies over 25 MB and the attachment limits alone
        // cannot account for a long message. The user keeps the draft to edit instead
        // of losing it to a failed send. Pending is set first so a second click during
        // the file read cannot start a duplicate send.
        setPending(true);
        try {
          var payload = {};
          if (trimmed) {
            payload.message = trimmed;
          }
          if (outgoing.length > 0) {
            payload.files = await Promise.all(outgoing.map(async function (entry) {
              return {
                data: await readBase64(entry.file),
                filename: entry.name,
                mimeType: entry.type || FALLBACK_MIME_TYPE,
              };
            }));
          }
          var body = JSON.stringify(payload);
          if (new Blob([body]).size > MAX_BODY_BYTES) {
            showFileError("This message is too large to send. Remove a file or shorten the text, then try again.");
            return;
          }
          if (appendUser) {
            appendUserMessage(trimmed, outgoing);
          }
          // A retry must not wipe the text and files the user has drafted since the
          // failed attempt, so only a send from the composer clears the composer.
          if (!retryFiles) {
            clearComposer();
          }
          showTyping();
          var response = await fetch("/chat", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "same-origin",
            body: body,
          });
          if (!response.ok) {
            hideTyping();
            appendErrorMessage("Server returned " + response.status, trimmed, outgoing);
            return;
          }
          // The server sends the status before the turn ends when the turn is slow,
          // so the typing indicator stays until the body arrives, and a late
          // failure is reported in the body.
          var data = await response.json();
          hideTyping();
          if (typeof data.error === "string") {
            appendErrorMessage(data.error, trimmed, outgoing);
            return;
          }
          var responseText = typeof data.response === "string" && data.response.length > 0 ? data.response : "(empty response)";
          appendBotMessage(responseText);
        } catch (error) {
          hideTyping();
          appendErrorMessage(error && error.message ? error.message : String(error), trimmed, outgoing);
        } finally {
          setPending(false);
          input.focus();
        }
      }

      input.addEventListener("input", function () {
        input.style.height = "auto";
        input.style.height = Math.min(input.scrollHeight, 160) + "px";
      });

      input.addEventListener("keydown", function (event) {
        if (event.key === "Enter" && !event.shiftKey) {
          event.preventDefault();
          void sendMessage(input.value, true);
        }
      });

      send.addEventListener("click", function () {
        void sendMessage(input.value, true);
      });

      input.focus();
    })();
  </script>`;
}

function buildContent(config: Config, uptime: string, stats: MessageStats): string {
  return `<div class="sb-page-h"><h1 class="sb-h1">Overview</h1><span class="sb-pill"><span class="sb-dot sb-dot-on"></span>Online · ${escapeHtml(uptime)}</span></div>
  <div class="sb-overview">
    ${renderChatCard()}
    <div class="sb-overview-side">
      ${renderBotInfoCard(config, uptime)}
      ${renderServicesCard(config)}
      ${renderStatisticsCard(stats)}
    </div>
  </div>
  <script src="https://cdn.jsdelivr.net/npm/marked@15.0.12/marked.min.js" integrity="sha384-948ahk4ZmxYVYOc+rxN1H2gM1EJ2Duhp7uHtZ4WSLkV4Vtx5MUqnV+l7u9B+jFv+" crossorigin="anonymous"></script>
  <script src="https://cdn.jsdelivr.net/npm/dompurify@3.3.2/dist/purify.min.js" integrity="sha384-8hAfZQ5Oqos5HLTHfR0sLvvwpcVI4fGhV+0Dj/HCcpkKaacivQs82XHmvLOnAhXn" crossorigin="anonymous"></script>
  ${renderChatScript()}`;
}

function buildHomePage(config: Config, uptime: string, stats: MessageStats): string {
  return renderPageShell({
    title: "Overview",
    mobileTitle: "Stavrobot",
    content: buildContent(config, uptime, stats),
    nav: { active: "overview", model: config.model, uptime },
  });
}

export async function serveHomePage(
  response: http.ServerResponse,
  config: Config,
  pool: pg.Pool,
): Promise<void> {
  try {
    log.debug("[stavrobot] serveHomePage: querying message statistics");

    const result = await pool.query<MessageStats>(`
      SELECT
        COUNT(*) AS total,
        COUNT(*) FILTER (WHERE m.sender_identity_id IS NULL AND m.sender_agent_id IS NULL) AS web,
        COUNT(*) FILTER (WHERE m.sender_agent_id IS NOT NULL) AS agents,
        COUNT(*) FILTER (WHERE m.sender_identity_id IS NOT NULL AND i.owner = true) AS owner,
        COUNT(*) FILTER (WHERE m.sender_identity_id IS NOT NULL AND i.owner = false) AS others
      FROM messages m
      LEFT JOIN interlocutor_identities ii ON ii.id = m.sender_identity_id
      LEFT JOIN interlocutors i ON i.id = ii.interlocutor_id
      WHERE m.role = 'user'
    `);

    const stats = result.rows[0];
    const uptime = getUptime();
    const html = buildHomePage(config, uptime, stats);

    log.debug("[stavrobot] serveHomePage: serving home page");
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(html);
  } catch (error) {
    log.error("[stavrobot] Error serving home page:", error);
    const errorMessage = error instanceof Error ? error.message : String(error);
    response.writeHead(500, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: errorMessage }));
  }
}
