// Durable Pi signal definition for mid-turn approval-card pause & resume
// (docs/specs/cloudflare-pi-harness-v1.md, Slice 4A-2).
import { defineSignal } from "@earendil-works/pi-durable";
import { lit, nullable, obj, str, union } from "@earendil-works/pi-schema";

export const ApprovalDecisionSignal = defineSignal({
  name: "polynet.approval_decision",
  version: 1,
  schema: obj({
    question_id: str(),
    question: str(),
    status: union([lit("done"), lit("declined"), lit("failed")]),
    result_line: nullable(str()),
    result_path: nullable(str()),
    answer_line_for_guide: str(),
  }),
});

export interface ApprovalDecisionSignalValue {
  question_id: string;
  question: string;
  status: "done" | "declined" | "failed";
  result_line: string | null;
  result_path: string | null;
  answer_line_for_guide: string;
}

export interface ApprovalParkCheckpoint {
  question_id: string;
  question: string;
  tool_name: string;
  [key: string]: string;
}
