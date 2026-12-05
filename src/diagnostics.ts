export const DEFAULT_ACTION_TITLE = "Send this page to ChatGPT";

// Only these fixed messages may be surfaced verbatim in the toolbar.
export const BEFORE_SEND_TIMEOUT = "timed out before Send; not sent";
export const READINESS_LOST = "no longer ready; not sent";
export const UNCONFIRMED_SUBMISSION = "Enter dispatched; submission could not be confirmed";
export const ARMED_TIMEOUT = "dispatch timed out; check the ChatGPT tab";

const FAILURE_TITLE = "Share to ChatGPT failed; see the extension console";

export function getFailureActionTitle(error: string): string {
  switch (error) {
    case BEFORE_SEND_TIMEOUT:
    case READINESS_LOST:
    case UNCONFIRMED_SUBMISSION:
    case ARMED_TIMEOUT:
      return `Share to ChatGPT: ${error}`;
  }
  const normalized = error.toLowerCase();

  if (normalized.includes("expected conversation route changed")) {
    return "Share to ChatGPT: could not verify the conversation route";
  }
  if (normalized.includes("cannot access") || normalized.includes("shortcut target")) {
    return "Share to ChatGPT: shortcut unavailable on this page";
  }
  if (normalized.includes("composer did not appear") || normalized.includes("composer unavailable")) {
    return "Share to ChatGPT: ChatGPT composer unavailable";
  }
  if (normalized.includes("prompt injection") || normalized.includes("expected prompt")) {
    return "Share to ChatGPT: prompt verification failed";
  }
  if (normalized.includes("send button")) {
    return "Share to ChatGPT: Send button unavailable";
  }
  if (normalized.includes("timed out") || normalized.includes("expired")) {
    return "Share to ChatGPT: dispatch timed out";
  }
  if (normalized.includes("open chatgpt")) {
    return "Share to ChatGPT: could not open ChatGPT";
  }

  return FAILURE_TITLE;
}
