import { useRef, useState } from "react";
import { buildAppInstallPrompt } from "../../../../shared/appInstallPrompt";
import { tryCopyTextToClipboard } from "../../../../shared/chatUi";
import { beginCloudAppSetup } from "../../../../shared/cloudConnectedAppsGateway";

// Keep the clipboard operation in the browser's user gesture. A failed copy
// grants nothing. Show success only once Studio records the same reference.
export function useAppInstallPrompt(communityId: string, community: string | undefined, ensureSession: () => Promise<unknown>) {
  const active = useRef(false);
  const [state, setState] = useState<"idle" | "copying" | "ready" | "error">("idle");
  const copy = async () => {
    if (!community || active.current) return;
    active.current = true;
    setState("copying");
    try {
      const requestId = crypto.randomUUID();
      const prompt = buildAppInstallPrompt({ webOrigin: window.location.origin, community, requestId });
      if (!await tryCopyTextToClipboard(prompt)) throw new Error("copy_failed");
      const session = await ensureSession();
      if (!session) throw new Error("signed_out");
      await beginCloudAppSetup({ communityId, requestId, session });
      setState("ready");
    } catch {
      setState("error");
    } finally {
      active.current = false;
    }
  };
  return {
    copy, state,
    label: state === "copying" ? "Preparing…" : state === "ready" ? "Copy again" : "Copy setup prompt",
    help: state === "error" ? "The prompt isn’t ready. Check your sign-in and copy it again."
      : state === "ready" ? "Copied. Paste it into your coding agent in the app’s project. This prompt is valid for one hour."
      : "Paste into your coding agent to connect your website or app. For one hour it can register one app, including a server that manages paid access. Keys stay on your server.",
  };
}
