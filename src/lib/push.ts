// Sends real device/OS push notifications on top of the in-app bell (see
// src/lib/notifications.ts's doc comment for the notification center this
// extends). Subscriptions are stored per-user by src/lib/actions/push.ts;
// service worker at src/lib/service-worker.js is what actually shows the
// notification and handles a click.

// web-push 4 is ESM-only with named exports and no default export, so a
// default import resolves to undefined at runtime (the unit tests mock the
// module and wouldn't notice). A namespace import works with both.
import * as webpush from "web-push";
import { prisma } from "@/lib/prisma";
import { reportError } from "@/lib/report-error";
import type { Prisma } from "@/generated/prisma/client";
import { isWithinQuietHours } from "@/lib/quiet-hours";
import { getDictionaryForLocale, type Dictionary } from "@/lib/i18n/dictionaries";
import { defaultLocale, isLocale, type Locale } from "@/lib/i18n/locales";

const VAPID_PUBLIC_KEY = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY;

// Without both keys set, every send below is a silent no-op — same
// fails-gracefully pattern as RESEND_API_KEY in src/lib/email.ts. See
// .env.example for how to generate a key pair.
const configured = Boolean(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY);

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(process.env.APP_URL || "mailto:support@squirrel.app", VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
}

type PushPayload = {
  title: string;
  body: string;
  // Opened by the service worker's notificationclick handler — mirrors
  // notificationHref() in src/components/notifications/notification-bell.tsx.
  url: string;
};

// UX-246: a push worded per recipient. One fan-out reaches members who use
// the app in different languages, so the caller passes how to word the push
// and deliver() calls it once per language among the subscriptions found.
// The household-wide senders below take only this form: text fixed before
// the send is in the wrong language for somebody.
export type PushBuilder = (dict: Dictionary) => PushPayload;

// Best-effort fan-out to every push subscription belonging to the
// household's members. Never throws.
//
// recordOutOfStockTransition/recordListClearedTransition (src/lib/notifications.ts)
// hand this to `after()` (next/server) rather than awaiting it, since some of
// their call sites run inside a Prisma $transaction and awaiting a network
// call there would hold the transaction open. after() runs it once the
// response is sent and keeps the invocation alive until it settles (PERF-9),
// which a bare `void` promise did not. Push delivery has no guarantee from
// the Push API itself either way, so losing a send if the surrounding write
// later rolls back is an acceptable trade for not blocking on network I/O
// mid-transaction.
//
// syncMealNotLoggedNotifications/syncExpiringSoonNotifications (also in
// notifications.ts), by contrast, DO await their sends (through the batch
// form, sendPushesToHousehold below) — they only ever run from
// `/api/cron/sync-notifications`, never inside a transaction, so there's no
// transaction to hold open, and awaiting is what guarantees the send is
// attempted before that Route Handler's response goes out (a serverless
// invocation can be frozen/killed right after the response is sent, which
// would otherwise silently drop an in-flight send that nothing kept alive).
//
// `excludeUserId`, when given, drops that user's own subscriptions from the
// fan-out — by product decision, the household member who just performed
// the action that triggered this notification shouldn't be pushed a
// notification about their own action. Triggers with no single actor (the
// lazy background syncs in notifications.ts) simply omit it.
//
// A subscription whose quiet hours (GAP-14) cover the current hour in its
// own stored time zone is skipped. That filter runs here, in JS, rather than
// in the `where` clause because "current local hour" differs per row and
// Postgres would need each zone's offset at query time — a household has a
// handful of subscriptions, so fetching then filtering is cheap. Skipping is
// deliberately silent and lossy: the Notification row that triggered this
// was already written by the caller, so the in-app bell still shows it when
// the user next opens the app; only the OS-level buzz is suppressed, and it
// isn't queued for later (a stale "eggs ran out" push at 07:00 is noise).
export async function sendPushToHousehold(
  householdId: string,
  build: PushBuilder,
  excludeUserId?: string,
): Promise<void> {
  await deliver(
    {
      user: { memberships: { some: { householdId } } },
      ...(excludeUserId ? { userId: { not: excludeUserId } } : {}),
    },
    [build],
  );
}

// The batch form of sendPushToHousehold for a sync that files many alerts in
// one go (syncMealNotLoggedNotifications/syncExpiringSoonNotifications in
// src/lib/notifications.ts). PERF-39: calling sendPushToHousehold once per
// alert read the household's subscriptions once per alert, all at the same
// time, so a morning with 15 expiring items in each of the cron route's 10
// concurrent households queued hundreds of identical queries for the pool's
// 20 connections. This reads them, and applies quiet hours, once for the
// whole batch. It's still one push per builder: grouping several alerts
// into one buzz would be a product call. Never throws.
export async function sendPushesToHousehold(householdId: string, builders: readonly PushBuilder[]): Promise<void> {
  if (builders.length === 0) return;
  await deliver({ user: { memberships: { some: { householdId } } } }, builders);
}

// The narrower sibling for a notification meant for particular people rather
// than everyone — the put-away reminder goes to whoever ticked the rows
// (syncPutAwayReminders in src/lib/notifications.ts). Still scoped through
// the household's memberships, so a member who has since left never gets a
// push about a list that's no longer theirs, and still subject to every
// subscription's quiet hours via deliver(). Never throws.
//
// Also takes a ready payload, for a caller that already worded it for these
// recipients (event reminders and "Going shopping", which group by locale
// themselves).
export async function sendPushToHouseholdMembers(
  householdId: string,
  userIds: readonly string[],
  push: PushPayload | PushBuilder,
): Promise<void> {
  if (userIds.length === 0) return;
  await deliver(
    {
      userId: { in: [...userIds] },
      user: { memberships: { some: { householdId } } },
    },
    [typeof push === "function" ? push : () => push],
  );
}

async function deliver(where: Prisma.PushSubscriptionWhereInput, builders: readonly PushBuilder[]): Promise<void> {
  if (!configured) return;

  const found = await prisma.pushSubscription.findMany({ where, include: { user: { select: { locale: true } } } });
  const now = new Date();
  const subscriptions = found.filter(
    (sub) => !isWithinQuietHours(sub.quietHoursStart, sub.quietHoursEnd, sub.timeZone, now),
  );
  if (subscriptions.length === 0) return;

  // User.locale is a plain string column, so an unknown value falls back to
  // the default, as in email.ts.
  const localeOf = (sub: (typeof subscriptions)[number]) => (isLocale(sub.user.locale) ? sub.user.locale : defaultLocale);
  const bodiesByLocale = new Map<Locale, string[]>();
  for (const locale of new Set(subscriptions.map(localeOf))) {
    const dict = getDictionaryForLocale(locale);
    bodiesByLocale.set(
      locale,
      builders.map((build) => JSON.stringify(build(dict))),
    );
  }

  await Promise.all(
    subscriptions.map(async (sub) => {
      let gone = false;
      await Promise.all(
        bodiesByLocale.get(localeOf(sub))!.map(async (body) => {
          try {
            // SEC-3: without a timeout, one unreachable/slow push service (or an
            // endpoint that slipped through as something other than a push
            // service's own host) could hang this call indefinitely and, since
            // these run under Promise.all, hold up every other subscription's
            // send alongside it.
            await webpush.sendNotification(
              { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
              body,
              { timeout: 10_000 },
            );
          } catch (error) {
            // 404/410 means the browser has expired/revoked this subscription
            // server-side — clean it up (below) so we stop trying. Anything
            // else (a transient network error, a malformed payload) is just
            // logged.
            const statusCode = (error as { statusCode?: number }).statusCode;
            if (statusCode === 404 || statusCode === 410) {
              gone = true;
            } else {
              reportError("Failed to send push notification", error);
            }
          }
        }),
      );
      // Once per subscription, not once per payload that bounced off it, so
      // a batch (sendPushesToHousehold) doesn't race several deletes of the
      // same row.
      if (gone) await prisma.pushSubscription.delete({ where: { id: sub.id } }).catch(() => {});
    }),
  );
}
