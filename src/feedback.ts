import {
  Clipboard,
  Icon,
  launchCommand,
  LaunchType,
  open,
  openExtensionPreferences,
  showHUD,
  showToast,
  Toast,
} from "@raycast/api";
import { describeError } from "./errors";
import type { Recovery } from "./errors";

/** Azure portal blade for PIM activations. */
export const PIM_PORTAL_URL =
  "https://portal.azure.com/#view/Microsoft_Azure_PIMCommon/ActivationMenuBlade";

/** One thing the user can do about a failure: a toast action, list action or menu item. */
export type RecoveryStep = {
  readonly title: string;
  readonly icon: Icon;
  readonly run: () => void;
};

async function copyCommand(command: string) {
  await Clipboard.copy(command);
  await showHUD(`Copied “${command}”. Paste it in a terminal.`);
}

/**
 * The steps that recover from a failure: its specific fix first, then Retry.
 *
 * @param recovery - The recovery of the classified failure.
 * @param retry - Re-runs whatever failed.
 * @returns One or two steps, most useful first.
 */
export function recoverySteps(
  recovery: Recovery,
  retry: () => void,
): Array<RecoveryStep> {
  const retryStep = { title: "Retry", icon: Icon.ArrowClockwise, run: retry };
  switch (recovery.action) {
    case "retry":
      return [retryStep];
    case "login":
      return [
        {
          title: `Copy “${recovery.command}”`,
          icon: Icon.Terminal,
          run: () => copyCommand(recovery.command),
        },
        retryStep,
      ];
    case "preferences":
      return [
        {
          title: "Open Extension Preferences",
          icon: Icon.Gear,
          run: openExtensionPreferences,
        },
        retryStep,
      ];
    case "portal":
      return [
        {
          title: "Open PIM Portal",
          icon: Icon.Globe,
          run: () => open(PIM_PORTAL_URL),
        },
        retryStep,
      ];
  }
}

function toastAction(step: RecoveryStep | undefined) {
  return (
    step && {
      title: step.title,
      onAction: (toast: Toast) => {
        void toast.hide();
        void step.run();
      },
    }
  );
}

function failureToast(
  e: unknown,
  fallbackTitle: string,
  retry: () => void,
): Toast.Options {
  const { title, message, recovery } = describeError(e, fallbackTitle);
  const [primary, secondary] = recoverySteps(recovery, retry);
  return {
    style: Toast.Style.Failure,
    title,
    message,
    primaryAction: toastAction(primary),
    secondaryAction: toastAction(secondary),
  };
}

/**
 * Show a classified failure toast whose actions recover from it.
 *
 * @param e - The thrown value.
 * @param fallbackTitle - Names what failed, for failures without a title of their own.
 * @param retry - Re-runs whatever failed.
 */
export async function showErrorToast(
  e: unknown,
  fallbackTitle: string,
  retry: () => void,
): Promise<void> {
  await showToast(failureToast(e, fallbackTitle, retry));
}

/** Ask the menu bar to reload. It throws when the menu bar is disabled, which is fine. */
async function refreshMenuBar() {
  try {
    await launchCommand({ name: "menubar", type: LaunchType.Background });
  } catch {
    // Menu bar command disabled.
  }
}

/**
 * Run a mutation behind one animated → success/failure toast, then refresh the menu bar.
 *
 * @param labels - The pending title, the failure title for unclassified errors, and how to retry.
 * @param fn - The mutation; resolves to the success title.
 */
export async function runWithToast(
  labels: {
    readonly pending: string;
    readonly failure: string;
    readonly retry: () => void;
  },
  fn: () => Promise<string>,
): Promise<void> {
  const toast = await showToast({
    style: Toast.Style.Animated,
    title: labels.pending,
  });
  try {
    toast.title = await fn();
    toast.style = Toast.Style.Success;
  } catch (error) {
    Object.assign(toast, failureToast(error, labels.failure, labels.retry));
    return;
  }
  await refreshMenuBar();
}

/**
 * Menu-bar feedback: run a mutation, then report the outcome via HUD.
 *
 * A HUD is the only valid surface (menu-bar commands can't show toasts) and must be the
 * last call — it closes the menu and tears down the worker.
 *
 * @param failure - Failure title for unclassified errors.
 * @param fn - The mutation; resolves to the success text.
 */
export async function runWithHud(
  failure: string,
  fn: () => Promise<string>,
): Promise<void> {
  let text: string;
  try {
    text = `✅ ${await fn()}`;
  } catch (error) {
    const { title, message } = describeError(error, failure);
    text = `⚠️ ${title}: ${message}`;
  }
  await showHUD(text);
}
