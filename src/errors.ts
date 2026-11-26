import { z } from "zod";

/** Every way a PIM call can fail that the UI handles differently. */
export type PimErrorKind =
  | "NotSignedIn"
  | "MfaRequired"
  | "AzNotFound"
  | "Timeout"
  | "Offline"
  | "Throttled"
  | "Forbidden"
  | "AlreadyActive"
  | "PolicyViolation"
  | "Unknown";

/** A classified failure. Build one with {@link toPimError}. */
export class PimError extends Error {
  override readonly name = "PimError";
  /** The server's own explanation, when it gave one. */
  readonly detail?: string;
  /** HTTP status of a failed ARM call. */
  readonly status?: number;
  /** ARM error code, e.g. `RoleAssignmentExists`. */
  readonly code?: string;

  constructor(
    readonly kind: PimErrorKind,
    message: string,
    extra: { detail?: string; status?: number; code?: string } = {},
  ) {
    super(message);
    this.detail = extra.detail;
    this.status = extra.status;
    this.code = extra.code;
  }
}

/** What the user can do about a failure. `login` carries the command to copy. */
export type Recovery =
  | { readonly action: "retry" }
  | { readonly action: "login"; readonly command: string }
  | { readonly action: "preferences" }
  | { readonly action: "portal" };

type Presentation = {
  /** Omit to use the caller's title, which names what failed. */
  readonly title?: string;
  /** Fixed guidance. Omit to show the server's own message instead. */
  readonly hint?: string;
  readonly recovery: Recovery;
};

const RETRY: Recovery = { action: "retry" };
const PORTAL: Recovery = { action: "portal" };

const PRESENTATION: Record<PimErrorKind, Presentation> = {
  NotSignedIn: {
    title: "Not signed in to Azure",
    hint: "Run `az login` in a terminal, then retry.",
    recovery: { action: "login", command: "az login" },
  },
  MfaRequired: {
    title: "Multi-factor sign-in required",
    hint: "Sign in again with MFA, then retry.",
    recovery: {
      action: "login",
      command: "az login --scope https://management.azure.com/.default",
    },
  },
  AzNotFound: {
    title: "Azure CLI not found",
    hint: "Install the Azure CLI or set “Azure CLI Path” in the extension preferences.",
    recovery: { action: "preferences" },
  },
  Timeout: {
    title: "Azure took too long to respond",
    hint: "Check your connection, then retry.",
    recovery: RETRY,
  },
  Offline: {
    title: "Can't reach Azure",
    hint: "You seem to be offline. Check your connection, then retry.",
    recovery: RETRY,
  },
  Throttled: {
    title: "Azure is throttling requests",
    hint: "Wait a moment, then retry.",
    recovery: RETRY,
  },
  Forbidden: {
    title: "Not authorized",
    hint: "Your account lacks permission for this. Check your roles in the PIM portal.",
    recovery: PORTAL,
  },
  AlreadyActive: {
    title: "Role already active",
    hint: "This role is already active for you.",
    recovery: RETRY,
  },
  PolicyViolation: { title: "Blocked by PIM policy", recovery: PORTAL },
  Unknown: { recovery: RETRY },
};

/** Everything a thrown value tells us, flattened so the rules stay one-liners. */
type Evidence = {
  /** stderr, message and server message joined, for pattern rules. */
  readonly text: string;
  /** Node system error code (`ENOENT`, `ECONNREFUSED`, …), also from `cause`. */
  readonly errno?: string;
  readonly name?: string;
  /** execFile killed the child, which it does on timeout. */
  readonly killed: boolean;
  readonly status?: number;
  readonly code?: string;
  readonly detail?: string;
};

const OFFLINE_ERRNOS = new Set([
  "ENOTFOUND",
  "ECONNREFUSED",
  "ENETUNREACH",
  "EAI_AGAIN",
]);

// First match wins. MFA precedes NotSignedIn because az's MFA stderr also says "az login",
// and precedes PolicyViolation because MfaRule arrives as a PolicyValidationFailed message.
// AADSTS codes: learn.microsoft.com/entra/identity-platform/reference-error-codes.
// PIM codes: learn.microsoft.com/rest/api/authorization/includes/privileged-role-common-errors;
// ActiveDurationTooShort is quoted in github.com/Azure/azure-rest-api-specs/issues/24242.
const RULES: ReadonlyArray<readonly [PimErrorKind, (e: Evidence) => boolean]> =
  [
    ["AzNotFound", (e) => e.errno === "ENOENT"],
    [
      "Timeout",
      (e) =>
        e.killed ||
        e.errno === "ETIMEDOUT" ||
        e.name === "TimeoutError" ||
        e.name === "AbortError",
    ],
    [
      "Offline",
      (e) => OFFLINE_ERRNOS.has(e.errno ?? "") || /fetch failed/i.test(e.text),
    ],
    [
      "MfaRequired",
      (e) =>
        /AADSTS(50076|50078|50079|50158)\b|interaction_required|multi-?factor|claims[- ]challenge|MfaRule/i.test(
          e.text,
        ),
    ],
    [
      "NotSignedIn",
      (e) =>
        e.status === 401 ||
        /az login|Please run|AADSTS(700082|50173|70043|50133)\b|refresh token has expired|No subscription found/i.test(
          e.text,
        ),
    ],
    ["Throttled", (e) => e.status === 429],
    ["AlreadyActive", (e) => e.code === "RoleAssignmentExists"],
    [
      "PolicyViolation",
      (e) => /PolicyValidationFailed|ActiveDurationTooShort/.test(e.code ?? ""),
    ],
    ["Forbidden", (e) => e.status === 403 || e.code === "AuthorizationFailed"],
  ];

// ARM's envelope, and the bare shape the PIM backend itself returns for some failures.
const ErrorBody = z.union([
  z
    .object({
      error: z.object({
        code: z.string().optional(),
        message: z.string().optional(),
      }),
    })
    .transform(({ error }) => ({ code: error.code, detail: error.message })),
  z
    .object({ ErrorCode: z.string().optional(), Message: z.string() })
    .transform((b) => ({ code: b.ErrorCode, detail: b.Message })),
]);

// A trimmed, non-empty string, or `undefined` for anything else.
const text = z.string().trim().min(1).optional().catch(undefined);

/** The fields of a thrown value we classify on. Unknown and malformed fields drop out. */
const ThrownSchema = z.object({
  status: z.number().optional().catch(undefined),
  body: text,
  code: text,
  stderr: text,
  message: text,
  name: text,
  killed: z.boolean().optional().catch(undefined),
  cause: z.object({ code: text }).optional().catch(undefined),
});

type BodyFacts = { readonly code?: string; readonly detail?: string };

function parseBody(body: string): BodyFacts {
  try {
    const parsed = ErrorBody.safeParse(JSON.parse(body));
    if (parsed.success) {
      return parsed.data;
    }
  } catch {
    // Not JSON: fall through to the raw text.
  }
  return { detail: body };
}

function gather(e: unknown): Evidence {
  const parsed = ThrownSchema.safeParse(e);
  if (!parsed.success) {
    return { text: String(e), killed: false };
  }
  const t = parsed.data;
  const fromBody = t.body ? parseBody(t.body) : {};
  const parts = [t.stderr, t.message, fromBody.code, fromBody.detail];
  return {
    text: parts.filter(Boolean).join("\n") || String(e),
    errno: t.code ?? t.cause?.code,
    name: t.name,
    killed: t.killed === true,
    status: t.status,
    ...fromBody,
  };
}

const firstLines = (text: string) => text.split("\n").slice(0, 3).join("\n");

/**
 * Classify any thrown value into a {@link PimError}. Understands execFile errors (`code`,
 * `killed`, `stderr`), fetch rejections (`TypeError` with a `cause`, `TimeoutError`), and
 * failed ARM responses passed as `{ status, body }` where `body` is the raw response text.
 *
 * @param e - The thrown value.
 * @returns The same value if it already is a {@link PimError}, otherwise a classified one.
 */
export function toPimError(e: unknown): PimError {
  if (e instanceof PimError) {
    return e;
  }
  const evidence = gather(e);
  const kind = RULES.find(([, matches]) => matches(evidence))?.[0] ?? "Unknown";
  return new PimError(kind, firstLines(evidence.text), {
    detail: evidence.detail && firstLines(evidence.detail),
    status: evidence.status,
    code: evidence.code,
  });
}

/** A failure ready to show: a short title, one line of guidance, and the recovery. */
export type ErrorDescription = {
  readonly kind: PimErrorKind;
  readonly title: string;
  readonly message: string;
  readonly recovery: Recovery;
};

/**
 * Classify a thrown value and look up how to present it.
 *
 * @param e - The thrown value.
 * @param fallbackTitle - Names what failed, used when the kind has no title of its own.
 * @returns Title, guidance and recovery for the failure.
 */
export function describeError(
  e: unknown,
  fallbackTitle = "Something went wrong",
): ErrorDescription {
  const error = toPimError(e);
  const { title, hint, recovery } = PRESENTATION[error.kind];
  return {
    kind: error.kind,
    title: title ?? fallbackTitle,
    message: hint ?? error.detail ?? error.message,
    recovery,
  };
}
