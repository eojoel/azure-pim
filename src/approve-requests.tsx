import {
  Action,
  ActionPanel,
  Alert,
  Color,
  confirmAlert,
  Icon,
  List,
} from "@raycast/api";
import { useExec } from "@raycast/utils";
import {
  APPROVER_URL,
  azPath,
  decideApproval,
  friendlyAzError,
  parsePendingApprovals,
  prefs,
  restGetArgs,
} from "./pim";
import type { PendingRequest } from "./pim";
import { runWithToast } from "./feedback";

export default function Command() {
  const { data, isLoading, revalidate, error, mutate } = useExec(
    azPath(),
    restGetArgs(APPROVER_URL),
    {
      parseOutput: ({ stdout }) => parsePendingApprovals(String(stdout ?? "")),
      keepPreviousData: true,
    },
  );

  async function decide(item: PendingRequest, result: "Approve" | "Deny") {
    const confirmed = await confirmAlert({
      title: `${result} request?`,
      message: `${item.requestor} → ${item.roleName}\n${item.scopeName}`,
      icon: result === "Approve" ? Icon.CheckCircle : Icon.XMarkCircle,
      primaryAction: {
        title: result,
        style:
          result === "Deny"
            ? Alert.ActionStyle.Destructive
            : Alert.ActionStyle.Default,
      },
    });
    if (!confirmed) return;

    // Optimistically drop the row; mutate rolls back on error and revalidates after.
    await runWithToast(
      {
        pending: result === "Approve" ? "Approving…" : "Denying…",
        success: `${result}d ${item.requestor}`,
        failure: `${result} failed`,
      },
      () =>
        mutate(decideApproval(item.approvalId, result, prefs().justification), {
          optimisticUpdate: (current) =>
            (current ?? []).filter((r) => r.approvalId !== item.approvalId),
        }),
    );
  }

  return (
    <List
      isLoading={isLoading}
      searchBarPlaceholder="Filter pending PIM requests…"
    >
      {error ? (
        <List.EmptyView
          icon={Icon.Warning}
          title="Couldn't load requests"
          description={friendlyAzError(error)}
        />
      ) : (
        <List.EmptyView
          icon={Icon.CheckCircle}
          title="No pending requests"
          description="Nothing is currently awaiting your approval."
        />
      )}
      {(data ?? []).map((item) => (
        <List.Item
          key={item.approvalId}
          icon={{ source: Icon.Key, tintColor: Color.Yellow }}
          title={item.requestor}
          subtitle={item.roleName}
          accessories={[
            { text: item.scopeName },
            ...(item.createdOn
              ? [
                  {
                    date: new Date(item.createdOn),
                    tooltip: `Requested ${item.createdOn}`,
                  },
                ]
              : []),
          ]}
          actions={
            <ActionPanel>
              <Action
                title="Approve"
                icon={{ source: Icon.CheckCircle, tintColor: Color.Green }}
                onAction={() => decide(item, "Approve")}
              />
              <Action
                title="Deny"
                icon={{ source: Icon.XMarkCircle, tintColor: Color.Red }}
                style={Action.Style.Destructive}
                onAction={() => decide(item, "Deny")}
              />
              <Action
                title="Refresh"
                icon={Icon.ArrowClockwise}
                shortcut={{ modifiers: ["cmd"], key: "r" }}
                onAction={revalidate}
              />
              {item.justification ? (
                <Action.CopyToClipboard
                  title="Copy Requester Justification"
                  content={item.justification}
                  shortcut={{ modifiers: ["cmd"], key: "j" }}
                />
              ) : null}
            </ActionPanel>
          }
        />
      ))}
    </List>
  );
}
