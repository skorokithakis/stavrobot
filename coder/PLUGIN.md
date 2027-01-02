# Stavrobot plugin guide

## What is Stavrobot?

Stavrobot is a personal AI assistant that runs as a Docker-based service. It can be extended with plugins — collections of tools that the assistant can discover and run.

## What is a plugin?

A plugin is a directory (or git repository) containing one or more tools. Each tool is an executable script that receives JSON on stdin and writes JSON to stdout. Plugins are installed via the plugin-runner and placed in the `data/plugins/` directory.

Some plugins are MCP servers: their manifest declares `"type": "mcp"`, and their tools come from a [Model Context Protocol](https://modelcontextprotocol.io) server instead of scripts. They are created and managed by the plugin-runner through the settings page, and the coder never edits them. The rest of this guide is about script plugins.

## Directory structure

A plugin is typically a git repository. The plugin manifest lives at the repository root, and each tool is a subdirectory containing its own manifest and entrypoint.

```
my-plugin/                 # Repository root (e.g., github.com/user/my-plugin)
├── manifest.json          # Plugin manifest (required, at repo root)
├── README.md              # Plugin documentation (required)
├── init.py                # Init script (declared in manifest)
├── my_tool/
│   ├── manifest.json      # Tool manifest (required)
│   └── run.py             # Entrypoint (any executable filename)
└── another_tool/
    ├── manifest.json
    └── run.sh
```

When installed, the repository is cloned into `data/plugins/my-plugin/`.

## New plugin

If creating a new plugin:

1. Never read config.json. It contains secrets.
2. You may use git in the plugin directory to track your work, but do not add a
   remote and do not push anywhere.
3. If you use git, .gitignore config.json and the usual ignored files for the stack
   (e.g. __pycache__, .pyc). Do not commit PLUGIN.md.


## README

Every plugin must include a `README.md` at the repository root. It is published as the plugin's public page on `https://stavrobot.stavros.io/plugins/`, so write it for a person deciding whether to install the plugin.

Cover these, in this order:

- What the plugin does, in one or two sentences.
- What the user needs before installing: an account, an API key, a service running on their network.
- How to install it: "Tell Stavrobot to install `<git URL>`".
- Each configuration key, what it is for, and where to get the value.
- The tools the plugin provides, and what each one does.

Keep it short. The reader is deciding whether they want the plugin, not learning to operate it. Anything that only a maintainer needs, such as repository layout or publishing steps, belongs in a separate file.

Two constraints apply once the README is published:

- Use markdown only. Raw HTML is escaped when the page is built and renders as visible text, so a `<div>` or an `<img>` tag will appear literally.
- Links must use `http`, `https` or `mailto`. Any other scheme is replaced with `#`.

## Plugin manifest

The `manifest.json` at the root of the plugin directory describes the plugin:

```json
{
  "name": "my-plugin",
  "description": "One short sentence on what this plugin is for (e.g. 'A plugin for your Google Maps places').",
  "summary": "Manage your Google Maps places.",
  "instructions": "Optional setup notes or usage guidance for the user.",
  "init": {
    "entrypoint": "init.py",
    "async": false
  }
}
```

- `name` (string, required): The plugin's unique identifier. Used to namespace tools. Must contain only lowercase letters, digits, and hyphens (`[a-z0-9-]`).
- `description` (string, required): One short sentence on what the plugin is for. It is in the assistant's context on every turn. See "Writing the description and the summary" below.
- `summary` (string, optional): A short one-line description (roughly under 80 characters) shown in the public plugin listing on stavrobot.stavros.io. Falls back to `description` when absent.
- `instructions` (string, optional): Setup notes or usage guidance for the user. See "Plugin instructions" below.
- `init` (object, optional): Declares an init script.
  - `entrypoint` (string, required): The filename of the executable script at the plugin root.
  - `async` (boolean, optional, defaults to false): If true, the init script runs in the background and does not block install/update.

### Writing the description and the summary

These two fields look similar but have different readers.

`description` is in the assistant's context on every turn, next to the plugin's tool names. Its only job is to tell the assistant when to open the plugin. Keep it to one short sentence that says what the plugin is for: the service and the domain (e.g. "A plugin for the trip management app Wherewhen."). Do not put usage rules here.

Put usage rules in the tool descriptions instead. The assistant reads them with `manage_plugins show` when it uses the plugin, so they cost nothing on other turns. If the assistant must do a specific action, give it a tool for that action. A tool name works better than a rule in prose.

`summary` is read by a person scanning a table of every available plugin. One line, under 80 characters, no line breaks. The usual shape is a verb, an object, and the service:

```
Check weather forecasts via OpenMeteo
Track packages via 17track
Manage Google Calendar events
Text-to-speech using ElevenLabs voices
```

Do not repeat the plugin's name in the summary, because it is already shown next to it. Do not end it with a full stop. Do not write "A plugin that..." or "This plugin lets you...", because every row in the table is a plugin.

If `summary` is absent, the listing falls back to `description`. That works, but a description written to brief the assistant is usually too long for a table, so set `summary` if the plugin is published.

## Plugin configuration

The plugin manifest can declare an optional `config` field listing configuration values the plugin needs:

```json
{
  "name": "google-calendar",
  "description": "Manage your Google Calendar.",
  "config": {
    "api_key": {
      "description": "Google Calendar API key",
      "required": true
    },
    "calendar_id": {
      "description": "Default calendar ID",
      "required": false,
      "type": "text",
      "default": "primary"
    },
    "include_declined": {
      "description": "Include declined events",
      "required": false,
      "type": "boolean",
      "default": false
    }
  }
}
```

Each config entry has:

- `description` (string, required): Explains what this value is for.
- `required` (boolean, required): Whether the plugin needs this value to function.
- `type` (string, optional): One of `secret`, `text`, `boolean`, `number`, or `select`. It controls the input the settings page shows and the validation applied when a value is saved. It defaults to `secret`. Secret values are hidden in the settings UI: the page only shows whether they are set, never the value. Only use `text`, `boolean`, `number`, or `select` for clearly non-sensitive values, and never mark API keys, tokens, passwords, or anything that could grant access as non-secret.
- `options` (array of strings, required for `select`): The allowed values. A `select` without a non-empty array of non-empty strings is treated as `secret`.
- `default` (any, optional): An initial value written to `config.json` at install time (and for newly-added keys on update). Once written, it behaves like any user-set value and can be overwritten with `configure_plugin`. Keys with a default do not require user action after install.

Configuration values are stored in a `config.json` file at the plugin's root directory (next to `manifest.json`). This file is not part of the git repo — it is created after installation. It is a plain JSON object mapping config keys to their values. Boolean and number values are stored as JSON booleans and numbers, not strings:

```json
{
  "api_key": "your-api-key-here",
  "calendar_id": "primary",
  "include_declined": false
}
```

Tools can read their plugin's configuration from `../config.json` relative to their working directory. The tool's working directory is its own subdirectory, one level below the plugin root.

## Permissions

Each plugin has a `permissions` list that controls which of the plugin's tools the LLM is allowed to call. The user manages it on the web settings page, and `plugin-runner` stores it in its own file, outside the plugin directory. Plugin authors do not declare or manage it, and it is not part of `config.json`.

- `["*"]` (the default) means all tools are available.
- `[]` means the plugin is disabled entirely.
- An explicit list like `["tool_a", "tool_b"]` restricts the LLM to only those tools.

```json
{
  "api_key": "your-api-key-here"
}
```

A `permissions` key in `config.json` has no effect, so tools must not read it, write it, or depend on it. Older versions kept the list there; `plugin-runner` moves it out the first time it starts up.

## Plugin instructions

The plugin manifest can include an optional `instructions` field containing setup notes, usage guidance, or other information intended for the end user.

When a plugin is installed or inspected, the agent receives these instructions and relays them to the user verbatim. After an update, it receives and relays them only when the update changes them. The agent will not follow the instructions itself.

Instructions longer than 5000 characters are truncated before being shown to the user.

## Init scripts

An init script is declared in the plugin manifest via the `init` field. The `entrypoint` value names the executable file at the plugin root. The script must be executable (`chmod +x`).

The init script runs automatically after install, and after an update that changes the plugin's commit. If an update finds the plugin already at the latest commit, it does nothing and does not run the init script. The init runs as the plugin's system user with the same restricted environment as tools. The working directory is the plugin root (not a tool subdirectory). It receives no stdin input.

Anything the init script writes to stdout is captured and returned to the agent as `init_output` in the install/update response. Use this to report setup results, generated credentials, or other information the agent should see.

**Sync init** (default, `"async": false`): 30-second timeout. Blocks install/update until the script exits. A non-zero exit code or timeout fails the operation.

**Async init** (`"async": true`): 5-minute timeout. Does not block install/update — the operation completes immediately and the init result is delivered via callback when the script finishes. A non-zero exit code or timeout reports failure via callback.

Typical uses: downloading models, compiling native extensions, creating cache directories.

### Example: init.py

```python
#!/usr/bin/env -S uv run
# /// script
# dependencies = []
# ///

from pathlib import Path


def main() -> None:
    """Create a cache directory for the plugin."""
    Path("cache").mkdir(exist_ok=True)


main()
```

## Tool manifest

Each tool subdirectory contains its own `manifest.json`:

```json
{
  "name": "my_tool",
  "description": "What this tool does.",
  "entrypoint": "run.py",
  "async": false,
  "parameters": {
    "param_name": {
      "type": "string",
      "description": "What this parameter is for."
    }
  }
}
```

- `name` (string, required): The tool's name within the plugin.
- `description` (string, required): Shown when inspecting the plugin. This is the place for usage rules and caveats.
- `entrypoint` (string, required): The filename of the executable script inside the tool directory.
- `async` (boolean, optional, defaults to false): If true, the tool runs asynchronously and the result is delivered via callback instead of inline.
- `parameters` (object, required): Parameter definitions. Each key is a parameter name; each value requires string `type` and `description` fields. Any string is accepted for `type`, including `string`, `integer`, `number`, `boolean`, `file`, `array`, and `object`. Use an empty object `{}` if the tool takes no parameters. See "Receiving files" for how `file` parameters work.
- Nested keys within a parameter definition, such as `items`, `properties`, and `required`, are preserved but not enforced. `manage_plugins` with `action: "show"` exposes definitions to the model as TOON text, not provider tool JSON Schema.
- `run_plugin_tool` accepts arguments as a JSON-encoded `parameters` string.
- `approval` (object, optional): Makes the tool wait for the owner's approval before it runs. See "Approval" below.

### Async tools

Only set `async: true` for tools that are expected to run for more than 30 seconds. Async tools add complexity because the result arrives as a separate message rather than inline, which can be disorienting for the agent. Prefer synchronous tools whenever possible.

### Approval

Some tools should not run until the owner has seen the call, such as a tool that runs a command on a server. A tool asks for this with the `approval` field in its tool manifest. Stavrobot handles the approval between the assistant's call and the run of the tool. The tool script needs no change, and it cannot see or change an approval.

The field has two forms:

- `{}`: every call of the tool waits for the owner's approval.
- `{ "parameter": "<name>" }`: the tool has one approval parameter, and calls are
  grouped by its value. The owner approves a call, and can then allow later calls with
  the same value for an hour, a day, or with no end. The approval parameter must be one
  that the tool declares in `parameters`, and its value must be a string.

Example: a tool that runs a command on a server the user names.

```json
{
  "name": "run_command",
  "description": "Run a shell command on a server.",
  "entrypoint": "run.py",
  "approval": { "parameter": "host" },
  "parameters": {
    "host": {
      "type": "string",
      "description": "The server to run the command on."
    },
    "command": {
      "type": "string",
      "description": "The command to run."
    }
  }
}
```

With this manifest, a call for the server `203.0.113.10` waits until the owner approves it. The owner can approve that one call, or allow any command on `203.0.113.10` for an hour, a day, or with no end. A call for another server waits for its own approval.

Choose the form like this:

- Use `{ "parameter": "<name>" }` when the tool acts on one thing that the user names, such as a server, an account, or a repository, and the owner may want to allow the tool on that thing alone.
- Use `{}` when no single parameter separates the calls the owner should see from the others, or when the owner should see every call. The owner can then approve one call or allow the tool as a whole.

Rules:

- The value of the approval parameter is compared as an exact string. `203.0.113.10`
  and `203.0.113.10 ` are different values, and so are two values that differ only in
  case.
- The field must be an object. A field with any key other than `parameter`, or a
  `parameter` that the tool does not declare, makes Stavrobot refuse every call of the
  tool with an error.
- A call whose approval parameter is missing or is not a string is refused with an error.
- A tool with an `approval` field cannot have a parameter of type `file`. Stavrobot refuses every call of such a tool with an error that says approvals do not support file parameters yet. The approval covers the call as the owner saw it, which holds only the path of the file, and the file could change between the approval and the run.
- The approvals the owner gave to a plugin are deleted when the plugin is removed or installed again. After that, every call waits for a new approval.
- A call that waits for approval does not reach the tool. Stavrobot tells the assistant that the call is waiting, and tells it again when the owner approves. The assistant then makes the same call again, so the tool runs once.

## Producing files

Tools can produce files by writing them to the directory named by the `STAVROBOT_OUTPUT_DIR` environment variable (in Python, `os.environ["STAVROBOT_OUTPUT_DIR"]`). The plugin-runner creates this directory fresh for every tool run, owns it as the plugin's user, and restricts it to that user. After the tool exits, the plugin-runner scans the directory and transports any files it finds to the main app. The agent is told the directory where the files were saved and can construct the full path.

`STAVROBOT_TEMP_DIR` is a deprecated alias for `STAVROBOT_OUTPUT_DIR`. It is still set, and will stay set permanently, so existing plugins keep working, but new plugins should use `STAVROBOT_OUTPUT_DIR`.

Rules:

- The enclosing run directory is owned by root with mode 0711, so you can reach `input/` and `output/` but cannot create, rename, or replace entries in the run directory itself.
- Only top-level files are transported. Subdirectories are ignored.
- Everything left in the output directory is returned to the agent. To return a changed version of an input file, write a new file there. Do not use the output directory for scratch files; use a temporary directory from your language's standard library instead (in Python, `tempfile.TemporaryDirectory()`).
- `STAVROBOT_OUTPUT_DIR` is different for every run and is deleted after the run. Do not hardcode `/tmp/<plugin_name>/` or rely on files persisting between runs.
- Each run gets its own randomly named directory, so concurrent runs do not collide. This is not a security boundary between runs of the same plugin: they all run as the same Unix user, so a deliberately misbehaving run can still reach another run's directory if it finds the name.
- Do not write outputs to `/tmp/<plugin_name>/`. That legacy path is not transported; the runner warns and deletes it after the run.
- Maximum total file size per tool run is 25 MB. If the limit is exceeded, no files are transported and a warning is logged.
- File transport works for both synchronous and asynchronous tools. For async tools, the files are delivered as attachments alongside the callback message.

The tool's text output should reference produced files by filename (e.g., `"Generated audio: output.mp3"`). The agent will combine that with the directory path it receives to locate the file.

Common use cases: TTS audio, generated images, exported data files.

### Example: a tool that produces an audio file

```python
#!/usr/bin/env -S uv run
# /// script
# dependencies = ["gtts"]
# ///

import json
import os
import sys
from pathlib import Path


def main() -> None:
    """Convert text to speech and write the audio file to the output directory."""
    params = json.load(sys.stdin)

    from gtts import gTTS

    output_dir = Path(os.environ["STAVROBOT_OUTPUT_DIR"])
    tts = gTTS(params["text"])
    tts.save(output_dir / "output.mp3")
    json.dump({"file": "output.mp3"}, sys.stdout)


main()
```

## Receiving files

To accept a file from the user, declare a parameter with `"type": "file"` in the tool manifest. When the LLM calls `run_plugin_tool`, it passes the absolute path to the file (e.g. a path it received from an incoming attachment or from `manage_files`). The system reads the file, transports it to the plugin-runner container, and writes it into the run's input directory. At runtime, the parameter value in the JSON on stdin will be the materialized file path (e.g., `/tmp/stavrobot-run-<uuid>/input/voice-note.ogg`), ready to read.

Use `"type": "file"` any time a tool needs to operate on a file the user has sent (audio, images, documents, etc.) rather than asking the user to provide the file contents as text.

Rules:

- Read input files only through the path in the parameter. `STAVROBOT_INPUT_DIR` names the run's input directory if you need it for containment checks, but the parameter path is the supported way to find each file.
- Input files are written before the tool runs, in a directory separate from the output directory, so they are never returned as outputs.
- Each run gets a fresh, randomly named directory, so input files from a previous or parallel run are not present by accident. Runs of the same plugin share a Unix user, so this does not stop deliberate access.
- Do not assume a fixed `/tmp/<plugin_name>/` path.
- The same 25 MB size limit applies to input files.

### Example: a tool that receives an audio file

Tool manifest:

```json
{
  "name": "transcribe",
  "description": "Transcribe an audio file.",
  "entrypoint": "run.py",
  "parameters": {
    "audio": {
      "type": "file",
      "description": "The audio file to transcribe."
    }
  }
}
```

Tool entrypoint:

```python
#!/usr/bin/env -S uv run
# /// script
# dependencies = ["openai-whisper"]
# ///

import json
import sys


def main() -> None:
    """Transcribe an audio file passed as a file path."""
    params = json.load(sys.stdin)

    import whisper

    model = whisper.load_model("base")
    result = model.transcribe(params["audio"])
    json.dump({"text": result["text"]}, sys.stdout)


main()
```

## Runtime environment

Plugin tools run inside the `plugin-runner` Docker container, which is completely separate from the main app container. This means:

- Tools cannot access the app's filesystem, source code, secrets, or config.
- Each plugin runs as its own dedicated system user (`plug_<name>`). Plugin directories are restricted with `chmod 700`, so a plugin cannot read or write any other plugin's files or configuration. A plugin can only access its own directory (e.g., `/plugins/my-plugin/`) and the per-run temp directories belonging to its plugin user (e.g. `/tmp/stavrobot-run-<uuid>/`, which holds the input and output directories named by `STAVROBOT_INPUT_DIR` and `STAVROBOT_OUTPUT_DIR`).
- Tools can make outbound network requests (there is no network isolation).

The following runtimes and tools are available in the container:

- `uv` (with a pre-installed Python)
- `python3`
- `node` (Node.js 26)
- `git`
- `ssh` / `openssh-client`
- `curl`
- `build-essential` (gcc, make, etc.)

The environment passed to the tool process is minimal: only `PATH`, `UV_CACHE_DIR`, `UV_PYTHON_INSTALL_DIR`, `SSL_CERT_FILE`, and `HOME` are set. `HOME` points to a writable per-plugin cache directory (`/cache/<plugin-name>/home`). `SSL_CERT_FILE` points to the system CA bundle so HTTPS requests work out of the box. Variables like `USER` and `PYTHONPATH` are not set. The bundled `stavrobot` Python helper module is available only to standalone scripts, not plugin tools or init scripts.

## How tools are called

- The entrypoint is executed as a subprocess inside the plugin-runner container.
- The working directory is set to the tool's own subdirectory (e.g., `/plugins/my-plugin/my_tool/`).
- Parameters are passed as a JSON object on stdin.
- The tool must write a JSON object to stdout. Be thoughtful about the data you return — tool output consumes context in the LLM conversation, so each field should earn its place. Consider whether a personal assistant would plausibly use a given piece of data when deciding what to include. For example, a place-search tool should return the name, address, rating, opening hours, phone number, and website — but probably not the business registration number or raw API metadata. When in doubt, lean towards including the field rather than dropping it, but don't blindly pass through entire API responses.
- Exit code 0 means success; non-zero means failure.
- Stderr is captured and returned as the error message on failure.
- There is a 30-second timeout.

## Writing tools in Python

Use a `uv` shebang so dependencies are resolved automatically at runtime:

```python
#!/usr/bin/env -S uv run
# /// script
# dependencies = ["requests"]
# ///
```

The script must be executable (`chmod +x run.py`).

## Writing tools in Node.js

In Node.js, read stdin using file descriptor `0`, not the path `"/dev/stdin"`. The plugin-runner spawns tools with socketpair-backed stdio, and opening `/dev/stdin` as a path fails with `ENXIO` because the kernel rejects `open()` on a socket.

```javascript
#!/usr/bin/env node

const fs = require("fs");

const input = fs.readFileSync(0, "utf-8");
const params = JSON.parse(input);
```

The script must be executable (`chmod +x run.js`).

### Node.js dependencies

Plugins run as restricted system users without root permissions, so `npm install -g` will fail with a permission error. Use one of these approaches instead:

- **CLI packages**: Use `npx <package>` to download and run a package without installing it globally. This is the simplest option when you just need to invoke a CLI tool.
- **Library dependencies**: Run `npm install` (without `-g`) in the plugin directory from your init script. This creates a local `node_modules/` within the plugin's own directory, which the plugin user has write access to.

Unlike Python's `uv`, which resolves inline dependencies automatically at runtime, Node.js requires an explicit install step. If your plugin needs npm library dependencies, use an init script to install them.

## Writing tools in other languages

Any executable works — use a shebang line. Node.js and Python are available in the runtime environment. The script must be executable (`chmod +x`).

## Parameter validation

The plugin runner performs limited top-level validation before the tool script runs:

- Unknown top-level keys (not declared in the tool manifest's `parameters`) are rejected with HTTP 400. The error response includes the full parameter schema so the caller can self-correct.
- Values declared as `string`, `number`, `integer`, or `boolean` are type-checked. `file` parameters use separate materialization and handling; other accepted type strings, including `array` and `object`, are not type-checked.

Tools must validate missing parameters and every constraint beyond these checks, including constraints expressed by nested keys.

## Example: a complete tool

A Python tool that takes a `query` string and returns a result:

```python
#!/usr/bin/env -S uv run
# /// script
# dependencies = []
# ///

import json
import sys


def main() -> None:
    """Read a query from stdin and return a result."""
    params = json.load(sys.stdin)
    query = params["query"]
    result = f"You asked: {query}"
    json.dump({"result": result}, sys.stdout)


main()
```

With the accompanying `manifest.json`:

```json
{
  "name": "echo_query",
  "description": "Echo the query back to the caller.",
  "entrypoint": "run.py",
  "parameters": {
    "query": {
      "type": "string",
      "description": "The query to echo."
    }
  }
}
```

## Example: a tool that reads config

A tool that reads an API key from `config.json`:

```python
#!/usr/bin/env -S uv run
# /// script
# dependencies = ["requests"]
# ///

import json
import sys
from pathlib import Path


def main() -> None:
    """Fetch data using an API key from config.json."""
    config = json.loads(Path("../config.json").read_text())
    api_key = config["api_key"]
    params = json.load(sys.stdin)
    # Use api_key and params["query"] to call an external API.
    json.dump({"result": f"Fetched with key ending in ...{api_key[-4:]}"}, sys.stdout)


main()
```

## Testing

Tools can be tested locally by piping JSON to stdin:

```bash
echo '{"query": "test"}' | ./run.py
```
