import { deleteField, type FieldValue } from "firebase/firestore";

/** Firestore rejects `undefined` field values in `updateDoc` patches. */
export function definedFields<T extends Record<string, unknown>>(
  patch: T,
): Partial<T> {
  return Object.fromEntries(
    Object.entries(patch).filter(([, value]) => value !== undefined),
  ) as Partial<T>;
}

/**
 * For `updateDoc` (or `setDoc(..., { merge: true })`) ONLY:
 * omits `undefined` and maps `null` to `deleteField()` so cleared optional
 * fields are removed in Firestore. Never pass to plain `setDoc`/`addDoc`.
 */
export function updateFields<T extends Record<string, unknown>>(
  patch: T,
): Record<string, unknown | FieldValue> {
  const out: Record<string, unknown | FieldValue> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    out[key] = value === null ? deleteField() : value;
  }
  return out;
}
