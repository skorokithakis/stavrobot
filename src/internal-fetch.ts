import http from "http";

let authHeader: string | undefined;

export function initInternalFetch(password: string): void {
  // Basic Auth with an empty username: base64(":password").
  authHeader = `Basic ${Buffer.from(`:${password}`).toString("base64")}`;
}

export async function internalFetch(url: string, init?: RequestInit): Promise<Response> {
  if (authHeader === undefined) {
    throw new Error("internalFetch called before initInternalFetch");
  }

  const existingHeaders = init?.headers;
  let mergedHeaders: Record<string, string>;

  if (existingHeaders === undefined) {
    mergedHeaders = { "Authorization": authHeader };
  } else if (existingHeaders instanceof Headers) {
    mergedHeaders = { "Authorization": authHeader };
    existingHeaders.forEach((value, key) => {
      mergedHeaders[key] = value;
    });
  } else if (Array.isArray(existingHeaders)) {
    mergedHeaders = { "Authorization": authHeader };
    for (const [key, value] of existingHeaders) {
      mergedHeaders[key] = value;
    }
  } else {
    mergedHeaders = { "Authorization": authHeader, ...(existingHeaders as Record<string, string>) };
  }

  return fetch(url, { ...init, headers: mergedHeaders });
}

export interface InternalHttpResponse {
  status: number;
  body: string;
}

export interface InternalHttpRequestOptions {
  method: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

// Uses node:http instead of fetch because built-in fetch (undici) has a default
// headersTimeout and bodyTimeout of 300 seconds, which is too short for a script
// run at its 300-second limit. http.request has no default timeout; timeoutMs,
// when set, is the caller's explicit limit.
export function internalHttpRequest(
  url: string,
  options: InternalHttpRequestOptions,
): Promise<InternalHttpResponse> {
  if (authHeader === undefined) {
    throw new Error("internalHttpRequest called before initInternalFetch");
  }

  const headers: Record<string, string> = {
    "Authorization": authHeader,
    ...(options.headers ?? {}),
  };
  if (options.body !== undefined && headers["Content-Length"] === undefined) {
    headers["Content-Length"] = String(Buffer.byteLength(options.body));
  }

  return new Promise<InternalHttpResponse>((resolve, reject) => {
    const request = http.request(
      url,
      { method: options.method, headers },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf-8"),
          });
        });
        response.on("error", reject);
      },
    );
    request.on("error", reject);
    if (options.timeoutMs !== undefined) {
      request.setTimeout(options.timeoutMs, () => {
        request.destroy(new Error(`Request to ${url} timed out after ${options.timeoutMs} ms`));
      });
    }
    if (options.body !== undefined) {
      request.write(options.body);
    }
    request.end();
  });
}
