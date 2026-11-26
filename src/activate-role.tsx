import { Action, ActionPanel, Color, Icon, List } from "@raycast/api";
import { useCachedPromise } from "@raycast/utils";
import { useRef } from "react";
import {
  ACTIVATION_ICON,
  activateOptimistically,
  activationLabel,
  activationMessage,
  activationOf,
  loadActive,
  loadEligible,
  prefs,
} from "./pim";
import type { EligibleRole } from "./pim";
import { describeError } from "./errors";
import { recoverySteps, runWithToast, showErrorToast } from "./feedback";

const LOAD_FAILED = "Couldn't load eligible roles";

export default function Command() {
  const eligible = useCachedPromise(loadEligible, [], {
    keepPreviousData: true,
    onError: (e) => showErrorToast(e, LOAD_FAILED, refresh),
  });
  const active = useCachedPromise(loadActive, [], {
    keepPreviousData: true,
    onError: (e) => showErrorToast(e, "Couldn't load active roles", refresh),
  });
  const inFlight = useRef(new Set<string>());
  const { activationDuration, scope } = prefs();
  const failure = eligible.error && describeError(eligible.error, LOAD_FAILED);

  function refresh(): void {
    eligible.revalidate();
    active.revalidate();
  }

  async function activate(role: EligibleRole) {
    if (inFlight.current.has(role.key)) {
      return;
    }
    inFlight.current.add(role.key);
    try {
      await runWithToast(
        {
          pending: `Activating ${role.roleName}…`,
          failure: "Activation failed",
          retry: () => activate(role),
        },
        async () =>
          activationMessage(
            role,
            await activateOptimistically(active.mutate, role),
          ),
      );
    } finally {
      inFlight.current.delete(role.key);
    }
  }

  return (
    <List
      isLoading={eligible.isLoading || active.isLoading}
      searchBarPlaceholder="Filter your eligible roles…"
    >
      {failure ? (
        <List.EmptyView
          icon={Icon.Warning}
          title={failure.title}
          description={failure.message}
          actions={
            <ActionPanel>
              {recoverySteps(failure.recovery, refresh).map((step) => (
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
          icon={Icon.Lock}
          title="No eligible roles"
          description={
            scope
              ? `None of your eligible roles match the Scope Filter “${scope}”.`
              : "You aren't eligible for any Azure resource roles in this tenant."
          }
        />
      )}
      {(eligible.data ?? []).map((role) => {
        const activation = activationOf(active.data, role);
        const label = activationLabel(activation);
        return (
          <List.Item
            key={role.key}
            icon={ACTIVATION_ICON[activation.state]}
            title={role.roleName}
            subtitle={role.scopeName}
            accessories={[
              ...(label ? [{ text: label }] : []),
              ...(role.memberType ? [{ tag: role.memberType }] : []),
            ]}
            actions={
              <ActionPanel>
                {activation.state === "inactive" ? (
                  <Action
                    title={`Activate for ${activationDuration}`}
                    icon={{ source: Icon.Bolt, tintColor: Color.Yellow }}
                    onAction={() => activate(role)}
                  />
                ) : null}
                <Action
                  title="Refresh"
                  icon={Icon.ArrowClockwise}
                  shortcut={{ modifiers: ["cmd"], key: "r" }}
                  onAction={refresh}
                />
              </ActionPanel>
            }
          />
        );
      })}
    </List>
  );
}
