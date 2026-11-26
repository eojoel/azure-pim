# Azure PIM

Activate your own Azure **Privileged Identity Management (PIM)** roles and approve
other people's activation requests — from Raycast, including the macOS menu bar.

It reuses your existing `az login` session (it asks the Azure CLI for an access token),
so there's no separate auth to set up.

## Commands

| Command                  | Mode     | What it does                                                                                                                                                           |
| ------------------------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Azure PIM Menu Bar**   | menu bar | Passive badge with the count of requests awaiting you. Click to self-activate an eligible role or approve/deny a pending request in one click. Refreshes every 10 min. |
| **Approve PIM Requests** | view     | Full list of requests pending your approval, with Approve / Deny actions and the requester's justification.                                                            |
| **Activate PIM Role**    | view     | Lists the roles you're eligible for and self-activates the one you pick.                                                                                               |

## Requirements

- The [Azure CLI](https://learn.microsoft.com/cli/azure/) installed and signed in (`az login`).
- PIM enabled for Azure **resource** roles on your subscription.

## How it works (Azure REST)

The extension runs `az account get-access-token` once per token lifetime, caches the
token in Raycast's encrypted local storage, and calls Azure Resource Manager directly.

- **Eligible roles** — `GET .../roleEligibilityScheduleInstances?$filter=asTarget()`
- **Active roles** — `GET .../roleAssignmentScheduleInstances?$filter=asTarget()`, plus your
  own requests with `status eq 'PendingApproval'`
- **Self-activate** — `PUT .../roleAssignmentScheduleRequests/{guid}` with `requestType: SelfActivate`
- **Pending approvals** — `GET .../roleAssignmentScheduleRequests?$filter=asApprover()`
- **Approve / deny** — `GET .../roleAssignmentApprovals/{approvalId}/stages`, then
  `PATCH .../stages/{stageId}` with `reviewResult: Approve | Deny`

## Preferences

- **Azure CLI Path** — leave blank to auto-detect (Homebrew, mise, or your login shell).
- **Default Justification** — recorded on Azure for activate/approve/deny.
- **Activation Duration** — ISO 8601, default `PT8H` (8 hours).
- **Scope Filter** — optional text to limit which roles/requests are shown.

## Notes

- Only **Azure resource** roles are handled (not Entra directory roles or PIM-for-Groups,
  which use the Microsoft Graph endpoints instead).
- Approvals for **extend/renew** requests aren't supported by the ARM API.
