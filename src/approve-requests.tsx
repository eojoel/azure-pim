import {
  Action,
  ActionPanel,
  Alert,
  Color,
  confirmAlert,
  Icon,
  List,
} from "@raycast/api";
import { useCachedPromise } from "@raycast/utils";
import { decideOptimistically, loadPending } from "./pim";
import type { PendingRequest } from "./pim";
import { describeError } from "./errors";
import { recoverySteps, runWithToast, showErrorToast } from "./feedback";

const LOAD_FAILED = "Couldn't load requests";

export default function Command() {
  const { data, isLoading, revalidate, error, mutate } = useCachedPromise(
    loadPending,
    [],
    {
      keepPreviousData: true,
      onError: (e) => showErrorToast(e, LOAD_FAILED, (): void => revalidate()),
    },
  );
  const failure = error && describeError(error, LOAD_FAILED);

  async function decide(item: PendingRequest, result: "Approve" | "Deny") {
    if (result === "Deny") {
      const confirmed = await confirmAlert({
        title: "Deny request?",
        message: `${item.requestor} → ${item.roleName}\n${item.scopeName}`,
        icon: Icon.XMarkCircle,
        primaryAction: { title: "Deny", style: Alert.ActionStyle.Destructive },
      });
      if (!confirmed) {
        return;
      }
    }
    await runWithToast(
      {
        pending: result === "Approve" ? "Approving…" : "Denying…",
        failure: `${result} failed`,
        retry: () => decide(item, result),
      },
      async () =>
        (await decideOptimistically(mutate, item, result)) === "decided"
          ? `${result}d ${item.requestor}`
          : "Already handled by someone else",
    );
  }

  return (
    <List
      isLoading={isLoading}
      searchBarPlaceholder="Filter pending PIM requests…"
    >
      {failure ? (
        <List.EmptyView
          icon={Icon.Warning}
          title={failure.title}
          description={failure.message}
          actions={
            <ActionPanel>
              {recoverySteps(failure.recovery, revalidate).map((step) => (
                <Action
                  key={step.title}
                  title={step.title}
                  icon={step.icon}
                  onAction={step.run}
                />
              ))}
            </ActionPanel>
          }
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
