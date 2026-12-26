// BUG-7: Auth.js answers /api/auth/session from the cookie alone, so the route
// has to turn a revoked session away itself.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { handlerMock, getSignedInUserIdMock } = vi.hoisted(() => ({
  handlerMock: vi.fn(async () => Response.json({ user: { name: "Erik" } })),
  getSignedInUserIdMock: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ handlers: { GET: handlerMock, POST: handlerMock } }));
vi.mock("@/lib/session", () => ({ getSignedInUserId: getSignedInUserIdMock }));

import { GET, POST } from "./route";

const request = (path: string) => new NextRequest(`http://localhost:3000/api/auth/${path}`);

describe("/api/auth/session", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ["GET", GET],
    ["POST", POST],
  ])("%s answers null for a revoked session", async (_method, handler) => {
    getSignedInUserIdMock.mockResolvedValue(null);
    const response = await handler(request("session"));
    expect(await response.json()).toBeNull();
    expect(handlerMock).not.toHaveBeenCalled();
  });

  it("passes a live session on to Auth.js", async () => {
    getSignedInUserIdMock.mockResolvedValue("u1");
    expect(await (await GET(request("session"))).json()).toEqual({ user: { name: "Erik" } });
  });

  it("leaves every other Auth.js endpoint alone", async () => {
    await GET(request("csrf"));
    expect(handlerMock).toHaveBeenCalledTimes(1);
    expect(getSignedInUserIdMock).not.toHaveBeenCalled();
  });
});
