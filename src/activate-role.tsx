import { Action, ActionPanel, Color, Icon, List } from "@raycast/api";
import { useCachedPromise } from "@raycast/utils";
import { activateRole, EligibleRole, listEligibleRoles, prefs } from "./pim";
import { runWithToast } from "./feedback";

export default function Command() {
  const { data, isLoading, revalidate, error } = useCachedPromise(
    listEligibleRoles,
    [],
    { keepPreviousData: true },
  );
  const { justification, activationDuration } = prefs();

  async function activate(role: EligibleRole) {
    // Activation doesn't change eligibility, so no revalidate afterwards.
    await runWithToast(
      {
        pending: `Activating ${role.roleName}…`,
        success: `Requested ${role.roleName} on ${role.scopeName} for ${activationDuration}`,
        failure: "Activation failed",
      },
      () => activateRole(role, justification, activationDuration),
    );
  }

  return (
    <List
      isLoading={isLoading}
      searchBarPlaceholder="Filter your eligible roles…"
    >
      {error ? (
        <List.EmptyView
          icon={Icon.Warning}
          title="Couldn't load eligible roles"
          description={error.message}
        />
      ) : (
        <List.EmptyView
          icon={Icon.Lock}
          title="No eligible roles"
          description="You have no PIM-eligible roles in this subscription."
        />
      )}
      {(data ?? []).map((role) => (
        <List.Item
          key={role.key}
          icon={{ source: Icon.Lock, tintColor: Color.Blue }}
          title={role.roleName}
          subtitle={role.scopeName}
          accessories={role.memberType ? [{ tag: role.memberType }] : []}
          actions={
            <ActionPanel>
              <Action
                title={`Activate for ${activationDuration}`}
                icon={{ source: Icon.Bolt, tintColor: Color.Yellow }}
                onAction={() => activate(role)}
              />
              <Action
                title="Refresh"
                icon={Icon.ArrowClockwise}
                shortcut={{ modifiers: ["cmd"], key: "r" }}
                onAction={revalidate}
              />
            </ActionPanel>
          }
        />
      ))}
    </List>
  );
}
