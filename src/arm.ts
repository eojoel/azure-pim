import { execFile } from "child_process";
import { promisify } from "util";
import { existsSync } from "fs";
import { homedir } from "os";
import { getPreferenceValues, LocalStorage } from "@raycast/api";
import { z } from "zod";
import { toPimError } from "./errors";

const pexecFile = promisify(execFile);

/** Azure Resource Manager base URL. */
export const ARM = "https://management.azure.com";

let resolvedAz: string | undefined;

/**
 * Resolve the `az` binary once per process: the "Azure CLI Path" preference as given, else
 * the first common install location that exists, else a bare `az` resolved via PATH.
 */
function azPath(): string {
  // The generated Preferences type claims a string, but an empty textfield is undefined.
  resolvedAz ??=
    getPreferenceValues<{ azPath?: string }>().azPath?.trim() ||
    [
      "/opt/homebrew/bin/az",
      "/usr/local/bin/az",
      `${homedir()}/.local/share/mise/shims/az`,
      `${homedir()}/.local/bin/az`,
    ].find((c) => existsSync(c)) ||
    "az";
  return resolvedAz;
}

/** An ARM access token plus the signed-in user's object id from its claims. */
type Token = {
  readonly accessToken: string;
  /** Epoch milliseconds. */
  readonly expiresOn: number;
  readonly oid: string;
};

const TokenSchema = z.object({
  accessToken: z.string().min(1),
  expiresOn: z.number(),
  oid: z.string().min(1),
});

// `expires_on` (epoch seconds) exists since az 2.54; older releases only print local time.
const AzTokenOutput = z.object({
  accessToken: z.string().min(1),
  expiresOn: z.string().optional(),
  expires_on: z.number().optional(),
});

const JwtClaims = z.object({ oid: z.string().min(1) });

const TOKEN_KEY = "arm-token";
const EXPIRY_MARGIN_MS = 5 * 60_000;

let memo: Token | undefined;
let inflight: Promise<Token> | undefined;

const usable = (t: Token | undefined, rejected?: string): t is Token =>
  !!t &&
  t.accessToken !== rejected &&
  t.expiresOn - EXPIRY_MARGIN_MS > Date.now();

function parseJson(text: string | undefined): unknown {
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

async function tokenFromAz(): Promise<Token> {
  let stdout: string;
  try {
    ({ stdout } = await pexecFile(
      azPath(),
      [
        "account",
        "get-access-token",
        "--resource",
        ARM,
        "-o",
        "json",
        "--only-show-errors",
      ],
      { timeout: 20_000 },
    ));
  } catch (e) {
    throw toPimError(e);
  }
  const out = AzTokenOutput.parse(JSON.parse(stdout));
  const payload = out.accessToken.split(".")[1] ?? "";
  const { oid } = JwtClaims.parse(
    JSON.parse(Buffer.from(payload, "base64url").toString("utf8")),
  );
  const expiresOn = out.expires_on
    ? out.expires_on * 1000
    : new Date(out.expiresOn ?? 0).getTime();
  return { accessToken: out.accessToken, expiresOn, oid };
}

async function loadToken(rejected?: string): Promise<Token> {
  const stored = TokenSchema.safeParse(
    parseJson(await LocalStorage.getItem<string>(TOKEN_KEY)),
  );
  if (stored.success && usable(stored.data, rejected)) return stored.data;
  const fresh = await tokenFromAz();
  await LocalStorage.setItem(TOKEN_KEY, JSON.stringify(fresh));
  return fresh;
}

/**
 * A usable ARM token: from memory, then LocalStorage, then `az`. Concurrent callers share one
 * fetch. Pass the token the server just rejected to skip it.
 */
async function token(rejected?: string): Promise<Token> {
  if (usable(memo, rejected)) return memo;
  inflight ??= loadToken(rejected).finally(() => {
    inflight = undefined;
  });
  memo = await inflight;
  return memo;
}

/**
 * The signed-in user's object id, read from the cached ARM token's `oid` claim.
 *
 * @returns The principal id used to self-activate roles.
 */
export async function signedInPrincipalId(): Promise<string> {
  return (await token()).oid;
}

/**
 * Call ARM with the user's `az` identity. A 401 refreshes the token and retries once.
 *
 * @param method - HTTP method.
 * @param pathOrUrl - An absolute URL (e.g. a `nextLink`) or a path appended to {@link ARM}.
 * @param body - JSON request body, if any.
 * @returns The parsed JSON response, or `null` for an empty body.
 * @throws {PimError} Classified failure for transport errors and non-2xx responses.
 */
export async function armRequest(
  method: "GET" | "PUT" | "PATCH",
  pathOrUrl: string,
  body?: unknown,
): Promise<unknown> {
  const url = pathOrUrl.startsWith("https://")
    ? pathOrUrl
    : `${ARM}${pathOrUrl}`;
  const send = (t: Token) =>
    fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${t.accessToken}`,
        "Content-Type": "application/json",
        // fetch defaults to `Accept-Language: *`, which the PIM backend rejects with
        // CultureNotFoundException.
        "Accept-Language": "en-US",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      // asTarget() assignment listings regularly take several seconds.
      signal: AbortSignal.timeout(30_000),
    });
  try {
    let auth = await token();
    let res = await send(auth);
    if (res.status === 401) {
      auth = await token(auth.accessToken);
      res = await send(auth);
    }
    const text = await res.text();
    if (!res.ok) throw toPimError({ status: res.status, body: text });
    return text ? JSON.parse(text) : null;
  } catch (e) {
    throw toPimError(e);
  }
}

const PageSchema = z.object({
  value: z.array(z.unknown()).default([]),
  // The approval-stages endpoint sends `"nextLink": null` on its last page.
  nextLink: z.string().nullish(),
});

/**
 * GET an ARM collection and follow its `nextLink` pages.
 *
 * @param pathOrUrl - The collection URL or path.
 * @returns Every raw item across all pages, unparsed.
 */
export async function armList(pathOrUrl: string): Promise<unknown[]> {
  const items: unknown[] = [];
  for (let next: string | null | undefined = pathOrUrl; next;) {
    const page = PageSchema.parse((await armRequest("GET", next)) ?? {});
    items.push(...page.value);
    next = page.nextLink;
  }
  return items;
}
