import { promises as dns, type LookupAddress, type LookupOptions } from "node:dns";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import net from "node:net";
import type { Transform } from "node:stream";
import zlib from "node:zlib";


type UrlValidationError = "invalidUrl" | "blockedHost";
export type UrlValidationResult = { ok: true; url: URL } | { ok: false; error: UrlValidationError };

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    result = (result << 8) | n;
  }
  return result >>> 0;
}

// [network, prefixLength] pairs for every private/reserved/link-local/etc.
// IPv4 range that must never be reachable from a server-side fetch of a
// user-supplied URL.
const PRIVATE_IPV4_CIDRS: Array<[string, number]> = [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation (TEST-NET-1)
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation (TEST-NET-2)
  ["203.0.113.0", 24], // documentation (TEST-NET-3)
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved
];

export function isPrivateOrReservedIPv4(ip: string): boolean {
  const value = ipv4ToInt(ip);
  if (value === null) return true; // unparsable — refuse rather than guess safe
  for (const [network, prefix] of PRIVATE_IPV4_CIDRS) {
    const networkValue = ipv4ToInt(network);
    if (networkValue === null) continue;
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    if ((value & mask) === (networkValue & mask)) return true;
  }
  return false;
}

/**
 * Parses an IPv6 address (any spelling: `::` compression, a dotted IPv4
 * tail, a `%zone` suffix) to its 16 bytes, or null if it isn't one.
 *
 * SEC-15: the range checks below used to be string prefix matches, which
 * only work for one spelling of an address. The WHATWG URL parser rewrites
 * `[::ffff:169.254.169.254]` to `[::ffff:a9fe:a9fe]` before
 * validateRecipeUrl ever sees it, so the dotted-only IPv4-mapped regex
 * never matched and the metadata address passed as public. Comparing bytes
 * makes every spelling of the same address the same.
 */
function ipv6ToBytes(ip: string): Uint8Array | null {
  const address = ip.split("%")[0];
  if (!net.isIPv6(address)) return null;

  const groupsOf = (part: string): number[] => {
    if (part === "") return [];
    const groups: number[] = [];
    for (const piece of part.split(":")) {
      if (piece.includes(".")) {
        const v4 = ipv4ToInt(piece);
        if (v4 === null) return [];
        groups.push(v4 >>> 16, v4 & 0xffff);
      } else {
        groups.push(parseInt(piece, 16));
      }
    }
    return groups;
  };

  const [headPart, tailPart] = address.split("::");
  const head = groupsOf(headPart);
  const tail = tailPart === undefined ? [] : groupsOf(tailPart);
  const groups = [...head, ...new Array<number>(8 - head.length - tail.length).fill(0), ...tail];
  if (groups.length !== 8) return null;

  const bytes = new Uint8Array(16);
  groups.forEach((group, i) => {
    bytes[i * 2] = group >> 8;
    bytes[i * 2 + 1] = group & 0xff;
  });
  return bytes;
}

function allZero(bytes: Uint8Array, from: number, to: number): boolean {
  for (let i = from; i < to; i++) if (bytes[i] !== 0) return false;
  return true;
}

function embeddedIPv4(bytes: Uint8Array, offset: number): string {
  return `${bytes[offset]}.${bytes[offset + 1]}.${bytes[offset + 2]}.${bytes[offset + 3]}`;
}

export function isPrivateOrReservedIPv6(ip: string): boolean {
  const b = ipv6ToBytes(ip);
  if (b === null) return true; // unparsable — refuse rather than guess safe

  // Ranges that carry an IPv4 address inside them: a socket to one of these
  // can end up at that IPv4 (the kernel for mapped/compatible, a NAT64 or
  // 6to4 gateway for the others), so they're only as public as the IPv4 is.
  // ::/96 covers `::` (0.0.0.0) and `::1` (0.0.0.1) too, both in 0.0.0.0/8.
  if (allZero(b, 0, 10) && b[10] === 0xff && b[11] === 0xff) return isPrivateOrReservedIPv4(embeddedIPv4(b, 12)); // ::ffff:0:0/96 IPv4-mapped
  if (allZero(b, 0, 12)) return isPrivateOrReservedIPv4(embeddedIPv4(b, 12)); // ::/96 IPv4-compatible
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) {
    if (allZero(b, 4, 12)) return isPrivateOrReservedIPv4(embeddedIPv4(b, 12)); // 64:ff9b::/96 NAT64
    if (b[4] === 0x00 && b[5] === 0x01) return true; // 64:ff9b:1::/48 local-use NAT64, translates however the operator likes
  }
  if (b[0] === 0x20 && b[1] === 0x02) return isPrivateOrReservedIPv4(embeddedIPv4(b, 2)); // 2002::/16 6to4

  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true; // link-local (fe80::/10)
  if ((b[0] & 0xfe) === 0xfc) return true; // unique local (fc00::/7)
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true; // documentation (2001:db8::/32)
  return false;
}

/**
 * Pure (no network) validation: scheme must be http(s), and if the hostname
 * is itself an IP literal it must not be private/reserved. Doesn't catch a
 * hostname that *resolves* to a private IP — see fetchRecipeHtml's DNS check
 * for that.
 */
export function validateRecipeUrl(rawUrl: string): UrlValidationResult {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, error: "invalidUrl" };
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, error: "invalidUrl" };
  }

  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    return { ok: false, error: "blockedHost" };
  }

  const ipFamily = net.isIP(hostname);
  if (ipFamily === 4 && isPrivateOrReservedIPv4(hostname)) {
    return { ok: false, error: "blockedHost" };
  }
  if (ipFamily === 6 && isPrivateOrReservedIPv6(hostname)) {
    return { ok: false, error: "blockedHost" };
  }

  return { ok: true, url };
}

// A `net.connect`-compatible `lookup` error code for "this hostname
// resolves to a private/reserved address" — distinct from Node's own
// ENOTFOUND/etc. so fetchRecipeHtml's catch block can tell a blocked host
// apart from a plain connection failure and report "blockedHost" instead of
// a generic "fetchFailed".
const EBLOCKEDHOST = "EBLOCKEDHOST";

// Test-only seam (SEC-2): recipe-import/fetch.test.ts fakes node:http/https to
// exercise most of fetchRecipeHtml without a real connection, but that
// can't by itself prove createPinnedPublicLookup satisfies Node's *real*
// lookup contract (the fake only does what it's coded to do). Proving that
// means running a real `http.createServer` round trip through real
// `http.request` — which means the target has to be loopback, and loopback
// is exactly what this function exists to block. This override lets a test
// swap in a different private-address check for that one round trip
// (mocking `dns.lookup` to point at the local test server, and this to
// treat that address as "public" for the purpose of the test) while
// everything else — the real Node `lookup` contract, the real connect,
// the real body read — stays real. Never touched outside tests; always
// null in production.
type PrivateAddressCheck = (address: string, family: number) => boolean;
let privateAddressCheckOverride: PrivateAddressCheck | null = null;
export function _setPrivateAddressCheckForTests(check: PrivateAddressCheck | null): void {
  privateAddressCheckOverride = check;
}
function isPrivateOrReservedAddress(address: string, family: number): boolean {
  if (privateAddressCheckOverride) return privateAddressCheckOverride(address, family);
  return family === 4 ? isPrivateOrReservedIPv4(address) : isPrivateOrReservedIPv6(address);
}

/**
 * A `net.connect`-compatible `lookup` for `http(s).request`, pinning DNS
 * resolution to the exact address the socket goes on to connect to (SEC-2).
 *
 * The previous version resolved the hostname once up front to check it was
 * public (`dns.lookup` in `assertResolvesToPublicAddress`), then let
 * `fetch` resolve the *same hostname again* to actually connect. Those are
 * two independent DNS queries, and a TTL-0 or otherwise hostile DNS server
 * can answer them differently — return a public address the first time
 * (passing the check) and a private one (`127.0.0.1`, the cloud metadata
 * address `169.254.169.254`, …) the second, which is exactly what the
 * socket then connects to. This is the standard DNS-rebinding SSRF bypass.
 *
 * Passing this function as `lookup` to `http(s).request` means the
 * request's *only* resolution is this one, and Node connects to whichever
 * address it hands back — so validating here is validating what's actually
 * connected to, with no gap for a second query to answer differently in.
 *
 * `dns.lookup(..., { all: true })` can return several records (multiple A
 * results, A + AAAA, …), and Node tries them in order until one connects —
 * so every record must be checked, not just the first, or a rebinding
 * attacker could list a public "decoy" address alongside a private one and
 * rely on the client eventually trying the private one.
 *
 * This must follow `dns.lookup`'s own callback contract, not a simplified
 * one, because Node calls it that way whether we like it or not: `net`'s
 * `autoSelectFamily` (on by default since Node 20) makes `http(s).request`
 * always call `lookup` with `{ all: true, ... }` so it can attempt multiple
 * resolved addresses (Happy Eyeballs) — never the single
 * `(address, family)` shape. A `lookup` that always calls back with a
 * single address regardless of `options.all` breaks *every* request with
 * `ERR_INVALID_IP_ADDRESS` (address undefined), because Node passes that
 * single value through `isIP()` expecting the array shape it asked for.
 * `options.family` (4 or 6) is honored too, the same way `dns.lookup`
 * itself would filter, when a caller asks for just one.
 */
function normalizeFamily(family: LookupOptions["family"]): number {
  if (family === "IPv4") return 4;
  if (family === "IPv6") return 6;
  return family || 0; // 0 (or unset) means "either"
}

function createPinnedPublicLookup(): (
  hostname: string,
  options: LookupOptions,
  callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
) => void {
  return (hostname, options, callback) => {
    dns.lookup(hostname, { all: true }).then(
      (records) => {
        if (records.length === 0) {
          callback(Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" }), "");
          return;
        }
        // Every resolved record must be validated, regardless of which
        // family the caller ends up wanting — an attacker could otherwise
        // hide a private address behind a family Node didn't ask for this
        // time (e.g. it wants AAAA now, A later) and have it validated as
        // "safe" simply because it wasn't looked at.
        const blocked = records.some((record) => isPrivateOrReservedAddress(record.address, record.family));
        if (blocked) {
          callback(
            Object.assign(new Error(`${hostname} resolves to a private/reserved address`), {
              code: EBLOCKEDHOST,
            }),
            "",
          );
          return;
        }

        const wantFamily = normalizeFamily(options.family);
        const matching = wantFamily ? records.filter((record) => record.family === wantFamily) : records;
        if (matching.length === 0) {
          callback(Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" }), "");
          return;
        }

        if (options.all) {
          callback(
            null,
            matching.map((record) => ({ address: record.address, family: record.family })),
          );
        } else {
          callback(null, matching[0].address, matching[0].family);
        }
      },
      (error: NodeJS.ErrnoException) => callback(error, ""),
    );
  };
}

// What a real browser sends. Recipe publishers sit behind bot protection
// (Cloudflare, Akamai, Fastly's own rules) that answers an unfamiliar
// `HouseholdHubRecipeImporter/1.0` agent, or a request with no `Accept`, with
// a 403 — which used to come back as a bare "Couldn't load that page". This
// is one GET per paste, made on the user's behalf for a page they could open
// in their own browser, so looking like that browser is honest about what
// the request is. Swedish first because most of this app's households are,
// and many recipe sites serve a localized page from the same URL.
const REQUEST_HEADERS = {
  "user-agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "accept-language": "sv-SE,sv;q=0.9,en;q=0.8",
  "accept-encoding": "gzip, deflate, br",
};

type RawHttpResponse = { statusCode: number; headers: http.IncomingHttpHeaders; body: IncomingMessage };

/** One GET with DNS pinned via createPinnedPublicLookup; redirects are left for the caller to follow manually. */
function requestOnce(url: URL, signal: AbortSignal): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    const client = url.protocol === "https:" ? https : http;
    const req = client.request(
      url,
      {
        method: "GET",
        headers: REQUEST_HEADERS,
        // Forces a fresh socket (and so a fresh `lookup` call) for this
        // request — a pooled keep-alive socket from an earlier request
        // could otherwise be reused for a different hop's hostname without
        // ever going through `lookup` again.
        agent: false,
        lookup: createPinnedPublicLookup(),
        signal,
      },
      (res) => resolve({ statusCode: res.statusCode ?? 0, headers: res.headers, body: res }),
    );
    req.on("error", reject);
    req.end();
  });
}

// Counted on the *decompressed* HTML, which is what the parsers have to
// walk. 5MB rather than the old 3MB: big publishers inline their whole app
// state, ads config and image srcsets into the page, and a few real recipe
// pages land between 3 and 4MB once unzipped. The parsers are linear (see
// html.ts's stripNonContent and sliceElement's scan cap), so 5MB is still a
// fraction of a second of CPU, and the cap is enforced while streaming, so a
// zip bomb stops the moment it passes it instead of filling memory first.
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 5;
// One deadline for the whole import — every redirect hop, connect, headers
// and the full body read — rather than 8s per hop. A slow publisher behind a
// consent redirect could need more than 8s in total while each hop alone is
// fine, and per-hop timers let a redirect chain run for 6 × 8s. 12s is about
// what a person waits on a spinner before giving up anyway.
const FETCH_TIMEOUT_MS = 12_000;

class TooLargeError extends Error {
  constructor() {
    super("tooLarge");
  }
}

/**
 * The decoder for a `Content-Encoding`, or `undefined` for one we can't
 * read. We only ever ask for gzip/deflate/br, but a server can still send
 * anything, so unknown encodings fail rather than handing compressed bytes
 * to the parser as if they were HTML. The flush options make a stream that
 * ends early (servers do truncate) yield what it has instead of throwing.
 */
function decoderFor(encoding: string | undefined, firstByte: number): Transform | null | undefined {
  const value = (encoding ?? "").trim().toLowerCase();
  if (value === "" || value === "identity") return null;
  if (value === "gzip" || value === "x-gzip") return zlib.createGunzip({ finishFlush: zlib.constants.Z_SYNC_FLUSH });
  if (value === "br") {
    return zlib.createBrotliDecompress({ finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH });
  }
  if (value === "deflate") {
    // "deflate" is meant to be zlib-wrapped, but some servers send raw
    // deflate under that name; a zlib stream's first byte has 8 (deflate)
    // in its low nibble, raw deflate's practically never does.
    const options = { finishFlush: zlib.constants.Z_SYNC_FLUSH };
    return (firstByte & 0x0f) === 8 ? zlib.createInflate(options) : zlib.createInflateRaw(options);
  }
  return undefined;
}

/**
 * Reads a response body to a Buffer, decompressing it per its
 * `Content-Encoding`, and rejects with TooLargeError the moment either the
 * bytes on the wire or the decompressed bytes pass `limitBytes` — tearing
 * both streams down, so a small compressed body that expands without end
 * never gets the chance to.
 */
function readBodyWithLimit(
  body: IncomingMessage,
  encoding: string | undefined,
  limitBytes: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let wireBytes = 0;
    let outputBytes = 0;
    let decoder: Transform | null | undefined;
    let decoderChosen = false;
    let settled = false;

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      body.destroy();
      decoder?.destroy();
      reject(error);
    };
    const onOutput = (chunk: Buffer) => {
      if (settled) return;
      outputBytes += chunk.length;
      if (outputBytes > limitBytes) return fail(new TooLargeError());
      chunks.push(chunk);
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    };

    body.on("data", (chunk: Buffer) => {
      if (settled) return;
      wireBytes += chunk.length;
      if (wireBytes > limitBytes) return fail(new TooLargeError());
      if (!decoderChosen) {
        decoderChosen = true;
        decoder = decoderFor(encoding, chunk[0]);
        if (decoder === undefined) {
          // Its own code, so the failure log tells an encoding we can't read
          // (zstd, or a multi-value "gzip, br") from a dropped connection.
          return fail(Object.assign(new Error(`unsupported content-encoding ${encoding}`), { code: "EUNSUPPORTEDENCODING" }));
        }
        decoder?.on("data", onOutput);
        decoder?.on("end", finish);
        decoder?.on("error", fail);
      }
      if (decoder) decoder.write(chunk);
      else onOutput(chunk);
    });
    body.on("end", () => {
      if (decoder) decoder.end();
      else finish();
    });
    body.on("error", fail);
  });
}

// How far into the page a `<meta charset>` is looked for. The HTML spec
// has browsers prescan the first 1024 bytes; 4KB allows for the long
// `<head>`s real sites have before it while staying cheap.
const CHARSET_SNIFF_BYTES = 4096;

function charsetFromContentType(contentType: string | undefined): string | null {
  const match = contentType?.match(/charset\s*=\s*["']?([\w.:-]+)/i);
  return match ? match[1] : null;
}

/**
 * Picks the page's encoding the way a browser roughly does: a byte-order
 * mark, then the `Content-Type` header's charset, then a `<meta charset>` /
 * `<meta http-equiv="Content-Type" content="…; charset=…">` near the top
 * (one claiming UTF-16 reads as UTF-8, as the HTML spec says), then UTF-8. Older Swedish recipe sites still serve ISO-8859-1 or
 * windows-1252, which read as UTF-8 turned every å/ä/ö into "�".
 * TextDecoder implements the WHATWG labels, so `iso-8859-1`, `latin1` and
 * `windows-1252` all decode correctly; a label it doesn't know falls back
 * to UTF-8 rather than failing the import.
 */
function isUtf16Label(label: string): boolean {
  try {
    return new TextDecoder(label).encoding.startsWith("utf-16");
  } catch {
    return false;
  }
}

function decodeHtml(bytes: Buffer, contentType: string | undefined): string {
  let label = "utf-8";
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    label = "utf-8";
  } else if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    label = "utf-16le";
  } else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    label = "utf-16be";
  } else {
    // latin1 maps every byte to one char, so the ASCII markup of the
    // `<head>` reads the same whatever the real encoding is.
    const head = bytes.subarray(0, CHARSET_SNIFF_BYTES).toString("latin1");
    const fromHeader = charsetFromContentType(contentType);
    const fromMeta = head.match(/<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i)?.[1];
    // The HTML spec reads a `<meta>` that claims UTF-16 as UTF-8: the meta
    // tag was itself just read as ASCII bytes, so the page can't be UTF-16.
    label = fromHeader ?? (fromMeta && !isUtf16Label(fromMeta) ? fromMeta : "utf-8");
  }
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

// A site that answers with one of these is refusing automated requests (a
// bot wall, a login wall, or a rate limit), not missing the page — worth
// telling the user apart from "check the link", since retrying won't help
// and copying the recipe in by hand will.
const SITE_BLOCKED_STATUSES = new Set([401, 403, 429]);

export type FetchRecipeError =
  | UrlValidationError
  | "fetchFailed"
  | "siteBlocked"
  | "tooLarge"
  | "tooManyRedirects";
// `status` (the HTTP status of a refused response) and `code` (the Node
// error code of a failed connection, or "timeout") are diagnostics for the
// caller's log line, never shown to the user.
export type FetchRecipeResult =
  | { ok: true; html: string }
  | { ok: false; error: FetchRecipeError; status?: number; code?: string };

/**
 * Fetches a user-supplied recipe URL server-side, guarding against SSRF:
 * only http(s), never a private/loopback/link-local/reserved IP (checked as
 * a literal in the URL by validateRecipeUrl, and after DNS resolution by
 * createPinnedPublicLookup — see its comment for why that's the *same*
 * lookup used to connect, closing the DNS-rebinding gap a separate
 * check-then-fetch resolution would leave open), redirects followed
 * manually so every hop is re-validated the same way, and the response
 * body capped in size while streaming.
 *
 * Built on node:http/https rather than `fetch` specifically so the lookup
 * that *validates* a hostname is the one that *connects* to it (fetch/undici
 * has no supported hook for that short of constructing an `undici.Agent`,
 * and undici isn't a direct dependency here). So compression is negotiated
 * by hand: `Accept-Encoding: gzip, deflate, br` is sent and the body is
 * decompressed with node:zlib in readBodyWithLimit, with MAX_RESPONSE_BYTES
 * applied to the decompressed bytes.
 *
 * The abort timer covers the whole import, every hop and through the body
 * read below, not just until headers arrive — a slow-drip response has
 * nothing else to cut it off past FETCH_TIMEOUT_MS otherwise (SEC-2).
 */
export async function fetchRecipeHtml(rawUrl: string): Promise<FetchRecipeResult> {
  const initial = validateRecipeUrl(rawUrl);
  if (!initial.ok) return initial;

  let currentUrl = initial.url;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  const failure = (error: FetchRecipeError, detail: { status?: number; code?: string } = {}): FetchRecipeResult => ({
    ok: false,
    error,
    ...detail,
    ...(controller.signal.aborted ? { code: "timeout" } : {}),
  });

  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      let response: RawHttpResponse;
      try {
        response = await requestOnce(currentUrl, controller.signal);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === EBLOCKEDHOST) return { ok: false, error: "blockedHost" };
        return failure("fetchFailed", code ? { code } : {});
      }

      if (response.statusCode >= 300 && response.statusCode < 400) {
        // Destroy, not resume(): resume() would keep downloading the
        // redirect's body after the deadline below is cleared, so a hostile
        // server could stream forever. agent:false means there's no pooled
        // socket worth saving by draining it.
        response.body.destroy();
        const location = response.headers.location;
        if (!location) return failure("fetchFailed", { status: response.statusCode });
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          return { ok: false, error: "invalidUrl" };
        }
        const nextValidated = validateRecipeUrl(nextUrl.toString());
        if (!nextValidated.ok) return nextValidated;
        currentUrl = nextValidated.url;
        continue;
      }

      if (response.statusCode < 200 || response.statusCode >= 300) {
        response.body.destroy();
        const status = response.statusCode;
        return failure(SITE_BLOCKED_STATUSES.has(status) ? "siteBlocked" : "fetchFailed", { status });
      }

      const contentLength = response.headers["content-length"];
      if (contentLength && Number(contentLength) > MAX_RESPONSE_BYTES) {
        response.body.destroy();
        return { ok: false, error: "tooLarge" };
      }

      try {
        const bytes = await readBodyWithLimit(
          response.body,
          response.headers["content-encoding"],
          MAX_RESPONSE_BYTES,
        );
        return { ok: true, html: decodeHtml(bytes, response.headers["content-type"]) };
      } catch (error) {
        if (error instanceof TooLargeError) return { ok: false, error: "tooLarge" };
        const code = (error as NodeJS.ErrnoException).code;
        return failure("fetchFailed", code ? { code } : {});
      }
    }

    return { ok: false, error: "tooManyRedirects" };
  } finally {
    clearTimeout(timeout);
  }
}
