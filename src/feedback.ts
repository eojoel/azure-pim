import { showHUD, showToast, Toast } from "@raycast/api";

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Run an async mutation behind an animated → success/failure toast. Returns true on success. */
export async function runWithToast(
  labels: { pending: string; success: string; failure: string },
  fn: () => Promise<void>,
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
 * Menu-bar feedback: a HUD is the only valid surface (toasts aren't supported) and must be
 * the last call — it closes the menu and tears down the worker, so nothing may run after it.
 */
export async function runWithHud(
  success: string,
  failurePrefix: string,
  fn: () => Promise<void>,
): Promise<void> {
  try {
    await fn();
    await showHUD(`✅ ${success}`);
  } catch (e) {
    await showHUD(`⚠️ ${failurePrefix}: ${errorMessage(e)}`);
  }
}
