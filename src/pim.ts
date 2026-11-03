import { execFile } from "child_process";
import { promisify } from "util";
import { existsSync } from "fs";
import { homedir } from "os";
import { randomUUID } from "crypto";
import { getPreferenceValues } from "@raycast/api";
import { z } from "zod";

const pexecFile = promisify(execFile);

// The generated `Preferences` type lies: an empty optional textfield is `undefined` at
// runtime even though the type says `string`. Parse it into a guaranteed shape — trimmed,
// with defaults for the two settings that must have a value — so callers never guard.
const emptyOr = (fallback: string) =>
  z
    .string()
    .trim()
    .optional()
    .transform((s) => s || fallback);

const PreferencesSchema = z.object({
  azPath: emptyOr(""),
  justification: emptyOr("Reviewed via Raycast"),
  activationDuration: emptyOr("PT8H"),
  scope: emptyOr(""),
});

/**
 * Read and normalize the extension preferences into a guaranteed, trimmed shape.
 *
 * @returns The preference values with defaults applied.
 */
export function prefs(): Preferences {
  return PreferencesSchema.parse(getPreferenceValues<Preferences>());
}

// ---------------------------------------------------------------------------
// az CLI adapter — the imperative shell around the user's authenticated `az`.
//
// ERRORS: expected failures here surface as thrown/rejected errors rather than a Result
// type, deliberately. Raycast's async model is exception-based — useExec/useCachedPromise
// populate `error` from rejections, mutate() rolls back on rejection, and runWithToast /
// runWithHud catch to show a toast/HUD. Returning a Result would fight those handlers, so
// we translate raw CLI failures into friendly messages at this boundary instead.
// ---------------------------------------------------------------------------

/**
 * Best-effort *synchronous* resolution of the `az` binary. useExec needs the file path up
 * front, so we can't do an async login-shell probe here — we check the common install
 * locations plus the user's override, then fall back to PATH. The "Azure CLI Path"
 * preference is the escape hatch when auto-detect misses.
 *
 * @returns An absolute path to `az`, or the bare command `"az"` to resolve via PATH.
 */
export function azPath(): string {
  const candidates = [
    prefs().azPath,
    "/opt/homebrew/bin/az",
    "/usr/local/bin/az",
    `${homedir()}/.local/share/mise/shims/az`,
    `${homedir()}/.local/bin/az`,
  ].filter(Boolean);
  for (const c of candidates) if (existsSync(c)) return c;
  return "az";
}

/**
 * Build the argument vector for a read-only `az rest` GET, used by the useExec loaders.
 *
 * @param url - The ARM URL to GET.
 * @returns The argument vector to pass to `az`.
 */
export function restGetArgs(url: string): string[] {
  return ["rest", "--method", "GET", "--url", url, "--only-show-errors"];
}

/** The bare id (last path segment) of an ARM resource id; returns the input if it has none. */
function lastSegment(id: string): string {
  return id.split("/").pop() || id;
}

/** Pull a human-readable message out of an unknown thrown value without casting. */
function messageOf(e: unknown): string {
  if (e && typeof e === "object") {
    if ("stderr" in e && typeof e.stderr === "string" && e.stderr.trim()) {
      return e.stderr.trim();
    }
    if ("message" in e && typeof e.message === "string" && e.message.trim()) {
      return e.message.trim();
    }
  }
  return String(e);
}

/**
 * Translate a raw `az`/child-process failure into a friendly message for the UI.
 * Shared by the useExec loaders (via their `error`) and the mutation helpers.
 *
 * @param e - The thrown value to translate.
 * @returns A short, user-facing error string.
 */
export function friendlyAzError(e: unknown): string {
  const msg = messageOf(e) || "az command failed";
  if (/az login|AADSTS|Please run|not logged in|ExpiredToken/i.test(msg)) {
    return "Not signed in to Azure. Run `az login` in a terminal, then retry.";
  }
  return msg.split("\n").slice(0, 4).join("\n");
}

// Imperative az call for mutations (activate/approve/deny). A 20s timeout prevents a hung
// request from wedging the command; useExec gives the read loaders their own timeout.
async function az(args: string[]): Promise<string> {
  try {
    const { stdout } = await pexecFile(
      azPath(),
      [...args, "--only-show-errors"],
      { maxBuffer: 32 * 1024 * 1024, timeout: 20_000 },
    );
    return stdout;
  } catch (e) {
    throw new Error(friendlyAzError(e));
  }
}

/** Run an `az rest` write (PUT/PATCH) or GET and return the raw parsed JSON as `unknown`. */
async function azRest(
  method: string,
  url: string,
  body?: unknown,
): Promise<unknown> {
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
  return out ? JSON.parse(out) : null;
}

let cachedUser: string | undefined;

/** Resolve (and cache) the signed-in user's object id — required to self-activate a role. */
async function signedInUserId(): Promise<string> {
  if (cachedUser) return cachedUser;
  const id = (
    await az(["ad", "signed-in-user", "show", "--query", "id", "-o", "tsv"])
  ).trim();
  if (!id) throw new Error("Could not resolve your user id from Azure.");
  cachedUser = id;
  return id;
}

const ARM = "https://management.azure.com";

/**
 * Tenant-wide eligible-roles endpoint. No subscription id needed: `asTarget()` resolves
 * across the whole tenant (verified), so a load is a single `az rest` call.
 */
export const ELIGIBLE_URL = `${ARM}/providers/Microsoft.Authorization/roleEligibilityScheduleInstances?api-version=2020-10-01&$filter=asTarget()`;

/** Tenant-wide pending-approvals endpoint (`asApprover()`), analogous to {@link ELIGIBLE_URL}. */
export const APPROVER_URL = `${ARM}/providers/Microsoft.Authorization/roleAssignmentScheduleRequests?api-version=2020-10-01&$filter=asApprover()`;

// ---------------------------------------------------------------------------
// Boundary schemas — parse the untrusted `az rest` JSON into domain types. Unknown keys
// are stripped; everything the ARM API may omit is optional. Parse, don't validate.
// ---------------------------------------------------------------------------

// Structural fields (name, status, roleDefinitionId, scope, and the expanded principal/
// role/scope) are always present on these endpoints, so they're required — no downstream
// `?? ""` guards. Only genuinely-absent-sometimes fields are optional; the friendly role
// name defaults in-schema. Illegal (empty) states are unrepresentable, not patched over.
const InstanceSchema = z.object({
  name: z.string(),
  properties: z.object({
    status: z.string(),
    roleDefinitionId: z.string(),
    scope: z.string(),
    approvalId: z.string().optional(),
    principalId: z.string().optional(),
    memberType: z.string().optional(),
    justification: z.string().optional(),
    createdOn: z.string().optional(),
    expandedProperties: z.object({
      principal: z.object({
        displayName: z.string().optional(),
        email: z.string().optional(),
      }),
      roleDefinition: z.object({ displayName: z.string().default("Role") }),
      scope: z.object({ displayName: z.string().optional() }),
    }),
  }),
});

const StageListSchema = z.object({
  value: z
    .array(
      z.object({
        name: z.string(),
        properties: z.object({ status: z.string() }),
      }),
    )
    .default([]),
});

// ---------------------------------------------------------------------------
// Eligible roles (self-activation)
// ---------------------------------------------------------------------------

/** An Azure resource role the signed-in user is eligible to self-activate. */
export type EligibleRole = {
  /** Stable de-dup key (`roleDefinitionId|scope`). */
  readonly key: string;
  readonly roleName: string;
  readonly scopeName: string;
  /** ARM scope id, e.g. `/subscriptions/<id>`. */
  readonly scope: string;
  readonly roleDefinitionId: string;
  /** How the eligibility is held — `Direct`, `Group`, etc. Absent for some assignments. */
  readonly memberType?: string;
};

/** Maps one ARM eligibility instance to an {@link EligibleRole} (wire → domain). */
const EligibleRoleSchema = InstanceSchema.transform((i): EligibleRole => {
  const { properties: p } = i;
  const ep = p.expandedProperties;
  return {
    key: `${p.roleDefinitionId}|${p.scope}`,
    roleName: ep.roleDefinition.displayName,
    scopeName: ep.scope.displayName ?? p.scope,
    scope: p.scope,
    roleDefinitionId: p.roleDefinitionId,
    memberType: p.memberType,
  };
});

const EligibleListSchema = z.object({
  value: z.array(EligibleRoleSchema).default([]),
});

/**
 * Parse `az rest` stdout for {@link ELIGIBLE_URL} into deduped, scope-filtered, sorted roles.
 *
 * The schema does the wire → domain mapping; dedup, the preference-driven scope filter, and
 * sorting stay here (they depend on {@link prefs} and are view concerns, not boundary parsing).
 *
 * @param stdout - Raw stdout from the `az rest` GET (may be empty).
 * @returns The eligible roles, sorted by role name.
 */
export function parseEligibleRoles(
  stdout: string,
): ReadonlyArray<EligibleRole> {
  const { value } = EligibleListSchema.parse(stdout ? JSON.parse(stdout) : {});
  const scopeFilter = prefs().scope.toLowerCase();
  const unique = new Map(
    value.map((role): [string, EligibleRole] => [role.key, role]),
  );
  return [...unique.values()]
    .filter(
      (role) =>
        !scopeFilter ||
        `${role.scopeName} ${role.scope}`.toLowerCase().includes(scopeFilter),
    )
    .sort((a, b) => a.roleName.localeCompare(b.roleName));
}

/**
 * Self-activate an eligible role for the given duration (PIM `SelfActivate` request).
 * Rejects on failure — see the ERRORS note above.
 *
 * @param role - The eligible role to activate.
 * @param justification - Business justification recorded on Azure.
 * @param duration - ISO 8601 duration, e.g. `PT8H`.
 */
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

/** An activation request from another user that is pending the signed-in user's approval. */
export type PendingRequest = {
  /** The bare approval id (last path segment) used to fetch/patch approval stages. */
  readonly approvalId: string;
  readonly requestor: string;
  readonly requestorEmail?: string;
  readonly roleName: string;
  readonly scopeName: string;
  /** The requester's stated justification, if any. */
  readonly justification?: string;
  /** ISO 8601 creation timestamp, if present. */
  readonly createdOn?: string;
  readonly status: string;
};

/**
 * Maps one ARM schedule-request to a {@link PendingRequest}, or `null` when it isn't awaiting
 * the signed-in user's approval (status not `PendingApproval*`). Wire → domain.
 */
const PendingRequestSchema = InstanceSchema.transform(
  (i): PendingRequest | null => {
    const { properties: p } = i;
    if (!p.status.startsWith("PendingApproval")) return null;
    const ep = p.expandedProperties;
    return {
      // ARM returns approvalId as a full resource path; we want the bare id for URL building.
      approvalId: lastSegment(p.approvalId ?? i.name),
      requestor: ep.principal.displayName ?? p.principalId ?? "Unknown",
      requestorEmail: ep.principal.email,
      roleName: ep.roleDefinition.displayName,
      scopeName: ep.scope.displayName ?? p.scope,
      justification: p.justification,
      createdOn: p.createdOn,
      status: p.status,
    };
  },
);

const PendingListSchema = z.object({
  value: z.array(PendingRequestSchema).default([]),
});

/**
 * Parse `az rest` stdout for {@link APPROVER_URL} into the requests pending your approval.
 *
 * The schema does the wire → domain mapping and drops non-`PendingApproval` rows (to `null`);
 * the preference-driven scope filter and oldest-first sort stay here as view concerns.
 *
 * @param stdout - Raw stdout from the `az rest` GET (may be empty).
 * @returns The pending requests, oldest first.
 */
export function parsePendingApprovals(
  stdout: string,
): ReadonlyArray<PendingRequest> {
  const { value } = PendingListSchema.parse(stdout ? JSON.parse(stdout) : {});
  const scopeFilter = prefs().scope.toLowerCase();
  return value
    .filter((r): r is PendingRequest => r !== null)
    .filter(
      (r) => !scopeFilter || r.scopeName.toLowerCase().includes(scopeFilter),
    )
    .sort((a, b) => (a.createdOn ?? "").localeCompare(b.createdOn ?? ""));
}

/**
 * Approve or deny a pending request by patching its actionable approval stage.
 * Rejects on failure — see the ERRORS note above.
 *
 * @param approvalId - The approval id from {@link PendingRequest.approvalId}.
 * @param result - `Approve` or `Deny`.
 * @param justification - Business justification recorded on Azure.
 */
export async function decideApproval(
  approvalId: string,
  result: "Approve" | "Deny",
  justification: string,
): Promise<void> {
  const stagesUrl = `${ARM}/providers/Microsoft.Authorization/roleAssignmentApprovals/${approvalId}/stages?api-version=2021-01-01-preview`;
  const { value: stages } = StageListSchema.parse(
    (await azRest("GET", stagesUrl)) ?? {},
  );
  const stage =
    stages.find((s) => s.properties.status !== "Completed") ?? stages[0];
  if (!stage) {
    throw new Error(
      "No actionable approval stage found — the request may have already been resolved.",
    );
  }
  const patchUrl = `${ARM}/providers/Microsoft.Authorization/roleAssignmentApprovals/${approvalId}/stages/${stage.name}?api-version=2021-01-01-preview`;
  await azRest("PATCH", patchUrl, {
    properties: { reviewResult: result, justification },
  });
}
