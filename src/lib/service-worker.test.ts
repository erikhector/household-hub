// Runs src/lib/service-worker.js against a fake worker scope (no real
// ServiceWorkerGlobalScope in the node environment) and checks which
// requests its fetch handler takes over: hashed /_next/static/* files go
// cache-first, everything else must be left to the network.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SHARED_RECEIPT_CACHE_NAME } from "@/lib/cookie-inventory";
import { resolveSharePost, SHARE_FILE_FIELD, SHARE_POST_PATH } from "@/lib/share-target";

type Handler = (event: unknown) => void;

// A constructed Response has type "default"; a real same-origin fetch result
// is "basic", which is what the worker requires before caching.
function basic(body: string, status = 200) {
  const response = new Response(body, { status });
  Object.defineProperty(response, "type", { value: "basic" });
  response.clone = () => basic(body, status);
  return response;
}

function load({ enabled = true }: { enabled?: boolean } = {}) {
  const handlers: Record<string, Handler> = {};
  const stores = new Map<string, Map<string, Response>>();
  const store = (name: string) => {
    if (!stores.has(name)) stores.set(name, new Map());
    return stores.get(name)!;
  };
  const caches = {
    open: async (name: string) => {
      const s = store(name);
      return {
        match: async (req: Request | string) => s.get(new URL(typeof req === "string" ? req : req.url, "https://app.test").href)?.clone(),
        put: async (req: Request | string, res: Response) =>
          void s.set(new URL(typeof req === "string" ? req : req.url, "https://app.test").href, res),
        keys: async () => [...s.keys()].map((url) => new Request(url)),
        delete: async (req: Request | string) => s.delete(new URL(typeof req === "string" ? req : req.url, "https://app.test").href),
      };
    },
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
    match: async () => undefined,
  };
  const fetchMock = vi.fn(async () => basic("body"));
  const self = {
    addEventListener: (type: string, fn: Handler) => void (handlers[type] = fn),
    location: { origin: "https://app.test" },
    clients: { claim: async () => {}, matchAll: async () => [] },
    registration: {},
    skipWaiting: () => {},
  };
  if (enabled) store("squirrel-offline-v1").set("https://app.test/~static-cache-enabled", basic("1"));
  const source = readFileSync(join(__dirname, "service-worker.js"), "utf8");
  new Function("self", "caches", "fetch", source)(self, caches, fetchMock);
  return { handlers, stores, fetchMock };
}

function fire(handlers: Record<string, Handler>, request: Request) {
  let responded: Promise<Response> | undefined;
  const pending: Promise<unknown>[] = [];
  handlers.fetch({
    request,
    respondWith: (p: Promise<Response>) => void (responded = p),
    waitUntil: (p: Promise<unknown>) => void pending.push(p),
  });
  return { responded, settle: () => Promise.all(pending) };
}

const chunk = "https://app.test/_next/static/chunks/abc123.js";

describe("service worker static cache", () => {
  it("fetches a hashed asset once, then serves it from the cache", async () => {
    const { handlers, fetchMock } = load();
    const first = fire(handlers, new Request(chunk));
    await first.responded;
    await first.settle();
    const second = fire(handlers, new Request(chunk));
    expect(await (await second.responded)!.text()).toBe("body");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("leaves pages, RSC, API and cross-origin requests to the network", () => {
    const { handlers } = load();
    for (const url of [
      "https://app.test/api/health",
      "https://app.test/dashboard?_rsc=1x",
      "https://app.test/_next/image?url=%2Fa.png",
      "https://other.test/_next/static/chunks/abc123.js",
    ]) {
      expect(fire(handlers, new Request(url)).responded).toBeUndefined();
    }
    expect(fire(handlers, new Request(chunk, { method: "POST" })).responded).toBeUndefined();
    expect(fire(handlers, new Request(chunk, { headers: { Range: "bytes=0-9" } })).responded).toBeUndefined();
  });

  it("passes static files straight to the network until the page says it is a production build", async () => {
    const { handlers, fetchMock, stores } = load({ enabled: false });
    for (let i = 0; i < 2; i++) {
      const result = fire(handlers, new Request(chunk));
      await result.responded;
      await result.settle();
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(stores.get("squirrel-static-v1")?.size ?? 0).toBe(0);
  });

  it("turns caching on and off from the page's message, and remembers it", async () => {
    const { handlers, stores } = load({ enabled: false });
    const message = async (enabled: boolean) => {
      let done: Promise<unknown> | undefined;
      handlers.message({ data: { type: "static-cache", enabled }, waitUntil: (p: Promise<unknown>) => void (done = p) });
      await done;
    };
    await message(true);
    expect(stores.get("squirrel-offline-v1")?.has("https://app.test/~static-cache-enabled")).toBe(true);
    const result = fire(handlers, new Request(chunk));
    await result.responded;
    await result.settle();
    expect(stores.get("squirrel-static-v1")?.size).toBe(1);
    await message(false);
    expect(stores.get("squirrel-offline-v1")?.has("https://app.test/~static-cache-enabled")).toBe(false);
  });

  it("does not cache a failed response", async () => {
    const { handlers, stores, fetchMock } = load();
    fetchMock.mockResolvedValueOnce(basic("nope", 404));
    const result = fire(handlers, new Request(chunk));
    expect((await result.responded)!.status).toBe(404);
    await result.settle();
    expect(stores.get("squirrel-static-v1")?.size ?? 0).toBe(0);
  });

  it("caps the cache, dropping the oldest entries", async () => {
    const { handlers, stores } = load();
    for (let i = 0; i < 402; i++) {
      const result = fire(handlers, new Request(`https://app.test/_next/static/chunks/c${i}.js`));
      await result.responded;
      await result.settle();
    }
    const urls = [...stores.get("squirrel-static-v1")!.keys()];
    expect(urls).toHaveLength(400);
    expect(urls[0]).toContain("/c2.js");
  });

  it("drops static caches from an older worker version on activate", async () => {
    const { handlers, stores } = load();
    stores.set("squirrel-static-v0", new Map());
    stores.set("squirrel-offline-v1", new Map());
    let done: Promise<unknown> | undefined;
    handlers.activate({ waitUntil: (p: Promise<unknown>) => void (done = p) });
    await done;
    expect([...stores.keys()]).toEqual(["squirrel-offline-v1"]);
  });
});

// GAP-117: what the phone's share sheet POSTs.
describe("service worker shares", () => {
  const photo = () => new File(["jpeg bytes"], "receipt.jpg", { type: "image/jpeg" });

  function form(fields: Record<string, string | File>) {
    const body = new FormData();
    for (const [name, value] of Object.entries(fields)) body.append(name, value);
    return body;
  }

  async function share(worker: ReturnType<typeof load>, body: BodyInit) {
    const request = new Request(`https://app.test${SHARE_POST_PATH}`, { method: "POST", body });
    const response = (await fire(worker.handlers, request).responded)!;
    expect(response.status).toBe(303);
    return response.headers.get("location")!.replace("https://app.test", "");
  }

  it("keeps a photo on the device and opens the shopping lists, without the network", async () => {
    const worker = load();
    expect(await share(worker, form({ text: "My receipt", [SHARE_FILE_FIELD]: photo() }))).toBe(
      "/dashboard/shopping-list",
    );
    const [kept] = [...worker.stores.get(SHARED_RECEIPT_CACHE_NAME)!.values()];
    expect(kept.headers.get("content-type")).toBe("image/jpeg");
    expect(await kept.text()).toBe("jpeg bytes");
    expect(worker.fetchMock).not.toHaveBeenCalled();
  });

  it("asks for the photo on the page when the device can't keep it", async () => {
    const worker = load();
    worker.stores.set(SHARED_RECEIPT_CACHE_NAME, {
      set: () => {
        throw new Error("QuotaExceededError");
      },
    } as never);
    const body = form({ [SHARE_FILE_FIELD]: photo() });
    expect(await share(worker, body)).toBe(resolveSharePost(body));
  });

  it("sends everything but a photo where the route handler does", async () => {
    for (const fields of [
      { url: "https://example.com/pasta?a=1&b=2", text: "Pasta" },
      { text: "  Mjölk & ägg 🥚  " },
      { text: "å".repeat(20_000) },
      { title: "Hi" },
      { text: "Milk", [SHARE_FILE_FIELD]: new File(["%PDF"], "r.pdf", { type: "application/pdf" }) },
    ] as Record<string, string | File>[]) {
      const worker = load();
      expect(await share(worker, form(fields))).toBe(resolveSharePost(form(fields)));
      expect(worker.stores.has(SHARED_RECEIPT_CACHE_NAME)).toBe(false);
    }
    expect(await share(load(), "not a form")).toBe("/dashboard/share");
  });

  it("leaves other POSTs and a GET of the same path alone", () => {
    const { handlers } = load();
    for (const request of [
      new Request("https://app.test/api/other", { method: "POST" }),
      new Request(`https://other.test${SHARE_POST_PATH}`, { method: "POST" }),
      new Request(`https://app.test${SHARE_POST_PATH}`),
    ]) {
      expect(fire(handlers, request).responded).toBeUndefined();
    }
  });
});
