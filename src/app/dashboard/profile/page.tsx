import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { requireHousehold } from "@/lib/session";
import { getDictionary, getLocale } from "@/lib/i18n/get-dictionary";
import { PreferencesControls } from "@/components/profile/preferences-controls";
import { UserAvatar } from "@/components/profile/avatar";
import { DisplayNameForm } from "@/components/profile/display-name-form";
import { EmailForm } from "@/components/profile/email-form";
import { SwishNumberForm } from "@/components/profile/swish-number-form";
import { PasswordForm } from "@/components/profile/password-form";
import { DeleteAccountDialog } from "@/components/profile/delete-account-dialog";
import { InstallAppCard } from "@/components/profile/install-app-card";
import { ScrollToHash } from "@/components/dashboard/scroll-to-hash";
import { PushNotificationsCard } from "@/components/profile/push-notifications-card";
import { WeeklyDigestSetting } from "@/components/profile/weekly-digest-setting";
import { TaskDueSetting } from "@/components/profile/task-due-setting";
import { EventReminderSetting } from "@/components/profile/event-reminder-setting";
import { TonightsDinnerSetting } from "@/components/profile/tonights-dinner-setting";
import { ProfileDisclosure } from "@/components/profile/profile-disclosure";
import { LogoutButton } from "@/components/logout-button";
import { ExportButton } from "@/components/export/export-button";
import { format } from "@/lib/i18n/format";
import { CURRENT_VERSION } from "@/lib/release-notes";
import { PageTitle } from "@/components/dashboard/page-title";
import { AgentTokensCard } from "@/components/profile/agent-tokens-card";
import { absoluteAppUrl } from "@/lib/app-url";
import { getTimeZone } from "@/lib/get-time-zone";

const sectionHeading = "scroll-mt-4 font-heading text-lg font-semibold";

// UX-76: four sections instead of eleven loose cards (DESIGN.md M6 and
// Hierarchy). Account, Preferences, Notifications, then Data & privacy, with
// the rare items (the version, deleting the account) behind disclosures and
// Log out as the last thing on the page. One column on phones; two from `lg`
// up, filling row by row so the DOM order is the phone order.
export default async function ProfilePage({
  searchParams,
}: {
  searchParams: Promise<{ open?: string }>;
}) {
  const { open } = await searchParams;
  const [{ userId }, dict, locale] = await Promise.all([requireHousehold(), getDictionary(), getLocale()]);
  const [user, pushSubscriptions, agentTokens, mcpUrl, timeZone] = await Promise.all([
    prisma.user.findUniqueOrThrow({ where: { id: userId } }),
    // Only what PushNotificationsCard needs to show this browser's quiet
    // hours (GAP-14) — never the subscription keys.
    prisma.pushSubscription.findMany({
      where: { userId },
      select: { endpoint: true, quietHoursStart: true, quietHoursEnd: true },
    }),
    // MCP-1: every token of this user's, whichever household it's for.
    prisma.agentToken.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        name: true,
        prefix: true,
        createdAt: true,
        lastUsedAt: true,
        // MCP-2: set when a connector got it through OAuth.
        clientId: true,
        household: { select: { name: true } },
      },
    }),
    absoluteAppUrl("/api/mcp"),
    getTimeZone(),
  ]);
  // UX-225: what every save on the page says when its request never arrives.
  const { requestFailed } = dict.errors;
  const tokenDate = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone });

  return (
    <div className="flex flex-col gap-6">
      {/* UX-191: other pages link to a section here by hash. */}
      <ScrollToHash />
      <div className="flex items-center gap-4">
        <UserAvatar displayName={user.displayName} seed={user.id} />
        <div>
          <PageTitle>{dict.profile.title}</PageTitle>
          <p className="text-sm text-muted-foreground">{dict.profile.subtitle}</p>
          <p className="mt-1 text-xs text-muted-foreground">{dict.profile.avatar.description}</p>
        </div>
      </div>
      {/* UX-178: the page is ~7 700 px tall on a phone, so the four sections
          get a row of chips that jump to them. Plain hash anchors: they work
          before hydration, need no state, and scroll <main> to the heading
          (scroll-mt on the h2). Wraps rather than scrolls sideways so
          "Data och integritet" still fits at 320 px. Phones and tablets only;
          from `lg` the two-column layout puts everything on one screen. */}
      <nav aria-label={dict.profile.jumpBar} className="flex flex-wrap gap-2 lg:hidden">
        {(["account", "preferences", "notifications", "data"] as const).map((key) => (
          <a
            key={key}
            href={`#profile-${key}`}
            className="touch-target justify-center rounded-full border bg-muted/50 px-4 text-sm font-medium hover:bg-muted"
          >
            {dict.profile.sections[key]}
          </a>
        ))}
      </nav>
      <div className="grid max-w-4xl items-start gap-x-6 gap-y-8 grid-cols-1 lg:grid-cols-2">
        <section aria-labelledby="profile-account" className="flex flex-col gap-3">
          <h2 id="profile-account" className={sectionHeading}>
            {dict.profile.sections.account}
          </h2>
          {/* One card for the three account forms: each keeps its own Save
              (separate actions, UX-24's dirty-state button), but they read as
              one group, and the name field is no longer labelled twice. */}
          <div className="list-bleed flex flex-col divide-y rounded-md border">
            <div className="p-4">
              <DisplayNameForm displayName={user.displayName} dict={dict.profile.displayNameForm} requestFailed={requestFailed} />
            </div>
            <div className="p-4">
              <EmailForm
                email={user.email}
                verified={Boolean(user.emailVerifiedAt)}
                dict={dict.profile.emailForm}
                requestFailed={requestFailed}
              />
            </div>
            <div className="p-4">
              <PasswordForm email={user.email} dict={dict.profile.passwordForm} requestFailed={requestFailed} />
            </div>
          </div>
        </section>
        <section aria-labelledby="profile-preferences" className="flex flex-col gap-3">
          <h2 id="profile-preferences" className={sectionHeading}>
            {dict.profile.sections.preferences}
          </h2>
          <div className="list-bleed flex flex-col divide-y rounded-md border">
            {/* UX-51: every choice named, where the menu shortcut only cycles. */}
            <div className="p-4">
              <PreferencesControls locale={locale} theme={dict.theme} language={dict.language} requestFailed={requestFailed} />
            </div>
            <div className="p-4">
              <SwishNumberForm swishNumber={user.swishNumber} dict={dict.profile.swishForm} requestFailed={requestFailed} />
            </div>
          </div>
        </section>
        <section aria-labelledby="profile-notifications" className="flex flex-col gap-3">
          <h2 id="profile-notifications" className={sectionHeading}>
            {dict.profile.sections.notifications}
          </h2>
          <PushNotificationsCard subscriptions={pushSubscriptions} dict={dict.profile.pushNotifications} requestFailed={requestFailed} />
          <WeeklyDigestSetting
            enabled={user.weeklyDigestEnabled}
            emailVerified={Boolean(user.emailVerifiedAt)}
            dict={dict.profile.weeklyDigest}
            requestFailed={requestFailed}
          />
          <TonightsDinnerSetting enabled={user.tonightsDinnerNudge} dict={dict.profile.tonightsDinner} requestFailed={requestFailed} />
          <TaskDueSetting enabled={user.taskDueNudge} dict={dict.profile.taskDue} requestFailed={requestFailed} />
          <EventReminderSetting enabled={user.eventReminderNudge} dict={dict.profile.eventReminders} requestFailed={requestFailed} />
          <InstallAppCard dict={dict.profile.installApp} />
        </section>
        <section aria-labelledby="profile-data" className="flex flex-col gap-3">
          <h2 id="profile-data" className={sectionHeading}>
            {dict.profile.sections.data}
          </h2>
          <div className="list-bleed flex flex-col gap-2 rounded-md border p-4">
            <div>
              <h3 className="font-heading text-base font-semibold">{dict.profile.dataExport.title}</h3>
              <p className="text-sm text-muted-foreground">{dict.profile.dataExport.description}</p>
            </div>
            <div>
              <ExportButton href="/dashboard/profile/export-data" label={dict.profile.dataExport.button} />
            </div>
          </div>
          <ProfileDisclosure id="profile-assistants" title={dict.profile.agentTokens.title}>
            <AgentTokensCard
              tokens={agentTokens.map((t) => ({
                id: t.id,
                name: t.name || dict.profile.agentTokens.unnamedClient,
                prefix: t.prefix,
                connected: t.clientId !== null,
                householdName: t.household.name,
                created: tokenDate.format(t.createdAt),
                lastUsed: t.lastUsedAt ? tokenDate.format(t.lastUsedAt) : null,
              }))}
              mcpUrl={mcpUrl}
              dict={dict.profile.agentTokens}
              requestFailed={requestFailed}
            />
          </ProfileDisclosure>
          <ProfileDisclosure title={dict.profile.about.title}>
            <p className="text-sm text-muted-foreground tabular-nums">
              {format(dict.profile.about.version, { version: CURRENT_VERSION })}
            </p>
            <Link href="/dashboard/whats-new" className="touch-target text-sm font-medium text-primary underline-offset-4 hover:underline">
              {dict.profile.about.whatsNewLink}
            </Link>
          </ProfileDisclosure>
          <ProfileDisclosure id="profile-danger" defaultOpen={open === "danger"} title={dict.profile.dangerZoneTitle} tone="destructive">
            <p className="text-sm text-muted-foreground">{dict.profile.dangerZoneDescription}</p>
            <div>
              <DeleteAccountDialog dict={dict.profile.deleteAccount} requestFailed={requestFailed} />
            </div>
          </ProfileDisclosure>
        </section>
        {/* The end of the page. The sidebar and More menu have the same
            button, but a settings page should be able to end the session. */}
        <div className="lg:col-span-2">
          <LogoutButton requestFailed={requestFailed}>{dict.nav.logOut}</LogoutButton>
        </div>
      </div>
    </div>
  );
}
