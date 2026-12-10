import { describe, expect, it } from "vitest";
import { AI_TOOLS, executeTool, type State } from "@/data/ai/tools";
import {
  normalizeAddStudentsProposal,
  normalizeCreateGroupProposal,
  normalizeProposalStudents,
  normalizeProposalType,
  normalizeProposalSlots,
} from "@/domain/aiProposalParams";
import { DEFAULT_SETTINGS } from "@/domain/types";
import { makeStudent } from "../domain/helpers";

const ctx = { uid: "u1", clientToday: "2026-11-29" };

function makeState(): State {
  return {
    settings: DEFAULT_SETTINGS,
    groups: [
      { id: "g1", name: "رياضيات", slots: [], active: true },
      { id: "g2", name: "إنجليزي", slots: [], active: true },
      { id: "g3", name: "رياضيات المتقدمة", slots: [], active: true },
    ],
    students: [
      makeStudent({
        id: "s1",
        name: "أحمد",
        groupId: "g1",
        pricePerSession: 60,
        phone: "01001234567",
      }),
      makeStudent({
        id: "s2",
        name: "رودينا",
        groupId: "g1",
        pricePerSession: 60,
      }),
    ],
    sessionsById: new Map(),
    attendance: [],
    payments: [],
    counters: new Map(),
    balances: new Map(),
  };
}

describe("propose_create_group", () => {
  it("creates a proposal with inferred price and default slot duration", async () => {
    const result = (await executeTool(
      "propose_create_group",
      {
        name: "الأحد 6 أ",
        slots: [{ weekday: 0, time: "13:00" }],
        students: [{ name: "أحمد" }, { name: "رودينا" }],
      },
      ctx,
      makeState(),
    )) as {
      type: string;
      params: {
        slots: Array<{ weekday: number; time: string; durationMin: number }>;
        students: Array<{ name: string; pricePerSession: number }>;
        assumedDefaultPrice: boolean;
      };
    };

    expect(result.type).toBe("createGroup");
    expect(result.params.slots).toEqual([
      { weekday: 0, time: "13:00", durationMin: 60 },
    ]);
    expect(result.params.students.map((student) => student.pricePerSession)).toEqual([
      60, 60,
    ]);
    expect(result.params.assumedDefaultPrice).toBe(true);
  });

  it("does not assume an explicitly supplied price", async () => {
    const result = (await executeTool(
      "propose_create_group",
      {
        name: "السبت 7 ب",
        slots: [{ weekday: 6, time: "17:00", durationMin: 45 }],
        defaultPrice: 70,
        students: [{ name: "هيثم", pricePerSession: 80 }, { name: "محمود" }],
      },
      ctx,
      makeState(),
    )) as {
      params: {
        students: Array<{ pricePerSession: number }>;
        assumedDefaultPrice: boolean;
      };
    };

    expect(result.params.students.map((student) => student.pricePerSession)).toEqual([
      80, 70,
    ]);
    expect(result.params.assumedDefaultPrice).toBe(false);
  });

  it("rejects missing and invalid slots", async () => {
    expect(
      await executeTool(
        "propose_create_group",
        { name: "مجموعة جديدة" },
        ctx,
        makeState(),
      ),
    ).toEqual({ error: "SLOTS_REQUIRED" });
    expect(
      await executeTool(
        "propose_create_group",
        { name: "مجموعة جديدة", slots: [{ weekday: 7, time: "13:00" }] },
        ctx,
        makeState(),
      ),
    ).toEqual({ error: "INVALID_SLOT" });
  });

  it("accepts an explicit empty students array", async () => {
    const result = (await executeTool(
      "propose_create_group",
      {
        name: "مجموعة فاضية",
        slots: [{ weekday: 0, time: "13:00" }],
        students: [],
      },
      ctx,
      makeState(),
    )) as { type: string; params: { students: unknown[] } };

    expect(result.type).toBe("createGroup");
    expect(result.params.students).toEqual([]);
  });

  it("rejects an existing active group with the same name", async () => {
    const result = await executeTool(
      "propose_create_group",
      { name: "رياضيات", slots: [{ weekday: 0, time: "13:00" }] },
      ctx,
      makeState(),
    );
    expect(result).toEqual({
      error: "GROUP_ALREADY_EXISTS",
      existingGroupId: "g1",
      existingGroupName: "رياضيات",
    });
  });
});

describe("propose_add_students", () => {
  it("adds students to an exact group match using that group's price", async () => {
    const result = (await executeTool(
      "propose_add_students",
      {
        groupName: "رياضيات",
        students: [{ name: "محمود" }, { name: "حامد" }],
      },
      ctx,
      makeState(),
    )) as {
      type: string;
      params: {
        groupId: string;
        groupName: string;
        students: Array<{ pricePerSession: number }>;
        assumedDefaultPrice: boolean;
      };
    };

    expect(result.type).toBe("addStudents");
    expect(result.params.groupId).toBe("g1");
    expect(result.params.students.map((student) => student.pricePerSession)).toEqual([
      60, 60,
    ]);
    expect(result.params.assumedDefaultPrice).toBe(true);
  });

  it("falls back to the global price when the group has no active students", async () => {
    const result = (await executeTool(
      "propose_add_students",
      { groupName: "إنجليزي", students: [{ name: "سارة" }] },
      ctx,
      makeState(),
    )) as { params: { students: Array<{ pricePerSession: number }> } };
    expect(result.params.students[0].pricePerSession).toBe(60);
  });

  it("reports ambiguous group names without student clarification", async () => {
    const result = await executeTool(
      "propose_add_students",
      { groupName: "رياض", students: [{ name: "سارة" }] },
      ctx,
      makeState(),
    );
    expect(result).toMatchObject({ error: "AMBIGUOUS_GROUP" });
    expect((result as { candidates: unknown[] }).candidates).toHaveLength(2);
  });

  it("reports a missing group with the available names", async () => {
    const result = await executeTool(
      "propose_add_students",
      { groupName: "علوم", students: [{ name: "سارة" }] },
      ctx,
      makeState(),
    );
    expect(result).toMatchObject({ error: "GROUP_NOT_FOUND" });
    expect((result as { availableGroups: string[] }).availableGroups).toContain(
      "رياضيات",
    );
  });
});

describe("AI proposal privacy", () => {
  it("excludes phone from both tool schemas and tool outputs", async () => {
    expect(JSON.stringify(AI_TOOLS.map((tool) => tool.parametersJsonSchema))).not.toContain(
      "phone",
    );

    const result = await executeTool(
      "propose_create_group",
      {
        name: "الأحد 6 أ",
        slots: [{ weekday: 0, time: "13:00" }],
        students: [{ name: "أحمد", phone: "01123456789" }],
      },
      ctx,
      makeState(),
    );
    expect(JSON.stringify(result)).not.toContain("01123456789");
  });
});

describe("proposal params contract (tools.ts → AiSheet normalizers)", () => {
  it("accepts the exact propose_create_group output", async () => {
    const result = (await executeTool(
      "propose_create_group",
      {
        name: "الأحد 6 أ",
        slots: [{ weekday: 0, time: "13:00" }],
        students: [{ name: "أحمد" }, { name: "رودينا" }],
      },
      ctx,
      makeState(),
    )) as { type: string; params: Record<string, unknown> };

    const parsed = normalizeCreateGroupProposal(result.params);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.value.name).toBe("الأحد 6 أ");
    expect(parsed.value.subject).toBeUndefined();
    expect(parsed.value.slots).toEqual([
      { weekday: 0, time: "13:00", durationMin: 60 },
    ]);
    expect(parsed.value.students.map((student) => student.name)).toEqual([
      "أحمد",
      "رودينا",
    ]);
    expect(
      parsed.value.students.map((student) => student.pricePerSession),
    ).toEqual([60, 60]);
  });

  it("accepts the exact propose_add_students output", async () => {
    const result = (await executeTool(
      "propose_add_students",
      {
        groupName: "رياضيات",
        students: [{ name: "محمود" }, { name: "حامد" }],
      },
      ctx,
      makeState(),
    )) as { type: string; params: Record<string, unknown> };

    const parsed = normalizeAddStudentsProposal(result.params);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.value.groupId).toBe("g1");
    expect(parsed.value.groupName).toBe("رياضيات");
    expect(
      parsed.value.students.map((student) => student.pricePerSession),
    ).toEqual([60, 60]);
  });

  it("tolerates null/empty optionals and stringified numbers", () => {
    const parsed = normalizeCreateGroupProposal({
      name: "  الأحد 6 أ  ",
      subject: null,
      slots: [{ weekday: "0", time: "13:00", durationMin: "45" }],
      students: [
        {
          name: "أحمد",
          pricePerSession: "80",
          initialCounted: "6",
          initialPaid: "",
          note: null,
        },
        {
          name: "رودينا",
          pricePerSession: null,
          initialCounted: null,
          initialPaid: null,
          note: "",
        },
      ],
    });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.subject).toBeUndefined();
    expect(parsed.value.slots).toEqual([
      { weekday: 0, time: "13:00", durationMin: 45 },
    ]);
    expect(parsed.value.students[0]).toMatchObject({
      name: "أحمد",
      pricePerSession: 80,
      initialCounted: 6,
      initialPaid: 0,
    });
    expect(parsed.value.students[0].note).toBeUndefined();
    expect(parsed.value.students[1].pricePerSession).toBe(50);
  });

  it("defaults a missing durationMin to 60", () => {
    expect(normalizeProposalSlots([{ weekday: 0, time: "13:00" }])).toEqual({
      ok: true,
      value: [{ weekday: 0, time: "13:00", durationMin: 60 }],
    });
  });

  it("keeps an explicit subject and student note", () => {
    const parsed = normalizeCreateGroupProposal({
      name: "مجموعة",
      subject: "رياضيات",
      slots: [{ weekday: 1, time: "10:00", durationMin: 60 }],
      students: [{ name: "سارة", pricePerSession: 50, note: "متفوقة" }],
    });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.subject).toBe("رياضيات");
    expect(parsed.value.students[0].note).toBe("متفوقة");
  });

  it("falls back to 50 when defaultPrice is null or invalid", () => {
    const parsed = normalizeCreateGroupProposal({
      name: "مجموعة",
      slots: [{ weekday: 0, time: "13:00" }],
      defaultPrice: null,
      students: [{ name: "أحمد" }],
    });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.students[0].pricePerSession).toBe(50);
  });

  it("accepts a group with zero students", () => {
    const parsed = normalizeCreateGroupProposal({
      name: "مجموعة فاضية",
      slots: [{ weekday: 2, time: "12:00", durationMin: 60 }],
    });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.students).toEqual([]);
  });

  it("allows addStudents without groupId so the UI can resolve by name", () => {
    const parsed = normalizeAddStudentsProposal({
      groupName: "رياضيات",
      students: [{ name: "سارة", pricePerSession: 50 }],
    });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.groupId).toBe("");
    expect(parsed.value.groupName).toBe("رياضيات");
  });

  it("rejects malformed shapes instead of throwing", () => {
    expect(
      normalizeCreateGroupProposal({ name: "مجموعة", slots: null }).ok,
    ).toBe(false);
    expect(
      normalizeCreateGroupProposal({ name: "مجموعة", slots: [] }).ok,
    ).toBe(false);
    expect(
      normalizeCreateGroupProposal({
        name: "مجموعة",
        slots: [{ weekday: 0, time: "13:00" }],
        students: [null],
      }).ok,
    ).toBe(false);
    expect(
      normalizeCreateGroupProposal({
        name: null,
        slots: [{ weekday: 0, time: "13:00" }],
      }).ok,
    ).toBe(false);
    expect(
      normalizeCreateGroupProposal({
        name: "مجموعة",
        slots: [{ weekday: 0, time: "13:00" }],
        students: {},
      }).ok,
    ).toBe(false);
    expect(
      normalizeAddStudentsProposal({
        groupId: "g1",
        groupName: "رياضيات",
        students: {},
      }).ok,
    ).toBe(false);
    expect(
      normalizeAddStudentsProposal({ groupName: "رياضيات", students: [] }).ok,
    ).toBe(false);
    expect(
      normalizeProposalStudents([{ name: "أحمد", pricePerSession: {} }], 50).ok,
    ).toBe(false);
    expect(
      normalizeProposalSlots([{ weekday: null, time: "13:00" }]).ok,
    ).toBe(false);
    expect(normalizeProposalSlots([{ weekday: "", time: "13:00" }]).ok).toBe(
      false,
    );
  });

  it("maps tool-style proposal type aliases to the canonical types", () => {
    expect(normalizeProposalType("propose_create_group")).toBe("createGroup");
    expect(normalizeProposalType("create_group")).toBe("createGroup");
    expect(normalizeProposalType("createGroup")).toBe("createGroup");
    expect(normalizeProposalType("propose_add_students")).toBe("addStudents");
    expect(normalizeProposalType("add_students")).toBe("addStudents");
    expect(normalizeProposalType("addStudents")).toBe("addStudents");
    expect(normalizeProposalType("unknown")).toBe("unknown");
  });
});
