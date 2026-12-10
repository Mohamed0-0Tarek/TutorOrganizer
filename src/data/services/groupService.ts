import {
  addDoc,
  collection,
  doc,
  serverTimestamp,
  updateDoc,
} from "firebase/firestore";
import { updateFields } from "./cleanPatch";
import { getFirebase } from "@/data/firebase/client";
import { groupDocPath, groupsPath } from "@/data/paths";
import type { Slot } from "@/domain/types";

export interface CreateGroupInput {
  name: string;
  subject?: string;
  slots: Slot[];
}

export async function createGroup(
  uid: string,
  input: CreateGroupInput,
): Promise<string> {
  const { db } = getFirebase();
  const ref = await addDoc(collection(db, groupsPath(uid)), {
    name: input.name.trim(),
    ...(input.subject?.trim() ? { subject: input.subject.trim() } : {}),
    slots: input.slots,
    active: true,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  return ref.id;
}

export type UpdateGroupPatch = Partial<Pick<CreateGroupInput, "name" | "slots">> & {
  subject?: string | null;
  active?: boolean;
};

export async function updateGroup(
  uid: string,
  groupId: string,
  patch: UpdateGroupPatch,
): Promise<void> {
  const { db } = getFirebase();
  const normalized: UpdateGroupPatch = {
    ...patch,
    ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
    ...(patch.subject !== undefined
      ? {
          subject:
            typeof patch.subject === "string" ? patch.subject.trim() || null : null,
        }
      : {}),
  };
  await updateDoc(doc(db, groupDocPath(uid, groupId)), {
    ...updateFields(normalized as Record<string, unknown>),
    updatedAt: serverTimestamp(),
  });
}

export async function setGroupActive(
  uid: string,
  groupId: string,
  active: boolean,
): Promise<void> {
  await updateGroup(uid, groupId, { active });
}
