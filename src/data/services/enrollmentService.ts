import {
  collection,
  doc,
  serverTimestamp,
  writeBatch,
} from "firebase/firestore";
import { getFirebase } from "@/data/firebase/client";
import { groupsPath, studentsPath } from "@/data/paths";
import { todayKey } from "@/domain/dateKey";
import type { DateKey, Slot, Student } from "@/domain/types";
import {
  normalizeCount,
  normalizeDateKey,
  normalizeName,
  normalizePrice,
  normalizeSlot,
} from "@/domain/validation";
import type { CreateGroupInput } from "./groupService";
import {
  reconcileStudent,
  reconcileStudents,
  type CounterSource,
} from "./counterService";
import {
  createStudent,
  createStudentsBatch,
  moveStudentToGroup,
  setStudentActive,
  updateStudent,
  type CreateStudentInput,
  type UpdateStudentPatch,
} from "./studentService";

/**
 * Student writes plus the counter reconciliation they require.
 *
 * `counterService` remains the only writer of the cached counters; these
 * helpers pass it the hydrated source (plus the pending change) so the cache
 * is never trusted as an input.
 */

function withPendingStudent(
  source: CounterSource,
  studentId: string,
  patch: UpdateStudentPatch,
): CounterSource {
  return {
    ...source,
    students: source.students.map((student) => {
      if (student.id !== studentId) return student;
      return {
        ...student,
        ...patch,
        phone: patch.phone === null ? undefined : (patch.phone ?? student.phone),
        note: patch.note === null ? undefined : (patch.note ?? student.note),
      };
    }),
  };
}

export async function enrollStudent(
  uid: string,
  input: CreateStudentInput,
  source: CounterSource,
): Promise<string> {
  const id = await createStudent(uid, input);
  const created: Student = {
    id,
    name: input.name.trim(),
    groupId: input.groupId,
    pricePerSession: input.pricePerSession,
    startedAtKey: input.startedAtKey ?? todayKey(),
    active: true,
    initialCounted: input.initialCounted ?? 0,
    initialPaid: input.initialPaid ?? 0,
    sessionsCounted: 0,
    sessionsPaid: 0,
  };
  await reconcileStudent(uid, id, {
    ...source,
    students: [...source.students, created],
  });
  return id;
}

/**
 * Bulk onboarding from a paper notebook: one batch creates all students, then
 * counterService persists carried-over counters in a separate batch (skipping
 * students whose values are still zero).
 */
export async function bulkEnrollStudents(
  uid: string,
  inputs: readonly CreateStudentInput[],
  source: CounterSource,
): Promise<string[]> {
  if (inputs.length === 0) return [];

  const { ids, created } = await createStudentsBatch(uid, inputs);
  await reconcileStudents(uid, ids, {
    ...source,
    students: [...source.students, ...created],
  });
  return ids;
}

/** Only real strings are written; `null`/objects/whitespace are omitted. */
function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function validatedGroupName(value: unknown): string {
  if (typeof value !== "string") throw new Error("INVALID_GROUP_NAME");
  const name = normalizeName(value);
  if (!name.ok) throw new Error("INVALID_GROUP_NAME");
  return name.value;
}

function validatedSlots(value: unknown): Slot[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("INVALID_GROUP_SLOTS");
  }
  return value.map((slot) => {
    if (!slot || typeof slot !== "object") {
      throw new Error("INVALID_GROUP_SLOTS");
    }
    const entry = slot as {
      weekday?: unknown;
      time?: unknown;
      durationMin?: unknown;
    };
    const durationMin =
      entry.durationMin === undefined ||
      entry.durationMin === null ||
      entry.durationMin === ""
        ? 60
        : entry.durationMin;
    if (
      entry.weekday === undefined ||
      entry.weekday === null ||
      entry.weekday === "" ||
      (typeof entry.weekday !== "number" && typeof entry.weekday !== "string")
    ) {
      throw new Error("INVALID_GROUP_SLOTS");
    }
    const result = normalizeSlot({
      weekday: Number(entry.weekday),
      time: typeof entry.time === "string" ? entry.time : "",
      durationMin:
        typeof durationMin === "number" || typeof durationMin === "string"
          ? durationMin
          : 60,
    });
    if (!result.ok) throw new Error("INVALID_GROUP_SLOTS");
    return result.value;
  });
}

function validatedStudentName(value: unknown): string {
  if (typeof value !== "string") throw new Error("INVALID_STUDENT_NAME");
  const name = normalizeName(value);
  if (!name.ok) throw new Error("INVALID_STUDENT_NAME");
  return name.value;
}

function validatedStudentPrice(value: unknown): number {
  if (typeof value !== "number" && typeof value !== "string") {
    throw new Error("INVALID_STUDENT_PRICE");
  }
  const price = normalizePrice(value);
  if (!price.ok) throw new Error("INVALID_STUDENT_PRICE");
  return price.value;
}

function validatedStudentCount(value: unknown): number {
  if (value === undefined || value === null || value === "") return 0;
  if (typeof value !== "number" && typeof value !== "string") {
    throw new Error("INVALID_STUDENT_COUNT");
  }
  const count = normalizeCount(value);
  if (!count.ok) throw new Error("INVALID_STUDENT_COUNT");
  return count.value;
}

function validatedStartedAt(value: unknown): DateKey {
  if (value === undefined || value === null || value === "") return todayKey();
  if (typeof value !== "string") throw new Error("INVALID_STARTED_AT");
  const started = normalizeDateKey(value);
  if (!started.ok) throw new Error("INVALID_STARTED_AT");
  return started.value;
}

/**
 * One offline-safe batch creates a group and every student in it, then
 * counterService writes any carried-over counters in a follow-up batch.
 *
 * Everything is validated before the batch is created, so a malformed payload
 * can never write a partial group or a document Firestore rejects.
 */
export async function createGroupWithStudents(
  uid: string,
  groupInput: CreateGroupInput,
  studentInputs: readonly Omit<CreateStudentInput, "groupId">[],
  source: CounterSource,
): Promise<{ groupId: string; studentIds: string[] }> {
  const name = validatedGroupName(groupInput.name);
  const slots = validatedSlots(groupInput.slots);
  const subject = optionalText(groupInput.subject);

  const { db } = getFirebase();
  const batch = writeBatch(db);
  const groupRef = doc(collection(db, groupsPath(uid)));

  batch.set(groupRef, {
    name,
    ...(subject ? { subject } : {}),
    slots,
    active: true,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  const created: Student[] = [];
  const studentIds: string[] = [];
  for (const input of studentInputs) {
    const ref = doc(collection(db, studentsPath(uid)));
    const studentName = validatedStudentName(input.name);
    const pricePerSession = validatedStudentPrice(input.pricePerSession);
    const startedAtKey = validatedStartedAt(input.startedAtKey);
    const initialCounted = validatedStudentCount(input.initialCounted);
    const initialPaid = validatedStudentCount(input.initialPaid);
    const phone = optionalText(input.phone);
    const note = optionalText(input.note);

    batch.set(ref, {
      name: studentName,
      groupId: groupRef.id,
      pricePerSession,
      startedAtKey,
      active: true,
      ...(phone ? { phone } : {}),
      ...(note ? { note } : {}),
      initialCounted,
      initialPaid,
      sessionsCounted: 0,
      sessionsPaid: 0,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    created.push({
      id: ref.id,
      name: studentName,
      groupId: groupRef.id,
      pricePerSession,
      startedAtKey,
      active: true,
      ...(phone ? { phone } : {}),
      ...(note ? { note } : {}),
      initialCounted,
      initialPaid,
      sessionsCounted: 0,
      sessionsPaid: 0,
    });
    studentIds.push(ref.id);
  }

  await batch.commit();
  if (created.length > 0) {
    await reconcileStudents(uid, studentIds, {
      ...source,
      students: [...source.students, ...created],
    });
  }
  return { groupId: groupRef.id, studentIds };
}

export async function updateStudentAndReconcile(
  uid: string,
  studentId: string,
  patch: UpdateStudentPatch,
  source: CounterSource,
): Promise<void> {
  await updateStudent(uid, studentId, patch);
  await reconcileStudent(
    uid,
    studentId,
    withPendingStudent(source, studentId, patch),
  );
}

/**
 * Moving does NOT touch attendance documents: they keep the group they were
 * recorded under, so historical group statistics stay truthful.
 */
export async function moveStudentAndReconcile(
  uid: string,
  studentId: string,
  groupId: string,
  source: CounterSource,
): Promise<void> {
  await moveStudentToGroup(uid, studentId, groupId);
  await reconcileStudent(
    uid,
    studentId,
    withPendingStudent(source, studentId, { groupId }),
  );
}

export async function setStudentActiveAndReconcile(
  uid: string,
  studentId: string,
  active: boolean,
  source: CounterSource,
): Promise<void> {
  await setStudentActive(uid, studentId, active);
  await reconcileStudent(
    uid,
    studentId,
    withPendingStudent(source, studentId, { active }),
  );
}
