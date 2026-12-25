import http from "http";
import { CONFIG_SECTIONS, type ConfigField, type ConfigSection } from "./config-fields.js";
import type { Config } from "./config.js";
import { escapeHtml, renderPageShell } from "./shell.js";
import { getUptime } from "./uptime.js";

const WARNING_ICON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4 2.5 20h19z"></path><path d="M12 10v4M12 17v.5"></path></svg>';
const SELECT_CHEVRON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"></path></svg>';

// Keeps password managers from filling or overwriting settings.
const NO_AUTOFILL = 'autocomplete="off" spellcheck="false" autocapitalize="off" data-1p-ignore data-lpignore="true"';
const NO_AUTOFILL_SECRET = 'autocomplete="new-password" spellcheck="false" data-1p-ignore data-lpignore="true"';

function renderPageTop(description: string, linkHref: string, linkLabel: string): string {
  return `<div class="sb-page-h">
  <div>
    <h1 class="sb-h1">Config</h1>
    <p>${description}</p>
  </div>
  <a class="sb-btn sb-btn-secondary" href="${linkHref}">${linkLabel}</a>
</div>
<div class="sb-mobile-only"><a class="sb-btn sb-btn-secondary sb-btn-block" href="${linkHref}">${linkLabel}</a></div>

<div class="sb-callout is-warning">
  ${WARNING_ICON}
  <div><strong>Saving restarts the bot</strong>It also interrupts any in-progress agent turn. The coder applies [coder] changes from its next task. plugin-runner, signal-bridge, and python-runner need a manual restart to pick up changes, as does the coder for a new password.</div>
</div>`;
}

const SAVE_BAR = `<div class="sb-savebar">
  <div class="sb-banner is-progress" id="config-banner" role="status">
    <span class="sb-banner-icon" id="config-banner-icon"><span class="sb-spinner"></span></span>
    <span id="config-banner-text">Loading config...</span>
    <button class="sb-btn sb-btn-secondary sb-btn-sm sb-banner-action sb-hidden" id="config-banner-action" type="button"></button>
  </div>
  <div class="sb-savebar-row">
    <span class="sb-hint sb-hidden" id="config-unsaved">Unsaved changes</span>
    <button class="sb-btn sb-btn-primary sb-btn-lg" id="config-save" type="button" disabled>Save and restart</button>
  </div>
</div>`;

// Script shared by both config pages.
const BANNER_SCRIPT = `
  const saveButton = document.getElementById("config-save");
  const banner = document.getElementById("config-banner");
  const bannerIcon = document.getElementById("config-banner-icon");
  const bannerText = document.getElementById("config-banner-text");
  const bannerAction = document.getElementById("config-banner-action");
  const unsavedIndicator = document.getElementById("config-unsaved");

  const SPINNER_ICON = '<span class="sb-spinner"></span>';
  const CHECK_ICON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 5 5 9-10"></path></svg>';
  const ERROR_ICON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M12 8v5M12 16v.5"></path></svg>';
  const SAVED_MESSAGE = "Saved, restarting... The bot will be back in a few seconds.";

  function showBanner(state, text, actionLabel, actionHandler) {
    banner.className = "sb-banner is-" + state;
    banner.setAttribute("role", state === "error" ? "alert" : "status");
    if (state === "progress") {
      bannerIcon.innerHTML = SPINNER_ICON;
    } else if (state === "success") {
      bannerIcon.innerHTML = CHECK_ICON;
    } else {
      bannerIcon.innerHTML = ERROR_ICON;
    }
    bannerText.textContent = text;
    if (actionLabel) {
      bannerAction.textContent = actionLabel;
      bannerAction.onclick = actionHandler;
      bannerAction.classList.remove("sb-hidden");
    } else {
      bannerAction.onclick = null;
      bannerAction.classList.add("sb-hidden");
    }
  }

  function hideBanner() {
    banner.classList.add("sb-hidden");
  }
`;

function renderTextContent(): string {
  return `<div class="sb-config-page">
${renderPageTop('The main settings file, <span class="sb-mono">config.toml</span>, as text.', "/settings/config", "Back to the form")}

<div class="sb-field">
  <label for="config-content">config.toml</label>
  <textarea id="config-content" class="sb-input sb-code-editor" spellcheck="false" placeholder="Loading config..." aria-describedby="config-hint" disabled></textarea>
  <span class="sb-hint" id="config-hint">Plain text. Drag the bottom edge to make it taller.</span>
</div>

${SAVE_BAR}
</div>

<script>
(function () {
  const editor = document.getElementById("config-content");
${BANNER_SCRIPT}
  let savedContent = "";
  let isLoading = true;

  function setEnabled(enabled) {
    editor.disabled = !enabled;
    saveButton.disabled = !enabled;
  }

  function updateUnsaved() {
    unsavedIndicator.classList.toggle("sb-hidden", isLoading || editor.value === savedContent);
  }

  function parseLineNumber(message) {
    const match = message.match(/\\b(?:row|line)\\s+(\\d+)/i);
    return match ? parseInt(match[1], 10) : null;
  }

  function goToLine(lineNumber) {
    const lines = editor.value.split("\\n");
    if (lineNumber < 1 || lineNumber > lines.length) {
      return;
    }
    let offset = 0;
    for (let index = 0; index < lineNumber - 1; index++) {
      offset += lines[index].length + 1;
    }
    editor.focus();
    editor.setSelectionRange(offset, offset);
    const lineHeight = parseFloat(getComputedStyle(editor).lineHeight);
    const step = isNaN(lineHeight) ? 21 : lineHeight;
    editor.scrollTop = Math.max(0, (lineNumber - 1) * step - editor.clientHeight / 3);
  }

  function showSaveError(message) {
    const firstLine = message.split("\\n")[0].trim();
    const text = firstLine.length > 0 ? firstLine : "Could not save config.";
    const lineNumber = parseLineNumber(message);
    if (lineNumber === null) {
      showBanner("error", text);
    } else {
      showBanner("error", text, "Go to line " + lineNumber, function () {
        goToLine(lineNumber);
      });
    }
  }

  async function loadConfig() {
    isLoading = true;
    setEnabled(false);
    unsavedIndicator.classList.add("sb-hidden");
    showBanner("progress", "Loading config...");
    try {
      const response = await fetch("/api/settings/config", { cache: "no-store" });
      const data = await response.json();
      if (!response.ok || typeof data.content !== "string") {
        throw new Error(typeof data.error === "string" ? data.error : "Could not load config.toml.");
      }
      editor.value = data.content;
      savedContent = editor.value;
      isLoading = false;
      setEnabled(true);
      hideBanner();
      updateUnsaved();
    } catch (error) {
      isLoading = false;
      setEnabled(false);
      editor.placeholder = "";
      showBanner("error", "Could not load config.toml.", "Try again", function () {
        void loadConfig();
      });
    }
  }

  async function saveConfig() {
    setEnabled(false);
    unsavedIndicator.classList.add("sb-hidden");
    showBanner("progress", "Saving...");
    try {
      const response = await fetch("/api/settings/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: editor.value }),
      });
      if (response.ok) {
        showBanner("success", SAVED_MESSAGE);
        return;
      }
      const data = await response.json().catch(function () {
        return {};
      });
      showSaveError(typeof data.error === "string" ? data.error : "Could not save config.");
    } catch (error) {
      showSaveError("Could not reach the server.");
    }
    setEnabled(true);
    updateUnsaved();
  }

  saveButton.addEventListener("click", function () {
    void saveConfig();
  });
  editor.addEventListener("input", updateUnsaved);
  void loadConfig();
})();
</script>`;
}

function fieldId(field: ConfigField): string {
  return `config-${field.path.replaceAll(".", "-")}`;
}

function renderRequirement(field: ConfigField): string {
  return field.required ? '<span class="sb-req">Required</span>' : '<span class="sb-opt">(optional)</span>';
}

function renderSecretInput(attributes: string, noun: string): string {
  return `<div class="sb-input-row"><input class="sb-input sb-mono" type="password" ${attributes} ${NO_AUTOFILL_SECRET}><button class="sb-btn sb-btn-secondary" type="button" data-reveal="${escapeHtml(noun)}" aria-label="Show ${escapeHtml(noun)}">Show</button></div>`;
}

function renderSelect(field: ConfigField, attributes: string): string {
  const emptyLabel = field.required ? "Not set" : `Default (${field.defaultValue})`;
  const options = [`<option value="">${escapeHtml(emptyLabel)}</option>`]
    .concat((field.options ?? []).map((option) => `<option value="${escapeHtml(option)}">${escapeHtml(option)}</option>`))
    .join("");
  return `<div class="sb-select-wrap"><select class="sb-input sb-mono" ${attributes}>${options}</select>${SELECT_CHEVRON}</div>`;
}

function renderControl(field: ConfigField): string {
  const id = fieldId(field);
  const attributes = `id="${id}" data-control aria-describedby="${id}-hint"`;
  switch (field.type) {
    case "secret":
      return renderSecretInput(attributes, field.label);
    case "select":
      return renderSelect(field, attributes);
    case "multiline":
      return `<textarea class="sb-input sb-textarea" rows="6" ${attributes} ${NO_AUTOFILL} spellcheck="true"></textarea>`;
    case "number":
      return `<input class="sb-input sb-mono" type="number" step="any" ${attributes} ${NO_AUTOFILL}>`;
    default: {
      if (field.suggestions === undefined) {
        return `<input class="sb-input sb-mono" type="text" ${attributes} ${NO_AUTOFILL}>`;
      }
      const suggestions = field.suggestions.map((suggestion) => `<option value="${escapeHtml(suggestion)}"></option>`).join("");
      return `<input class="sb-input sb-mono" type="text" list="${id}-suggestions" ${attributes} ${NO_AUTOFILL}><datalist id="${id}-suggestions">${suggestions}</datalist>`;
    }
  }
}

function renderField(field: ConfigField): string {
  const id = fieldId(field);
  const open = `<div class="sb-field" data-path="${field.path}" data-type="${field.type}"${field.required ? " data-required" : ""}>`;
  const label = `${escapeHtml(field.label)} ${renderRequirement(field)}`;
  const footer = `<span class="sb-field-error sb-hidden" data-error role="alert"></span><span class="sb-hint" id="${id}-hint">${escapeHtml(field.hint)}</span></div>`;
  if (field.type === "boolean") {
    return `${open}<label class="sb-check"><input class="sb-checkbox" type="checkbox" id="${id}" data-control aria-describedby="${id}-hint"><span>${escapeHtml(field.label)}</span></label>${footer}`;
  }
  if (field.type === "tokenMap") {
    return `${open}<span class="sb-field-label">${label}</span><div class="sb-token-list" data-token-list></div><div><button class="sb-btn sb-btn-secondary sb-btn-sm" type="button" data-add-token>Add device</button></div>${footer}`;
  }
  return `${open}<label for="${id}">${label}</label>${renderControl(field)}${footer}`;
}

function renderSection(section: ConfigSection, index: number): string {
  const headingId = `config-section-${index}`;
  const toggle = section.table === undefined
    ? ""
    : `<button class="sb-toggle" type="button" role="switch" aria-checked="false" aria-labelledby="${headingId}" data-toggle><span></span></button>`;
  const warning = section.table === undefined
    ? ""
    : `<div class="sb-callout is-warning sb-hidden" data-removal-warning role="status">${WARNING_ICON}<div>Saving deletes <span class="sb-mono">[${section.table}]</span> from config.toml, with its values and nearby comments.</div></div>`;
  const fields = section.fields.length === 0
    ? ""
    : `<div class="sb-config-fields" data-fields>${section.fields.map(renderField).join("\n")}</div>`;
  const tableAttribute = section.table === undefined ? "" : ` data-table="${section.table}"`;
  return `<section class="sb-card" aria-labelledby="${headingId}"${tableAttribute}>
  <div class="sb-card-h"><h2 class="sb-h2" id="${headingId}">${escapeHtml(section.title)}</h2>${toggle}</div>
  <div class="sb-card-b sb-config-fields">
    <p class="sb-config-description">${escapeHtml(section.description)}</p>
    ${warning}
    ${fields}
  </div>
</section>`;
}

const TOKEN_ROW_TEMPLATE = `<template id="config-token-row">
  <div class="sb-token-row" data-token-row>
    <div class="sb-field"><label>Device name</label><input class="sb-input sb-mono" type="text" data-token-name ${NO_AUTOFILL}></div>
    <div class="sb-field"><label>Token</label>${renderSecretInput("data-token-value", "token")}</div>
    <button class="sb-btn sb-btn-secondary" type="button" data-remove-token>Remove</button>
  </div>
</template>`;

function renderFormContent(): string {
  return `<div class="sb-config-page">
${renderPageTop('The settings in <span class="sb-mono">config.toml</span>.', "/settings/config/text", "Edit as text")}

<fieldset class="sb-config-form sb-hidden" id="config-form" disabled>
${CONFIG_SECTIONS.map(renderSection).join("\n")}
</fieldset>
${TOKEN_ROW_TEMPLATE}

${SAVE_BAR}
</div>

<script>
(function () {
  const form = document.getElementById("config-form");
  const tokenRowTemplate = document.getElementById("config-token-row");
  const fields = Array.from(form.querySelectorAll("[data-path]"));
  const optionalSections = Array.from(form.querySelectorAll("[data-table]"));
${BANNER_SCRIPT}
  const initialValues = new Map();
  let presentTables = new Set();
  let tokenRowCount = 0;

  function isSwitchedOn(section) {
    return section.querySelector("[data-toggle]").getAttribute("aria-checked") === "true";
  }

  function updateSection(section) {
    const isOn = isSwitchedOn(section);
    const sectionFields = section.querySelector("[data-fields]");
    if (sectionFields) {
      sectionFields.classList.toggle("sb-hidden", !isOn);
    }
    section.querySelector("[data-removal-warning]").classList.toggle("sb-hidden", isOn || !presentTables.has(section.dataset.table));
  }

  function addTokenRow(field, name, token) {
    const row = tokenRowTemplate.content.firstElementChild.cloneNode(true);
    tokenRowCount += 1;
    const inputs = row.querySelectorAll("input");
    const labels = row.querySelectorAll("label");
    inputs.forEach(function (input, index) {
      input.id = "config-token-" + tokenRowCount + "-" + index;
      labels[index].htmlFor = input.id;
    });
    inputs[0].value = name;
    inputs[1].value = token;
    field.querySelector("[data-token-list]").appendChild(row);
    return row;
  }

  function fillField(field, value) {
    if (field.dataset.type === "tokenMap") {
      field.querySelector("[data-token-list]").textContent = "";
      Object.entries(value || {}).forEach(function (entry) {
        addTokenRow(field, entry[0], String(entry[1]));
      });
      return;
    }
    const control = field.querySelector("[data-control]");
    if (field.dataset.type === "boolean") {
      control.checked = value === true;
      return;
    }
    const text = value === undefined ? "" : String(value);
    // A hand-edited value outside the choices must be shown, not replaced.
    if (field.dataset.type === "select" && !Array.from(control.options).some(function (option) { return option.value === text; })) {
      control.add(new Option(text, text));
    }
    control.value = text;
  }

  function readField(field) {
    if (field.dataset.type === "tokenMap") {
      return Array.from(field.querySelectorAll("[data-token-row]")).map(function (row) {
        return [row.querySelector("[data-token-name]").value, row.querySelector("[data-token-value]").value];
      });
    }
    const control = field.querySelector("[data-control]");
    return field.dataset.type === "boolean" ? control.checked : control.value;
  }

  function findTokenProblem(entries) {
    const names = new Set();
    for (const entry of entries) {
      if (entry[0].trim() === "") {
        return "Every device needs a name.";
      }
      if (names.has(entry[0])) {
        return "Two devices are named " + entry[0] + ".";
      }
      names.add(entry[0]);
    }
    return null;
  }

  function collect() {
    const changes = {};
    const sections = {};
    const problems = [];
    optionalSections.forEach(function (section) {
      if (isSwitchedOn(section) !== presentTables.has(section.dataset.table)) {
        sections[section.dataset.table] = isSwitchedOn(section);
      }
    });
    fields.forEach(function (field) {
      const section = field.closest("[data-table]");
      if (section && !isSwitchedOn(section)) {
        return;
      }
      const path = field.dataset.path;
      const type = field.dataset.type;
      const value = readField(field);
      const isBadNumber = type === "number" && field.querySelector("[data-control]").validity.badInput;
      const isChanged = isBadNumber || JSON.stringify(value) !== initialValues.get(path);
      const isNewSection = section !== null && !presentTables.has(section.dataset.table);
      const isEmpty = type === "tokenMap" ? value.length === 0 : type !== "boolean" && value.trim() === "";
      if (field.hasAttribute("data-required") && isEmpty && (isChanged || isNewSection)) {
        problems.push({ field: field, message: type === "tokenMap" ? "Add at least one device." : "This setting is required." });
        return;
      }
      if (!isChanged) {
        return;
      }
      if (isBadNumber) {
        problems.push({ field: field, message: "Enter a number." });
      } else if (type === "tokenMap") {
        const problem = findTokenProblem(value);
        if (problem) {
          problems.push({ field: field, message: problem });
        }
        changes[path] = Object.fromEntries(value);
      } else if (type === "boolean") {
        changes[path] = value;
      } else if (value === "") {
        changes[path] = null;
      } else {
        changes[path] = type === "number" ? Number(value) : value;
      }
    });
    return { changes: changes, sections: sections, problems: problems };
  }

  function isDirty(result) {
    return result.problems.length > 0 || Object.keys(result.changes).length > 0 || Object.keys(result.sections).length > 0;
  }

  function updateUnsaved() {
    const dirty = isDirty(collect());
    saveButton.disabled = form.disabled || !dirty;
    unsavedIndicator.classList.toggle("sb-hidden", form.disabled || !dirty);
  }

  function setEnabled(enabled) {
    form.disabled = !enabled;
    updateUnsaved();
  }

  function setFieldError(field, message) {
    const error = field.querySelector("[data-error]");
    error.textContent = message || "";
    error.classList.toggle("sb-hidden", !message);
    // A device list is only ever refused for its names.
    const selector = field.dataset.type === "tokenMap" ? "[data-token-name]" : "input, select, textarea";
    field.querySelectorAll(selector).forEach(function (control) {
      control.classList.toggle("is-invalid", Boolean(message));
      if (message) {
        control.setAttribute("aria-invalid", "true");
      } else {
        control.removeAttribute("aria-invalid");
      }
    });
  }

  async function loadConfig() {
    showBanner("progress", "Loading config...");
    let data;
    try {
      const response = await fetch("/api/settings/config/form", { cache: "no-store" });
      data = await response.json();
      if (!response.ok) {
        throw new Error(data.error);
      }
    } catch (error) {
      showBanner("error", error.message || "Could not load config.toml.", "Try again", function () {
        void loadConfig();
      });
      return;
    }
    presentTables = new Set(data.sections);
    fields.forEach(function (field) {
      fillField(field, data.values[field.dataset.path]);
      initialValues.set(field.dataset.path, JSON.stringify(readField(field)));
    });
    optionalSections.forEach(function (section) {
      section.querySelector("[data-toggle]").setAttribute("aria-checked", String(presentTables.has(section.dataset.table)));
      updateSection(section);
    });
    form.classList.remove("sb-hidden");
    hideBanner();
    setEnabled(true);
  }

  async function saveConfig() {
    const result = collect();
    fields.forEach(function (field) {
      setFieldError(field, null);
    });
    if (result.problems.length > 0) {
      result.problems.forEach(function (problem) {
        setFieldError(problem.field, problem.message);
      });
      showBanner("error", "Fix the marked settings, then save.");
      const first = result.problems[0].field;
      first.scrollIntoView({ block: "center" });
      const control = first.querySelector("input, select, textarea, button");
      control.focus({ preventScroll: true });
      return;
    }
    setEnabled(false);
    showBanner("progress", "Saving...");
    try {
      const response = await fetch("/api/settings/config/form", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ changes: result.changes, sections: result.sections }),
      });
      if (response.ok) {
        showBanner("success", SAVED_MESSAGE);
        return;
      }
      const data = await response.json();
      showBanner("error", data.error || "Could not save config.");
    } catch (error) {
      showBanner("error", "Could not reach the server.");
    }
    setEnabled(true);
  }

  function handleEdit(event) {
    const field = event.target.closest("[data-path]");
    if (field) {
      setFieldError(field, null);
    }
    updateUnsaved();
  }

  form.addEventListener("input", handleEdit);
  form.addEventListener("change", handleEdit);
  form.addEventListener("click", function (event) {
    const button = event.target.closest("button");
    if (!button) {
      return;
    }
    if (button.hasAttribute("data-toggle")) {
      button.setAttribute("aria-checked", String(button.getAttribute("aria-checked") !== "true"));
      updateSection(button.closest("[data-table]"));
      updateUnsaved();
    } else if (button.hasAttribute("data-reveal")) {
      const input = button.previousElementSibling;
      const reveal = input.type === "password";
      input.type = reveal ? "text" : "password";
      button.textContent = reveal ? "Hide" : "Show";
      button.setAttribute("aria-label", button.textContent + " " + button.dataset.reveal);
    } else if (button.hasAttribute("data-add-token")) {
      const row = addTokenRow(button.closest("[data-path]"), "", "");
      row.querySelector("input").focus();
      handleEdit(event);
    } else if (button.hasAttribute("data-remove-token")) {
      const field = button.closest("[data-path]");
      button.closest("[data-token-row]").remove();
      setFieldError(field, null);
      updateUnsaved();
    }
  });
  saveButton.addEventListener("click", function () {
    void saveConfig();
  });
  void loadConfig();
})();
</script>`;
}

function serveConfigShell(response: http.ServerResponse, config: Config, content: string): void {
  const html = renderPageShell({
    title: "Config",
    content,
    nav: { active: "config", model: config.model, uptime: getUptime() },
  });
  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  response.end(html);
}

export function serveConfigFormPage(response: http.ServerResponse, config: Config): void {
  serveConfigShell(response, config, renderFormContent());
}

export function serveConfigTextPage(response: http.ServerResponse, config: Config): void {
  serveConfigShell(response, config, renderTextContent());
}
