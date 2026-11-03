import {
  Color,
  Icon,
  launchCommand,
  LaunchType,
  MenuBarExtra,
  open,
} from "@raycast/api";
import { useCachedPromise } from "@raycast/utils";
import {
  activateOptimistically,
  decideOptimistically,
  loadActive,
  loadEligible,
  loadPending,
  prefs,
} from "./pim";
import type { EligibleRole, PendingRequest } from "./pim";
import { errorMessage, runWithHud } from "./feedback";

const PIM_PORTAL_URL =
  "https://portal.azure.com/#view/Microsoft_Azure_PIMCommon/ActivationMenuBlade";

export default function MenuBar() {
  // Two single-command loads run in parallel, each cached independently
  // (stale-while-revalidate). onError is a no-op because a menu-bar command can't show
  // a toast — we surface a failure as an item instead.
  const eligibleExec = useCachedPromise(loadEligible, [], {
    keepPreviousData: true,
    onError: () => {},
  });
  const activeExec = useCachedPromise(loadActive, [], {
    keepPreviousData: true,
    onError: () => {},
  });
  const pendingExec = useCachedPromise(loadPending, [], {
    keepPreviousData: true,
    onError: () => {},
  });
  const eligible = eligibleExec.data ?? [];
  const pending = pendingExec.data ?? [];
  const isLoading = eligibleExec.isLoading || pendingExec.isLoading;
  const error = eligibleExec.error ?? pendingExec.error;

  // runWithHud does the async work then shows a HUD as the LAST step; the HUD closes
  // the menu and tears down the worker, so nothing may run after it (no revalidate —
  // the cache refreshes on the next open / interval).
  async function activate(role: EligibleRole) {
    await runWithHud(
      `Activated ${role.roleName} for ${prefs().activationDuration}`,
      "Activation failed",
      () => activateOptimistically(activeExec.mutate, role),
    );
  }

  async function decide(item: PendingRequest, result: "Approve" | "Deny") {
    await runWithHud(
      `${result}d ${item.requestor} → ${item.roleName}`,
      `${result} failed`,
      () => decideOptimistically(pendingExec.mutate, item, result),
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
      {error ? (
        <MenuBarExtra.Section title="Error">
          <MenuBarExtra.Item
            title={errorMessage(error)}
            icon={Icon.Warning}
            onAction={() => open(PIM_PORTAL_URL)}
          />
        </MenuBarExtra.Section>
      ) : null}

      <MenuBarExtra.Section title="Activate a Role">
        {eligible.length === 0 ? (
          <MenuBarExtra.Item
            title={isLoading ? "Loading…" : "No eligible roles"}
          />
        ) : (
          eligible.map((role) => (
            <MenuBarExtra.Item
              key={role.key}
              icon={{ source: Icon.Lock, tintColor: Color.Blue }}
              title={role.roleName}
              subtitle={role.scopeName}
              onAction={() => activate(role)}
            />
          ))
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
