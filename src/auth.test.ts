import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OAuthAuth, OAuthCredential } from "@earendil-works/pi-ai";
import type { Config } from "./config.js";
import { AuthError, getApiKey } from "./auth.js";

vi.mock("./log.js", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { log } from "./log.js";

const PROVIDER_ID = "test-oauth";

let temporaryDirectory: string;
let authFile: string;

function createConfig(): Config {
  return {
    provider: PROVIDER_ID,
    authFile,
  } as unknown as Config;
}

function createOAuthAuth(apiKey: string): OAuthAuth {
  return {
    name: "Test OAuth",
    login: vi.fn(),
    refresh: vi.fn(),
    toAuth: vi.fn().mockResolvedValue({ apiKey }),
  };
}

beforeEach((): void => {
  temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "stavrobot-auth-"));
  authFile = path.join(temporaryDirectory, "auth.json");
});

afterEach((): void => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(temporaryDirectory, { recursive: true, force: true });
});

describe("getApiKey", (): void => {
  it("accepts an untagged legacy credential without refreshing it", async (): Promise<void> => {
    const legacyCredentials = {
      [PROVIDER_ID]: {
        refresh: "legacy-refresh-token",
        access: "legacy-access-token",
        expires: Date.now() + 60_000,
      },
    };
    fs.writeFileSync(authFile, JSON.stringify(legacyCredentials), "utf-8");
    const oauth = createOAuthAuth("resolved-api-key");

    await expect(getApiKey(createConfig(), () => oauth)).resolves.toBe("resolved-api-key");

    expect(oauth.refresh).not.toHaveBeenCalled();
    expect(oauth.toAuth).toHaveBeenCalledWith(expect.objectContaining({
      type: "oauth",
      refresh: "legacy-refresh-token",
      access: "legacy-access-token",
    }));
    expect(JSON.parse(fs.readFileSync(authFile, "utf-8"))).toEqual(legacyCredentials);
  });

  it("refreshes expired credentials and persists the type-tagged replacement", async (): Promise<void> => {
    const expiredCredentials = {
      refresh: "expired-refresh-token",
      access: "expired-access-token",
      expires: Date.now() - 1,
    };
    const refreshedCredentials: OAuthCredential = {
      type: "oauth",
      refresh: "refreshed-refresh-token",
      access: "refreshed-access-token",
      expires: Date.now() + 60_000,
    };
    fs.writeFileSync(authFile, JSON.stringify({ [PROVIDER_ID]: expiredCredentials }), "utf-8");
    const oauth = createOAuthAuth("refreshed-api-key");
    vi.mocked(oauth.refresh).mockResolvedValue(refreshedCredentials);

    await expect(getApiKey(createConfig(), () => oauth)).resolves.toBe("refreshed-api-key");

    expect(oauth.refresh).toHaveBeenCalledOnce();
    expect(oauth.refresh).toHaveBeenCalledWith(
      expect.objectContaining({ type: "oauth", refresh: "expired-refresh-token" }),
      expect.any(AbortSignal),
    );
    expect(oauth.toAuth).toHaveBeenCalledWith(refreshedCredentials);
    expect(JSON.parse(fs.readFileSync(authFile, "utf-8"))).toEqual({ [PROVIDER_ID]: refreshedCredentials });
  });

  it("raises AuthError after three failed refresh attempts", async (): Promise<void> => {
    fs.writeFileSync(authFile, JSON.stringify({
      [PROVIDER_ID]: {
        refresh: "expired-refresh-token",
        access: "expired-access-token",
        expires: Date.now() - 1,
      },
    }), "utf-8");
    const oauth = createOAuthAuth("unused-api-key");
    vi.mocked(oauth.refresh).mockRejectedValue(new Error("refresh failed"));
    vi.useFakeTimers();

    const result = expect(getApiKey(createConfig(), () => oauth)).rejects.toThrow(AuthError);
    await vi.runAllTimersAsync();
    await result;
    expect(oauth.refresh).toHaveBeenCalledTimes(3);
  });

  it("raises AuthError when the auth file is missing", async (): Promise<void> => {
    const oauth = createOAuthAuth("unused-api-key");

    await expect(getApiKey(createConfig(), () => oauth)).rejects.toThrow("Auth file not found. Login required.");
  });

  it("raises AuthError when OAuth auth does not yield an API key", async (): Promise<void> => {
    fs.writeFileSync(authFile, JSON.stringify({
      [PROVIDER_ID]: {
        refresh: "valid-refresh-token",
        access: "valid-access-token",
        expires: Date.now() + 60_000,
      },
    }), "utf-8");
    const oauth = createOAuthAuth("unused-api-key");
    vi.mocked(oauth.toAuth).mockResolvedValue({});

    await expect(getApiKey(createConfig(), () => oauth)).rejects.toThrow("did not return an API key");
  });

  it("shares one refresh for concurrent callers, persists rotated credentials after a script cancels, and stops waiting for it", async (): Promise<void> => {
    const otherProvider = {
      refresh: "dummy-other-refresh-token",
      access: "dummy-other-access-token",
      expires: Date.now() + 60_000,
    };
    fs.writeFileSync(authFile, JSON.stringify({
      [PROVIDER_ID]: {
        refresh: "dummy-refresh-token",
        access: "dummy-access-token",
        expires: Date.now() - 1,
      },
      other: otherProvider,
    }), "utf-8");
    const rotated: OAuthCredential = {
      type: "oauth",
      refresh: "dummy-rotated-refresh-token",
      access: "dummy-rotated-access-token",
      expires: Date.now() + 60_000,
    };
    const oauth = createOAuthAuth("unused-api-key");
    let resolveRefresh: (credential: OAuthCredential) => void = () => undefined;
    let refreshSignal: AbortSignal | undefined;
    vi.mocked(oauth.refresh).mockImplementation((_credentials, signal) => {
      refreshSignal = signal;
      return new Promise<OAuthCredential>((resolve) => {
        resolveRefresh = resolve;
      });
    });
    vi.mocked(oauth.toAuth).mockResolvedValue({ apiKey: "rotated-api-key" });
    const controller = new AbortController();
    const scriptCall = getApiKey(createConfig(), () => oauth, {
      signal: controller.signal,
      logSensitive: false,
    });
    const scriptAssertion = expect(scriptCall).rejects.toMatchObject({
      name: "AbortError",
      message: "Authentication aborted.",
    });
    const otherCall = getApiKey(createConfig(), () => oauth, { logSensitive: false });

    await vi.waitFor(() => expect(oauth.refresh).toHaveBeenCalledOnce());
    expect(refreshSignal?.aborted).toBe(false);

    const abortStarted = Date.now();
    controller.abort();
    await scriptAssertion;
    expect(Date.now() - abortStarted).toBeLessThan(500);
    expect(refreshSignal?.aborted).toBe(false);
    expect(oauth.refresh).toHaveBeenCalledOnce();

    resolveRefresh(rotated);
    await expect(otherCall).resolves.toBe("rotated-api-key");
    expect(oauth.toAuth).toHaveBeenCalledWith(rotated);
    expect(JSON.parse(fs.readFileSync(authFile, "utf-8"))).toEqual({
      [PROVIDER_ID]: rotated,
      other: otherProvider,
    });
  });

  it("does not overwrite a concurrent new login and returns the newer credential", async (): Promise<void> => {
    const expiredCredentials = {
      refresh: "dummy-expired-refresh-token",
      access: "dummy-expired-access-token",
      expires: Date.now() - 1,
    };
    const newerLogin: OAuthCredential = {
      type: "oauth",
      refresh: "dummy-new-login-refresh-token",
      access: "dummy-new-login-access-token",
      expires: Date.now() + 60_000,
    };
    const staleRotated: OAuthCredential = {
      type: "oauth",
      refresh: "dummy-stale-refresh-token",
      access: "dummy-stale-access-token",
      expires: Date.now() + 60_000,
    };
    const otherProvider = {
      refresh: "dummy-other-refresh-token",
      access: "dummy-other-access-token",
      expires: Date.now() + 60_000,
    };
    fs.writeFileSync(authFile, JSON.stringify({
      [PROVIDER_ID]: expiredCredentials,
      other: otherProvider,
    }), "utf-8");
    const oauth = createOAuthAuth("unused-api-key");
    let resolveRefresh: (credential: OAuthCredential) => void = () => undefined;
    vi.mocked(oauth.refresh).mockImplementation(() => new Promise<OAuthCredential>((resolve) => {
      resolveRefresh = resolve;
    }));
    vi.mocked(oauth.toAuth).mockImplementation((credential) => Promise.resolve({
      apiKey: `api-key-for-${credential.access}`,
    }));
    const pending = getApiKey(createConfig(), () => oauth, { retry: false, logSensitive: false });

    await vi.waitFor(() => expect(oauth.refresh).toHaveBeenCalledOnce());
    fs.writeFileSync(authFile, JSON.stringify({
      [PROVIDER_ID]: newerLogin,
      other: otherProvider,
    }), "utf-8");
    resolveRefresh(staleRotated);

    await expect(pending).resolves.toBe("api-key-for-dummy-new-login-access-token");
    expect(oauth.toAuth).toHaveBeenCalledWith(newerLogin);
    expect(JSON.parse(fs.readFileSync(authFile, "utf-8"))).toEqual({
      [PROVIDER_ID]: newerLogin,
      other: otherProvider,
    });
  });

  it("does not restore credentials removed during refresh or return a stale credential", async (): Promise<void> => {
    fs.writeFileSync(authFile, JSON.stringify({
      [PROVIDER_ID]: {
        refresh: "dummy-expired-refresh-token",
        access: "dummy-expired-access-token",
        expires: Date.now() - 1,
      },
    }), "utf-8");
    const oauth = createOAuthAuth("unused-api-key");
    let resolveRefresh: (credential: OAuthCredential) => void = () => undefined;
    vi.mocked(oauth.refresh).mockImplementation(() => new Promise<OAuthCredential>((resolve) => {
      resolveRefresh = resolve;
    }));
    const pending = getApiKey(createConfig(), () => oauth, { retry: false, logSensitive: false });
    const assertion = expect(pending).rejects.toThrow(`No OAuth credentials found for provider "${PROVIDER_ID}".`);

    await vi.waitFor(() => expect(oauth.refresh).toHaveBeenCalledOnce());
    fs.writeFileSync(authFile, JSON.stringify({}), "utf-8");
    resolveRefresh({
      type: "oauth",
      refresh: "dummy-stale-refresh-token",
      access: "dummy-stale-access-token",
      expires: Date.now() + 60_000,
    });

    await assertion;
    expect(oauth.toAuth).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(authFile, "utf-8"))).toEqual({});
  });

  it("does not retry a failed script refresh and keeps logs and errors insensitive", async (): Promise<void> => {
    fs.writeFileSync(authFile, JSON.stringify({
      [PROVIDER_ID]: {
        refresh: "secret-refresh-token",
        access: "secret-access-token",
        expires: Date.now() - 1,
      },
    }), "utf-8");
    const oauth = createOAuthAuth("unused-api-key");
    vi.mocked(oauth.refresh).mockRejectedValue(new Error("provider error with secret-refresh-token"));

    await expect(getApiKey(createConfig(), () => oauth, {
      retry: false,
      logSensitive: false,
    })).rejects.toThrow("OAuth token refresh failed.");

    expect(oauth.refresh).toHaveBeenCalledOnce();
    const logged = JSON.stringify([
      ...vi.mocked(log.info).mock.calls,
      ...vi.mocked(log.warn).mock.calls,
      ...vi.mocked(log.error).mock.calls,
      ...vi.mocked(log.debug).mock.calls,
    ]);
    expect(logged).not.toContain("secret-refresh-token");
    expect(logged).not.toContain("secret-access-token");
    expect(logged).not.toContain("provider error");
  });
});
