// MAINT-150: the zone for a spec that reads "today" or "tomorrow" off its own
// clock and then expects the server, which reads its clock a moment later, to
// be on the same local day. In a fixed zone that breaks on a run that crosses
// local midnight, and the app is right when it does: a daily chore ticked
// after midnight is due a day later, and one ticked before it has reopened.
// So the zone is picked to keep midnight hours away from the run.

/** Europe/Stockholm, except from 22:00 to 02:00 there, when it's
 * Pacific/Honolulu, where that is late morning to early afternoon. The two
 * hours before midnight are far more than a spec file takes. The two after it
 * keep "24 hours from now" on the next date, which it isn't just after
 * midnight on the 25-hour day summer time ends. Call it once, at the top of
 * the file, for both `test.use({ timezoneId })` and the expected dates. */
export function zoneAwayFromMidnight(): string {
  const hour = Number(
    new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone: "Europe/Stockholm" }).format(
      new Date(),
    ),
  );
  return hour >= 22 || hour < 2 ? "Pacific/Honolulu" : "Europe/Stockholm";
}
