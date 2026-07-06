import {
  Color,
  Icon,
  launchCommand,
  LaunchType,
  MenuBarExtra,
  open,
} from "@raycast/api";
import { useEffect, useState } from "react";
import {
  activateRole,
  decideApproval,
  EligibleRole,
  listEligibleRoles,
  listPendingApprovals,
  PendingRequest,
  prefs,
} from "./pim";
import { runWithHud } from "./feedback";

interface State {
  eligible: EligibleRole[];
  pending: PendingRequest[];
  error?: string;
  isLoading: boolean;
}

export default function MenuBar() {
  const [state, setState] = useState<State>({
    eligible: [],
    pending: [],
    isLoading: true,
  });

  // Manual load fully wrapped in try/catch: a menu-bar command must never let an
  // error bubble to a toast (unsupported here) or reject out of render.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [eligible, pending] = await Promise.all([
          listEligibleRoles(),
          listPendingApprovals(),
        ]);
        if (!cancelled) setState({ eligible, pending, isLoading: false });
      } catch (e) {
        if (!cancelled) {
          setState({
            eligible: [],
            pending: [],
            isLoading: false,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const { eligible, pending, error, isLoading } = state;

  // Action handlers: runWithHud does the async work, then shows a HUD as the LAST step.
  // The HUD closes the menu and tears down the worker, so nothing may run after it
  // (no revalidate here — the command re-runs on next open / on its interval).
  async function activate(role: EligibleRole) {
    const { justification, activationDuration } = prefs();
    await runWithHud(
      `Activated ${role.roleName} for ${activationDuration}`,
      "Activation failed",
      () => activateRole(role, justification, activationDuration),
    );
  }

  async function decide(item: PendingRequest, result: "Approve" | "Deny") {
    await runWithHud(
      `${result}d ${item.requestor} → ${item.roleName}`,
      `${result} failed`,
      () => decideApproval(item.approvalId, result, prefs().justification),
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
            title={error}
            icon={Icon.Warning}
            onAction={() =>
              open(
                "https://portal.azure.com/#view/Microsoft_Azure_PIMCommon/ActivationMenuBlade",
              )
            }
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
            <MenuBarExtra.Submenu
              key={item.approvalId}
              icon={{ source: Icon.Key, tintColor: Color.Yellow }}
              title={`${item.requestor} → ${item.roleName}`}
            >
              <MenuBarExtra.Item
                title="Approve"
                icon={{ source: Icon.CheckCircle, tintColor: Color.Green }}
                onAction={() => decide(item, "Approve")}
              />
              <MenuBarExtra.Item
                title="Deny"
                icon={{ source: Icon.XMarkCircle, tintColor: Color.Red }}
                onAction={() => decide(item, "Deny")}
              />
              {item.scopeName ? (
                <MenuBarExtra.Item title={`Scope: ${item.scopeName}`} />
              ) : null}
              {item.justification ? (
                <MenuBarExtra.Item title={`Reason: ${item.justification}`} />
              ) : null}
            </MenuBarExtra.Submenu>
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
          onAction={() =>
            open(
              "https://portal.azure.com/#view/Microsoft_Azure_PIMCommon/ActivationMenuBlade",
            )
          }
        />
      </MenuBarExtra.Section>
    </MenuBarExtra>
  );
}
