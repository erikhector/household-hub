import { cache } from "react";
import Link from "next/link";
import { Users } from "lucide-react";
import { absoluteAppUrl } from "@/lib/app-url";
import { prisma } from "@/lib/prisma";
import { requireHousehold } from "@/lib/session";
import { getDictionary, getLocale, type Dictionary, type Locale } from "@/lib/i18n/get-dictionary";
import { format, plural } from "@/lib/i18n/format";
import { InviteButton } from "@/components/household/invite-button";
import { PendingInvites } from "@/components/household/pending-invites";
import { MemberList } from "@/components/household/member-list";
import { DeleteHouseholdDialog } from "@/components/household/delete-household-dialog";
import { AutoAddSetting } from "@/components/household/auto-add-setting";
import { AcornStashSetting } from "@/components/household/acorn-stash-setting";
import { RequiredDietSetting } from "@/components/household/required-diet-setting";
import { WeekdayThemesSetting } from "@/components/household/weekday-themes-setting";
import { parseRecipeTags, parseWeekdayTags } from "@/lib/recipe-tags";
import { HouseholdNotes } from "@/components/household/household-notes";
import { CalendarFeedSetting } from "@/components/household/calendar-feed-setting";
import { RenameHousehold } from "@/components/household/rename-household";
import { BudgetMonthSetting } from "@/components/budget/budget-month-setting";
import { setBudgetMonthStartDayAction } from "@/lib/actions/household";
import { DefaultSplitSetting } from "@/components/household/default-split-setting";
import { CurrencySetting } from "@/components/household/currency-setting";
import { InventorySyncSetting } from "@/components/household/inventory-sync-setting";
import { ShoppingExpenseSetting } from "@/components/household/shopping-expense-setting";
import { calendarFeedPath } from "@/lib/calendar-feed";
import { HouseholdTabs } from "@/components/household/household-tabs";
import { householdHref } from "@/lib/household-url";
import { PageTitle } from "@/components/dashboard/page-title";
import { PrimaryAction } from "@/components/dashboard/primary-action";


// Wrapped in `cache()` so the "shared with" note and the member list below
// share one query instead of one each, the same convention as
// getInventoryData in the inventory page.
const getHouseholdMembers = cache(async (householdId: string) => {
  const members = await prisma.householdMember.findMany({
    where: { householdId },
    include: { user: true },
    orderBy: { createdAt: "asc" },
  });
  return members.map((m) => ({
    id: m.id,
    userId: m.userId,
    role: m.role,
    displayName: m.user.displayName,
    email: m.user.email,
    defaultSplitWeight: m.defaultSplitWeight,
  }));
});

// GAP-93: the saved default split, only with someone to split with. Reads
// the same cached member query as the member list.
async function DefaultSplitSection({
  householdId,
  isOwner,
  dict,
  requestFailed,
}: {
  householdId: string;
  isOwner: boolean;
  dict: Dictionary["household"]["defaultSplit"];
  requestFailed: string;
}) {
  const members = await getHouseholdMembers(householdId);
  if (members.length < 2) return null;
  return (
    <DefaultSplitSetting
      canEdit={isOwner}
      dict={dict}
      requestFailed={requestFailed}
      members={members.map((m) => ({ id: m.id, displayName: m.displayName, defaultSplitWeight: m.defaultSplitWeight }))}
    />
  );
}

async function SharedWithNote({
  householdId,
  userId,
  dict,
}: {
  householdId: string;
  userId: string;
  dict: Dictionary["household"];
}) {
  const members = await getHouseholdMembers(householdId);
  const otherMembers = members.filter((m) => m.userId !== userId).length;
  if (otherMembers === 0) return null;
  return (
    <p className="mt-1 flex items-center gap-1.5 text-sm text-muted-foreground">
      <Users className="size-4 shrink-0" />
      {format(plural(otherMembers, dict.sharedWith), { count: otherMembers })}
    </p>
  );
}

async function HouseholdMemberList({
  householdId,
  userId,
  isOwner,
  dict,
}: {
  householdId: string;
  userId: string;
  isOwner: boolean;
  dict: Dictionary["household"];
}) {
  const members = await getHouseholdMembers(householdId);
  return <MemberList isOwner={isOwner} currentUserId={userId} dict={dict} members={members} />;
}

// SEC-4. Unused, unexpired invites. Every member sees them; whether a row
// gets a close button is decided here by the same rule revokeInviteAction
// enforces (owner: any, contributor: own), so the button never promises what
// the action would refuse.
async function PendingInvitesSection({
  householdId,
  userId,
  isOwner,
  locale,
  dict,
}: {
  householdId: string;
  userId: string;
  isOwner: boolean;
  locale: Locale;
  dict: Dictionary["household"]["pendingInvites"];
}) {
  const invites = await prisma.invitation.findMany({
    where: { householdId, acceptedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      invitedById: true,
      expiresAt: true,
      invitedBy: { select: { displayName: true } },
    },
  });
  const formatter = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", timeZone: "UTC" });
  return (
    <PendingInvites
      dict={dict}
      invites={invites.map((i) => ({
        id: i.id,
        inviterName: i.invitedBy?.displayName ?? null,
        expiresLabel: formatter.format(i.expiresAt),
        canRevoke: isOwner || i.invitedById === userId,
      }))}
    />
  );
}

// GAP-16. Newest first — the board is for what's current, so the latest note
// belongs at the top. The author's name is resolved through the (nullable)
// authorMember relation rather than getHouseholdMembers: a note whose author
// has left has authorMemberId null (onDelete: SetNull) and renders as
// "former member", which is exactly what a join that finds nothing gives us.
async function HouseholdNotesSection({
  householdId,
  locale,
  dict,
}: {
  householdId: string;
  locale: Locale;
  dict: Dictionary["household"]["notes"];
}) {
  const notes = await prisma.householdNote.findMany({
    where: { householdId },
    // GAP-61: pinned first (newest-pinned first), then the rest newest first.
    // Postgres sorts NULLs first on DESC by default, hence nulls: "last".
    orderBy: [{ pinnedAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
    select: {
      id: true,
      body: true,
      createdAt: true,
      pinnedAt: true,
      authorMember: { select: { user: { select: { displayName: true } } } },
    },
  });
  return (
    <HouseholdNotes
      locale={locale}
      dict={dict}
      notes={notes.map((n) => ({
        id: n.id,
        body: n.body,
        createdAt: n.createdAt,
        pinned: n.pinnedAt !== null,
        authorName: n.authorMember?.user.displayName ?? null,
      }))}
    />
  );
}

export default async function HouseholdPage() {
  const [{ household, userId, role, households }, dict, locale] = await Promise.all([
    requireHousehold(),
    getDictionary(),
    getLocale(),
  ]);
  const isOwner = role === "OWNER";
  const [feedUrl, expenseCategories, memberCount] = await Promise.all([
    household.calendarFeedToken
      ? absoluteAppUrl(calendarFeedPath(household.calendarFeedToken, locale))
      : null,
    prisma.budgetCategory.findMany({
      where: { householdId: household.id, type: "EXPENSE" },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    }),
    prisma.householdMember.count({ where: { householdId: household.id } }),
  ]);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <PageTitle>{dict.household.title}</PageTitle>
          <p className="line-clamp-2 break-words sm:line-clamp-1 text-sm text-muted-foreground" title={household.name}>
            {household.name}
          </p>
          {/* MAINT-31: no Suspense around the three async sections on this
              page. Each used to stream in after the first paint behind a
              fallback of a different height (nothing at all for this note),
              so under load the settings cards below jumped by the difference
              (CLS 0.0647 against the 0.05 budget). The queries are small and
              route-level loading.tsx already covers the wait, so the page
              now arrives complete and nothing moves. */}
          <SharedWithNote householdId={household.id} userId={userId} dict={dict.household} />
        </div>
        <PrimaryAction>
          <InviteButton dict={dict.household.invite} />
        </PrimaryAction>
      </div>
      <HouseholdTabs
        dict={dict.household.tabs}
        members={
          <>
            {/* Anchor for the danger zone's "has other members" link (UX-77). */}
            <div id="household-members" className="scroll-mt-4">
              <HouseholdMemberList householdId={household.id} userId={userId} isOwner={isOwner} dict={dict.household} />
            </div>
            <PendingInvitesSection
              householdId={household.id}
              userId={userId}
              isOwner={isOwner}
              locale={locale}
              dict={dict.household.pendingInvites}
            />
          </>
        }
        notes={
          <HouseholdNotesSection householdId={household.id} locale={locale} dict={dict.household.notes} />
        }
        settings={
          <>
            {/* Owner-only (see renameHouseholdAction). */}
            {isOwner && <RenameHousehold name={household.name} dict={dict.household.rename} requestFailed={dict.errors.requestFailed} />}
            {/* Not owner-gated (see setAutoAddLowStockToListAction): day-to-day
                shopping behaviour every member already fully operates. */}
            <AutoAddSetting enabled={household.autoAddLowStockToList} dict={dict.household.shoppingSettings} requestFailed={dict.errors.requestFailed} />
            {/* Not owner-gated (see setRequiredTagsAction). */}
            <RequiredDietSetting
              tags={parseRecipeTags(household.requiredTags)}
              dict={dict.household.requiredDiet}
              requestFailed={dict.errors.requestFailed}
              tagLabels={dict.mealPlanning.recipeTags}
            />
            {/* Not owner-gated (see setWeekdayTagAction). */}
            <WeekdayThemesSetting
              tags={parseWeekdayTags(household.weekdayTags)}
              dict={dict.household.weekdayThemes}
              requestFailed={dict.errors.requestFailed}
              tagLabels={dict.mealPlanning.recipeTags}
            />
            {/* Not owner-gated (see setAcornStashEnabledAction). */}
            <AcornStashSetting enabled={household.acornStashEnabled} dict={dict.household.acornStash} requestFailed={dict.errors.requestFailed} />
            {/* Owner-gated inside (see setInventorySyncModeAction); contributors
                see the current value read-only. */}
            <InventorySyncSetting
              mode={household.inventorySyncMode}
              isOwner={isOwner}
              dict={dict.household.inventorySync}
              requestFailed={dict.errors.requestFailed}
            />
            {/* Not owner-gated (see setShoppingExpenseCategoryAction). */}
            <ShoppingExpenseSetting
              categoryId={household.shoppingExpenseCategoryId}
              categories={expenseCategories}
              dict={dict.household.shoppingExpense}
              requestFailed={dict.errors.requestFailed}
            />
            {/* Owner-gated inside (see setHouseholdCurrencyAction); contributors
                see the current value read-only. */}
            <CurrencySetting
              currencyCode={household.currencyCode}
              isOwner={isOwner}
              locale={locale}
              dict={dict.household.currency}
              requestFailed={dict.errors.requestFailed}
            />
            {/* Owner-gated inside (see setBudgetMonthStartDayAction). */}
            <BudgetMonthSetting
              id="household-budget-month-start"
              startDay={household.budgetMonthStartDay}
              canEdit={isOwner}
              action={setBudgetMonthStartDayAction}
              dict={dict.household.budgetMonth}
              requestFailed={dict.errors.requestFailed}
            />
            {/* GAP-93. Owner-gated inside (see setDefaultSplitAction). */}
            <DefaultSplitSection
              householdId={household.id}
              isOwner={isOwner}
              dict={dict.household.defaultSplit}
              requestFailed={dict.errors.requestFailed}
            />
            <CalendarFeedSetting
              feedUrl={feedUrl}
              isOwner={isOwner}
              dict={dict.household.calendarFeed}
              requestFailed={dict.errors.requestFailed}
            />
            {isOwner && (
              <div className="list-bleed flex flex-col gap-3 rounded-md border border-destructive/30 bg-destructive/5 p-4">
                <div>
                  <h2 className="font-heading text-base font-semibold">{dict.household.dangerZoneTitle}</h2>
                  <p className="text-sm text-muted-foreground">{dict.household.dangerZoneDescription}</p>
                </div>
                {/* The server refuses to delete a user's only household (see
                    deleteHouseholdAction), so with one household we say so and
                    point at the way out instead of offering a button that opens a
                    refusal (UX-77, User control). The way out depends on who else
                    is in it: deleteAccountAction removes a household only for its
                    sole member, and blocks an owner whose household has other
                    members, so those get the member list instead. */}
                {households.length <= 1 ? (
                  <p className="text-sm">
                    {memberCount <= 1 ? dict.household.delete.onlyHousehold : dict.household.delete.onlyHouseholdWithMembers}{" "}
                    <Link
                      href={memberCount <= 1 ? "/dashboard/profile?open=danger#profile-danger" : `${householdHref("members")}#household-members`}
                      className="touch-target font-medium text-primary underline-offset-4 hover:underline"
                    >
                      {memberCount <= 1 ? dict.household.delete.onlyHouseholdLink : dict.household.delete.onlyHouseholdWithMembersLink}
                    </Link>
                  </p>
                ) : (
                  <div>
                    <DeleteHouseholdDialog
                      householdId={household.id}
                      householdName={household.name}
                      dict={dict.household.delete}
                      requestFailed={dict.errors.requestFailed}
                    />
                  </div>
                )}
              </div>
            )}
          </>
        }
      />
    </div>
  );
}
