import type { PendingAuthIntent } from "./authResumeState";

type PendingAuthIntentHandlers = {
  create_community: (payload: Extract<PendingAuthIntent, { reason: "create_community" }>["payload"]) => boolean | Promise<boolean>;
  try_polynet_free: (
    payload: Extract<PendingAuthIntent, { reason: "try_polynet_free" }>["payload"],
  ) => boolean | Promise<boolean>;
};

export function routePendingAuthIntent(
  intent: PendingAuthIntent,
  handlers: PendingAuthIntentHandlers,
): boolean | Promise<boolean> {
  switch (intent.reason) {
    case "create_community":
      return handlers.create_community(intent.payload);
    case "try_polynet_free":
      return handlers.try_polynet_free(intent.payload);
  }
}
