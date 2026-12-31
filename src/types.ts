export type OptionalTextPlacement = "prepend" | "append";

export interface Settings {
  optionalText: string;
  placement: OptionalTextPlacement;
  stripTrackingParameters: boolean;
  autoSubmit: boolean;
  autoClose: boolean;
}

export type DispatchStatus = "pending" | "claimed" | "submitting" | "confirmed";

export interface DispatchPayload {
  id: string;
  // Only pending storage and the one successful claim carry the prompt.
  prompt?: string;
  sourceTabId?: number;
  targetTabId?: number;
  createdAt: number;
  expiresAt: number;
  status: DispatchStatus;
  autoSubmit: boolean;
  autoClose: boolean;
}

export type PromptDispatch = DispatchPayload & { prompt: string };
export type DispatchLease = Pick<DispatchPayload, "id" | "status" | "expiresAt">;

export type ContentMessage = { dispatchId: string } & (
  | { type: "claim-dispatch" }
  | { type: "check-insertion" }
  | { type: "arm-dispatch" }
  | { type: "confirm-dispatch" }
  | { type: "complete-dispatch"; closeTab: boolean; closePath?: string }
  | { type: "fail-dispatch"; error: string }
);

export type CompleteDispatchMessage = Extract<ContentMessage, { type: "complete-dispatch" }>;

export type DispatchResponse =
  | { ok: true; dispatch?: DispatchPayload | DispatchLease }
  | { ok: false; error: string };
