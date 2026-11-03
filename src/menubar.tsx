import {
  Color,
  Icon,
  launchCommand,
  LaunchType,
  MenuBarExtra,
  open,
} from "@raycast/api";
import { useCachedPromise } from "@raycast/utils";
import { useState } from "react";
import {
  ACTIVATION_ICON,
  activateOptimistically,
  activationLabel,
  activationMessage,
  activationOf,
  decideOptimistically,
  loadActive,
  loadEligible,
  loadPending,
} from "./pim";
import type { EligibleRole, PendingRequest } from "./pim";
import { describeError } from "./errors";
import { PIM_PORTAL_URL, recoverySteps, runWithHud } from "./feedback";

// A menu-bar command can't show toasts; failures render as a menu section instead.
const QUIET = { keepPreviousData: true, onError: () => {} };

export default function MenuBar() {
  const eligibleQuery = useCachedPromise(loadEligible, [], QUIET);
  const activeQuery = useCachedPromise(loadActive, [], QUIET);
  const pendingQuery = useCachedPromise(loadPending, [], QUIET);
  // Raycast unloads a menu-bar command once the menu closes unless isLoading is true, so
  // this keeps the worker alive from the click until the HUD.
  const [isMutating, setMutating] = useState(false);
  const eligible = eligibleQuery.data ?? [];
  const pending = pendingQuery.data ?? [];
  const isLoading =
    isMutating ||
    eligibleQuery.isLoading ||
    activeQuery.isLoading ||
    pendingQuery.isLoading;
  const error = eligibleQuery.error ?? pendingQuery.error ?? activeQuery.error;
  const failure = error && describeError(error, "Couldn't load PIM data");

  function retryAll(): void {
    eligibleQuery.revalidate();
    activeQuery.revalidate();
    pendingQuery.revalidate();
  }

  // Each mutation applies its optimistic update to the cached data first, so the title
  // and the next open reflect it even if the worker dies; the HUD comes last.
  async function withHud(failureTitle: string, fn: () => Promise<string>) {
    setMutating(true);
    await runWithHud(failureTitle, fn);
    setMutating(false);
  }

  function activate(role: EligibleRole) {
    return withHud("Activation failed", async () =>
      activationMessage(
        role,
        await activateOptimistically(activeQuery.mutate, role),
      ),
    );
  }

  function decide(item: PendingRequest, result: "Approve" | "Deny") {
    return withHud(`${result} failed`, async () =>
      (await decideOptimistically(pendingQuery.mutate, item, result)) ===
      "decided"
        ? `${result}d ${item.requestor} → ${item.roleName}`
        : "Already handled by someone else",
    );
  }

  return (
    <MenuBarExtra
      icon={{
        source: Icon.Key,
        tintColor: pending.length > 0 ? Color.Orange : Color.SecondaryText,
      }}
      title={pending.length > 0 ? String(pending.length) : undefined}
      tooltip="Azure PIM"
      isLoading={isLoading}
    >
      {failure ? (
        <MenuBarExtra.Section title={failure.title}>
          <MenuBarExtra.Item
            title={failure.message}
            tooltip={failure.message}
            icon={Icon.Warning}
          />
          {recoverySteps(failure.recovery, retryAll).map((step) => (
            <MenuBarExtra.Item
              key={step.title}
              title={step.title}
              icon={step.icon}
              onAction={step.run}
            />
          ))}
        </MenuBarExtra.Section>
      ) : null}

      <MenuBarExtra.Section title="Activate a Role">
        {eligible.length === 0 ? (
          <MenuBarExtra.Item
            title={isLoading ? "Loading…" : "No eligible roles"}
          />
        ) : (
          eligible.map((role) => {
            const activation = activationOf(activeQuery.data, role);
            return (
              <MenuBarExtra.Item
                key={role.key}
                icon={ACTIVATION_ICON[activation.state]}
                title={role.roleName}
                subtitle={[activationLabel(activation), role.scopeName]
                  .filter(Boolean)
                  .join(" · ")}
                onAction={
                  activation.state === "inactive"
                    ? () => activate(role)
                    : undefined
                }
              />
            );
          })
        )}
      </MenuBarExtra.Section>

      <MenuBarExtra.Section
        title={`Pending Approvals${pending.length ? ` (${pending.length})` : ""}`}
      >
        {pending.length === 0 ? (
          <MenuBarExtra.Item
            title={isLoading ? "Loading…" : "Nothing awaiting you"}
          />
        ) : (
          pending.map((item) => (
            // Default action approves; hold ⌥ to reveal the Deny alternate.
            <MenuBarExtra.Item
              key={item.approvalId}
              icon={{ source: Icon.CheckCircle, tintColor: Color.Green }}
              title={`${item.requestor} → ${item.roleName}`}
              tooltip={`Approve · ${item.scopeName}${item.justification ? ` · ${item.justification}` : ""} (⌥ to Deny)`}
              onAction={() => decide(item, "Approve")}
              alternate={
                <MenuBarExtra.Item
                  icon={{ source: Icon.XMarkCircle, tintColor: Color.Red }}
                  title={`Deny · ${item.requestor} → ${item.roleName}`}
                  onAction={() => decide(item, "Deny")}
                />
              }
            />
          ))
        )}
      </MenuBarExtra.Section>

      <MenuBarExtra.Section>
        <MenuBarExtra.Item
          title="Open Approvals…"
          icon={Icon.AppWindowList}
          onAction={() =>
            launchCommand({
              name: "approve-requests",
              type: LaunchType.UserInitiated,
            })
          }
        />
        <MenuBarExtra.Item
          title="Open Activation…"
          icon={Icon.Bolt}
          onAction={() =>
            launchCommand({
              name: "activate-role",
              type: LaunchType.UserInitiated,
            })
          }
        />
        <MenuBarExtra.Item
          title="PIM in Entra Portal"
          icon={Icon.Globe}
          onAction={() => open(PIM_PORTAL_URL)}
        />
      </MenuBarExtra.Section>
    </MenuBarExtra>
  );
}
