"use client";

// Unified create/edit form for household tasks (see docs/archive/UX_CONSISTENCY_BACKLOG.md
// item H) — follows ItemFormDialog's shape
// (src/components/inventory/add-item-dialog.tsx) as the reference
// implementation: one component, a `mode: "create" | "edit"` prop, `task`
// only meaningful in edit mode, one <Dialog> wrapping one <form>, the action
// switched by mode, dialog closes on success. Replaces the previously
// separate AddTaskForm/AddTaskDialog (create) and EditTaskDialog (edit) so a
// field added to one now automatically applies to both.
//
// Create submits straight through createTaskAction(prevState, formData).
// updateTaskAction (edit) takes a plain object rather than FormData, so the
// `action` below adapts this same <form>'s FormData into that call for edit
// mode, including the title (UX-24: edit can rename), which updateTaskAction
// validates with the same rules as create.
//
// GAP-38: once a task repeats, "Take turns" lets you line up two or more
// people; completing it passes it to the next one (see
// src/lib/task-rotation.ts). The order is the order of the hidden
// `rotationMemberIds` inputs, which FormData.getAll preserves. While a
// rotation is set, "Assign to" becomes "whose turn it is now" and only
// offers the people taking turns, matching what the server enforces.
//
// GAP-87: "Uses up" links the task to a pantry item, so a tick takes that
// much off the shelf (see src/app/dashboard/tasks/task-item-use.ts). Opt-in:
// nothing is picked until the user picks it, and "Use nothing" unlinks it.

import { useActionState, useEffect, useRef, useState, type FormEvent, type ReactElement } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { ArrowDown, ArrowUp, X } from "lucide-react";
import { Button, wrappingButtonClass } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DecimalInput } from "@/components/shared/decimal-input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { FieldError, fieldErrorId } from "@/components/auth/field-error";
import { ItemCombobox } from "@/components/inventory/item-combobox";
import { useUnitLabel } from "@/components/units-provider";
import { guardFormAction } from "@/components/shared/guard-form-action";
import { useRequiredFields } from "@/components/shared/use-required-fields";
import { ADD_PARAM } from "@/components/dashboard/command-palette-commands";
import { createTaskAction, updateTaskAction } from "@/app/dashboard/tasks/actions";
import type { ActionState } from "@/lib/actions/auth";
import { MIN_ROTATION_MEMBERS } from "@/lib/task-rotation";
import { format } from "@/lib/i18n/format";
import { cn } from "@/lib/utils";
import {
  RECURRENCE_OPTION_DAYS,
  WEEKDAY_KEYS,
  WEEKDAY_PICKER_ORDER,
  recurrenceText,
} from "@/app/dashboard/tasks/recurrence-label";
import { keepsWeekday } from "@/app/dashboard/tasks/recurrence";
import type { Dictionary } from "@/lib/i18n/get-dictionary";
import { normalizeDecimal, parseDecimal } from "@/lib/decimal-input";

type MemberOption = { id: string; displayName: string };
/** GAP-87: a pantry item the "Uses up" picker offers. */
export type PantryItemOption = { id: string; name: string; unit: string };

type EditableTask = {
  id: string;
  title: string;
  /** GAP-73: plain-text detail, or null. */
  notes: string | null;
  assignedToMemberId: string | null;
  recurrenceIntervalDays: number | null;
  /** The weekday (0 Sunday … 6 Saturday) a whole-weeks repeat falls on, else null. */
  recurrenceWeekday: number | null;
  /** The last completion, or null for a task never done (it alone waits for its new day). */
  completedAt: Date | null;
  /** UX-133: a one-off's due date as YYYY-MM-DD. */
  dueDate: string | null;
  rotationMemberIds: string[];
  /** GAP-87: the "Uses up" item and amount, or null for none. */
  consumesItemId: string | null;
  consumesQuantity: number | null;
};

/** The Tasks page's strings plus `errors.requestFailed`, which this form
 * shows when its save never arrives (UX-220). One object, because it passes
 * through the list and its rows unread. */
export type TasksDictionary = Dictionary["tasks"] & { requestFailed: string };

const initialState: ActionState = {};
// Base UI's Select doesn't accept an empty-string item value, so "no
// assignee"/"no repeat" need their own sentinels rather than "".
// Same cap as the server schema (tasks/actions.ts). The counter appears 20
// characters before it so the limit is never a surprise (UX-107).
const TITLE_MAX_LENGTH = 120;
const TITLE_COUNTER_FROM = 100;
// GAP-73: same cap as the server schema; the counter shows from 450.
const NOTES_MAX_LENGTH = 500;
const NOTES_COUNTER_FROM = 450;
const UNASSIGNED_VALUE = "__unassigned__";
const NO_REPEAT_VALUE = "__no_repeat__";

export function TaskFormDialog({
  mode,
  task,
  members,
  pantryItems,
  dict,
  trigger,
  todayWeekday,
  onDelete,
  onSkip,
}: {
  mode: "create" | "edit";
  /** Only meaningful (and required in practice) in edit mode. */
  task?: EditableTask;
  members: MemberOption[];
  pantryItems: PantryItemOption[];
  dict: TasksDictionary;
  trigger: ReactElement;
  /** Today's weekday (0 Sunday … 6 Saturday) in the household's zone, the server's view of "today". */
  todayWeekday: number;
  /** Edit mode only (UX-106): adds a Delete button to the sheet. The row
   *  hands it to its own trash button, so the Undo toast is the same one
   *  the desktop icon shows. */
  onDelete?: () => void;
  /** Edit mode, an open repeating task only (GAP-60): adds "Skip this time"
   *  to the sheet, handed to the row's own skip button like Delete is. */
  onSkip?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState(mode === "edit" ? (task?.title ?? "") : "");
  const showTitleCounter = title.length >= TITLE_COUNTER_FROM;
  const [assignedToMemberId, setAssignedToMemberId] = useState(
    mode === "edit" ? (task?.assignedToMemberId ?? UNASSIGNED_VALUE) : UNASSIGNED_VALUE,
  );
  const [recurrence, setRecurrence] = useState(
    mode === "edit" && task?.recurrenceIntervalDays ? String(task.recurrenceIntervalDays) : NO_REPEAT_VALUE,
  );
  // Weekly days: the task's own day, or today's for a new repeat (or one
  // switched to whole weeks). Today as the server counts it, in the
  // household's zone: the browser's clock can be on another day near
  // midnight, and the default would then file a new task as upcoming.
  const initialWeekday = () => String(mode === "edit" ? (task?.recurrenceWeekday ?? todayWeekday) : todayWeekday);
  const [weekday, setWeekday] = useState(initialWeekday);
  const [rotation, setRotation] = useState<string[]>(mode === "edit" ? (task?.rotationMemberIds ?? []) : []);
  const [dueDate, setDueDate] = useState(mode === "edit" ? (task?.dueDate ?? "") : "");
  const [notes, setNotes] = useState(mode === "edit" ? (task?.notes ?? "") : "");
  const showNotesCounter = notes.length >= NOTES_COUNTER_FROM;
  const [usesItemId, setUsesItemId] = useState(mode === "edit" ? (task?.consumesItemId ?? "") : "");
  const [usesQuantity, setUsesQuantity] = useState(
    mode === "edit" && task?.consumesQuantity != null ? String(task.consumesQuantity) : "",
  );
  const unitLabel = useUnitLabel();

  // UX-183b: an empty title is worded under the field in the page's language
  // (`noValidate`), not by the browser. The Add / Save button used to be
  // disabled until a title was typed, which left a user no word on why.
  const req = useRequiredFields();
  function onSubmit(event: FormEvent<HTMLFormElement>) {
    req.check(event, [{ name: "title", id: "task-title", message: dict.titleRequired }]);
  }

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    req.clear();
    if (next) {
      setTitle(mode === "edit" ? (task?.title ?? "") : "");
      setAssignedToMemberId(mode === "edit" ? (task?.assignedToMemberId ?? UNASSIGNED_VALUE) : UNASSIGNED_VALUE);
      setRecurrence(
        mode === "edit" && task?.recurrenceIntervalDays ? String(task.recurrenceIntervalDays) : NO_REPEAT_VALUE,
      );
      setWeekday(initialWeekday());
      setRotation(mode === "edit" ? (task?.rotationMemberIds ?? []) : []);
      setDueDate(mode === "edit" ? (task?.dueDate ?? "") : "");
      setNotes(mode === "edit" ? (task?.notes ?? "") : "");
      setUsesItemId(mode === "edit" ? (task?.consumesItemId ?? "") : "");
      setUsesQuantity(mode === "edit" && task?.consumesQuantity != null ? String(task.consumesQuantity) : "");
    }
  };

  const memberName = (id: string) => members.find((m) => m.id === id)?.displayName ?? id;
  const repeats = recurrence !== NO_REPEAT_VALUE;
  const picksWeekday = repeats && keepsWeekday(Number(recurrence));
  // Taking turns only makes sense on a repeating task with at least two
  // people in the household to take them.
  const canRotate = repeats && members.length >= MIN_ROTATION_MEMBERS;
  const rotating = canRotate && rotation.length >= MIN_ROTATION_MEMBERS;
  // While rotating, the assignee is whose turn it is now, so it has to be
  // one of the people in the rotation — fall back to the first of them
  // rather than submitting a choice the server would reject.
  const effectiveAssignee =
    rotating && !rotation.includes(assignedToMemberId) ? rotation[0] : assignedToMemberId;
  const assigneeOptions = rotating ? members.filter((m) => rotation.includes(m.id)) : members;
  const membersNotInRotation = members.filter((m) => !rotation.includes(m.id));
  // UX-103: one person isn't a rotation. Saving it used to drop the list
  // silently, so block the submit and show the hint as the error instead.
  const lonelyRotation = canRotate && rotation.length === 1;
  const usesItem = pantryItems.find((item) => item.id === usesItemId) ?? null;

  // The first person added to an empty list starts from the current assignee,
  // as #1, so choosing "Take turns" on an assigned task needs one more pick
  // rather than re-entering the person already chosen.
  const addToRotation = (id: string) =>
    setRotation((current) => {
      if (current.includes(id)) return current;
      const seed =
        current.length === 0 && effectiveAssignee !== UNASSIGNED_VALUE && effectiveAssignee !== id
          ? [effectiveAssignee]
          : [];
      return [...current, ...seed, id];
    });

  const moveRotationMember = (index: number, delta: -1 | 1) =>
    setRotation((current) => {
      const next = [...current];
      [next[index], next[index + delta]] = [next[index + delta], next[index]];
      return next;
    });

  // create: hand FormData straight to the real server action. edit: adapt
  // this same form's FormData into updateTaskAction's (taskId, input) shape
  // — the sentinel-to-null mapping mirrors exactly what EditTaskDialog's
  // handleSave used to do by hand.
  const action =
    mode === "create"
      ? createTaskAction
      : async (_prevState: ActionState, formData: FormData): Promise<ActionState> => {
          if (!task) return { error: dict.editTask.notFound };
          return updateTaskAction(task.id, {
            title: String(formData.get("title") ?? ""),
            notes: String(formData.get("notes") ?? ""),
            assignedToMemberId: (formData.get("assignedToMemberId") as string | null) ?? null,
            recurrenceIntervalDays: formData.has("recurrenceIntervalDays")
              ? Number(formData.get("recurrenceIntervalDays"))
              : null,
            recurrenceWeekday: formData.has("recurrenceWeekday") ? Number(formData.get("recurrenceWeekday")) : null,
            dueDate: String(formData.get("dueDate") ?? ""),
            rotationMemberIds: formData.getAll("rotationMemberIds").map(String),
            // GAP-87: both sent only while an item is picked; none unlinks it.
            consumesItemId: (formData.get("consumesItemId") as string | null) || null,
            consumesQuantity: formData.has("consumesQuantity") ? Number(normalizeDecimal(formData.get("consumesQuantity"))) : null,
          });
        };

  const [state, formAction, pending] = useActionState(
    // UX-220: a dropped connection is an error line in the sheet, not the
    // crash page. Every field is controlled, so what was typed stays for the
    // retry.
    guardFormAction(async (prevState: ActionState, formData: FormData): Promise<ActionState> => {
      const result = await action(prevState, formData);
      if (result.error) return result;
      handleOpenChange(false);
      return {};
    }, dict.requestFailed),
    initialState,
  );
  // The action's state outlives a cancelled sheet, so the last attempt's
  // error must not greet the next opening.
  const [staleState, setStaleState] = useState<ActionState | null>(null);
  const error = state === staleState ? undefined : state.error;
  const openClean = () => {
    setStaleState(state);
    handleOpenChange(true);
  };

  // UX-41a: the command palette's "Add task" lands here with `?add=1`. Only
  // the create form listens (the edit dialogs share this component). The
  // param is stripped again in an effect so a reload doesn't reopen it, and
  // watched as it changes (adjust-state-during-render, like the shopping
  // list's `putAway`) so a second palette run on this page opens it again.
  // A sheet that's already open keeps what's typed in it.
  const router = useRouter();
  const pathname = usePathname();
  const addParam = useSearchParams().get(ADD_PARAM);
  const [seenAddParam, setSeenAddParam] = useState<string | null>(null);
  if (addParam !== seenAddParam) {
    setSeenAddParam(addParam);
    if (addParam === "1" && mode === "create" && !open) openClean();
  }
  useEffect(() => {
    if (addParam === "1" && mode === "create") router.replace(pathname, { scroll: false });
  }, [addParam, mode, pathname, router]);

  // On a phone the error line can be far below the title, behind the sticky
  // Add button (as in the recipe form), so bring it into view.
  const errorRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (!state.error) return;
    errorRef.current?.scrollIntoView({ block: "center" });
    errorRef.current?.focus();
  }, [state]);

  // The sheet's two hand-offs to the row's own buttons, shown in the footer
  // from `sm` and at the end of the form on a phone. Each closes the sheet
  // first, so it unmounts shut when the row goes.
  const handOff = (run: () => void) => () => {
    handleOpenChange(false);
    requestAnimationFrame(run);
  };
  const skip = mode === "edit" &&
    onSkip && {
      type: "button" as const,
      variant: "outline" as const,
      disabled: pending,
      onClick: handOff(onSkip),
      children: dict.editTask.skip,
    };
  // UX-106 (M7): a phone row has no trash icon, so the sheet is the visible
  // path to Delete (the swipe tray is the quick one). Quiet: Save stays the
  // one primary action.
  const remove = mode === "edit" &&
    onDelete && {
      type: "button" as const,
      variant: "ghost" as const,
      className: "text-destructive hover:text-destructive",
      disabled: pending,
      onClick: handOff(onDelete),
      children: dict.editTask.delete,
    };

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? openClean() : handleOpenChange(false))}>
      <DialogTrigger render={trigger} />
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {mode === "create" ? dict.addTaskDialogTitle : format(dict.editTask.title, { name: task?.title ?? "" })}
          </DialogTitle>
        </DialogHeader>
        <form action={formAction} onSubmit={onSubmit} onInput={req.onInput} noValidate className="flex flex-col gap-4">
          {mode === "edit" && task && <input type="hidden" name="taskId" value={task.id} />}
          <div className="flex flex-col gap-2">
            <Label htmlFor="task-title">{dict.addTaskAriaLabel}</Label>
            <Input
              id="task-title"
              enterKeyHint="done"
              autoComplete="off"
              name="title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={dict.addTaskPlaceholder}
              maxLength={TITLE_MAX_LENGTH}
              aria-invalid={req.messageFor("title") ? true : undefined}
              aria-describedby={
                [req.messageFor("title") && fieldErrorId("task-title"), showTitleCounter && "task-title-counter"]
                  .filter(Boolean)
                  .join(" ") || undefined
              }
            />
            <FieldError fieldId="task-title">{req.messageFor("title")}</FieldError>
            {/* UX-107: maxLength stops input without a word, so say how close
                the title is to the limit from TITLE_COUNTER_FROM on. role=status
                announces it politely; at the limit it turns destructive. */}
            {showTitleCounter && (
              <p
                id="task-title-counter"
                role="status"
                className={`text-xs ${title.length >= TITLE_MAX_LENGTH ? "text-destructive" : "text-muted-foreground"}`}
              >
                {format(dict.titleCounter, { count: title.length, max: TITLE_MAX_LENGTH })}
              </p>
            )}
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="task-notes">{dict.notesLabel}</Label>
            {/* GAP-73: plain text only; 16 px (the Textarea's base size) so iOS
                doesn't zoom on focus. */}
            <Textarea
              id="task-notes"
              name="notes"
              autoComplete="off"
              rows={3}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder={dict.notesPlaceholder}
              maxLength={NOTES_MAX_LENGTH}
              aria-describedby={showNotesCounter ? "task-notes-counter" : undefined}
            />
            {showNotesCounter && (
              <p
                id="task-notes-counter"
                role="status"
                className={`text-xs ${notes.length >= NOTES_MAX_LENGTH ? "text-destructive" : "text-muted-foreground"}`}
              >
                {format(dict.titleCounter, { count: notes.length, max: NOTES_MAX_LENGTH })}
              </p>
            )}
          </div>
          {(mode === "edit" || members.length > 0) && (
            <div className="flex flex-col gap-2">
              <Label htmlFor="task-assignee">
                {rotating
                  ? dict.rotationCurrentLabel
                  : mode === "edit"
                    ? dict.editTask.assigneeLabel
                    : dict.assigneeLabel}
              </Label>
              <Select value={effectiveAssignee} onValueChange={(v) => setAssignedToMemberId(String(v))}>
                {/* Only submitted when an actual member is picked — the
                    "unassigned" sentinel is a client-only value the server
                    schema doesn't know about (assignedToMemberId is simply
                    omitted, same as any other optional field). */}
                {effectiveAssignee !== UNASSIGNED_VALUE && (
                  <input type="hidden" name="assignedToMemberId" value={effectiveAssignee} />
                )}
                <SelectTrigger id="task-assignee">
                  <SelectValue>
                    {(v: string) => members.find((m) => m.id === v)?.displayName ?? dict.unassignedOption}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {!rotating && <SelectItem value={UNASSIGNED_VALUE}>{dict.unassignedOption}</SelectItem>}
                  {assigneeOptions.map((m) => (
                    <SelectItem key={m.id} value={m.id}>
                      {m.displayName}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          <div className="flex flex-col gap-2">
            <Label htmlFor="task-recurrence">
              {mode === "edit" ? dict.editTask.recurrenceLabel : dict.recurrenceLabel}
            </Label>
            <Select value={recurrence} onValueChange={(v) => setRecurrence(String(v))}>
              {/* Same "only submit when it's an actual value" convention as
                  assignedToMemberId above — "doesn't repeat" is simply omitted. */}
              {recurrence !== NO_REPEAT_VALUE && (
                <input type="hidden" name="recurrenceIntervalDays" value={recurrence} />
              )}
              <SelectTrigger id="task-recurrence">
                <SelectValue>
                  {(v: string) =>
                    v === NO_REPEAT_VALUE || v === ""
                      ? dict.noRepeatOption
                      : recurrenceText(Number(v), dict.recurrenceOption, dict.recurrenceNamedOption)
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NO_REPEAT_VALUE}>{dict.noRepeatOption}</SelectItem>
                {RECURRENCE_OPTION_DAYS.map((days) => (
                  <SelectItem key={days} value={String(days)}>
                    {recurrenceText(days, dict.recurrenceOption, dict.recurrenceNamedOption)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {/* Weekly days: a repeat of whole weeks falls on a weekday, picked
              here rather than by editing the task on that day. Its own row,
              like every select on a phone (M1). */}
          {picksWeekday && (
            <div className="flex flex-col gap-2">
              <Label htmlFor="task-weekday">{dict.weekdayLabel}</Label>
              <Select value={weekday} onValueChange={(v) => setWeekday(String(v))}>
                <input type="hidden" name="recurrenceWeekday" value={weekday} />
                <SelectTrigger
                  id="task-weekday"
                  aria-describedby={mode === "create" || task?.completedAt == null ? "task-weekday-hint" : undefined}
                >
                  <SelectValue>{(v: string) => dict.weekdayOption[WEEKDAY_KEYS[Number(v)] ?? "mon"]}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {WEEKDAY_PICKER_ORDER.map((day) => (
                    <SelectItem key={day} value={String(day)}>
                      {dict.weekdayOption[WEEKDAY_KEYS[day]]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {/* Only a task never done waits for its day; one that has
                  been done carries on from its last tick and stays listed. */}
              {(mode === "create" || task?.completedAt == null) && (
                <p id="task-weekday-hint" className="text-xs text-muted-foreground">
                  {dict.weekdayHint}
                </p>
              )}
            </div>
          )}
          {/* UX-133: a one-off can carry a due date. A repeat is due when its
              schedule comes round, so the field steps aside rather than
              taking a date the server would drop. */}
          {!repeats && (
            <div className="flex flex-col gap-2">
              <Label htmlFor="task-due-date">{dict.dueDateLabel}</Label>
              <div className="flex items-center gap-2">
                <Input
                  id="task-due-date"
                  type="date"
                  name="dueDate"
                  value={dueDate}
                  onChange={(e) => setDueDate(e.target.value)}
                  className="min-w-0 flex-1 max-sm:min-h-11"
                />
                {dueDate !== "" && (
                  <Button
                    type="button"
                    variant="ghost"
                    className="shrink-0 max-sm:min-h-11 pointer-coarse:min-h-11"
                    onClick={() => setDueDate("")}
                  >
                    {dict.clearDueDate}
                  </Button>
                )}
              </div>
              <p className="text-xs text-muted-foreground">{dict.dueDateHint}</p>
            </div>
          )}
          {canRotate && (
            <div className="flex flex-col gap-2">
              <Label htmlFor="task-rotation-add">{dict.rotationLabel}</Label>
              <p className="text-xs text-muted-foreground">{dict.rotationHint}</p>
              {rotation.length > 0 && (
                <ol className="flex flex-col gap-1">
                  {rotation.map((id, index) => (
                    <li key={id} className="flex items-center gap-2 rounded-md border px-3 py-1.5">
                      {/* Only submitted while it's a real rotation (repeats,
                          2+ people). A lone person blocks the submit (see
                          lonelyRotation) rather than saving as "no rotation". */}
                      {rotating && <input type="hidden" name="rotationMemberIds" value={id} />}
                      <span className="w-5 shrink-0 text-xs text-muted-foreground">{index + 1}.</span>
                      <span className="flex-1 line-clamp-2 break-words sm:line-clamp-1 text-sm">{memberName(id)}</span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        disabled={index === 0}
                        aria-label={format(dict.rotationMoveUpAriaLabel, { name: memberName(id) })}
                        onClick={() => moveRotationMember(index, -1)}
                      >
                        <ArrowUp />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        disabled={index === rotation.length - 1}
                        aria-label={format(dict.rotationMoveDownAriaLabel, { name: memberName(id) })}
                        onClick={() => moveRotationMember(index, 1)}
                      >
                        <ArrowDown />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={format(dict.rotationRemoveAriaLabel, { name: memberName(id) })}
                        onClick={() => setRotation((current) => current.filter((m) => m !== id))}
                      >
                        <X />
                      </Button>
                    </li>
                  ))}
                </ol>
              )}
              {membersNotInRotation.length > 0 && (
                // Picking a name appends it and the select goes straight back
                // to its placeholder, so it works as an "add" button rather
                // than holding a value of its own.
                <Select
                  value={null}
                  onValueChange={(v) => {
                    if (v) addToRotation(String(v));
                  }}
                >
                  <SelectTrigger id="task-rotation-add">
                    <SelectValue placeholder={dict.rotationAddPlaceholder} />
                  </SelectTrigger>
                  <SelectContent>
                    {membersNotInRotation.map((m) => (
                      <SelectItem key={m.id} value={m.id}>
                        {m.displayName}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
              {lonelyRotation && (
                <p role="alert" className="text-sm text-destructive">
                  {dict.rotationNeedsTwo}
                </p>
              )}
            </div>
          )}
          {/* GAP-87: offered once the household has a pantry to use up. The
              picker gets its own row; the amount sits under it in a 6rem
              column beside its unit (M1). */}
          {pantryItems.length > 0 && (
            <div className="flex flex-col gap-2">
              <Label htmlFor="task-uses-up">{dict.usesUpLabel}</Label>
              {usesItem && <input type="hidden" name="consumesItemId" value={usesItem.id} />}
              <ItemCombobox
                id="task-uses-up"
                items={pantryItems.map((item) => ({ id: item.id, label: item.name }))}
                value={usesItem?.id ?? ""}
                onValueChange={(id) => {
                  setUsesItemId(id);
                  if (id && usesQuantity === "") setUsesQuantity("1");
                }}
                placeholder={dict.usesUpPlaceholder}
                emptyMessage={dict.usesUpNoResults}
                ariaLabel={dict.usesUpLabel}
              />
              {usesItem && (
                <div className="flex items-center gap-2">
                  <DecimalInput
                    id="task-uses-up-quantity"
                    name="consumesQuantity"
                    value={usesQuantity}
                    onChange={(e) => setUsesQuantity(e.target.value)}
                    aria-label={dict.usesUpQuantityLabel}
                    className="w-24 shrink-0 max-sm:min-h-11"
                  />
                  <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
                    {unitLabel(usesItem.unit, parseDecimal(usesQuantity) || 0)}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    className="shrink-0 max-sm:min-h-11 pointer-coarse:min-h-11"
                    onClick={() => {
                      setUsesItemId("");
                      setUsesQuantity("");
                    }}
                  >
                    {dict.usesUpClear}
                  </Button>
                </div>
              )}
              <p className="text-xs text-muted-foreground">{dict.usesUpHint}</p>
            </div>
          )}
          {error && (
            <p ref={errorRef} tabIndex={-1} role="alert" className="text-sm text-destructive outline-none">
              {error}
            </p>
          )}
          {/* UX-242: the phone's Skip and Delete end the scrolling form, so the
              sticky footer is one short row and the fields keep the sheet
              (M6). Apart from each other, and Delete only as wide as its word
              on the left, over Cancel, so a slip near Save can't reach it
              (M2). Skip's label wraps: at 200% text the Swedish one is wider
              than the phone (M9). */}
          {(skip || remove) && (
            <div className="flex flex-col gap-6 border-t pt-4 sm:hidden">
              {skip && <Button {...skip} className={wrappingButtonClass} />}
              {remove && <Button {...remove} className={cn(remove.className, "self-start")} />}
            </div>
          )}
          {/* Wraps from `sm` when the four don't fit on one row (they don't in
              Swedish), with Cancel and Save kept together. */}
          <DialogFooter className="sm:flex-wrap">
            {skip && <Button {...skip} className="max-sm:hidden" />}
            {remove && <Button {...remove} className={cn(remove.className, "mr-auto max-sm:hidden")} />}
            {/* One footer for both modes (UX-24): Cancel beside the one
                primary action. */}
            <div className="flex gap-2 max-sm:*:flex-1">
              <Button type="button" variant="outline" onClick={() => handleOpenChange(false)} disabled={pending}>
                {dict.editTask.cancel}
              </Button>
              <Button type="submit" disabled={pending || lonelyRotation}>
                {pending
                  ? mode === "create"
                    ? dict.adding
                    : dict.editTask.saving
                  : mode === "create"
                    ? dict.add
                    : dict.editTask.save}
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
