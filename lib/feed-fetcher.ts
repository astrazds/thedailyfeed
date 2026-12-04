import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { IncomingMessage, RequestOptions } from 'node:http';
import type { LookupFunction } from 'node:net';
import {
  type FeedSecurityOptions,
  type ResolvedAddress,
  resolveAndValidateHostname,
  validateFeedRedirectUrl,
  validateFeedUrlForFetch,
} from './feed-security';
import {
  ACCEPT_HEADER,
  FEED_TIMEOUT_MS,
  USER_AGENT,
} from './constants';
import type { FeedUrl } from './url-validator';

export const MAX_FEED_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_FEED_REDIRECTS = 5;
const XML_DECLARATION_SNIFF_BYTES = 1024;

export interface OutboundFeedXmlOptions extends FeedSecurityOptions {
  maxBytes?: number;
  maxRedirects?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export class FeedFetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FeedFetchError';
  }
}

export class FeedHttpStatusError extends FeedFetchError {
  constructor(readonly status: number) {
    super(`Feed request failed with HTTP ${status}.`);
    this.name = 'FeedHttpStatusError';
  }
}

export class FeedResponseTooLargeError extends FeedFetchError {
  constructor(maxBytes: number) {
    super(`Feed response exceeded ${maxBytes} bytes.`);
    this.name = 'FeedResponseTooLargeError';
  }
}

export class FeedTimeoutError extends FeedFetchError {
  constructor(timeoutMs: number) {
    super(`Feed fetching timeout after ${timeoutMs}ms.`);
    this.name = 'FeedTimeoutError';
  }
}

export function isDeadlineReason(reason: unknown): boolean {
  return reason instanceof FeedTimeoutError || (reason instanceof Error && reason.name === 'TimeoutError');
}

export function abortReason(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }

  const error = new Error('Feed fetch aborted.');
  error.name = 'AbortError';
  return error;
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw abortReason(signal);
  }
}

function createSecureLookup(
  options: OutboundFeedXmlOptions
): LookupFunction {
  return (hostname, lookupOptions, callback) => {
    const family = lookupOptions.family === 4 || lookupOptions.family === 6 ? lookupOptions.family : undefined;
    const wantsAll = Boolean((lookupOptions as { all?: boolean }).all);

    resolveAndValidateHostname(hostname, options)
      .then((addresses) => {
        const candidates = family ? addresses.filter((entry) => entry.family === family) : addresses;
        const selected = candidates[0];

        if (!selected) {
          throw new FeedFetchError('Feed URL hostname did not resolve to a supported address family.');
        }

        if (wantsAll) {
          (callback as unknown as (error: NodeJS.ErrnoException | null, addresses: ResolvedAddress[]) => void)(
            null,
            candidates
          );
          return;
        }

        callback(null, selected.address, selected.family);
      })
      .catch((error: unknown) => {
        callback(error as NodeJS.ErrnoException, '', 0);
      });
  };
}

function bomEncoding(body: Uint8Array): string | null {
  if (body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) return 'utf-8';
  if (body[0] === 0xfe && body[1] === 0xff) return 'utf-16be';
  if (body[0] === 0xff && body[1] === 0xfe) return 'utf-16le';
  return null;
}

function contentTypeCharset(contentType: string | undefined): string | null {
  const match = contentType?.match(/;\s*charset\s*=\s*"?([^";\s]+)/i);
  return match ? match[1] : null;
}

function xmlDeclarationEncoding(body: Uint8Array): string | null {
  if (body[0] === 0x3c && body[1] === 0x00 && body[2] === 0x3f && body[3] === 0x00) return 'utf-16le';
  if (body[0] === 0x00 && body[1] === 0x3c && body[2] === 0x00 && body[3] === 0x3f) return 'utf-16be';

  const prefix = Buffer.from(body.buffer, body.byteOffset, Math.min(body.byteLength, XML_DECLARATION_SNIFF_BYTES))
    .toString('latin1');
  const declared = prefix.match(/^\s*<\?xml\s[^>]*?\bencoding\s*=\s*["']([A-Za-z][\w.:-]*)["']/)?.[1];
  return declared && !/^utf-?16/i.test(declared) ? declared : null;
}

function decoderFor(label: string): TextDecoder {
  try {
    return new TextDecoder(label);
  } catch {
    return new TextDecoder('utf-8');
  }
}

function decodeFeedXml(body: Uint8Array, contentType?: string): string {
  const label = bomEncoding(body) ?? contentTypeCharset(contentType) ?? xmlDeclarationEncoding(body) ?? 'utf-8';
  return decoderFor(label).decode(body);
}

function openFeedResponse(url: URL, options: OutboundFeedXmlOptions, signal: AbortSignal): Promise<IncomingMessage> {
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const requestOptions: RequestOptions = {
    protocol: url.protocol,
    hostname: url.hostname.replace(/^\[|\]$/g, ''),
    port: url.port,
    path: `${url.pathname}${url.search}`,
    method: 'GET',
    headers: {
      Accept: ACCEPT_HEADER,
      'User-Agent': USER_AGENT,
    },
    lookup: createSecureLookup(options),
    signal,
  };

  return new Promise((resolve, reject) => {
    const req = request(requestOptions, resolve);
    req.on('error', reject);
    req.end();
  });
}

function readResponseBody(response: IncomingMessage, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let byteLength = 0;

    const onAbort = () => fail(abortReason(signal));
    const fail = (error: Error) => {
      signal.removeEventListener('abort', onAbort);
      response.destroy();
      reject(error);
    };

    response.on('data', (chunk: Buffer) => {
      byteLength += chunk.byteLength;
      if (byteLength > maxBytes) {
        fail(new FeedResponseTooLargeError(maxBytes));
        return;
      }

      chunks.push(chunk);
    });
    response.once('end', () => {
      signal.removeEventListener('abort', onAbort);
      resolve(Buffer.concat(chunks, byteLength));
    });
    response.once('error', fail);
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function requestFeedUrl(
  url: URL,
  redirectCount: number,
  options: OutboundFeedXmlOptions,
  signal: AbortSignal
): Promise<string> {
  const maxRedirects = options.maxRedirects ?? MAX_FEED_REDIRECTS;
  const maxBytes = options.maxBytes ?? MAX_FEED_RESPONSE_BYTES;

  await resolveAndValidateHostname(url.hostname, options);
  throwIfAborted(signal);

  const response = await openFeedResponse(url, options, signal);
  const statusCode = response.statusCode ?? 0;
  const location = response.headers.location;

  if (statusCode >= 300 && statusCode < 400 && location) {
    response.destroy();

    if (redirectCount >= maxRedirects) {
      throw new FeedFetchError('Feed redirect limit exceeded.');
    }

    const redirectUrl = await validateFeedRedirectUrl(url, location, options);
    throwIfAborted(signal);
    return requestFeedUrl(redirectUrl, redirectCount + 1, options, signal);
  }

  if (statusCode < 200 || statusCode >= 300) {
    response.destroy();
    throw new FeedHttpStatusError(statusCode);
  }

  const contentLength = response.headers['content-length'];
  if (typeof contentLength === 'string' && Number.parseInt(contentLength, 10) > maxBytes) {
    response.destroy();
    throw new FeedResponseTooLargeError(maxBytes);
  }

  const body = await readResponseBody(response, maxBytes, signal);
  return decodeFeedXml(body, response.headers['content-type']);
}

export async function fetchFeedXml(feedUrl: FeedUrl, options: OutboundFeedXmlOptions = {}): Promise<string> {
  throwIfAborted(options.signal);

  const timeoutMs = options.timeoutMs ?? FEED_TIMEOUT_MS;
  const timeoutController = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeoutController.signal])
    : timeoutController.signal;
  const timeout = setTimeout(() => {
    timeoutController.abort(new FeedTimeoutError(timeoutMs));
  }, timeoutMs);
  let rejectOnAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    rejectOnAbort = () => reject(abortReason(signal));
    signal.addEventListener('abort', rejectOnAbort, { once: true });
  });

  try {
    const fetchPromise = (async () => {
      const fetchOptions = { ...options, signal };
      const url = await validateFeedUrlForFetch(feedUrl, fetchOptions);
      throwIfAborted(signal);
      return requestFeedUrl(url, 0, fetchOptions, signal);
    })();

    return await Promise.race([fetchPromise, abortPromise]);
  } finally {
    clearTimeout(timeout);
    if (rejectOnAbort) {
      signal.removeEventListener('abort', rejectOnAbort);
    }
  }
}
