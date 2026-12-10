import {
  addDoc,
  collection,
  doc,
  serverTimestamp,
  updateDoc,
  writeBatch,
} from "firebase/firestore";
import { updateFields } from "./cleanPatch";
import { getFirebase } from "@/data/firebase/client";
import { studentDocPath, studentsPath } from "@/data/paths";
import { todayKey } from "@/domain/dateKey";
import type { DateKey, Student } from "@/domain/types";

export interface CreateStudentInput {
  name: string;
  groupId: string;
  pricePerSession: number;
  startedAtKey?: DateKey;
  phone?: string;
  note?: string;
  initialCounted?: number;
  initialPaid?: number;
}

export async function createStudent(
  uid: string,
  input: CreateStudentInput,
): Promise<string> {
  const { db } = getFirebase();
  const ref = await addDoc(collection(db, studentsPath(uid)), {
    name: input.name.trim(),
    groupId: input.groupId,
    pricePerSession: input.pricePerSession,
    startedAtKey: input.startedAtKey ?? todayKey(),
    active: true,
    ...(input.phone?.trim() ? { phone: input.phone.trim() } : {}),
    ...(input.note?.trim() ? { note: input.note.trim() } : {}),
    initialCounted: input.initialCounted ?? 0,
    initialPaid: input.initialPaid ?? 0,
    sessionsCounted: 0,
    sessionsPaid: 0,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  return ref.id;
}

/**
 * Create many students in ONE offline-safe batch. Cached counters are seeded
 * to zero here; `counterService` reconciles carried-over values afterwards.
 */
export async function createStudentsBatch(
  uid: string,
  inputs: readonly CreateStudentInput[],
): Promise<{ ids: string[]; created: Student[] }> {
  const { db } = getFirebase();
  const batch = writeBatch(db);
  const ids: string[] = [];
  const created: Student[] = [];

  for (const input of inputs) {
    const ref = doc(collection(db, studentsPath(uid)));
    const name = input.name.trim();
    const phone = input.phone?.trim();
    const note = input.note?.trim();
    const startedAtKey = input.startedAtKey ?? todayKey();
    const initialCounted = input.initialCounted ?? 0;
    const initialPaid = input.initialPaid ?? 0;

    batch.set(ref, {
      name,
      groupId: input.groupId,
      pricePerSession: input.pricePerSession,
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

    ids.push(ref.id);
    created.push({
      id: ref.id,
      name,
      groupId: input.groupId,
      pricePerSession: input.pricePerSession,
      startedAtKey,
      active: true,
      ...(phone ? { phone } : {}),
      ...(note ? { note } : {}),
      initialCounted,
      initialPaid,
      sessionsCounted: 0,
      sessionsPaid: 0,
    });
  }

  await batch.commit();
  return { ids, created };
}

export type UpdateStudentPatch = Partial<
  Omit<CreateStudentInput, "phone" | "note">
> & {
  active?: boolean;
  phone?: string | null;
  note?: string | null;
};

export async function updateStudent(
  uid: string,
  studentId: string,
  patch: UpdateStudentPatch,
): Promise<void> {
  const { db } = getFirebase();
  const normalized: UpdateStudentPatch = {
    ...patch,
    ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
    ...(patch.phone !== undefined
      ? { phone: typeof patch.phone === "string" ? patch.phone.trim() || null : null }
      : {}),
    ...(patch.note !== undefined
      ? { note: typeof patch.note === "string" ? patch.note.trim() || null : null }
      : {}),
  };
  await updateDoc(doc(db, studentDocPath(uid, studentId)), {
    ...updateFields(normalized as Record<string, unknown>),
    updatedAt: serverTimestamp(),
  });
}

export async function moveStudentToGroup(
  uid: string,
  studentId: string,
  groupId: string,
): Promise<void> {
  const { db } = getFirebase();
  await updateDoc(doc(db, studentDocPath(uid, studentId)), {
    groupId,
    updatedAt: serverTimestamp(),
  });
}

export async function setStudentActive(
  uid: string,
  studentId: string,
  active: boolean,
): Promise<void> {
  const { db } = getFirebase();
  await updateDoc(doc(db, studentDocPath(uid, studentId)), {
    active,
    updatedAt: serverTimestamp(),
  });
}
