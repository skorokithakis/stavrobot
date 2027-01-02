import fs from "fs";
import { isDeepStrictEqual } from "node:util";
import type { OAuthAuth, OAuthCredential, OAuthCredentials } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { Config } from "./config.js";
import { log } from "./log.js";

const BACKGROUND_REFRESH_INTERVAL_MILLISECONDS = 30 * 60 * 1000;

export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthError";
  }
}

type CredentialsMap = Record<string, OAuthCredentials>;

export type OAuthAuthResolver = (providerId: string) => OAuthAuth | undefined;

export function resolveOAuthAuth(providerId: string): OAuthAuth | undefined {
  const provider = builtinProviders().find((candidate) => candidate.id === providerId);
  return provider?.auth.oauth;
}

function normalizeOAuthCredential(credentials: OAuthCredentials): OAuthCredential {
  if (credentials.type === "oauth") {
    return credentials as OAuthCredential;
  }
  return { ...credentials, type: "oauth" };
}

const MAX_RETRIES = 3;
const BASE_DELAY_MILLISECONDS = 1000;
const REFRESH_TIMEOUT_MILLISECONDS = 30_000;

const inFlightRefreshes = new Map<string, Promise<OAuthCredential>>();

export interface GetApiKeyOptions {
  signal?: AbortSignal;
  retry?: boolean;
  logSensitive?: boolean;
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function createAbortError(): Error {
  const error = new Error("Authentication aborted.");
  error.name = "AbortError";
  return error;
}

function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) {
    return promise;
  }
  if (isAborted(signal)) {
    void promise.catch(() => undefined);
    return Promise.reject(createAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(createAbortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

async function sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
  }
  if (isAborted(signal)) {
    throw createAbortError();
  }
  await new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      reject(createAbortError());
    };
    timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function shareOAuthRefresh(
  authFile: string,
  provider: string,
  oauth: OAuthAuth,
  credential: OAuthCredential,
): Promise<OAuthCredential> {
  const key = `${authFile}\0${provider}`;
  const existing = inFlightRefreshes.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const refreshPromise = (async (): Promise<OAuthCredential> => {
    const timeoutSignal = AbortSignal.timeout(REFRESH_TIMEOUT_MILLISECONDS);
    const refreshed = await awaitWithSignal(oauth.refresh(credential, timeoutSignal), timeoutSignal);
    let latest: CredentialsMap;
    try {
      latest = JSON.parse(fs.readFileSync(authFile, "utf-8")) as CredentialsMap;
    } catch (readError) {
      if (readError instanceof Error && (readError as NodeJS.ErrnoException).code === "ENOENT") {
        throw new AuthError("Auth file not found. Login required.");
      }
      throw readError;
    }
    const stored = latest[provider];
    if (stored === undefined) {
      throw new AuthError(`No OAuth credentials found for provider "${provider}". Visit /login to authenticate.`);
    }
    const currentCredentials = normalizeOAuthCredential(stored);
    if (!isDeepStrictEqual(currentCredentials, credential)) {
      return currentCredentials;
    }
    latest[provider] = refreshed;
    fs.writeFileSync(authFile, JSON.stringify(latest, null, 2));
    return refreshed;
  })();
  inFlightRefreshes.set(key, refreshPromise);
  const release = (): void => {
    if (inFlightRefreshes.get(key) === refreshPromise) {
      inFlightRefreshes.delete(key);
    }
  };
  refreshPromise.then(release, release);
  return refreshPromise;
}

// Retrieves an API key, either directly from config or by resolving OAuth
// credentials from the auth file. When using OAuth, refreshed credentials are
// persisted back to disk so subsequent calls reuse the updated token. Retries
// with exponential backoff on transient failures to handle cases where the
// Anthropic OAuth endpoint is temporarily unreachable.
export async function getApiKey(
  config: Config,
  resolveProvider: OAuthAuthResolver | undefined = resolveOAuthAuth,
  options: GetApiKeyOptions = {},
): Promise<string> {
  if (config.apiKey !== undefined) {
    return config.apiKey;
  }

  const authFile = config.authFile as string;
  const signal = options.signal;
  const maxAttempts = options.retry === false || options.signal !== undefined ? 1 : MAX_RETRIES;
  const logSensitive = options.logSensitive !== false;

  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (isAborted(signal)) {
      throw createAbortError();
    }
    try {
      let credentials: CredentialsMap;
      try {
        credentials = JSON.parse(fs.readFileSync(authFile, "utf-8")) as CredentialsMap;
      } catch (readError) {
        if (readError instanceof Error && (readError as NodeJS.ErrnoException).code === "ENOENT") {
          throw new AuthError("Auth file not found. Login required.");
        }
        throw readError;
      }

      const oauth = resolveProvider(config.provider);
      if (oauth === undefined) {
        throw new AuthError(`Unknown OAuth provider "${config.provider}".`);
      }

      const storedCredentials = credentials[config.provider];
      if (storedCredentials === undefined) {
        throw new AuthError(`No OAuth credentials found for provider "${config.provider}". Visit /login to authenticate.`);
      }
      let providerCredentials = normalizeOAuthCredential(storedCredentials);

      if (Date.now() >= providerCredentials.expires) {
        const refreshPromise = shareOAuthRefresh(
          authFile,
          config.provider,
          oauth,
          providerCredentials,
        );
        providerCredentials = await awaitWithSignal(refreshPromise, signal);
        if (isAborted(signal)) {
          throw createAbortError();
        }
      }

      if (attempt > 0) {
        log.info(`[stavrobot] OAuth token resolved after ${attempt + 1} attempts.`);
      }

      const apiKey = (await awaitWithSignal(oauth.toAuth(providerCredentials), signal)).apiKey;
      if (isAborted(signal)) {
        throw createAbortError();
      }
      if (apiKey === undefined) {
        throw new AuthError(`OAuth provider "${config.provider}" did not return an API key.`);
      }
      return apiKey;
    } catch (error) {
      if (isAborted(signal)) {
        throw createAbortError();
      }
      lastError = error;

      // Auth failures are not transient, no point retrying.
      if (error instanceof AuthError) {
        throw error;
      }

      const delayMilliseconds = BASE_DELAY_MILLISECONDS * Math.pow(2, attempt);
      const retryText = attempt < maxAttempts - 1 ? ` Retrying in ${delayMilliseconds}ms...` : "";
      log.error(`[stavrobot] OAuth token refresh failed (attempt ${attempt + 1}/${maxAttempts}).${retryText}`);
      if (attempt < maxAttempts - 1) {
        await sleep(delayMilliseconds, signal);
      }
    }
  }

  if (!logSensitive) {
    throw new AuthError("OAuth token refresh failed.");
  }
  const finalMessage = lastError instanceof Error ? lastError.message : String(lastError);
  throw new AuthError(`OAuth token refresh failed after ${maxAttempts} attempts: ${finalMessage}`);
}

// Removes the provider's credentials from the auth file so that subsequent
// calls to getApiKey() don't keep returning a revoked token. Called when the
// API responds with a 401, which means the stored token is no longer valid.
export function invalidateCredentials(config: Config): void {
  if (config.apiKey !== undefined) {
    // Static API key — nothing to invalidate.
    return;
  }

  const authFile = config.authFile as string;

  let credentials: CredentialsMap;
  try {
    credentials = JSON.parse(fs.readFileSync(authFile, "utf-8")) as CredentialsMap;
  } catch (readError) {
    if (readError instanceof Error && (readError as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw readError;
  }

  delete credentials[config.provider];
  fs.writeFileSync(authFile, JSON.stringify(credentials, null, 2));
  log.info(`[stavrobot] Invalidated credentials for provider "${config.provider}".`);
}

export function startBackgroundTokenRefresh(config: Config): void {
  if (config.apiKey !== undefined) {
    return;
  }

  setInterval(() => {
    void (async () => {
      try {
        await getApiKey(config);
        log.debug("[stavrobot] Background token refresh succeeded.");
      } catch {
        log.error("[stavrobot] Background token refresh failed.");
      }
    })();
  }, BACKGROUND_REFRESH_INTERVAL_MILLISECONDS);
}
