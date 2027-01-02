import { describe, expect, it, vi } from "vitest";
import {
  MAX_ACTIVE_SCHEMA_WORKERS,
  VALIDATION_WORKER_TIMEOUT_MS,
  compileSchemaInWorker,
  validateOutputInWorker,
} from "./schema-validation.js";

describe("schema validation worker", () => {
  it("compiles a schema and validates output off the main thread", async () => {
    const schema = {
      type: "object",
      properties: { title: { type: "string" } },
      required: ["title"],
      additionalProperties: false,
    };

    await expect(compileSchemaInWorker(schema, undefined)).resolves.toBeUndefined();
    await expect(validateOutputInWorker(schema, { title: "ok" }, undefined)).resolves.toBeNull();
    await expect(validateOutputInWorker(schema, { title: 7 }, undefined)).resolves.toEqual([
      { instancePath: "/title", message: "must be string" },
    ]);
  });

  it("does not treat an inherited toString property as satisfying required", async () => {
    const schema = { type: "object", required: ["toString"] };

    await expect(validateOutputInWorker(schema, {}, undefined)).resolves.toEqual([
      { instancePath: "", message: "must have required property 'toString'" },
    ]);
  });

  it("rejects nested non-finite values during output validation", async () => {
    const schema = { type: "object" };

    await expect(validateOutputInWorker(schema, { nested: [1e999] }, undefined)).resolves.toEqual([
      { instancePath: "/nested/0", message: "must be a finite number" },
    ]);
  });

  it("keeps the main thread responsive and cancels in-flight validation", async () => {
    const schema = { type: "string", pattern: "^(a+)+$" };
    const value = `${"a".repeat(27)}!`;
    const controller = new AbortController();
    let timerElapsed: number | undefined;
    const started = Date.now();
    const timer = setTimeout(() => {
      timerElapsed = Date.now() - started;
      controller.abort();
    }, 50);

    await expect(validateOutputInWorker(schema, value, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
      message: "Prompt aborted.",
    });
    clearTimeout(timer);

    expect(timerElapsed).toBeDefined();
    expect(timerElapsed as number).toBeLessThan(500);
  });

  it("times out a validation that never finishes and terminates the worker", async () => {
    vi.useFakeTimers();
    try {
      const schema = { type: "string", pattern: "^(a+)+$" };
      const value = `${"a".repeat(27)}!`;
      const pending = validateOutputInWorker(schema, value, undefined);
      const assertion = expect(pending).rejects.toThrow("Model response validation timed out.");

      await vi.advanceTimersByTimeAsync(VALIDATION_WORKER_TIMEOUT_MS + 1_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects an already-aborted schema compilation without starting work", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(compileSchemaInWorker({ type: "object" }, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
      message: "Prompt aborted.",
    });
  });

  it("caps active workers, returns an overload error, and releases capacity on exit", async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const schema = { type: "string", pattern: "^(a+)+$" };
    const value = `${"a".repeat(27)}!`;
    const controllers = Array.from(
      { length: MAX_ACTIVE_SCHEMA_WORKERS },
      () => new AbortController(),
    );
    const pending = controllers.map((controller) => validateOutputInWorker(schema, value, controller.signal));
    const assertions = pending.map((promise) => expect(promise).rejects.toMatchObject({
      name: "AbortError",
      message: "Prompt aborted.",
    }));

    await expect(validateOutputInWorker(schema, value, undefined)).rejects.toThrow(
      "Schema validation is overloaded; try again later.",
    );

    controllers.forEach((controller) => controller.abort());
    await Promise.all(assertions);

    await vi.waitFor(async () => {
      await expect(compileSchemaInWorker({ type: "object" }, undefined)).resolves.toBeUndefined();
    }, { timeout: 5_000 });
  });
});
