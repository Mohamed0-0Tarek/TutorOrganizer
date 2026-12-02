import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  type Firestore,
} from "firebase/firestore";
import {
  createUserWithEmailAndPassword,
  signOut,
} from "firebase/auth";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { getFirebase } from "@/data/firebase/client";
import {
  attendanceDocPath,
  attendancePath,
  groupDocPath,
  groupsPath,
  paymentsPath,
  sessionDocPath,
  sessionsPath,
  studentDocPath,
  studentsPath,
} from "@/data/paths";
import {
  mapAttendance,
  mapPayment,
  mapSession,
  mapStudent,
} from "@/data/mappers";
import { createGroup } from "@/data/services/groupService";
import {
  bulkEnrollStudents,
  createGroupWithStudents,
  enrollStudent,
  moveStudentAndReconcile,
  setStudentActiveAndReconcile,
} from "@/data/services/enrollmentService";
import type { CounterSource } from "@/data/services/counterService";
import { calculateBalance } from "@/domain/balanceCalculator";
import { attendanceId, regularSessionId } from "@/domain/sessionId";
import { DEFAULT_SETTINGS } from "@/domain/types";

const DATE_KEY = "2026-11-24";

describe("groups + students CRUD (Firestore emulator)", () => {
  let testEnv: RulesTestEnvironment;
  let db: Firestore;
  let uid = "";
  let groupId = "";
  let secondGroupId = "";
  let studentId = "";

  beforeAll(async () => {
    testEnv = await initializeTestEnvironment({
      projectId: "demo-tutor-manager",
      firestore: {
        rules: readFileSync("firestore.rules", "utf8"),
        host: "127.0.0.1",
        port: 8080,
      },
    });
    await testEnv.clearFirestore();

    const firebase = getFirebase();
    db = firebase.db;
    const credentials = await createUserWithEmailAndPassword(
      firebase.auth,
      `tutor-${Date.now()}@example.com`,
      "password123",
    );
    uid = credentials.user.uid;
  }, 30_000);

  afterAll(async () => {
    const firebase = getFirebase();
    await signOut(firebase.auth);
    await testEnv.cleanup();
  });

  async function readSource(): Promise<CounterSource> {
    const [studentSnap, sessionSnap, attendanceSnap, paymentSnap] =
      await Promise.all([
        getDocs(collection(db, studentsPath(uid))),
        getDocs(collection(db, sessionsPath(uid))),
        getDocs(collection(db, attendancePath(uid))),
        getDocs(collection(db, paymentsPath(uid))),
      ]);

    return {
      students: studentSnap.docs.map((item) => mapStudent(item.id, item.data())),
      sessionsById: new Map(
        sessionSnap.docs.map((item) => {
          const session = mapSession(item.id, item.data());
          return [session.id, session];
        }),
      ),
      attendance: attendanceSnap.docs.map((item) =>
        mapAttendance(item.id, item.data()),
      ),
      payments: paymentSnap.docs.map((item) => mapPayment(item.id, item.data())),
      settings: DEFAULT_SETTINGS,
    };
  }

  it("creates a group and a student with carried-over counters", async () => {
    groupId = await createGroup(uid, {
      name: "رياضيات",
      slots: [{ weekday: 6, time: "17:00", durationMin: 60 }],
    });
    studentId = await enrollStudent(
      uid,
      {
        name: "أحمد",
        groupId,
        pricePerSession: 50,
        startedAtKey: "2026-01-01",
        initialCounted: 3,
        initialPaid: 2,
      },
      {
        students: [],
        sessionsById: new Map(),
        attendance: [],
        payments: [],
        settings: DEFAULT_SETTINGS,
      },
    );

    const snapshot = await getDoc(doc(db, studentDocPath(uid, studentId)));
    expect(snapshot.exists()).toBe(true);
    expect(snapshot.data()).toMatchObject({
      name: "أحمد",
      groupId,
      pricePerSession: 50,
      initialCounted: 3,
      initialPaid: 2,
      sessionsCounted: 3,
      sessionsPaid: 2,
    });
  }, 20_000);

  it("moves a student without rewriting attendance group history", async () => {
    secondGroupId = await createGroup(uid, { name: "إنجليزي", slots: [] });

    const sessionId = regularSessionId(groupId, DATE_KEY);
    await setDoc(doc(db, sessionDocPath(uid, sessionId)), {
      groupId,
      groupName: "رياضيات",
      dateKey: DATE_KEY,
      time: "17:00",
      type: "regular",
      status: "completed",
    });
    await setDoc(
      doc(db, attendanceDocPath(uid, attendanceId(sessionId, studentId))),
      {
        sessionId,
        studentId,
        groupId,
        dateKey: DATE_KEY,
        status: "present",
      },
    );

    await moveStudentAndReconcile(
      uid,
      studentId,
      secondGroupId,
      await readSource(),
    );

    const student = await getDoc(doc(db, studentDocPath(uid, studentId)));
    expect(student.data()?.groupId).toBe(secondGroupId);
    // 3 carried over + 1 completed lesson.
    expect(student.data()?.sessionsCounted).toBe(4);
    expect(student.data()?.sessionsPaid).toBe(2);

    const attendance = await getDoc(
      doc(db, attendanceDocPath(uid, attendanceId(sessionId, studentId))),
    );
    expect(attendance.data()?.groupId).toBe(groupId);
  }, 20_000);

  it("archives a student but keeps the document and counters", async () => {
    await setStudentActiveAndReconcile(
      uid,
      studentId,
      false,
      await readSource(),
    );

    const snapshot = await getDoc(doc(db, studentDocPath(uid, studentId)));
    expect(snapshot.exists()).toBe(true);
    expect(snapshot.data()).toMatchObject({
      active: false,
      sessionsCounted: 4,
      sessionsPaid: 2,
    });
  }, 20_000);

  it("bulk-enrolls students and writes only carried-over counters", async () => {
    const before = await readSource();
    const existingBefore = await getDoc(doc(db, studentDocPath(uid, studentId)));

    const ids = await bulkEnrollStudents(
      uid,
      [
        {
          name: "كريم",
          groupId,
          pricePerSession: 50,
          startedAtKey: DATE_KEY,
          initialCounted: 6,
          initialPaid: 0,
        },
        {
          name: "ليلى",
          groupId,
          pricePerSession: 50,
          startedAtKey: DATE_KEY,
          initialCounted: 2,
          initialPaid: 5,
        },
        {
          name: "نور",
          groupId,
          pricePerSession: 50,
          startedAtKey: DATE_KEY,
        },
      ],
      before,
    );

    expect(ids).toHaveLength(3);
    const snapshots = await Promise.all(
      ids.map((id) => getDoc(doc(db, studentDocPath(uid, id)))),
    );
    expect(snapshots.map((snapshot) => snapshot.data()?.sessionsCounted)).toEqual([
      6, 2, 0,
    ]);
    expect(snapshots.map((snapshot) => snapshot.data()?.sessionsPaid)).toEqual([
      0, 5, 0,
    ]);
    expect(snapshots.every((snapshot) => snapshot.data()?.active === true)).toBe(
      true,
    );
    const states = snapshots.map((snapshot) =>
      calculateBalance({
        counted: snapshot.data()?.sessionsCounted ?? 0,
        paid: snapshot.data()?.sessionsPaid ?? 0,
        pricePerSession: 50,
        cycleLength: DEFAULT_SETTINGS.cycleLength,
      }).state,
    );
    expect(states).toEqual(["DUE", "PAID_AHEAD", "SETTLED"]);

    // Students already present had correct cached counters, so no rewrite.
    const existingAfter = await getDoc(doc(db, studentDocPath(uid, studentId)));
    expect(existingAfter.data()?.updatedAt).toEqual(
      existingBefore.data()?.updatedAt,
    );
    expect(existingAfter.data()?.sessionsCounted).toBe(
      existingBefore.data()?.sessionsCounted,
    );
  }, 20_000);

  it("creates a group with students and reconciles carried counters", async () => {
    const source = await readSource();
    const existingBefore = await getDoc(doc(db, studentDocPath(uid, studentId)));

    const { groupId: newGroupId, studentIds } = await createGroupWithStudents(
      uid,
      {
        name: "الأحد 6 أ",
        slots: [{ weekday: 0, time: "13:00", durationMin: 60 }],
      },
      [
        {
          name: "كريم",
          pricePerSession: 50,
          startedAtKey: DATE_KEY,
          initialCounted: 6,
        },
        {
          name: "ليلى",
          pricePerSession: 50,
          startedAtKey: DATE_KEY,
          initialCounted: 2,
          initialPaid: 5,
        },
        { name: "نور", pricePerSession: 50, startedAtKey: DATE_KEY },
      ],
      source,
    );

    const group = await getDoc(doc(db, groupDocPath(uid, newGroupId)));
    expect(group.data()).toMatchObject({ name: "الأحد 6 أ", active: true });

    const snapshots = await Promise.all(
      studentIds.map((id) => getDoc(doc(db, studentDocPath(uid, id)))),
    );
    expect(snapshots.map((snapshot) => snapshot.data()?.groupId)).toEqual([
      newGroupId,
      newGroupId,
      newGroupId,
    ]);
    expect(snapshots.map((snapshot) => snapshot.data()?.sessionsCounted)).toEqual([
      6, 2, 0,
    ]);
    expect(snapshots.map((snapshot) => snapshot.data()?.sessionsPaid)).toEqual([
      0, 5, 0,
    ]);
    expect(
      snapshots.map((snapshot) =>
        calculateBalance({
          counted: snapshot.data()?.sessionsCounted ?? 0,
          paid: snapshot.data()?.sessionsPaid ?? 0,
          pricePerSession: 50,
          cycleLength: DEFAULT_SETTINGS.cycleLength,
        }).state,
      ),
    ).toEqual(["DUE", "PAID_AHEAD", "SETTLED"]);

    const existingAfter = await getDoc(doc(db, studentDocPath(uid, studentId)));
    expect(existingAfter.data()?.updatedAt).toEqual(
      existingBefore.data()?.updatedAt,
    );
  }, 20_000);

  it("creates a group from the propose_create_group shape with a subject", async () => {
    const { groupId: newGroupId, studentIds } = await createGroupWithStudents(
      uid,
      {
        name: "السبت 7 ب",
        subject: "فيزياء",
        slots: [{ weekday: 6, time: "17:00", durationMin: 45 }],
      },
      [
        {
          name: "هيثم",
          pricePerSession: 70,
          startedAtKey: DATE_KEY,
          note: "متفوق",
        },
        { name: "محمود", pricePerSession: 70, startedAtKey: DATE_KEY },
      ],
      await readSource(),
    );

    const group = await getDoc(doc(db, groupDocPath(uid, newGroupId)));
    expect(group.data()).toMatchObject({
      name: "السبت 7 ب",
      subject: "فيزياء",
      slots: [{ weekday: 6, time: "17:00", durationMin: 45 }],
      active: true,
    });

    const snapshots = await Promise.all(
      studentIds.map((id) => getDoc(doc(db, studentDocPath(uid, id)))),
    );
    expect(
      snapshots.every(
        (snapshot) => snapshot.data()?.groupId === newGroupId,
      ),
    ).toBe(true);
    expect(snapshots[0].data()?.note).toBe("متفوق");
    expect(snapshots[1].data()).not.toHaveProperty("note");
    expect(snapshots[0].data()).not.toHaveProperty("phone");
  }, 20_000);

  it("creates a group with no students and omits optional fields", async () => {
    const before = await getDocs(collection(db, groupsPath(uid)));

    const { groupId: newGroupId, studentIds } = await createGroupWithStudents(
      uid,
      {
        name: "مجموعة فاضية",
        subject: null as unknown as string,
        slots: [{ weekday: 2, time: "12:00", durationMin: 60 }],
      },
      [],
      await readSource(),
    );

    expect(studentIds).toEqual([]);
    const group = await getDoc(doc(db, groupDocPath(uid, newGroupId)));
    expect(group.data()?.name).toBe("مجموعة فاضية");
    expect(group.data()).not.toHaveProperty("subject");

    const after = await getDocs(collection(db, groupsPath(uid)));
    expect(after.size).toBe(before.size + 1);
  }, 20_000);

  it("omits null/blank student optionals instead of writing invalid fields", async () => {
    const { groupId: newGroupId, studentIds } = await createGroupWithStudents(
      uid,
      {
        name: "مجموعة اختيارية",
        slots: [{ weekday: 3, time: "11:00", durationMin: 60 }],
      },
      [
        {
          name: "نور",
          pricePerSession: 50,
          startedAtKey: DATE_KEY,
          phone: null as unknown as string,
          note: "   ",
        },
      ],
      await readSource(),
    );

    const student = await getDoc(doc(db, studentDocPath(uid, studentIds[0])));
    expect(student.data()?.groupId).toBe(newGroupId);
    expect(student.data()).not.toHaveProperty("phone");
    expect(student.data()).not.toHaveProperty("note");
  }, 20_000);

  it("rejects a malformed student payload before writing anything", async () => {
    const before = await getDocs(collection(db, groupsPath(uid)));

    await expect(
      createGroupWithStudents(
        uid,
        {
          name: "مجموعة غير صالحة",
          slots: [{ weekday: 0, time: "13:00", durationMin: 60 }],
        },
        [
          {
            name: "أحمد",
            pricePerSession: null as unknown as number,
            startedAtKey: DATE_KEY,
          },
        ],
        await readSource(),
      ),
    ).rejects.toThrow("INVALID_STUDENT_PRICE");

    const after = await getDocs(collection(db, groupsPath(uid)));
    expect(after.size).toBe(before.size);
  }, 20_000);

  it("rejects empty slots before writing anything", async () => {
    const before = await getDocs(collection(db, groupsPath(uid)));

    await expect(
      createGroupWithStudents(
        uid,
        { name: "بدون مواعيد", slots: [] },
        [],
        await readSource(),
      ),
    ).rejects.toThrow("INVALID_GROUP_SLOTS");

    const after = await getDocs(collection(db, groupsPath(uid)));
    expect(after.size).toBe(before.size);
  }, 20_000);
});
