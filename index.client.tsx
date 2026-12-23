import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Submission, submissionSchema } from "./client/submission.tsx";

export default function contribute(client: PluginClientContext) {
  client.addTimelineRenderer({
    kind: "mini-submission",
    version: 1,
    schema: submissionSchema,
    Component: Submission,
  });
  return () => {};
}
