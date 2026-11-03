import { showHUD, showToast, Toast } from "@raycast/api";
import { describeError } from "./errors";

/**
 * Extract a display message from an unknown thrown value.
 *
 * @param e - The thrown value.
 * @returns The classified, user-facing message.
 */
export function errorMessage(e: unknown): string {
  return describeError(e).message;
}

/** Titles for the three states of a toast-wrapped mutation. */
export type ToastLabels = {
  readonly pending: string;
  readonly success: string;
  readonly failure: string;
};

/**
 * Run an async mutation behind a single animated → success/failure toast.
 *
 * @param labels - Titles for the pending, success, and failure states.
 * @param fn - The mutation to run.
 * @returns `true` if the mutation succeeded, `false` otherwise.
 */
export async function runWithToast(
  labels: ToastLabels,
  fn: () => Promise<unknown>,
): Promise<boolean> {
  const toast = await showToast({
    style: Toast.Style.Animated,
    title: labels.pending,
  });
  try {
    await fn();
    toast.style = Toast.Style.Success;
    toast.title = labels.success;
    return true;
  } catch (e) {
    toast.style = Toast.Style.Failure;
    toast.title = labels.failure;
    toast.message = errorMessage(e);
    return false;
  }
}

/**
 * Menu-bar feedback: run a mutation, then report the outcome via HUD.
 *
 * A HUD is the only valid surface (menu-bar commands can't show toasts) and must be the
 * last call — it closes the menu and tears down the worker, so nothing may run after it.
 *
 * @param success - HUD text shown on success (prefixed with ✅).
 * @param failurePrefix - Prefix for the failure HUD, followed by the error message.
 * @param fn - The mutation to run.
 */
export async function runWithHud(
  success: string,
  failurePrefix: string,
  fn: () => Promise<unknown>,
): Promise<void> {
  try {
    await fn();
    await showHUD(`✅ ${success}`);
  } catch (e) {
    await showHUD(`⚠️ ${failurePrefix}: ${errorMessage(e)}`);
  }
}
