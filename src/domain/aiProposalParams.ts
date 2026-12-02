import type { DateKey, Slot } from "./types";
import {
  normalizeCount,
  normalizeDateKey,
  normalizeName,
  normalizePrice,
  normalizeSlot,
} from "./validation";

/**
 * Pure, defensive normalization of model-emitted proposal params.
 *
 * The model re-emits tool output as JSON, so values can arrive as `null`,
 * empty strings, stringified numbers or malformed objects. These helpers never
 * throw on bad input — they return a typed failure the UI can render.
 */

export type ProposalParamError =
  | "INVALID_NAME"
  | "INVALID_SLOTS"
  | "INVALID_STUDENT"
  | "INVALID_PRICE"
  | "INVALID_COUNT"
  | "INVALID_DATE"
  | "INVALID_GROUP";

export type ProposalParamResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ProposalParamError };

export interface ProposalStudent {
  name: string;
  pricePerSession: number;
  initialCounted: number;
  initialPaid: number;
  note?: string;
  startedAtKey?: DateKey;
}

export interface CreateGroupProposal {
  name: string;
  subject?: string;
  slots: Slot[];
  students: ProposalStudent[];
}

export interface AddStudentsProposal {
  groupId: string;
  groupName: string;
  students: ProposalStudent[];
}

const fail = <T>(error: ProposalParamError): ProposalParamResult<T> => ({
  ok: false,
  error,
});

/** Only strings and numbers are scalar; `null`/objects are treated as absent. */
function scalar(value: unknown): string | number | undefined {
  return typeof value === "string" || typeof value === "number"
    ? value
    : undefined;
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function fallbackPrice(value: unknown): number {
  const raw = scalar(value);
  if (raw === undefined || raw === "") return 50;
  const price = normalizePrice(raw);
  return price.ok ? price.value : 50;
}

function optionalCount(
  value: unknown,
): { ok: true; value: number } | { ok: false } {
  if (value === undefined || value === null || value === "") {
    return { ok: true, value: 0 };
  }
  if (typeof value !== "string" && typeof value !== "number") {
    return { ok: false };
  }
  const count = normalizeCount(value);
  return count.ok ? count : { ok: false };
}

/** Accepts both the canonical type and the tool-name style the model may echo. */
export function normalizeProposalType(raw: unknown): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) return "";
  const key = value.toLowerCase().replace(/[\s-]+/g, "_");
  switch (key) {
    case "creategroup":
    case "create_group":
    case "propose_create_group":
    case "newgroup":
    case "new_group":
      return "createGroup";
    case "addstudents":
    case "add_students":
    case "propose_add_students":
    case "enrollstudents":
    case "enroll_students":
      return "addStudents";
    default:
      return value;
  }
}

export function normalizeProposalSlots(
  raw: unknown,
): ProposalParamResult<Slot[]> {
  if (!Array.isArray(raw) || raw.length === 0) return fail("INVALID_SLOTS");
  const slots: Slot[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") return fail("INVALID_SLOTS");
    const entry = item as Record<string, unknown>;
    const weekday = scalar(entry.weekday);
    const time = typeof entry.time === "string" ? entry.time : "";
    const duration =
      entry.durationMin === undefined ||
      entry.durationMin === null ||
      entry.durationMin === ""
        ? 60
        : scalar(entry.durationMin);
    if (weekday === undefined || weekday === "" || duration === undefined) {
      return fail("INVALID_SLOTS");
    }
    const slot = normalizeSlot({
      weekday: Number(weekday),
      time,
      durationMin: duration,
    });
    if (!slot.ok) return fail("INVALID_SLOTS");
    slots.push(slot.value);
  }
  return { ok: true, value: slots };
}

export function normalizeProposalStudents(
  raw: unknown,
  defaultPrice: number,
): ProposalParamResult<ProposalStudent[]> {
  if (!Array.isArray(raw)) return fail("INVALID_STUDENT");
  const fallback =
    Number.isInteger(defaultPrice) && defaultPrice >= 0 ? defaultPrice : 50;
  const students: ProposalStudent[] = [];

  for (const item of raw) {
    if (!item || typeof item !== "object") return fail("INVALID_STUDENT");
    const entry = item as Record<string, unknown>;

    const name = normalizeName(typeof entry.name === "string" ? entry.name : "");
    if (!name.ok) return fail("INVALID_STUDENT");

    const rawPrice = entry.pricePerSession;
    let pricePerSession = fallback;
    if (rawPrice !== undefined && rawPrice !== null && rawPrice !== "") {
      if (typeof rawPrice !== "string" && typeof rawPrice !== "number") {
        return fail("INVALID_PRICE");
      }
      const price = normalizePrice(rawPrice);
      if (!price.ok) return fail("INVALID_PRICE");
      pricePerSession = price.value;
    }

    const counted = optionalCount(entry.initialCounted);
    if (!counted.ok) return fail("INVALID_COUNT");
    const paid = optionalCount(entry.initialPaid);
    if (!paid.ok) return fail("INVALID_COUNT");

    let startedAtKey: DateKey | undefined;
    if (
      entry.startedAtKey !== undefined &&
      entry.startedAtKey !== null &&
      entry.startedAtKey !== ""
    ) {
      if (typeof entry.startedAtKey !== "string") return fail("INVALID_DATE");
      const started = normalizeDateKey(entry.startedAtKey);
      if (!started.ok) return fail("INVALID_DATE");
      startedAtKey = started.value;
    }

    const note = optionalText(entry.note);
    students.push({
      name: name.value,
      pricePerSession,
      initialCounted: counted.value,
      initialPaid: paid.value,
      ...(note ? { note } : {}),
      ...(startedAtKey ? { startedAtKey } : {}),
    });
  }
  return { ok: true, value: students };
}

export function normalizeCreateGroupProposal(
  params: Record<string, unknown>,
): ProposalParamResult<CreateGroupProposal> {
  const name = normalizeName(typeof params.name === "string" ? params.name : "");
  if (!name.ok) return fail("INVALID_NAME");

  const slots = normalizeProposalSlots(params.slots);
  if (!slots.ok) return slots;

  const defaultPrice = fallbackPrice(params.defaultPrice);
  const students = normalizeProposalStudents(
    params.students ?? [],
    defaultPrice,
  );
  if (!students.ok) return students;

  const subject = optionalText(params.subject);
  return {
    ok: true,
    value: {
      name: name.value,
      ...(subject ? { subject } : {}),
      slots: slots.value,
      students: students.value,
    },
  };
}

export function normalizeAddStudentsProposal(
  params: Record<string, unknown>,
): ProposalParamResult<AddStudentsProposal> {
  const groupId =
    typeof params.groupId === "string" ? params.groupId.trim() : "";
  const groupName =
    typeof params.groupName === "string" ? params.groupName.trim() : "";
  if (!groupId && !groupName) return fail("INVALID_GROUP");

  const defaultPrice = fallbackPrice(params.defaultPrice);
  const students = normalizeProposalStudents(params.students, defaultPrice);
  if (!students.ok) return students;
  if (students.value.length === 0) return fail("INVALID_STUDENT");

  return {
    ok: true,
    value: { groupId, groupName, students: students.value },
  };
}
