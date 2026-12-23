import "server-only";
import { cookies } from "next/headers";
import { HIDE_AMOUNTS_COOKIE } from "@/lib/cookie-inventory";

/** GAP-97: whether this device keeps the budget amounts hidden. */
export async function getHideAmounts(): Promise<boolean> {
  return (await cookies()).get(HIDE_AMOUNTS_COOKIE)?.value === "1";
}
