import { Worker } from "node:worker_threads";

export const VALIDATION_WORKER_TIMEOUT_MS = 5_000;
export const MAX_ACTIVE_SCHEMA_WORKERS = 4;
export const SCHEMA_WORKER_MAX_OLD_GENERATION_MB = 64;

const OVERLOAD_ERROR = "Schema validation is overloaded; try again later.";
let activeSchemaWorkers = 0;

export interface ValidationErrorInfo {
  instancePath: string;
  message: string;
}

interface CompileRequest {
  type: "compile";
  schema: unknown;
}

interface ValidateRequest {
  type: "validate";
  schema: unknown;
  value: unknown;
}

type ValidationWorkerRequest = CompileRequest | ValidateRequest;

interface CompileResponse {
  type: "compile";
  ok: boolean;
}

interface ValidateResponse {
  type: "validate";
  schemaValid: boolean;
  valid?: boolean;
  errors?: ValidationErrorInfo[];
}

type ValidationWorkerResponse = CompileResponse | ValidateResponse;

export function createAbortError(): Error {
  const error = new Error("Prompt aborted.");
  error.name = "AbortError";
  return error;
}

function validationWorkerUrl(): URL {
  const sourceUrl = new URL(import.meta.url);
  const filename = sourceUrl.pathname.endsWith(".ts") ? "./validation-worker.ts" : "./validation-worker.js";
  return new URL(filename, sourceUrl);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function runValidationWorkerTask(
  request: ValidationWorkerRequest,
  signal: AbortSignal | undefined,
  timeoutMessage: string,
  failureMessage: string,
): Promise<ValidationWorkerResponse> {
  if (signal?.aborted === true) {
    return Promise.reject(createAbortError());
  }
  if (activeSchemaWorkers >= MAX_ACTIVE_SCHEMA_WORKERS) {
    return Promise.reject(new Error(OVERLOAD_ERROR));
  }
  const worker = new Worker(validationWorkerUrl(), {
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: SCHEMA_WORKER_MAX_OLD_GENERATION_MB },
  });
  activeSchemaWorkers++;
  let capacityReleased = false;
  worker.once("exit", () => {
    if (!capacityReleased) {
      capacityReleased = true;
      activeSchemaWorkers--;
    }
  });
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  return new Promise<ValidationWorkerResponse>((resolve, reject) => {
    const finish = (action: () => void): void => {
      if (finished) {
        return;
      }
      finished = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      signal?.removeEventListener("abort", onAbort);
      worker.off("message", onMessage);
      void worker.terminate().catch(() => undefined);
      action();
    };
    const onMessage = (response: ValidationWorkerResponse): void => {
      finish(() => resolve(response));
    };
    const onError = (): void => {
      finish(() => reject(new Error(failureMessage)));
    };
    const onExit = (): void => {
      finish(() => reject(new Error(failureMessage)));
    };
    const onAbort = (): void => {
      finish(() => reject(createAbortError()));
    };

    timer = setTimeout(() => {
      finish(() => reject(new Error(timeoutMessage)));
    }, VALIDATION_WORKER_TIMEOUT_MS);
    worker.on("message", onMessage);
    worker.on("error", onError);
    worker.on("exit", onExit);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      worker.postMessage(request);
    } catch {
      finish(() => reject(new Error(failureMessage)));
    }
  });
}

export async function compileSchemaInWorker(schema: unknown, signal: AbortSignal | undefined): Promise<void> {
  if (typeof schema !== "boolean" && !isPlainObject(schema)) {
    throw new Error("Invalid schema.");
  }
  if (typeof schema === "object" && schema !== null && Boolean(schema["$async"])) {
    throw new Error("Invalid schema.");
  }
  const response = await runValidationWorkerTask(
    { type: "compile", schema },
    signal,
    "Schema validation timed out.",
    "Invalid schema.",
  );
  if (response.type !== "compile" || response.ok !== true) {
    throw new Error("Invalid schema.");
  }
}

export async function validateOutputInWorker(
  schema: unknown,
  value: unknown,
  signal: AbortSignal | undefined,
): Promise<ValidationErrorInfo[] | null> {
  const response = await runValidationWorkerTask(
    { type: "validate", schema, value },
    signal,
    "Model response validation timed out.",
    "Model response validation failed.",
  );
  if (response.type !== "validate") {
    throw new Error("Model response validation failed.");
  }
  if (response.schemaValid !== true) {
    throw new Error("Invalid schema.");
  }
  if (response.valid === true) {
    return null;
  }
  if (response.valid !== false) {
    throw new Error("Model response validation failed.");
  }
  return Array.isArray(response.errors) ? response.errors : [];
}

export function formatValidationErrors(errors: ReadonlyArray<{ instancePath?: unknown; message?: unknown }>): string {
  const descriptions = errors.slice(0, 3).map((error) => {
    const path = typeof error.instancePath === "string" && error.instancePath !== "" ? error.instancePath : "root";
    const message = typeof error.message === "string" && error.message !== "" ? error.message : "invalid value";
    return `${path}: ${message}`;
  });
  return descriptions.length === 0 ? "unknown validation error" : descriptions.join("; ");
}
