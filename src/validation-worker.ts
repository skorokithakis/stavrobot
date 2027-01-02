import { parentPort } from "node:worker_threads";
import { Ajv } from "ajv";

interface CompileRequest {
  type: "compile";
  schema: unknown;
}

interface ValidateRequest {
  type: "validate";
  schema: unknown;
  value: unknown;
}

type WorkerRequest = CompileRequest | ValidateRequest;

interface ValidationErrorInfo {
  instancePath: string;
  message: string;
}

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isSchema(value: unknown): value is boolean | Record<string, unknown> {
  return typeof value === "boolean" || isPlainObject(value);
}

function findInvalidJsonValue(
  value: unknown,
  path: string,
  seen: Set<object>,
): ValidationErrorInfo | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? null : { instancePath: path, message: "must be a finite number" };
  }
  if (typeof value !== "object" || value === null) {
    return null;
  }
  if (seen.has(value)) {
    return { instancePath: path, message: "must not be circular" };
  }
  seen.add(value);
  try {
    for (const key of Object.keys(value)) {
      const childPath = `${path}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`;
      const invalid = findInvalidJsonValue((value as Record<string, unknown>)[key], childPath, seen);
      if (invalid !== null) {
        return invalid;
      }
    }
    return null;
  } finally {
    seen.delete(value);
  }
}

function createValidator(schema: unknown): ((value: unknown) => boolean) & {
  errors?: Array<{ instancePath?: unknown; message?: unknown }> | null;
} | null {
  if (!isSchema(schema)) {
    return null;
  }
  if (typeof schema === "object" && schema !== null && Object.hasOwn(schema, "$async") && Boolean(schema["$async"])) {
    return null;
  }
  if (findInvalidJsonValue(schema, "", new Set<object>()) !== null) {
    return null;
  }
  const ajv = new Ajv({
    allErrors: false,
    addUsedSchema: false,
    strict: false,
    validateFormats: false,
    ownProperties: true,
    strictNumbers: true,
  });
  try {
    if (ajv.validateSchema(schema) !== true) {
      return null;
    }
    const validator = ajv.compile(schema) as ((value: unknown) => boolean) & {
      errors?: Array<{ instancePath?: unknown; message?: unknown }> | null;
      $async?: unknown;
    };
    if (validator.$async === true) {
      return null;
    }
    return validator;
  } catch {
    return null;
  }
}

parentPort?.on("message", (request: WorkerRequest) => {
  if (request.type === "compile") {
    const response: CompileResponse = { type: "compile", ok: createValidator(request.schema) !== null };
    parentPort?.postMessage(response);
    return;
  }

  const validator = createValidator(request.schema);
  if (validator === null) {
    const response: ValidateResponse = { type: "validate", schemaValid: false };
    parentPort?.postMessage(response);
    return;
  }
  const invalid = findInvalidJsonValue(request.value, "", new Set<object>());
  if (invalid !== null) {
    const response: ValidateResponse = { type: "validate", schemaValid: true, valid: false, errors: [invalid] };
    parentPort?.postMessage(response);
    return;
  }
  let valid = false;
  try {
    valid = validator(request.value) === true;
  } catch {
    valid = false;
  }
  if (valid) {
    const response: ValidateResponse = { type: "validate", schemaValid: true, valid: true };
    parentPort?.postMessage(response);
    return;
  }
  const errors: ValidationErrorInfo[] = (validator.errors ?? []).map((error) => ({
    instancePath: typeof error.instancePath === "string" ? error.instancePath : "",
    message: typeof error.message === "string" && error.message !== "" ? error.message : "invalid value",
  }));
  const response: ValidateResponse = { type: "validate", schemaValid: true, valid: false, errors };
  parentPort?.postMessage(response);
});
