import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { ScrollView, Text, View } from "react-native";
import { submissionPresentation, submissionSchema, type SubmissionData } from "../shared/submission.ts";

export { submissionSchema };
export type { SubmissionData };

/** Renders mini's end-of-task submission as a provider-owned plugin timeline card. */
export function Submission({ item, theme }: PluginTimelineItemProps<SubmissionData>) {
  const presentation = submissionPresentation(item.data);
  const success = presentation.tone === "success";
  return (
    <View
      style={{
        marginVertical: 8,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: success ? theme.colors.border : theme.colors.statusDanger,
        backgroundColor: theme.colors.surface1,
        paddingVertical: 10,
        paddingHorizontal: 12,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", marginBottom: 6 }}>
        <Text style={{ color: theme.colors.foreground, fontWeight: "600", fontSize: 13 }}>
          {presentation.heading}
        </Text>
      </View>
      <ScrollView style={{ maxHeight: 320 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 13, lineHeight: 19 }}>
          {presentation.body}
        </Text>
      </ScrollView>
    </View>
  );
}
