import "server-only";
import { readCsvTable } from "@/lib/csv";
import {
  type ImportReport,
  type ImportValues,
  importColumns,
  reportOf,
  reportRow,
} from "@/lib/csv-import";
import { deadlineIn, IMPORT_TIME_BUDGET_MS, type ImportTiming, notImportedInTime } from "@/lib/import-deadline";
import {
  addStaff,
  countOwnerLogins,
  listStaff,
  type NewStaff,
  OWNER_LOGIN_SOFT_LIMIT,
  parseNewStaff,
} from "@/lib/staff-management";
import type { Acting } from "@/lib/tenant/audit";

/**
 * Staff import from CSV (S-42, S-43, spec 01). Owner only, as staff management
 * is (S-26): callers check requireOwner(ctx). Each row goes through the staff
 * form's own parser and then addStaff, unchanged, one person at a time: so each
 * person is created, audited (staff.create) and invited exactly as when added
 * by hand (S-42). That is why this import, unlike the menu's and the tables',
 * isn't one transaction: a person added is added, whatever the next row does.
 */

type Row = ImportValues<"staff">;
type Planned = { row: Row; problems: string[]; person?: NewStaff };

/** Spec 01: a second owner goes over the plan's one owner login, and is never blocked. */
export const secondOwnerNotice =
  "The standard plan includes one admin login. Adding another admin goes over that, but isn't blocked.";

const messages = {
  ownerFirst:
    "There's no restaurant admin yet, so add one first: put an admin row above this one.",
  // The single form's words (POST /api/staff): emails are unique across restaurants.
  emailTaken: "That email can't be added: it already has a staff login.",
  // #90: someone deactivated comes back by Reactivate, not by adding them again.
  deactivated: (email: string) =>
    `${email} is deactivated on your staff: reactivate them on the Staff page instead.`,
};

async function plan(ctx: Acting, rows: Row[]) {
  const team = await listStaff(ctx);
  const ownersNow = countOwnerLogins(team);
  // Each email on the staff, and whether that person is active.
  const onStaff = new Map(
    team.flatMap((member) => (member.email ? [[member.email.toLowerCase(), member.active] as const] : [])),
  );
  let hasOwner = team.some((member) => member.active && member.role === "owner");
  const inFile = new Map<string, number>();

  const planned = rows.map((row): Planned => {
    const form = new FormData();
    form.set("email", row.values.email);
    form.set("displayName", row.values.name);
    // The role is shown as "admin" and stored as "owner" (S-52); a file may say either.
    const given = row.values.role.toLowerCase();
    form.set("role", given === "admin" ? "owner" : given || "staff");
    const person = parseNewStaff(form);
    if (!person.success) return { row, problems: [person.message] };

    const { email, role } = person.data;
    const problems: string[] = [];
    if (onStaff.get(email) === false) problems.push(messages.deactivated(email));
    else if (onStaff.has(email)) problems.push(`${email} is already on your staff.`);
    else if (inFile.has(email)) problems.push(`${email} is already in this file, on line ${inFile.get(email)}.`);
    else if (role !== "owner" && !hasOwner) problems.push(messages.ownerFirst);
    if (problems.length > 0 || row.extraCells) return { row, problems };

    inFile.set(email, row.line);
    if (role === "owner") hasOwner = true;
    return { row, problems, person: person.data };
  });
  const adding = planned.filter((entry) => entry.person?.role === "owner").length;
  const overLimit = adding > 0 && ownersNow + adding > OWNER_LOGIN_SOFT_LIMIT;
  return { planned, notice: overLimit ? secondOwnerNotice : undefined };
}

const toReport = (planned: Planned[], imported: number | null, notice?: string): ImportReport => ({
  ...reportOf(
    "staff",
    planned.map(({ row, problems }) => reportRow("staff", row, problems)),
    imported,
  ),
  ...(notice && { notice }),
});

/**
 * Each person is emailed an invite during the import, one after another, so a
 * staff file is capped well below the 500 the other imports take, and the sends
 * are spaced to stay under the email provider's rate limit (S-43).
 */
export const STAFF_MAX_ROWS = 50;
export const INVITE_SPACING_MS = 550;

const read = (csv: string) => {
  const table = readCsvTable(csv, importColumns.staff);
  if (table.ok && table.rows.length > STAFF_MAX_ROWS) {
    return {
      ok: false as const,
      error: `The file has ${table.rows.length} people. Invite at most ${STAFF_MAX_ROWS} at a time, since each one is emailed.`,
    };
  }
  return table;
};

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * What importing would do, row by row. Writes nothing. An email another
 * restaurant has can't be seen from here (RLS), so that shows only on import.
 */
export async function previewStaffImport(
  ctx: Acting,
  csv: string,
): Promise<ImportReport | { error: string }> {
  const table = read(csv);
  if (!table.ok) return { error: table.error };
  const { planned, notice } = await plan(ctx, table.rows);
  return toReport(planned, null, notice);
}

/**
 * Adds each valid person in file order, through addStaff. Stops starting rows
 * when time runs out, reporting the rest as not imported (S-43).
 */
export async function importStaff(
  ctx: Acting,
  csv: string,
  { outOfTime = deadlineIn(IMPORT_TIME_BUDGET_MS) }: ImportTiming = {},
): Promise<ImportReport | { error: string }> {
  const table = read(csv);
  if (!table.ok) return { error: table.error };

  const { planned } = await plan(ctx, table.rows);
  let imported = 0;
  let stopped = false;
  for (const entry of planned) {
    if (!entry.person) continue;
    stopped ||= outOfTime();
    if (stopped) {
      entry.problems.push(notImportedInTime);
      continue;
    }
    if (imported > 0) await pause(INVITE_SPACING_MS);
    const result = await addStaff(ctx, entry.person);
    if (result === "added") imported++;
    else if (result === "email_deactivated") entry.problems.push(messages.deactivated(entry.person.email));
    else entry.problems.push(result === "email_taken" ? messages.emailTaken : messages.ownerFirst);
  }
  return toReport(planned, imported);
}
