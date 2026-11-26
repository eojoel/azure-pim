import { randomUUID } from "node:crypto";
import { Color, getPreferenceValues, Icon } from "@raycast/api";
import type { Image } from "@raycast/api";
import type { MutatePromise } from "@raycast/utils";
import { z } from "zod";
import { armList, armRequest, signedInPrincipalId } from "./arm";
import { toPimError } from "./errors";

// Not typed via the generated `Preferences`, which lies (an empty optional textfield is
// `undefined` at runtime, not a `string`) and only exists after `ray build`. Parse it into
// a guaranteed shape — trimmed, with defaults for the two settings that must have a
// value — so callers never guard.
const emptyOr = (fallback: string) =>
  z
    .string()
    .trim()
    .optional()
    .transform((s) => s || fallback);

const PreferencesSchema = z.object({
  justification: emptyOr("Reviewed via Raycast"),
  activationDuration: emptyOr("PT8H"),
  scope: emptyOr(""),
});

/**
 * Read and normalize the extension preferences into a guaranteed, trimmed shape.
 *
 * @returns The preference values with defaults applied.
 */
export function prefs(): z.infer<typeof PreferencesSchema> {
  return PreferencesSchema.parse(getPreferenceValues());
}

const AUTHZ = "/providers/Microsoft.Authorization";

// Tenant-wide: `asTarget()` / `asApprover()` resolve across every subscription (verified),
// so each load is a single collection GET.
const ELIGIBLE_PATH = `${AUTHZ}/roleEligibilityScheduleInstances?api-version=2020-10-01&$filter=asTarget()`;
const ACTIVE_PATH = `${AUTHZ}/roleAssignmentScheduleInstances?api-version=2020-10-01&$filter=asTarget()`;
const AWAITING_APPROVAL_PATH = `${AUTHZ}/roleAssignmentScheduleRequests?api-version=2020-10-01&$filter=asTarget()%20and%20status%20eq%20'PendingApproval'`;
const APPROVER_PATH = `${AUTHZ}/roleAssignmentScheduleRequests?api-version=2020-10-01&$filter=asApprover()`;

/** The bare id (last path segment) of an ARM resource id; returns the input if it has none. */
function lastSegment(id: string): string {
  return id.split("/").pop() || id;
}

/**
 * The join key between eligibilities, assignments and requests. Endpoints disagree on the
 * role definition id's prefix and on casing, so only the bare GUID and the scope count.
 */
function roleKey(roleDefinitionId: string, scope: string): string {
  return `${lastSegment(roleDefinitionId).toLowerCase()}|${scope.toLowerCase()}`;
}

/** Parse list items one by one, so one malformed item can't hide the rest. */
function parseEach<T>(
  schema: z.ZodType<T>,
  items: Array<unknown>,
  what: string,
): Array<T> {
  return items.flatMap((item) => {
    const parsed = schema.safeParse(item);
    if (parsed.success) {
      return [parsed.data];
    }
    // oxlint-disable-next-line no-console -- a dropped item must leave a trace in the logs
    console.warn(`Skipping malformed ${what}:`, z.prettifyError(parsed.error));
    return [];
  });
}

// ---------------------------------------------------------------------------
// Boundary schemas — parse the untrusted ARM JSON into domain types. Unknown keys
// are stripped; everything the ARM API may omit is optional. Parse, don't validate.
// ---------------------------------------------------------------------------

// Structural fields (name, status, roleDefinitionId, scope, and the expanded principal/
// role/scope) are always present on these endpoints, so they're required — no downstream
// `?? ""` guards. Only genuinely-absent-sometimes fields are optional; the friendly role
// name defaults in-schema. Illegal (empty) states are unrepresentable, not patched over.
// ARM sends `null` (not absent) for unset fields, so optional strings accept both and
// normalize to `undefined`.
const optional = z
  .string()
  .nullish()
  .transform((s) => s ?? undefined);

const InstanceSchema = z.object({
  name: z.string(),
  properties: z.object({
    status: z.string(),
    roleDefinitionId: z.string(),
    scope: z.string(),
    approvalId: optional,
    principalId: optional,
    memberType: optional,
    justification: optional,
    createdOn: optional,
    expandedProperties: z.object({
      principal: z.object({ displayName: optional, email: optional }),
      roleDefinition: z.object({
        displayName: z
          .string()
          .nullish()
          .transform((s) => s ?? "Role"),
      }),
      scope: z.object({ displayName: optional }),
    }),
  }),
});

const StageSchema = z.object({
  name: z.string(),
  properties: z.object({ status: z.string() }),
});

// ---------------------------------------------------------------------------
// Eligible roles and their activation state (self-activation)
// ---------------------------------------------------------------------------

/** An Azure resource role the signed-in user is eligible to self-activate. */
export type EligibleRole = {
  /** Join and de-dup key, see {@link roleKey}. */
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
    key: roleKey(p.roleDefinitionId, p.scope),
    roleName: ep.roleDefinition.displayName,
    scopeName: ep.scope.displayName ?? p.scope,
    scope: p.scope,
    roleDefinitionId: p.roleDefinitionId,
    memberType: p.memberType,
  };
});

/**
 * Load the roles you can self-activate, deduped, filtered by the scope preference, and
 * sorted by role name.
 *
 * @returns The eligible roles.
 */
export async function loadEligible(): Promise<ReadonlyArray<EligibleRole>> {
  const roles = parseEach(
    EligibleRoleSchema,
    await armList(ELIGIBLE_PATH),
    "eligible role",
  );
  const scopeFilter = prefs().scope.toLowerCase();
  const unique = new Map(
    roles.map((role): [string, EligibleRole] => [role.key, role]),
  );
  return [...unique.values()]
    .filter(
      (role) =>
        !scopeFilter ||
        `${role.scopeName} ${role.scope}`.toLowerCase().includes(scopeFilter),
    )
    .sort((a, b) => a.roleName.localeCompare(b.roleName));
}

/** Where a role stands for the signed-in user. */
export type Activation =
  | { readonly state: "inactive" }
  | { readonly state: "activating" }
  | { readonly state: "pendingApproval" }
  | {
      readonly state: "active";
      /** Absent for a permanent assignment. */
      readonly until?: Date;
    };

/** Activation state per {@link EligibleRole.key}. A missing key means inactive. */
export type Activations = Readonly<Record<string, Activation>>;

const ActiveAssignmentSchema = z
  .object({
    properties: z.object({
      roleDefinitionId: z.string(),
      scope: z.string(),
      endDateTime: z.string().nullish(),
    }),
  })
  .transform(({ properties: p }): [string, Activation] => [
    roleKey(p.roleDefinitionId, p.scope),
    {
      state: "active",
      until: p.endDateTime ? new Date(p.endDateTime) : undefined,
    },
  ]);

const AwaitingApprovalSchema = z
  .object({
    properties: z.object({ roleDefinitionId: z.string(), scope: z.string() }),
  })
  .transform(({ properties: p }): [string, Activation] => [
    roleKey(p.roleDefinitionId, p.scope),
    { state: "pendingApproval" },
  ]);

/**
 * Load your active role assignments and your own activation requests awaiting approval.
 *
 * @returns Activation state keyed like {@link EligibleRole.key}.
 */
export async function loadActive(): Promise<Activations> {
  const [assignments, awaiting] = await Promise.all([
    armList(ACTIVE_PATH),
    armList(AWAITING_APPROVAL_PATH),
  ]);
  return Object.fromEntries([
    ...parseEach(AwaitingApprovalSchema, awaiting, "activation request"),
    ...parseEach(ActiveAssignmentSchema, assignments, "role assignment"),
  ]);
}

const INACTIVE: Activation = { state: "inactive" };

/**
 * The activation state of one role. A cached assignment past its end counts as inactive.
 *
 * @param activations - Loaded activation state, if any yet.
 * @param role - The role to look up.
 * @returns The role's activation state.
 */
export function activationOf(
  activations: Activations | undefined,
  role: EligibleRole,
): Activation {
  const activation = activations?.[role.key] ?? INACTIVE;
  const expired =
    activation.state === "active" &&
    !!activation.until &&
    activation.until.getTime() <= Date.now();
  return expired ? INACTIVE : activation;
}

/** Row icon per activation state, shared by the list and the menu bar. */
export const ACTIVATION_ICON: Record<Activation["state"], Image.ImageLike> = {
  inactive: { source: Icon.Lock, tintColor: Color.Blue },
  activating: { source: Icon.CircleProgress, tintColor: Color.Yellow },
  pendingApproval: { source: Icon.Clock, tintColor: Color.Orange },
  active: { source: Icon.CheckCircle, tintColor: Color.Green },
};

/**
 * Format an activation state as a short status label.
 *
 * @param activation - The state to label.
 * @returns The label, or `undefined` for an inactive role.
 */
export function activationLabel(activation: Activation): string | undefined {
  switch (activation.state) {
    case "inactive":
      return undefined;
    case "activating":
      return "Activating…";
    case "pendingApproval":
      return "Awaiting approval";
    case "active":
      return activation.until
        ? `Active until ${formatTime(activation.until)}`
        : "Active";
  }
}

function formatTime(date: Date): string {
  return date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
}

const DURATION = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/;

/** Add an ISO 8601 duration made of days, hours, minutes and seconds. */
function addDuration(start: Date, iso: string): Date | undefined {
  const match = DURATION.exec(iso);
  if (!match) {
    return undefined;
  }
  const [d = 0, h = 0, m = 0, s = 0] = match
    .slice(1)
    .map((part) => Number(part ?? 0));
  return new Date(start.getTime() + (((d * 24 + h) * 60 + m) * 60 + s) * 1000);
}

/** What a self-activation request led to. */
export type ActivationOutcome =
  | { readonly kind: "activated"; readonly until?: Date }
  | { readonly kind: "pendingApproval" }
  | { readonly kind: "alreadyActive" };

// The request is accepted once ARM answers 2xx, so an unreadable status must not fail it.
const ScheduleRequestResponseSchema = z
  .object({ properties: z.object({ status: z.string() }) })
  .optional()
  .catch(undefined);

/**
 * Self-activate an eligible role for the given duration (PIM `SelfActivate` request).
 * An existing assignment counts as success.
 */
async function activateRole(
  role: EligibleRole,
  justification: string,
  duration: string,
): Promise<ActivationOutcome> {
  const principalId = await signedInPrincipalId();
  const path = `${role.scope}${AUTHZ}/roleAssignmentScheduleRequests/${randomUUID()}?api-version=2020-10-01`;
  let status: string | undefined;
  try {
    const response = await armRequest(
      ScheduleRequestResponseSchema,
      "PUT",
      path,
      {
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
      },
    );
    status = response?.properties.status;
  } catch (error) {
    if (toPimError(error).kind === "AlreadyActive") {
      return { kind: "alreadyActive" };
    }
    throw error;
  }
  return /^Pending(Approval|AdminDecision)/.test(status ?? "")
    ? { kind: "pendingApproval" }
    : { kind: "activated", until: addDuration(new Date(), duration) };
}

/**
 * Describe an activation outcome in one line.
 *
 * @param role - The role that was activated.
 * @param outcome - What {@link activateOptimistically} returned.
 * @returns A short success message.
 */
export function activationMessage(
  role: EligibleRole,
  outcome: ActivationOutcome,
): string {
  switch (outcome.kind) {
    case "activated":
      return outcome.until
        ? `Activated ${role.roleName} until ${formatTime(outcome.until)}`
        : `Activated ${role.roleName}`;
    case "pendingApproval":
      return `Requested ${role.roleName}, awaiting approval`;
    case "alreadyActive":
      return `${role.roleName} is already active`;
  }
}

function withActivation(
  activations: Activations | undefined,
  key: string,
  activation: Activation,
) {
  return { ...activations, [key]: activation };
}

/**
 * Activate a role through the `mutate` of the hook that holds {@link loadActive}'s data:
 * the row shows as activating at once, then as the outcome. A failure rolls the row back
 * and rethrows. Only an already-active outcome revalidates, to learn the real end time.
 *
 * The outcome is written in a second `mutate` because a load already in flight when the
 * user clicked lands without the optimistic row, and ARM lists a fresh assignment late.
 *
 * @param mutate - The `mutate` returned by the activations hook.
 * @param role - The role to activate.
 * @returns What the activation led to.
 */
export async function activateOptimistically(
  mutate: MutatePromise<
    Activations | undefined,
    Activations | undefined,
    ActivationOutcome
  >,
  role: EligibleRole,
): Promise<ActivationOutcome> {
  const { justification, activationDuration } = prefs();
  const outcome = await mutate(
    activateRole(role, justification, activationDuration),
    {
      optimisticUpdate: (current) =>
        withActivation(current, role.key, { state: "activating" }),
      shouldRevalidateAfter: false,
    },
  );
  const after: Activation =
    outcome.kind === "pendingApproval"
      ? { state: "pendingApproval" }
      : {
          state: "active",
          until: outcome.kind === "activated" ? outcome.until : undefined,
        };
  await mutate(undefined, {
    optimisticUpdate: (current) => withActivation(current, role.key, after),
    shouldRevalidateAfter: outcome.kind === "alreadyActive",
  });
  return outcome;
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
    if (!p.status.startsWith("PendingApproval")) {
      return null;
    }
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

/**
 * Load the requests pending your approval, filtered by the scope preference, oldest first.
 *
 * @returns The pending requests.
 */
export async function loadPending(): Promise<ReadonlyArray<PendingRequest>> {
  const requests = parseEach(
    PendingRequestSchema,
    await armList(APPROVER_PATH),
    "approval request",
  );
  const scopeFilter = prefs().scope.toLowerCase();
  return requests
    .filter((r): r is PendingRequest => r !== null)
    .filter(
      (r) => !scopeFilter || r.scopeName.toLowerCase().includes(scopeFilter),
    )
    .sort((a, b) => (a.createdOn ?? "").localeCompare(b.createdOn ?? ""));
}

/** Whether your decision was recorded, or another approver got there first. */
export type DecisionOutcome = "decided" | "alreadyResolved";

/** Approve or deny a pending request by patching its open approval stage. */
async function decideApproval(
  approvalId: string,
  result: "Approve" | "Deny",
  justification: string,
): Promise<DecisionOutcome> {
  const approval = `${AUTHZ}/roleAssignmentApprovals/${approvalId}`;
  let stages: Array<unknown>;
  try {
    stages = await armList(`${approval}/stages?api-version=2021-01-01-preview`);
  } catch (error) {
    if (toPimError(error).status === 404) {
      return "alreadyResolved";
    }
    throw error;
  }
  const open = parseEach(StageSchema, stages, "approval stage").find(
    (s) => s.properties.status !== "Completed",
  );
  if (!open) {
    return "alreadyResolved";
  }
  await armRequest(
    z.unknown(),
    "PATCH",
    `${approval}/stages/${open.name}?api-version=2021-01-01-preview`,
    { properties: { reviewResult: result, justification } },
  );
  return "decided";
}

/**
 * Approve or deny through the `mutate` of the hook that holds {@link loadPending}'s data.
 * The row disappears at once and stays gone when another approver already resolved it; a
 * failure brings it back and rethrows. The removal is applied twice for the same reason as
 * in {@link activateOptimistically}.
 *
 * @param mutate - The `mutate` returned by the pending-requests hook.
 * @param request - The request to decide.
 * @param result - `Approve` or `Deny`.
 * @returns Whether your decision was recorded or someone else's already was.
 */
export async function decideOptimistically(
  mutate: MutatePromise<
    ReadonlyArray<PendingRequest> | undefined,
    ReadonlyArray<PendingRequest> | undefined,
    DecisionOutcome
  >,
  request: PendingRequest,
  result: "Approve" | "Deny",
): Promise<DecisionOutcome> {
  const without = (current: ReadonlyArray<PendingRequest> | undefined) =>
    (current ?? []).filter((r) => r.approvalId !== request.approvalId);
  const outcome = await mutate(
    decideApproval(request.approvalId, result, prefs().justification),
    { optimisticUpdate: without, shouldRevalidateAfter: false },
  );
  await mutate(undefined, {
    optimisticUpdate: without,
    shouldRevalidateAfter: false,
  });
  return outcome;
}
