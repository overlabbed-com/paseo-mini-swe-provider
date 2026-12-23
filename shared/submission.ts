import { z } from "zod";

export const submissionSchema = z
  .object({
    text: z.string(),
    exitStatus: z.string(),
  })
  .strict();

export type SubmissionData = z.infer<typeof submissionSchema>;

export interface SubmissionPresentation {
  submitted: boolean;
  heading: string;
  body: string;
  tone: "success" | "non-success";
}

export function submissionPresentation(data: SubmissionData): SubmissionPresentation {
  const submitted = data.exitStatus === "Submitted";
  const heading = submitted ? "Submitted" : data.exitStatus.trim() === "" ? "Finished" : data.exitStatus;
  const body = data.text.trim() === "" ? "(no final output)" : data.text.trim();
  return { submitted, heading, body, tone: submitted ? "success" : "non-success" };
}
