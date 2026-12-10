"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Mic, Send, SquarePen } from "lucide-react";
import { ConfirmCard } from "@/components/ui/ConfirmCard";
import { GlassCard } from "@/components/ui/GlassCard";
import { Sheet } from "@/components/ui/Sheet";
import { StatusChip } from "@/components/ui/StatusChip";
import { useAuth } from "@/data/auth/AuthProvider";
import { useTutorData } from "@/data/provider/hooks";
import { saveLesson } from "@/data/services/attendanceService";
import {
  bulkEnrollStudents,
  createGroupWithStudents,
} from "@/data/services/enrollmentService";
import { recordPayment } from "@/data/services/paymentService";
import { cancelSession } from "@/data/services/sessionService";
import {
  normalizeAddStudentsProposal,
  normalizeCreateGroupProposal,
  normalizeProposalType,
} from "@/domain/aiProposalParams";
import { formatTime, todayKey } from "@/domain/dateKey";
import { formatMoney } from "@/domain/money";
import { whatsappPhone } from "@/domain/phone";
import { normalizeDateKey } from "@/domain/validation";
import { format } from "@/i18n";
import { useI18n } from "@/i18n/I18nProvider";
import { weekdayLabel } from "@/lib/weekdays";

type Message = { role: "user" | "assistant"; text: string };
type Proposal = { id: string; type: string; params: Record<string, unknown> };
type Candidate = { id: string; name: string; groupName: string };

type ProposalErrorKey =
  | "invalidProposal"
  | "notReady"
  | "unsupported"
  | "permission"
  | "network"
  | "saveFailed";

class ProposalFailure extends Error {
  code: ProposalErrorKey;

  constructor(code: ProposalErrorKey, message: string) {
    super(message);
    this.name = "ProposalFailure";
    this.code = code;
  }
}

function proposalErrorKey(error: unknown): ProposalErrorKey {
  if (error instanceof ProposalFailure) return error.code;
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code: unknown }).code)
      : "";
  if (code.startsWith("permission-denied")) return "permission";
  if (
    code === "unavailable" ||
    code === "deadline-exceeded" ||
    code === "network-request-failed"
  ) {
    return "network";
  }
  return "saveFailed";
}

let proposalSeq = 0;

function nextProposalId(): string {
  proposalSeq += 1;
  return `proposal-${proposalSeq}-${Date.now()}`;
}

interface SpeechLike {
  lang: string;
  interimResults: boolean;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop?: () => void;
  abort?: () => void;
}

function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let text = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(text);
}

export function AiSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t, locale } = useI18n();
  const { getIdToken } = useAuth();
  const {
    uid,
    online,
    groups,
    students,
    sessionsById,
    attendance,
    payments,
    settings,
  } = useTutorData();

  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [listening, setListening] = useState(false);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [proposalErrors, setProposalErrors] = useState<
    Record<string, ProposalErrorKey>
  >({});
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [editing, setEditing] = useState<number | null>(null);
  const [editText, setEditText] = useState("");
  const [result, setResult] = useState<string | null>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const recognitionRef = useRef<SpeechLike | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const stopTimerRef = useRef<number | null>(null);
  const activeRef = useRef(open);

  /** `submit` keeps the recorder's onstop handler (audio is sent); cleanup detaches it. */
  const teardownAudio = useCallback((submit: boolean) => {
    if (stopTimerRef.current !== null) {
      window.clearTimeout(stopTimerRef.current);
      stopTimerRef.current = null;
    }
    const recognition = recognitionRef.current;
    if (recognition) {
      if (submit) {
        // Keep onresult/onend so the final transcript still lands in the input.
        recognition.stop?.();
      } else {
        recognition.onresult = null;
        recognition.onerror = null;
        recognition.onend = null;
        if (recognition.abort) recognition.abort();
        else recognition.stop?.();
      }
      recognitionRef.current = null;
    }
    const recorder = recorderRef.current;
    if (recorder) {
      if (!submit) recorder.onstop = null;
      if (recorder.state !== "inactive") recorder.stop();
      recorderRef.current = null;
    }
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
  }, []);

  const stopRecording = useCallback(
    (submit: boolean) => {
      teardownAudio(submit);
      setListening(false);
    },
    [teardownAudio],
  );

  useEffect(() => {
    activeRef.current = open;
    if (!open) teardownAudio(false);
  }, [open, teardownAudio]);

  useEffect(() => () => teardownAudio(false), [teardownAudio]);

  const source = { students, sessionsById, attendance, payments, settings };

  function mapError(status: number, code?: string): string {
    if (status === 401) return "auth";
    if (status === 429) return "limit";
    if (status === 422 || code === "audioUnsupported") return "audio";
    if (code === "invalidRequest") return "generic";
    // 500/502/503/504 (including a Vercel function error) are server-side,
    // not "no connection" — only a thrown fetch is a network failure.
    return "model";
  }

  async function ask(text: string, audio?: { base64: string; mimeType: string }) {
    if (busy || !online) return;
    setBusy(true);
    setErrorKey(null);
    setResult(null);
    setProposals([]);
    setProposalErrors({});
    setCandidates([]);
    const history = messages
      .filter((message) => message.text.trim().length > 0)
      .slice(-8);
    const userDisplay = text || (audio ? t.ai.voiceMessage : "");
    if (userDisplay) {
      setMessages((current) => [...current, { role: "user", text: userDisplay }]);
    }

    try {
      const token = await getIdToken();
      if (!token) {
        setErrorKey("auth");
        return;
      }
      const response = await fetch("/api/ai/assistant", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          ...(text ? { text } : {}),
          ...(audio ? { audio } : {}),
          ...(history.length > 0 ? { history } : {}),
          locale,
          clientToday: todayKey(),
        }),
      });
      const data = (await response.json().catch(() => ({}))) as {
        answer?: string;
        proposals?: Array<{ type: string; params: Record<string, unknown> }>;
        needsClarification?: { candidates: Candidate[] };
        error?: string;
      };

      if (!response.ok) {
        setErrorKey(mapError(response.status, data.error));
        return;
      }

      setMessages((current) => [
        ...current,
        { role: "assistant", text: data.answer ?? "" },
      ]);
      setProposals(
        (data.proposals ?? []).map((proposal) => ({
          ...proposal,
          id: nextProposalId(),
          type: normalizeProposalType(proposal.type),
        })),
      );
      setCandidates(data.needsClarification?.candidates ?? []);
    } catch {
      setErrorKey("network");
    } finally {
      setBusy(false);
    }
  }

  function startSpeech() {
    type SpeechWindow = Window & {
      SpeechRecognition?: new () => SpeechLike;
      webkitSpeechRecognition?: new () => SpeechLike;
    };
    const scope = window as SpeechWindow;
    const Recognizer = scope.SpeechRecognition ?? scope.webkitSpeechRecognition;

    if (Recognizer) {
      const recognition = new Recognizer();
      recognition.lang = locale === "en" ? "en-US" : "ar-EG";
      recognition.interimResults = false;
      recognition.onresult = (event) => {
        setInput(event.results[0][0].transcript);
        recognitionRef.current = null;
        setListening(false);
      };
      recognition.onerror = () => {
        recognitionRef.current = null;
        setListening(false);
      };
      recognition.onend = () => {
        recognitionRef.current = null;
        setListening(false);
      };
      recognitionRef.current = recognition;
      recognition.start();
      setListening(true);
      return;
    }

    void (async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
          setErrorKey("audio");
          return;
        }
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (!activeRef.current) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        streamRef.current = stream;
        const mime = ["audio/webm;codecs=opus", "audio/mp4", "audio/webm"].find(
          (candidate) => MediaRecorder.isTypeSupported(candidate),
        );
        const recorder = new MediaRecorder(
          stream,
          mime ? { mimeType: mime } : undefined,
        );
        const chunks: Blob[] = [];
        recorder.ondataavailable = (event) => chunks.push(event.data);
        recorder.onstop = () => {
          if (stopTimerRef.current !== null) {
            window.clearTimeout(stopTimerRef.current);
            stopTimerRef.current = null;
          }
          const blob = new Blob(chunks, { type: recorder.mimeType || mime || "audio/webm" });
          void blob.arrayBuffer().then((buffer) => {
            void ask("", { base64: toBase64(buffer), mimeType: blob.type });
          });
          stream.getTracks().forEach((track) => track.stop());
          streamRef.current = null;
          recorderRef.current = null;
          setListening(false);
        };
        recorderRef.current = recorder;
        recorder.start();
        setListening(true);
        stopTimerRef.current = window.setTimeout(() => {
          stopTimerRef.current = null;
          if (recorder.state !== "inactive") recorder.stop();
        }, 30_000);
      } catch {
        stopRecording(false);
        setErrorKey("audio");
      }
    })();
  }

  function resolveGroupId(groupName: string): string {
    const wanted = groupName.trim().replace(/\s+/g, " ").toLowerCase();
    if (!wanted) return "";
    const matches = groups.filter(
      (group) =>
        group.active &&
        group.name.trim().replace(/\s+/g, " ").toLowerCase() === wanted,
    );
    return matches.length === 1 ? matches[0].id : "";
  }

  function clearProposalError(id: string) {
    setProposalErrors((current) => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
  }

  async function runProposal(proposal: Proposal) {
    const proposalId = proposal.id;
    const params = proposal.params;
    setBusy(true);
    setErrorKey(null);
    clearProposalError(proposalId);

    try {
      // A missing uid used to return silently; make it a visible, retryable error.
      if (!uid) throw new ProposalFailure("notReady", "NOT_READY");

      switch (proposal.type) {
        case "attendance": {
          const resultFromSave = await saveLesson(uid, {
            sessionId: String(params.sessionId),
            absentIds: Array.isArray(params.absentIds)
              ? params.absentIds.map(String)
              : [],
            source,
          });
          setResult(
            resultFromSave.newlyDue.length > 0
              ? format(t.attendance.newlyDue, {
                  n: resultFromSave.newlyDue.length,
                })
              : t.attendance.savedBody,
          );
          break;
        }
        case "payment": {
          const date = normalizeDateKey(String(params.dateKey ?? todayKey()));
          if (!date.ok) {
            throw new ProposalFailure("invalidProposal", "INVALID_DATE");
          }
          await recordPayment(
            uid,
            {
              studentId: String(params.studentId),
              amount: Number(params.amount),
              sessionsCovered: Number(
                params.sessionsCovered ?? settings.cycleLength,
              ),
              dateKey: date.value,
              ...(typeof params.note === "string" && params.note.trim()
                ? { note: params.note.trim() }
                : {}),
            },
            source,
          );
          setResult(t.ai.resultBody);
          break;
        }
        case "cancelSession": {
          await cancelSession(uid, String(params.sessionId), undefined, source);
          setResult(t.ai.resultBody);
          break;
        }
        case "createGroup": {
          const parsed = normalizeCreateGroupProposal(params);
          if (!parsed.ok) {
            throw new ProposalFailure("invalidProposal", parsed.error);
          }
          const { studentIds } = await createGroupWithStudents(
            uid,
            {
              name: parsed.value.name,
              ...(parsed.value.subject
                ? { subject: parsed.value.subject }
                : {}),
              slots: parsed.value.slots,
            },
            parsed.value.students,
            source,
          );
          setResult(
            studentIds.length > 0
              ? format(t.ai.createdGroupAndStudents, {
                  group: parsed.value.name,
                  n: studentIds.length,
                })
              : format(t.ai.createdGroup, { group: parsed.value.name }),
          );
          break;
        }
        case "addStudents": {
          const parsed = normalizeAddStudentsProposal(params);
          if (!parsed.ok) {
            throw new ProposalFailure("invalidProposal", parsed.error);
          }
          const groupId =
            parsed.value.groupId || resolveGroupId(parsed.value.groupName);
          if (!groupId) {
            throw new ProposalFailure("invalidProposal", "GROUP_NOT_FOUND");
          }
          await bulkEnrollStudents(
            uid,
            parsed.value.students.map((student) => ({ ...student, groupId })),
            source,
          );
          const groupName =
            parsed.value.groupName ||
            groups.find((group) => group.id === groupId)?.name ||
            "";
          setResult(
            format(t.ai.addedStudents, {
              group: groupName,
              n: parsed.value.students.length,
            }),
          );
          break;
        }
        case "reminder": {
          const text = String(params.text ?? "");
          void navigator.clipboard?.writeText(text).catch(() => {});
          const student = students.find((item) => item.id === params.studentId);
          const phone = whatsappPhone(student?.phone);
          window.open(
            `https://wa.me/${phone}?text=${encodeURIComponent(text)}`,
            "_blank",
            "noreferrer",
          );
          setResult(t.dues.copied);
          break;
        }
        default:
          // Never remove a proposal we did not understand: that was a silent no-op.
          throw new ProposalFailure(
            "unsupported",
            `UNSUPPORTED_${proposal.type || "EMPTY"}`,
          );
      }

      setProposals((current) =>
        current.filter((item) => item.id !== proposalId),
      );
      clearProposalError(proposalId);
      setEditing(null);
    } catch (error) {
      // Actionable but PII-free: type, error class, Firebase code and message.
      const failure = error as {
        name?: string;
        code?: string;
        message?: string;
      };
      console.error("ai_proposal_failed", {
        type: proposal.type,
        name: failure?.name ?? "Error",
        code: failure?.code ?? null,
        message: failure?.message ?? String(error),
      });
      setProposalErrors((current) => ({
        ...current,
        [proposalId]: proposalErrorKey(error),
      }));
    } finally {
      setBusy(false);
    }
  }

  function describeProposal(proposal: Proposal): { title: string; lines: string[] } {
    const currency = settings.currencyLabel || t.common.currency;
    const labels: Record<string, string> = {
      attendance: t.ai.proposalTypes.attendance,
      payment: t.ai.proposalTypes.payment,
      cancelSession: t.ai.proposalTypes.cancelSession,
      reminder: t.ai.proposalTypes.reminder,
      createGroup: t.ai.proposalTypes.createGroup,
      addStudents: t.ai.proposalTypes.addStudents,
    };
    const title = labels[proposal.type] ?? t.ai.proposalTitle;
    const params = proposal.params;

    function studentLines(rawStudents: unknown): string[] {
      if (!Array.isArray(rawStudents)) return [];
      const lines: string[] = [];
      for (const raw of rawStudents) {
        if (!raw || typeof raw !== "object") continue;
        const entry = raw as Record<string, unknown>;
        const name = String(entry.name ?? "—");
        const amount = Number(entry.pricePerSession);
        const price = Number.isInteger(amount)
          ? formatMoney(amount, currency)
          : t.ai.proposalDetail.unknownPrice;
        lines.push(format(t.ai.proposalDetail.student, { name, price }));
        const counted = Number(entry.initialCounted ?? 0);
        const paid = Number(entry.initialPaid ?? 0);
        if (
          (Number.isInteger(counted) && counted > 0) ||
          (Number.isInteger(paid) && paid > 0)
        ) {
          lines.push(
            format(t.ai.proposalDetail.carried, {
              counted: Number.isInteger(counted) ? counted : 0,
              paid: Number.isInteger(paid) ? paid : 0,
            }),
          );
        }
      }
      return lines;
    }

    switch (proposal.type) {
      case "attendance": {
        const session = sessionsById.get(String(params.sessionId ?? ""));
        const absent = Array.isArray(params.absentIds) ? params.absentIds.length : 0;
        return {
          title,
          lines: [
            format(t.ai.proposalSummary.attendance, {
              date: session?.dateKey ?? String(params.dateKey ?? ""),
              n: absent,
            }),
          ],
        };
      }
      case "payment": {
        const student = students.find((item) => item.id === params.studentId);
        const amount = Number(params.amount);
        // formatMoney asserts an integer — never let a malformed/edited param throw in render.
        const amountText = Number.isInteger(amount)
          ? formatMoney(amount, settings.currencyLabel || t.common.currency)
          : String(params.amount ?? "");
        const covered = Number(params.sessionsCovered ?? settings.cycleLength);
        return {
          title,
          lines: [
            format(t.ai.proposalSummary.payment, {
              name: student?.name ?? "—",
              amount: amountText,
              n: Number.isInteger(covered) ? covered : 0,
            }),
          ],
        };
      }
      case "cancelSession": {
        const session = sessionsById.get(String(params.sessionId ?? ""));
        return {
          title,
          lines: [
            format(t.ai.proposalSummary.cancelSession, {
              group: session?.groupName ?? "—",
              date: session?.dateKey ?? "",
            }),
          ],
        };
      }
      case "reminder": {
        const student = students.find((item) => item.id === params.studentId);
        return {
          title,
          lines: [
            format(t.ai.proposalSummary.reminder, {
              name: student?.name ?? "—",
            }),
          ],
        };
      }
      case "createGroup": {
        const lines = [
          format(t.ai.proposalDetail.group, { name: String(params.name ?? "—") }),
        ];
        if (typeof params.subject === "string" && params.subject.trim()) {
          lines.push(
            format(t.ai.proposalDetail.subject, { name: params.subject.trim() }),
          );
        }
        if (Array.isArray(params.slots) && params.slots.length > 0) {
          lines.push(t.ai.proposalDetail.slotsTitle);
          for (const raw of params.slots) {
            if (!raw || typeof raw !== "object") continue;
            const entry = raw as Record<string, unknown>;
            const weekday = Number(entry.weekday);
            if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) continue;
            const duration =
              entry.durationMin === undefined ||
              entry.durationMin === null ||
              entry.durationMin === ""
                ? 60
                : Number(entry.durationMin);
            lines.push(
              format(t.ai.proposalDetail.slot, {
                day: weekdayLabel(t, weekday),
                time: formatTime(String(entry.time ?? ""), locale),
                minutes: Number.isInteger(duration) ? duration : 60,
              }),
            );
          }
        }
        const students = Array.isArray(params.students) ? params.students : [];
        if (students.length > 0) {
          lines.push(
            format(t.ai.proposalDetail.studentsTitle, { n: students.length }),
          );
          lines.push(...studentLines(students));
        }
        return { title, lines };
      }
      case "addStudents": {
        const lines = [
          format(t.ai.proposalDetail.group, {
            name: String(params.groupName ?? "—"),
          }),
        ];
        const students = Array.isArray(params.students) ? params.students : [];
        if (students.length > 0) {
          lines.push(
            format(t.ai.proposalDetail.studentsTitle, { n: students.length }),
          );
          lines.push(...studentLines(students));
        }
        return { title, lines };
      }
      default:
        return { title, lines: [] };
    }
  }

  const suggestions = [
    t.ai.suggestion1,
    t.ai.suggestion2,
    t.ai.suggestion3,
    t.ai.suggestion4,
  ];

  return (
    <Sheet
      open={open}
      onClose={() => {
        teardownAudio(false);
        setListening(false);
        onClose();
      }}
      title={t.ai.title}
    >
      <div className="flex flex-col gap-3">
        <p className="text-[12.5px] text-muted">{t.ai.subtitle}</p>

        <div className="no-scrollbar flex max-h-64 flex-col gap-2 overflow-y-auto">
          {messages.length === 0 ? (
            <div className="no-scrollbar flex gap-2 overflow-x-auto pb-1">
              {suggestions.map((suggestion) => (
                <button
                  key={suggestion}
                  type="button"
                  onClick={() => void ask(suggestion)}
                  disabled={!online || busy}
                  className="press shrink-0 rounded-full bg-white/60 px-3 py-2 text-[12px] disabled:opacity-50"
                >
                  {suggestion}
                </button>
              ))}
            </div>
          ) : (
            messages.map((message, index) => (
              <GlassCard
                key={index}
                className={`max-w-[90%] p-3 text-[13.5px] leading-6 ${
                  message.role === "user" ? "self-end bg-primary/15" : "self-start"
                }`}
              >
                {message.text}
              </GlassCard>
            ))
          )}

          {candidates.length > 0 ? (
            <GlassCard className="self-start p-3">
              <p className="mb-2 text-[13px] font-semibold">{t.ai.clarifyTitle}</p>
              <div className="flex flex-wrap gap-2">
                {candidates.map((candidate) => (
                  <button
                    key={candidate.id}
                    type="button"
                    onClick={() => void ask(`${candidate.name} — ${candidate.groupName}`)}
                    className="press rounded-full bg-white/60 px-3 py-1.5 text-[12px]"
                  >
                    {candidate.name} · {candidate.groupName}
                  </button>
                ))}
              </div>
            </GlassCard>
          ) : null}

          {proposals.map((proposal, index) => {
            const description = describeProposal(proposal);
            return (
            <GlassCard key={proposal.id} className="self-start p-3">
              <p className="mb-1 text-[13px] font-semibold">{description.title}</p>
              {description.lines.length > 0 ? (
                <ul className="mb-2 flex flex-col gap-1">
                  {description.lines.map((line, index) => (
                    <li
                      key={index}
                      className="text-[12.5px] leading-5 text-muted tabular-nums"
                    >
                      {line}
                    </li>
                  ))}
                </ul>
              ) : null}
              <p className="mb-2 text-[11px] text-muted">{t.ai.proposalExplain}</p>
              {editing === index ? (
                <div className="flex flex-col gap-2">
                  <textarea
                    rows={4}
                    dir="ltr"
                    className="w-full rounded-btn border border-white/80 bg-white/70 p-2 text-[11px] outline-none"
                    value={editText}
                    onChange={(event) => setEditText(event.target.value)}
                  />
                  <p className="text-[11px] text-muted">{t.ai.editHint}</p>
                  <button
                    type="button"
                    onClick={() => {
                      try {
                        const parsed = JSON.parse(editText) as Record<string, unknown>;
                        setProposals((current) =>
                          current.map((item, i) =>
                            i === index ? { ...item, params: parsed } : item,
                          ),
                        );
                        setEditing(null);
                      } catch {
                        setErrorKey("generic");
                      }
                    }}
                    className="press min-h-10 rounded-btn bg-primary text-[12px] font-semibold text-white"
                  >
                    {t.common.save}
                  </button>
                </div>
              ) : (
                <ConfirmCard
                  title={description.title}
                  confirmLabel={t.ai.confirm}
                  cancelLabel={t.ai.cancel}
                  tone="primary"
                  busy={busy}
                  onCancel={() => {
                    setProposals((current) =>
                      current.filter((item) => item.id !== proposal.id),
                    );
                    clearProposalError(proposal.id);
                  }}
                  onConfirm={() => void runProposal(proposal)}
                />
              )}
              {editing !== index && proposalErrors[proposal.id] ? (
                <p
                  role="alert"
                  className="mt-2 rounded-btn bg-danger/10 px-2.5 py-2 text-[12px] leading-5 text-danger"
                >
                  {t.ai.errors[proposalErrors[proposal.id]]}
                </p>
              ) : null}
              {editing !== index ? (
                <button
                  type="button"
                  onClick={() => {
                    setEditing(index);
                    setEditText(JSON.stringify(proposal.params, null, 2));
                  }}
                  className="press mt-1 flex items-center gap-1 text-[12px] text-primary-dark"
                >
                  <SquarePen size={13} aria-hidden />
                  {t.ai.edit}
                </button>
              ) : null}
            </GlassCard>
            );
          })}
        </div>

        {busy ? (
          <p className="flex items-center gap-2 text-[12.5px] text-muted">
            <Loader2 size={14} className="animate-spin" aria-hidden />
            {t.ai.thinking}
          </p>
        ) : null}
        {errorKey ? (
          <p role="alert" className="text-[12.5px] text-danger">
            {t.ai.errors[errorKey as keyof typeof t.ai.errors]}
          </p>
        ) : null}
        {result ? (
          <div className="flex items-center justify-between gap-2 rounded-btn bg-success/10 px-3 py-2">
            <StatusChip tone="success">{result}</StatusChip>
            <button type="button" onClick={() => setResult(null)} className="text-[12px] text-muted">
              {t.common.close}
            </button>
          </div>
        ) : null}

        {!online ? <p className="text-[12.5px] text-warning">{t.ai.offline}</p> : null}

        <div className="flex items-center gap-2">
          <input
            className="min-h-11 flex-1 rounded-btn border border-white/80 bg-white/70 px-3 text-[14px] outline-none focus:border-primary/60"
            placeholder={t.ai.placeholder}
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && input.trim()) {
                const text = input.trim();
                setInput("");
                void ask(text);
              }
            }}
          />
          <button
            type="button"
            aria-label={t.ai.mic}
            disabled={!online || busy}
            onClick={() => (listening ? stopRecording(true) : startSpeech())}
            className={`press flex h-11 w-11 shrink-0 items-center justify-center rounded-btn ${
              listening ? "bg-danger text-white" : "bg-white/60 text-primary"
            } disabled:opacity-50`}
          >
            <Mic size={18} aria-hidden />
          </button>
          <button
            type="button"
            aria-label={t.ai.send}
            disabled={!online || busy || !input.trim()}
            onClick={() => {
              const text = input.trim();
              setInput("");
              void ask(text);
            }}
            className="press flex h-11 w-11 shrink-0 items-center justify-center rounded-btn bg-primary text-white disabled:opacity-50"
          >
            <Send size={17} aria-hidden />
          </button>
        </div>

        {listening ? (
          <p className="text-[12px] text-primary-dark">{t.ai.listening}</p>
        ) : null}
      </div>
    </Sheet>
  );
}
