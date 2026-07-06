import { execFile } from "child_process";
import { promisify } from "util";
import { existsSync } from "fs";
import { homedir } from "os";
import { randomUUID } from "crypto";
import { getPreferenceValues } from "@raycast/api";

const pexecFile = promisify(execFile);

// `Preferences` is generated from the manifest into raycast-env.d.ts (all fields
// required strings with their manifest defaults). We normalize/trim on top.
export function prefs(): Preferences {
  const p = getPreferenceValues<Preferences>();
  return {
    azPath: p.azPath.trim(),
    justification: p.justification.trim() || "Reviewed via Raycast",
    activationDuration: p.activationDuration.trim() || "PT8H",
    scope: p.scope.trim(),
  };
}

// ---------------------------------------------------------------------------
// az CLI plumbing — call the user's authenticated `az` directly (reuses az login).
// ---------------------------------------------------------------------------

let cachedAz: string | undefined;

export async function resolveAz(): Promise<string> {
  if (cachedAz) return cachedAz;
  const candidates = [
    prefs().azPath,
    "/opt/homebrew/bin/az",
    "/usr/local/bin/az",
    `${homedir()}/.local/share/mise/shims/az`,
    `${homedir()}/.local/bin/az`,
  ].filter(Boolean) as string[];
  for (const c of candidates) {
    if (existsSync(c)) {
      cachedAz = c;
      return c;
    }
  }
  // Fall back to whatever the user's login shell resolves.
  try {
    const shell = process.env.SHELL || "/bin/zsh";
    const { stdout } = await pexecFile(shell, ["-ilc", "command -v az"]);
    const p = stdout.trim();
    if (p && existsSync(p)) {
      cachedAz = p;
      return p;
    }
  } catch {
    // ignore
  }
  throw new Error(
    "Could not find the `az` CLI. Set its full path in extension preferences.",
  );
}

async function az(args: string[]): Promise<string> {
  const bin = await resolveAz();
  try {
    const { stdout } = await pexecFile(bin, [...args, "--only-show-errors"], {
      maxBuffer: 32 * 1024 * 1024,
    });
    return stdout;
  } catch (e) {
    const err = e as { stderr?: string; message?: string };
    const msg = (err.stderr || err.message || "az command failed").trim();
    if (/az login|AADSTS|Please run|not logged in|ExpiredToken/i.test(msg)) {
      throw new Error(
        "Not signed in to Azure. Run `az login` in a terminal, then retry.",
      );
    }
    throw new Error(msg.split("\n").slice(0, 4).join("\n"));
  }
}

// Single deserialization boundary: JSON.parse is untyped, so the caller declares the
// shape it expects via <T>. This is the one place a cast is warranted.
async function azRest<T = unknown>(
  method: string,
  url: string,
  body?: unknown,
): Promise<T> {
  const args = ["rest", "--method", method, "--url", url];
  if (body !== undefined) {
    args.push(
      "--headers",
      "Content-Type=application/json",
      "--body",
      JSON.stringify(body),
    );
  }
  const out = (await az(args)).trim();
  return (out ? JSON.parse(out) : null) as T;
}

async function tsv(args: string[]): Promise<string> {
  return (await az(args)).trim();
}

let cachedSub: string | undefined;
async function defaultSubId(): Promise<string> {
  if (cachedSub) return cachedSub;
  cachedSub = await tsv(["account", "show", "--query", "id", "-o", "tsv"]);
  if (!cachedSub)
    throw new Error(
      "No active Azure subscription. Run `az account set` first.",
    );
  return cachedSub;
}

let cachedUser: string | undefined;
async function signedInUserId(): Promise<string> {
  if (cachedUser) return cachedUser;
  cachedUser = await tsv([
    "ad",
    "signed-in-user",
    "show",
    "--query",
    "id",
    "-o",
    "tsv",
  ]);
  if (!cachedUser)
    throw new Error("Could not resolve your user id from Azure.");
  return cachedUser;
}

const ARM = "https://management.azure.com";

/** Minimal shapes of the ARM PIM responses we read. */
interface ArmList<T> {
  value?: T[];
  nextLink?: string | null;
}

interface ArmInstance {
  name?: string;
  properties?: {
    status?: string;
    approvalId?: string;
    roleDefinitionId?: string;
    scope?: string;
    principalId?: string;
    memberType?: string;
    justification?: string;
    createdOn?: string;
    expandedProperties?: {
      principal?: { displayName?: string; email?: string };
      roleDefinition?: { displayName?: string };
      scope?: { displayName?: string };
    };
  };
}

type ArmStage = { name?: string; properties?: { status?: string } };

// ---------------------------------------------------------------------------
// Eligible roles (self-activation)
// ---------------------------------------------------------------------------

export interface EligibleRole {
  key: string;
  roleName: string;
  scopeName: string;
  scope: string;
  roleDefinitionId: string;
  memberType: string;
}

export async function listEligibleRoles(): Promise<EligibleRole[]> {
  const sub = await defaultSubId();
  const url = `${ARM}/subscriptions/${sub}/providers/Microsoft.Authorization/roleEligibilityScheduleInstances?api-version=2020-10-01&$filter=asTarget()`;
  const data = await azRest<ArmList<ArmInstance>>("GET", url);
  const scopeFilter = prefs().scope.toLowerCase();
  const seen = new Set<string>();
  const roles: EligibleRole[] = [];
  for (const i of data?.value ?? []) {
    const p = i.properties ?? {};
    const ep = p.expandedProperties ?? {};
    const key = `${p.roleDefinitionId}|${p.scope}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const role: EligibleRole = {
      key,
      roleName: ep.roleDefinition?.displayName ?? "Role",
      scopeName: ep.scope?.displayName ?? p.scope ?? "",
      scope: p.scope ?? "",
      roleDefinitionId: p.roleDefinitionId ?? "",
      memberType: p.memberType ?? "",
    };
    if (
      scopeFilter &&
      !`${role.scopeName} ${role.scope}`.toLowerCase().includes(scopeFilter)
    )
      continue;
    roles.push(role);
  }
  return roles.sort((a, b) => a.roleName.localeCompare(b.roleName));
}

export async function activateRole(
  role: EligibleRole,
  justification: string,
  duration: string,
): Promise<void> {
  const principalId = await signedInUserId();
  const name = randomUUID();
  const url = `${ARM}${role.scope}/providers/Microsoft.Authorization/roleAssignmentScheduleRequests/${name}?api-version=2020-10-01`;
  await azRest("PUT", url, {
    properties: {
      principalId,
      roleDefinitionId: role.roleDefinitionId,
      requestType: "SelfActivate",
      justification,
      scheduleInfo: {
        startDateTime: null,
        expiration: { type: "AfterDuration", duration },
      },
    },
  });
}

// ---------------------------------------------------------------------------
// Pending approvals (approve/deny others)
// ---------------------------------------------------------------------------

export interface PendingRequest {
  approvalId: string;
  requestor: string;
  requestorEmail?: string;
  roleName: string;
  scopeName: string;
  justification?: string;
  createdOn?: string;
  status: string;
}

export async function listPendingApprovals(): Promise<PendingRequest[]> {
  const sub = await defaultSubId();
  const url = `${ARM}/subscriptions/${sub}/providers/Microsoft.Authorization/roleAssignmentScheduleRequests?api-version=2020-10-01&$filter=asApprover()`;
  const data = await azRest<ArmList<ArmInstance>>("GET", url);
  const scopeFilter = prefs().scope.toLowerCase();
  const out: PendingRequest[] = [];
  for (const r of data?.value ?? []) {
    const p = r.properties ?? {};
    if (!String(p.status ?? "").startsWith("PendingApproval")) continue;
    const ep = p.expandedProperties ?? {};
    const item: PendingRequest = {
      approvalId: p.approvalId ?? r.name ?? "",
      requestor: ep.principal?.displayName ?? p.principalId ?? "Unknown",
      requestorEmail: ep.principal?.email,
      roleName: ep.roleDefinition?.displayName ?? "Role",
      scopeName: ep.scope?.displayName ?? p.scope ?? "",
      justification: p.justification,
      createdOn: p.createdOn,
      status: p.status ?? "",
    };
    if (scopeFilter && !`${item.scopeName}`.toLowerCase().includes(scopeFilter))
      continue;
    out.push(item);
  }
  return out.sort((a, b) =>
    (a.createdOn ?? "").localeCompare(b.createdOn ?? ""),
  );
}

export async function decideApproval(
  approvalId: string,
  result: "Approve" | "Deny",
  justification: string,
): Promise<void> {
  const stagesUrl = `${ARM}/providers/Microsoft.Authorization/roleAssignmentApprovals/${approvalId}/stages?api-version=2021-01-01-preview`;
  const stages = await azRest<ArmList<ArmStage>>("GET", stagesUrl);
  const list = stages?.value ?? [];
  const stage =
    list.find((s) => s.properties?.status !== "Completed") ?? list[0];
  if (!stage)
    throw new Error(
      "No actionable approval stage found — the request may have already been resolved.",
    );
  const patchUrl = `${ARM}/providers/Microsoft.Authorization/roleAssignmentApprovals/${approvalId}/stages/${stage.name}?api-version=2021-01-01-preview`;
  await azRest("PATCH", patchUrl, {
    properties: { reviewResult: result, justification },
  });
}
