import { beforeEach, describe, expect, it, vi } from "vitest";
import zlib from "node:zlib";

// fetchRecipeHtml (SEC-2) is the one part of this module that touches the
// network: it resolves DNS via node:dns and connects via node:http/https, so
// exercising its SSRF/DNS-rebinding guard and its abort-timer behavior means
// faking those three built-ins rather than hitting anything real. The fake
// http(s) client below replicates just enough of Node's own contract to be
// faithful to what we're testing: `http(s).request(url, options, callback)`
// calls `options.lookup(hostname, opts, cb)` itself before "connecting" (real
// Node does exactly this inside net.connect), so routing the plumbing through
// the same `lookup` recipe-import.ts passes in is what proves a private
// resolution never reaches a connection — not just that the lookup function
// returns the right thing in isolation.
type FakeResponsePlan = {
  statusCode: number;
  headers?: Record<string, string>;
  bodyChunks?: Array<string | Buffer>;
  onEnd?: () => void;
};

function createFakeEmitter() {
  const listeners: Record<string, Array<(...args: unknown[]) => void>> = {};
  return {
    on(event: string, fn: (...args: unknown[]) => void) {
      (listeners[event] ??= []).push(fn);
      return this;
    },
    emit(event: string, ...args: unknown[]) {
      for (const fn of listeners[event] ?? []) fn(...args);
    },
  };
}

const { lookupMock, connectSpy, responsePlans, requestMock, bodyCalls } = vi.hoisted(() => {
  const responsePlans: FakeResponsePlan[] = [];
  // What fetchRecipeHtml did with each response body it didn't read.
  const bodyCalls: string[] = [];
  const connectSpy = vi.fn();
  const lookupMock = vi.fn();
  const requestMock = vi.fn(
    (
      url: URL,
      options: { lookup: (hostname: string, opts: unknown, cb: (...args: unknown[]) => void) => void },
      callback: (res: unknown) => void,
    ) => {
      const req = createFakeEmitter() as ReturnType<typeof createFakeEmitter> & {
        end: () => void;
        destroy: () => void;
      };
      req.end = () => {
        // Real Node calls `lookup` with `{ all: true, ... }` here — net's
        // `autoSelectFamily` (on by default since Node 20) means
        // http(s).request always wants every resolved address up front, to
        // attempt them in turn (Happy Eyeballs), never the single
        // `(address, family)` shape. Faking that any other way is exactly
        // how the earlier version of this fix passed tests while still
        // breaking every real request (ERR_INVALID_IP_ADDRESS) — see
        // fetchRecipeHtml's real-http.createServer tests further down for
        // the version of this contract that isn't faked at all.
        const onLookup = (err: NodeJS.ErrnoException | null, records: Array<{ address: string; family: number }>) => {
          if (err) {
            queueMicrotask(() => req.emit("error", err));
            return;
          }
          const [{ address, family }] = records;
          connectSpy(url.hostname, address, family);
          const plan = responsePlans.shift();
          if (!plan) {
            queueMicrotask(() => req.emit("error", new Error(`no response plan queued for ${url.href}`)));
            return;
          }
          const res = createFakeEmitter() as ReturnType<typeof createFakeEmitter> & {
            statusCode: number;
            headers: Record<string, string>;
            resume: () => void;
            destroy: () => void;
          };
          res.statusCode = plan.statusCode;
          res.headers = plan.headers ?? {};
          res.resume = () => bodyCalls.push("resume");
          res.destroy = () => bodyCalls.push("destroy");
          callback(res);
          queueMicrotask(() => {
            for (const chunk of plan.bodyChunks ?? []) res.emit("data", typeof chunk === "string" ? Buffer.from(chunk) : chunk);
            plan.onEnd?.();
            res.emit("end");
          });
        };
        options.lookup(url.hostname, { all: true }, onLookup as (...args: unknown[]) => void);
      };
      req.destroy = () => {};
      return req;
    },
  );
  return { lookupMock, connectSpy, responsePlans, requestMock, bodyCalls };
});

vi.mock("node:dns", () => ({ promises: { lookup: lookupMock } }));
vi.mock("node:http", () => ({ default: { request: requestMock } }));
vi.mock("node:https", () => ({ default: { request: requestMock } }));

import {
  fetchRecipeHtml,
  isPrivateOrReservedIPv4,
  isPrivateOrReservedIPv6,
  validateRecipeUrl,
} from "./fetch";

describe("validateRecipeUrl", () => {
  it("accepts a plain https URL", () => {
    const result = validateRecipeUrl("https://example.com/recipe");
    expect(result.ok).toBe(true);
  });

  it("accepts a plain http URL", () => {
    const result = validateRecipeUrl("http://example.com/recipe");
    expect(result.ok).toBe(true);
  });

  it("rejects a non-http(s) scheme", () => {
    expect(validateRecipeUrl("ftp://example.com/recipe")).toEqual({
      ok: false,
      error: "invalidUrl",
    });
    expect(validateRecipeUrl("file:///etc/passwd")).toEqual({ ok: false, error: "invalidUrl" });
  });

  it("rejects a malformed URL", () => {
    expect(validateRecipeUrl("not a url")).toEqual({ ok: false, error: "invalidUrl" });
  });

  it("rejects localhost", () => {
    expect(validateRecipeUrl("http://localhost/recipe")).toEqual({ ok: false, error: "blockedHost" });
    expect(validateRecipeUrl("http://foo.localhost/recipe")).toEqual({
      ok: false,
      error: "blockedHost",
    });
  });

  it("rejects a loopback IPv4 literal", () => {
    expect(validateRecipeUrl("http://127.0.0.1/recipe")).toEqual({ ok: false, error: "blockedHost" });
  });

  it("rejects a private IPv4 literal", () => {
    expect(validateRecipeUrl("http://192.168.1.5/recipe")).toEqual({ ok: false, error: "blockedHost" });
    expect(validateRecipeUrl("http://10.0.0.1/recipe")).toEqual({ ok: false, error: "blockedHost" });
    expect(validateRecipeUrl("http://172.16.0.1/recipe")).toEqual({ ok: false, error: "blockedHost" });
  });

  it("rejects a link-local IPv4 literal", () => {
    expect(validateRecipeUrl("http://169.254.169.254/latest/meta-data")).toEqual({
      ok: false,
      error: "blockedHost",
    });
  });

  it("rejects an IPv6 loopback literal", () => {
    expect(validateRecipeUrl("http://[::1]/recipe")).toEqual({ ok: false, error: "blockedHost" });
  });

  it("accepts a public IPv4 literal", () => {
    expect(validateRecipeUrl("http://93.184.216.34/recipe").ok).toBe(true);
  });
});

describe("isPrivateOrReservedIPv4", () => {
  it("flags well-known private ranges", () => {
    expect(isPrivateOrReservedIPv4("10.1.2.3")).toBe(true);
    expect(isPrivateOrReservedIPv4("172.31.255.255")).toBe(true);
    expect(isPrivateOrReservedIPv4("192.168.0.1")).toBe(true);
    expect(isPrivateOrReservedIPv4("127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIPv4("0.0.0.0")).toBe(true);
    expect(isPrivateOrReservedIPv4("169.254.1.1")).toBe(true);
  });

  it("does not flag a public address", () => {
    expect(isPrivateOrReservedIPv4("8.8.8.8")).toBe(false);
  });
});

describe("isPrivateOrReservedIPv6", () => {
  it("flags loopback and link-local/unique-local ranges", () => {
    expect(isPrivateOrReservedIPv6("::1")).toBe(true);
    expect(isPrivateOrReservedIPv6("fe80::1")).toBe(true);
    expect(isPrivateOrReservedIPv6("fd00::1")).toBe(true);
  });

  it("flags an IPv4-mapped private address", () => {
    expect(isPrivateOrReservedIPv6("::ffff:127.0.0.1")).toBe(true);
  });

  it("does not flag a public IPv6 address", () => {
    expect(isPrivateOrReservedIPv6("2606:4700:4700::1111")).toBe(false);
  });

  // SEC-15: the check used to be a string match that only knew the dotted
  // `::ffff:a.b.c.d` spelling, but the WHATWG URL parser (and dns.lookup)
  // hand over the compressed hex form, so these all passed as public.
  it("flags an IPv4-mapped private address in its hex form", () => {
    expect(isPrivateOrReservedIPv6("::ffff:7f00:1")).toBe(true);
    expect(isPrivateOrReservedIPv6("::ffff:a9fe:a9fe")).toBe(true);
    expect(isPrivateOrReservedIPv6("0:0:0:0:0:ffff:7f00:1")).toBe(true);
  });

  it("flags IPv4-compatible, NAT64 and 6to4 addresses that wrap a private IPv4", () => {
    expect(isPrivateOrReservedIPv6("::7f00:1")).toBe(true);
    expect(isPrivateOrReservedIPv6("64:ff9b::a9fe:a9fe")).toBe(true);
    expect(isPrivateOrReservedIPv6("64:ff9b::10.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIPv6("2002:a9fe:a9fe::")).toBe(true);
    expect(isPrivateOrReservedIPv6("2002:c0a8:0101::1")).toBe(true);
  });

  it("does not flag NAT64 or 6to4 addresses that wrap a public IPv4", () => {
    expect(isPrivateOrReservedIPv6("::ffff:5db8:d822")).toBe(false); // 93.184.216.34
    expect(isPrivateOrReservedIPv6("64:ff9b::5db8:d822")).toBe(false);
    expect(isPrivateOrReservedIPv6("2002:5db8:d822::1")).toBe(false);
  });

  it("flags the expanded loopback spelling and anything it can't parse", () => {
    expect(isPrivateOrReservedIPv6("0:0:0:0:0:0:0:1")).toBe(true);
    expect(isPrivateOrReservedIPv6("not-an-address")).toBe(true);
  });
});

describe("validateRecipeUrl — IPv6 literals wrapping an IPv4 (SEC-15)", () => {
  it.each([
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:a9fe:a9fe]/",
    "http://[::ffff:169.254.169.254]/",
    "http://[::127.0.0.1]/",
    "http://[64:ff9b::a9fe:a9fe]/",
    "http://[2002:a9fe:a9fe::]/",
  ])("blocks %s", (url) => {
    expect(validateRecipeUrl(url)).toEqual({ ok: false, error: "blockedHost" });
  });

  it("still allows a public IPv6 literal", () => {
    expect(validateRecipeUrl("http://[2606:4700::1111]/").ok).toBe(true);
  });
});


beforeEach(() => {
  lookupMock.mockReset();
  requestMock.mockClear();
  connectSpy.mockClear();
  responsePlans.length = 0;
  bodyCalls.length = 0;
});

// SEC-2: assertResolvesToPublicAddress used to check the hostname once, then
// let `fetch` resolve it again to actually connect — two independent DNS
// queries a rebinding server could answer differently. fetchRecipeHtml now
// pins DNS resolution to the exact lookup that connects (createPinnedPublicLookup,
// passed straight to http(s).request), so there's only ever one query per
// connection attempt and it's the one that's validated.
describe("fetchRecipeHtml — DNS-rebinding guard (SEC-2)", () => {
  it("blocks a hostname whose only DNS answer is private, and never connects", async () => {
    lookupMock.mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }]);

    const result = await fetchRecipeHtml("http://attacker.example/recipe");

    expect(result).toEqual({ ok: false, error: "blockedHost" });
    expect(connectSpy).not.toHaveBeenCalled();
  });

  it("blocks a multi-answer response with a private record even when a public one is also listed", async () => {
    lookupMock.mockResolvedValueOnce([
      { address: "93.184.216.34", family: 4 },
      { address: "169.254.169.254", family: 4 }, // cloud metadata address
    ]);

    const result = await fetchRecipeHtml("http://attacker.example/recipe");

    expect(result).toEqual({ ok: false, error: "blockedHost" });
    expect(connectSpy).not.toHaveBeenCalled();
  });

  it("blocks a redirect hop that rebinds to a private address after the first hop resolved publicly, and never connects to it", async () => {
    lookupMock
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }]) // hop 0: public
      .mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }]); // hop 1's redirect target: rebinds to loopback
    responsePlans.push({ statusCode: 302, headers: { location: "http://internal.example/secret" } });

    const result = await fetchRecipeHtml("http://recipe-site.example/page");

    expect(result).toEqual({ ok: false, error: "blockedHost" });
    // Exactly one connection — hop 0. Hop 1's private resolution must never
    // reach a connection at all, not merely fail after connecting.
    expect(connectSpy).toHaveBeenCalledTimes(1);
  });

  // SEC-15: Node never calls `lookup` for an IP-literal host, so for a
  // redirect to one, validateRecipeUrl's check on the hop is the only guard.
  it("blocks a redirect to an IPv4-mapped IPv6 literal of the metadata address, and never connects to it", async () => {
    lookupMock.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }]);
    responsePlans.push({ statusCode: 302, headers: { location: "http://[::ffff:a9fe:a9fe]/latest/meta-data" } });

    const result = await fetchRecipeHtml("http://recipe-site.example/page");

    expect(result).toEqual({ ok: false, error: "blockedHost" });
    expect(connectSpy).toHaveBeenCalledTimes(1);
  });

  it("blocks a hostname whose DNS answer is an IPv4-mapped loopback in hex form", async () => {
    lookupMock.mockResolvedValueOnce([{ address: "::ffff:7f00:1", family: 6 }]);

    const result = await fetchRecipeHtml("http://attacker.example/recipe");

    expect(result).toEqual({ ok: false, error: "blockedHost" });
    expect(connectSpy).not.toHaveBeenCalled();
  });
});

// SEC-2: the abort timer used to be cleared right after the initial fetch()
// call returned (i.e. once headers arrived), leaving the body read that
// followed with nothing to cut it off — a slow-drip response could stall
// well past FETCH_TIMEOUT_MS. It must stay armed until the body is fully
// read.
describe("fetchRecipeHtml — abort timer covers the body read (SEC-2)", () => {
  it("only clears the per-hop timeout after the body has fully been read", async () => {
    const timeline: string[] = [];
    const realClearTimeout = globalThis.clearTimeout;
    const clearTimeoutSpy = vi
      .spyOn(globalThis, "clearTimeout")
      .mockImplementation((id: Parameters<typeof clearTimeout>[0]) => {
        timeline.push("clearTimeout");
        return realClearTimeout(id);
      });

    lookupMock.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }]);
    responsePlans.push({
      statusCode: 200,
      bodyChunks: ["<html></html>"],
      onEnd: () => timeline.push("body-end"),
    });

    const result = await fetchRecipeHtml("http://recipe-site.example/page");

    expect(result).toEqual({ ok: true, html: "<html></html>" });
    // clearTimeout must come strictly after the body finished — if it were
    // cleared as soon as headers arrived (the SEC-2 bug), "clearTimeout"
    // would appear before "body-end" here instead.
    expect(timeline).toEqual(["body-end", "clearTimeout"]);

    clearTimeoutSpy.mockRestore();
  });
});

// Real recipe sites refused or garbled the import: bot protection 403'd the
// old `HouseholdHubRecipeImporter/1.0` agent, big pages blew the 3MB cap
// because nothing asked for compression, and ISO-8859-1 pages were read as
// UTF-8. These cover the request headers, decompression (with the cap on
// the decompressed bytes), charset decoding and the site-blocked statuses.
describe("fetchRecipeHtml — talking to real recipe sites", () => {
  const PUBLIC = [{ address: "93.184.216.34", family: 4 }];
  const MB = 1024 * 1024;

  function requestHeaders(): Record<string, string> {
    const options = requestMock.mock.calls[0][1] as unknown as { headers: Record<string, string> };
    return options.headers;
  }

  it("sends the headers a browser sends, including Accept-Encoding", async () => {
    lookupMock.mockResolvedValueOnce(PUBLIC);
    responsePlans.push({ statusCode: 200, bodyChunks: ["<html></html>"] });

    await fetchRecipeHtml("https://recipe-site.example/page");

    const headers = requestHeaders();
    expect(headers["user-agent"]).toMatch(/^Mozilla\/5\.0 .*Chrome\//);
    expect(headers["user-agent"]).not.toMatch(/HouseholdHub/i);
    expect(headers.accept).toMatch(/^text\/html,application\/xhtml\+xml/);
    expect(headers["accept-language"]).toMatch(/^sv/);
    expect(headers["accept-language"]).toMatch(/en/);
    expect(headers["accept-encoding"]).toBe("gzip, deflate, br");
  });

  it.each([
    ["gzip", (b: Buffer) => zlib.gzipSync(b)],
    ["x-gzip", (b: Buffer) => zlib.gzipSync(b)],
    ["br", (b: Buffer) => zlib.brotliCompressSync(b)],
    ["deflate", (b: Buffer) => zlib.deflateSync(b)],
    ["deflate", (b: Buffer) => zlib.deflateRawSync(b)], // raw deflate mislabelled as "deflate"
  ])("decompresses a %s body", async (encoding, compress) => {
    const html = "<html><h1>Kanelbullar</h1></html>";
    lookupMock.mockResolvedValueOnce(PUBLIC);
    responsePlans.push({
      statusCode: 200,
      headers: { "content-encoding": encoding, "content-type": "text/html; charset=utf-8" },
      bodyChunks: [compress(Buffer.from(html))],
    });

    expect(await fetchRecipeHtml("https://recipe-site.example/page")).toEqual({ ok: true, html });
  });

  it("decompresses a body split across several chunks", async () => {
    const html = `<html>${"<p>steg</p>".repeat(2000)}</html>`;
    const gz = zlib.gzipSync(Buffer.from(html));
    lookupMock.mockResolvedValueOnce(PUBLIC);
    responsePlans.push({
      statusCode: 200,
      headers: { "content-encoding": "gzip" },
      bodyChunks: [gz.subarray(0, 10), gz.subarray(10, 200), gz.subarray(200)],
    });

    expect(await fetchRecipeHtml("https://recipe-site.example/page")).toEqual({ ok: true, html });
  });

  it("keeps what it could read from a gzip stream the server cut short", async () => {
    const html = `<html>${"<li>1 dl mjölk</li>".repeat(4000)}</html>`;
    const gz = zlib.gzipSync(Buffer.from(html));
    lookupMock.mockResolvedValueOnce(PUBLIC);
    responsePlans.push({
      statusCode: 200,
      headers: { "content-encoding": "gzip" },
      bodyChunks: [gz.subarray(0, gz.length - 100)],
    });

    const result = await fetchRecipeHtml("https://recipe-site.example/page");

    expect(result.ok).toBe(true);
    if (result.ok) expect(html.startsWith(result.html.slice(0, 1000))).toBe(true);
  });

  it("refuses a zip bomb by its decompressed size, though it is tiny on the wire", async () => {
    const bomb = zlib.gzipSync(Buffer.alloc(64 * MB, 0x20));
    expect(bomb.length).toBeLessThan(MB);
    lookupMock.mockResolvedValueOnce(PUBLIC);
    responsePlans.push({
      statusCode: 200,
      headers: { "content-encoding": "gzip", "content-length": String(bomb.length) },
      bodyChunks: [bomb],
    });

    expect(await fetchRecipeHtml("https://recipe-site.example/page")).toEqual({ ok: false, error: "tooLarge" });
  });

  it("reads a 4MB page whole, past the old 3MB cap", async () => {
    const chunk = "x".repeat(MB);
    lookupMock.mockResolvedValueOnce(PUBLIC);
    responsePlans.push({ statusCode: 200, bodyChunks: [chunk, chunk, chunk, chunk] });

    const result = await fetchRecipeHtml("https://recipe-site.example/page");

    expect(result.ok && result.html.length).toBe(4 * MB);
  });

  it("refuses an uncompressed body once it passes 5MB", async () => {
    const chunk = "x".repeat(MB);
    lookupMock.mockResolvedValueOnce(PUBLIC);
    responsePlans.push({ statusCode: 200, bodyChunks: [chunk, chunk, chunk, chunk, chunk, "x"] });

    expect(await fetchRecipeHtml("https://recipe-site.example/page")).toEqual({ ok: false, error: "tooLarge" });
  });

  it("fails rather than hand compressed bytes to the parser for an encoding it can't read", async () => {
    lookupMock.mockResolvedValueOnce(PUBLIC);
    responsePlans.push({ statusCode: 200, headers: { "content-encoding": "zstd" }, bodyChunks: ["\x28\xb5\x2f\xfd"] });

    // Its own code, so the log tells it apart from a dropped connection.
    expect(await fetchRecipeHtml("https://recipe-site.example/page")).toEqual({
      ok: false,
      error: "fetchFailed",
      code: "EUNSUPPORTEDENCODING",
    });
  });

  it("reports a multi-value Content-Encoding with the same distinct code", async () => {
    lookupMock.mockResolvedValueOnce(PUBLIC);
    responsePlans.push({ statusCode: 200, headers: { "content-encoding": "gzip, br" }, bodyChunks: ["x"] });

    expect(await fetchRecipeHtml("https://recipe-site.example/page")).toEqual({
      ok: false,
      error: "fetchFailed",
      code: "EUNSUPPORTEDENCODING",
    });
  });

  it("reads a <meta charset> that claims UTF-16 as UTF-8, as the HTML spec does", async () => {
    const html = '<meta charset="utf-16"><p>Smörgåstårta</p>';
    lookupMock.mockResolvedValueOnce(PUBLIC);
    responsePlans.push({ statusCode: 200, headers: { "content-type": "text/html" }, bodyChunks: [Buffer.from(html, "utf-8")] });

    expect(await fetchRecipeHtml("https://recipe-site.example/page")).toEqual({ ok: true, html });
  });

  // Review of #1858: resume() kept downloading a body nobody reads after
  // the deadline was cleared, so a hostile server could stream forever.
  it.each([
    ["a redirect", { statusCode: 302, headers: { location: "http://169.254.169.254/" } }],
    ["a non-2xx", { statusCode: 500 }],
    ["an oversized Content-Length", { statusCode: 200, headers: { "content-length": String(6 * 1024 * 1024) } }],
  ])("destroys the unread body of %s instead of draining it", async (_label, plan) => {
    lookupMock.mockResolvedValueOnce(PUBLIC);
    responsePlans.push(plan);

    await fetchRecipeHtml("https://recipe-site.example/page");

    expect(bodyCalls).toEqual(["destroy"]);
  });

  it("decodes by the Content-Type charset", async () => {
    lookupMock.mockResolvedValueOnce(PUBLIC);
    responsePlans.push({
      statusCode: 200,
      headers: { "content-type": "text/html; charset=ISO-8859-1" },
      bodyChunks: [Buffer.from("<h1>Räksmörgås</h1>", "latin1")],
    });

    expect(await fetchRecipeHtml("https://recipe-site.example/page")).toEqual({
      ok: true,
      html: "<h1>Räksmörgås</h1>",
    });
  });

  it("decodes by a <meta charset> when the header has none", async () => {
    // 0x96 is "–" in windows-1252 (and a control character in latin1).
    const before = '<html><head><meta charset="windows-1252"></head><body>Äppelkaka ';
    const after = " 4 äpplen</body></html>";
    const html = `${before}–${after}`;
    lookupMock.mockResolvedValueOnce(PUBLIC);
    responsePlans.push({
      statusCode: 200,
      headers: { "content-type": "text/html" },
      bodyChunks: [Buffer.concat([Buffer.from(before, "latin1"), Buffer.from([0x96]), Buffer.from(after, "latin1")])],
    });

    expect(await fetchRecipeHtml("https://recipe-site.example/page")).toEqual({ ok: true, html });
  });

  it("decodes by a <meta http-equiv> Content-Type", async () => {
    const html = '<meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1"><p>Köttbullar</p>';
    lookupMock.mockResolvedValueOnce(PUBLIC);
    responsePlans.push({ statusCode: 200, bodyChunks: [Buffer.from(html, "latin1")] });

    expect(await fetchRecipeHtml("https://recipe-site.example/page")).toEqual({ ok: true, html });
  });

  it("falls back to UTF-8, and to UTF-8 for a charset label it doesn't know", async () => {
    lookupMock.mockResolvedValue(PUBLIC);
    responsePlans.push(
      { statusCode: 200, bodyChunks: [Buffer.from("<p>Smörgåstårta</p>", "utf-8")] },
      {
        statusCode: 200,
        headers: { "content-type": "text/html; charset=made-up-charset" },
        bodyChunks: [Buffer.from("<p>Smörgåstårta</p>", "utf-8")],
      },
    );

    expect(await fetchRecipeHtml("https://recipe-site.example/a")).toEqual({ ok: true, html: "<p>Smörgåstårta</p>" });
    expect(await fetchRecipeHtml("https://recipe-site.example/b")).toEqual({ ok: true, html: "<p>Smörgåstårta</p>" });
  });

  it.each([401, 403, 429])("reports HTTP %i as siteBlocked, with the status", async (status) => {
    lookupMock.mockResolvedValueOnce(PUBLIC);
    responsePlans.push({ statusCode: status });

    expect(await fetchRecipeHtml("https://recipe-site.example/page")).toEqual({
      ok: false,
      error: "siteBlocked",
      status,
    });
  });

  it("reports any other error status as fetchFailed, with the status", async () => {
    lookupMock.mockResolvedValueOnce(PUBLIC);
    responsePlans.push({ statusCode: 404 });

    expect(await fetchRecipeHtml("https://recipe-site.example/page")).toEqual({
      ok: false,
      error: "fetchFailed",
      status: 404,
    });
  });

  it("reports a connection failure's error code", async () => {
    lookupMock.mockRejectedValueOnce(Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }));

    expect(await fetchRecipeHtml("https://no-such-site.example/page")).toEqual({
      ok: false,
      error: "fetchFailed",
      code: "ENOTFOUND",
    });
  });

  it("arms one deadline for the whole import, not one per redirect hop", async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    lookupMock.mockResolvedValue(PUBLIC);
    responsePlans.push(
      { statusCode: 301, headers: { location: "https://recipe-site.example/consent" } },
      { statusCode: 302, headers: { location: "https://recipe-site.example/recipe" } },
      { statusCode: 200, bodyChunks: ["<html></html>"] },
    );

    const result = await fetchRecipeHtml("https://recipe-site.example/page");

    expect(result).toEqual({ ok: true, html: "<html></html>" });
    const deadlines = setTimeoutSpy.mock.calls.filter(([, ms]) => ms === 12_000);
    expect(deadlines).toHaveLength(1);
    setTimeoutSpy.mockRestore();
  });
});
