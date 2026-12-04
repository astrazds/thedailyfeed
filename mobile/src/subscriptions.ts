import {
  FeedValidationError,
  feedsForReader,
  peekFeedInventory,
  runFeedManagerOperation,
  type Feed,
} from "../../lib/feed-storage";
import { STORAGE_KEY_FEEDS } from "../../lib/constants";
import type { SubscriptionCommand } from "./useSubscriptions";

export function readSubscriptions(): Feed[] {
  return [...feedsForReader(peekFeedInventory())];
}

export async function applySubscription(command: SubscriptionCommand) {
  return runFeedManagerOperation(
    command.type === "add" || command.type === "edit"
      ? {
          ...command,
          validateFeedUrl,
        }
      : command,
  );
}

async function validateFeedUrl(url: string): Promise<void> {
  let response: Response;
  try {
    response = await fetch("/api/feeds/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
  } catch {
    throw new FeedValidationError({ reason: "unavailable" });
  }
  if (response.ok) return;
  if (response.status === 429) {
    throw new FeedValidationError({
      reason: "rate-limited",
      retryAfterSeconds: retryAfterSeconds(response.headers.get("Retry-After")),
    });
  }
  throw new FeedValidationError({
    reason: response.status === 400 ? "invalid" : "unavailable",
  });
}

function retryAfterSeconds(header: string | null): number | undefined {
  const seconds = Number(header);
  return Number.isInteger(seconds) && seconds > 0 && seconds <= 3600 ? seconds : undefined;
}

export function subscribeToSubscriptions(onChange: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY_FEEDS || event.key === null) onChange();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener("feedsUpdated", onChange);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener("feedsUpdated", onChange);
  };
}
