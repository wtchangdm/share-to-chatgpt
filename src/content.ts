import { isLocalConversationPath, isPersistedConversationPath } from "./conversation-path";
import {
  countStartedAssistantMessages,
  findComposer,
  findObservationRoot,
  findResponseStopButton,
  findSendButton,
  isChatGPTStartupReady,
  isModelSelectorEnabled,
  isSendButtonEnabled,
  observeReadiness,
  readComposerText,
  type ComposerElement
} from "./selectors";
import { BEFORE_SEND_TIMEOUT, READINESS_LOST, UNCONFIRMED_SUBMISSION } from "./diagnostics";
import { isSubmissionConfirmed } from "./submission";
import type { ContentMessage, PromptDispatch, DispatchResponse } from "./types";

const MARKER_PREFIX = "#share-to-chatgpt-dispatch=";
const PROMPT_UPDATE_TIMEOUT_MS = 10_000;
const SUBMISSION_CONFIRM_TIMEOUT_MS = 10_000;

export function takeDispatchId(): string | null {
  if (!location.hash.startsWith(MARKER_PREFIX)) return null;
  let dispatchId: string;
  try {
    dispatchId = decodeURIComponent(location.hash.slice(MARKER_PREFIX.length));
  } catch {
    return null;
  }
  history.replaceState(history.state, "", `${location.pathname}${location.search}`);
  return dispatchId;
}

function normalizeComposerText(text: string): string {
  return text.replaceAll("\u00a0", " ").replaceAll("\r\n", "\n").trim();
}

function readComposerPromptMatch(composer: ComposerElement, prompt: string): boolean | null {
  const text = readComposerText(composer);
  return text === null ? null : text === prompt || normalizeComposerText(text) === normalizeComposerText(prompt);
}

export function composerHasPrompt(composer: ComposerElement, prompt: string): boolean {
  return readComposerPromptMatch(composer, prompt) === true;
}

interface WaitOptions {
  signal?: AbortSignal;
  startup?: boolean;
  navigation?: EventTarget;
}

export function waitFor<T>(
  readValue: () => T | null, deadline: number, { signal, startup = false, navigation }: WaitOptions = {}
): Promise<T | null> {
  return new Promise((resolve, reject) => {
    // Readers are synchronous and read-only. Subscribe only if the first read
    // misses, in the same task before page code can change the result.
    if (signal?.aborted || Date.now() >= deadline) return resolve(null);
    const initial = readValue();
    if (initial !== null) return resolve(initial);

    let settled = false;
    let root = findObservationRoot(startup);
    const cleanup = (): void => {
      settled = true;
      signal?.removeEventListener("abort", cancel);
      if (startup) document.removeEventListener("readystatechange", check);
      navigation?.removeEventListener("currententrychange", onNavigation);
      observer.disconnect();
      clearInterval(intervalId);
      clearTimeout(timeoutId);
    };
    const finish = (value: T | null): void => {
      if (settled) return;
      cleanup();
      resolve(value);
    };
    const cancel = (): void => finish(null);
    const check = (): void => {
      if (settled) return;
      try {
        if (Date.now() >= deadline) return finish(null);
        const currentRoot = findObservationRoot(startup);
        if (root !== currentRoot) {
          observer.disconnect();
          root = currentRoot;
          observeReadiness(observer, root, startup);
        }
        const value = readValue();
        if (value !== null) finish(value);
      } catch (error) {
        cleanup();
        reject(error);
      }
    };
    // Let synchronous history handlers finish updating the active DOM.
    const onNavigation = (): void => queueMicrotask(check);
    const observer = new MutationObserver(check);
    observeReadiness(observer, root, startup);
    const intervalId = window.setInterval(check, 250);
    const timeoutId = window.setTimeout(() => finish(null), Math.max(0, deadline - Date.now()));
    signal?.addEventListener("abort", cancel, { once: true });
    if (startup) document.addEventListener("readystatechange", check);
    navigation?.addEventListener("currententrychange", onNavigation);
  });
}

export function createAssistantResponseTracker(
  initialMessageCount: number,
  readMessageCount: () => number = countStartedAssistantMessages
): () => boolean {
  let started = false;
  return () => started ||= readMessageCount() > initialMessageCount;
}

export function createAutoCloseCheck(initialMessageCount: number): () => string | null {
  let streamingSeen = false;
  const assistantStarted = createAssistantResponseTracker(initialMessageCount);
  return () => {
    const composer = findComposer();
    if (!composer) return null;
    const stop = findResponseStopButton(composer);
    const streaming = stop !== null && isSendButtonEnabled(stop);
    if (streaming) streamingSeen = true;
    const pathname = location.pathname;
    const persisted = isPersistedConversationPath(pathname);
    // The observed enabled Stop control and canonical path are enough. Do not
    // scan streamed text or wait for message IDs, which arrive only at completion.
    if (persisted && streaming) return pathname;
    if (!persisted && (!streamingSeen || stop)) return null;
    return assistantStarted() ? pathname : null;
  };
}

function sendMessage(message: ContentMessage): Promise<DispatchResponse> {
  return chrome.runtime.sendMessage(message);
}

export function insertPrompt(composer: ComposerElement, prompt: string, original: string, requireTarget: () => void): void {
  const canWrite = (): boolean => {
    if (findComposer() !== composer || readComposerText(composer) !== original) return false;
    requireTarget();
    return true;
  };
  if (!canWrite()) return;
  if (composer instanceof HTMLTextAreaElement) {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    if (!setter) throw new Error("The native textarea value setter is unavailable.");
    setter.call(composer, prompt);
  } else {
    const focusedAndUnchanged = (): boolean => document.activeElement === composer && canWrite();
    composer.focus({ preventScroll: true });
    if (!focusedAndUnchanged()) return;
    // Chromium can turn native multiline insertion into an unreadable block
    // structure. Plan the exact paragraph up front, rather than replacing an
    // unidentifiable draft after native input handlers have run.
    if (!prompt.includes("\n")) {
      const selection = window.getSelection();
      if (!selection) return;
      const range = document.createRange();
      range.selectNodeContents(composer);
      selection.removeAllRanges();
      selection.addRange(range);
      if (!composer.contains(selection.anchorNode) || !composer.contains(selection.focusNode) || !focusedAndUnchanged()) return;
      document.execCommand("insertText", false, prompt);
      // A command's boolean return cannot establish ownership of the result.
      // Leave exact, partial, and unreadable text to the read-only verifier.
      if (!focusedAndUnchanged()) return;
    }
    const paragraph = document.createElement("p");
    // The native setter creates <br> nodes instead of collapsible newline text.
    paragraph.innerText = prompt;
    if (!focusedAndUnchanged()) return;
    composer.replaceChildren(paragraph);
  }
  composer.dispatchEvent(new InputEvent("input", {
    bubbles: true,
    composed: true,
    data: prompt,
    inputType: "insertText"
  }));
}

// Observe from before claim until completion so a route change reversed
// between checks still invalidates the dispatch.
class DispatchTarget {
  private owned = true;
  private attempted = false;
  private closeWatch?: AbortController;
  private editWatch?: AbortController;
  private path = "/";
  readonly navigation = (window as Window & { navigation?: EventTarget }).navigation;

  constructor() {
    this.navigation?.addEventListener("currententrychange", this.check);
    this.check();
  }

  private acceptsPath(next: string): boolean {
    if (next === this.path) return true;
    if (!this.attempted || this.closeWatch?.signal.aborted) return false;
    if (this.path === "/") return isLocalConversationPath(next) || isPersistedConversationPath(next);
    return isLocalConversationPath(this.path) && isPersistedConversationPath(next);
  }

  readonly check = (event?: Event): boolean => {
    if (event && "navigationType" in event && event.navigationType === "traverse") this.closeWatch?.abort();
    if (this.owned) {
      const next = location.pathname;
      this.owned = !!this.navigation && this.acceptsPath(next);
      this.path = next;
    }
    return this.owned;
  };

  require(deadline: number): void {
    if (!this.check()) {
      throw new Error(this.attempted ? UNCONFIRMED_SUBMISSION : "The expected conversation route changed or could not be verified.");
    }
    if (!(Date.now() < deadline)) throw new Error(this.attempted ? UNCONFIRMED_SUBMISSION : BEFORE_SEND_TIMEOUT);
  }

  beginSubmission(): void { this.attempted = true; }

  watchForTakeover(): { confirmation: AbortSignal; closing: AbortSignal } {
    // A sidebar selection and automatic promotion can produce the same first
    // /c/<UUID>. Revoke closing and path changes, not same-path confirmation.
    const watch = new AbortController();
    this.closeWatch = watch;
    const options = { capture: true, signal: watch.signal };
    const takeOver = (event: MouseEvent | KeyboardEvent): void => {
      if (!event.isTrusted) return;
      if ("key" in event && event.key !== "Enter" && event.key !== " ") return;
      watch.abort();
    };
    window.addEventListener("pointerdown", takeOver, options);
    window.addEventListener("click", takeOver, options);
    window.addEventListener("keydown", takeOver, options);

    // Keep listening after a click. A user edit can both change the prompt
    // and disable Send, so neither signal can still confirm our Enter.
    const edits = new AbortController();
    this.editWatch = edits;
    const onEdit = (event: Event): void => {
      if (!event.isTrusted || event.target !== findComposer()) return;
      edits.abort();
      watch.abort();
    };
    const editOptions = { capture: true, signal: edits.signal };
    window.addEventListener("beforeinput", onEdit, editOptions);
    window.addEventListener("input", onEdit, editOptions);
    return { confirmation: edits.signal, closing: watch.signal };
  }

  canClose(): boolean {
    return this.closeWatch?.signal.aborted === false && this.check();
  }

  dispose(): void {
    this.editWatch?.abort();
    this.closeWatch?.abort();
    this.navigation?.removeEventListener("currententrychange", this.check);
  }
}

async function preparePrompt(dispatch: PromptDispatch, target: DispatchTarget): Promise<void> {
  const deadline = dispatch.expiresAt;
  const readComposer = (): ComposerElement | null => {
    target.require(deadline);
    return findComposer();
  };
  const expected = normalizeComposerText(dispatch.prompt);
  const ready = await waitFor(() => {
    const composer = readComposer();
    if (!composer) return null;
    const original = readComposerText(composer);
    if (original === null) return null;
    if (normalizeComposerText(original) === expected) return { exact: true as const };
    // Startup can render a textbox before the interactive composer is ready.
    return isModelSelectorEnabled(composer) ? { exact: false as const, composer, original } : null;
  }, deadline);
  if (!ready) throw new Error("ChatGPT composer unavailable for prompt injection before timeout.");
  if (ready.exact) return;
  const { composer, original } = ready;
  // The acknowledgment applies to this editor and draft, not later edits.
  await requireAcknowledgementBy({ type: "check-insertion", dispatchId: dispatch.id }, deadline);
  const current = readComposer();
  const text = current && readComposerText(current);
  if (text !== null && normalizeComposerText(text) === expected) return;
  if (current !== composer || text !== original || !isModelSelectorEnabled(composer)) {
    throw new Error("The composer changed while checking prompt injection.");
  }
  insertPrompt(composer, dispatch.prompt, original, () => target.require(deadline));
  if (!await waitFor(() => {
    const active = readComposer();
    return active && composerHasPrompt(active, dispatch.prompt) ? active : null;
  }, Math.min(deadline, Date.now() + PROMPT_UPDATE_TIMEOUT_MS))) {
    throw new Error("Prompt injection failed; the composer did not contain the expected prompt.");
  }
}

function readReadySubmission(prompt: string): ComposerElement | null {
  if (!isChatGPTStartupReady()) return null;
  const composer = findComposer();
  if (!composer || !composerHasPrompt(composer, prompt) || !isModelSelectorEnabled(composer)) return null;
  const button = findSendButton(composer);
  return button && isSendButtonEnabled(button) ? composer : null;
}

async function requireAcknowledgementBy(
  message: Extract<ContentMessage, { type: "check-insertion" | "confirm-dispatch" }>, deadline: number
): Promise<void> {
  let timer: number | undefined;
  try {
    const reply = await Promise.race([
      sendMessage(message),
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(new Error(`The ${message.type} reply timed out.`)),
          Math.max(0, deadline - Date.now()));
      })
    ]);
    if (reply?.ok !== true) throw new Error(reply?.error ?? `The ${message.type} acknowledgement was missing.`);
  } finally {
    clearTimeout(timer);
  }
}

interface CloseEvidence {
  pathname: string;
  deadline: number;
}

async function submitAndObserve(dispatch: PromptDispatch, target: DispatchTarget): Promise<CloseEvidence | null> {
  if (!await waitFor(() => {
    target.require(dispatch.expiresAt);
    return readReadySubmission(dispatch.prompt);
  }, dispatch.expiresAt, { startup: true })) {
    throw new Error(BEFORE_SEND_TIMEOUT);
  }
  target.require(dispatch.expiresAt);
  const armed = await sendMessage({ type: "arm-dispatch", dispatchId: dispatch.id });
  if (!armed.ok) throw new Error(armed.error);
  if (!armed.dispatch || armed.dispatch.id !== dispatch.id || armed.dispatch.status !== "submitting" ||
    !Number.isFinite(armed.dispatch.expiresAt)) {
    throw new Error("A valid armed dispatch lease was missing.");
  }
  const deadline = armed.dispatch.expiresAt;
  target.require(deadline);

  // Arming crosses an asynchronous boundary. Never submit a stale composer or
  // prompt captured before the service worker replied, and never re-arm/retry.
  const ready = readReadySubmission(dispatch.prompt);
  if (!ready) throw new Error(READINESS_LOST);
  if (document.activeElement !== ready) {
    ready.focus({ preventScroll: true });
    if (document.activeElement !== ready || readReadySubmission(dispatch.prompt) !== ready) {
      throw new Error(READINESS_LOST);
    }
  }
  const closeCheck = dispatch.autoClose ? createAutoCloseCheck(countStartedAssistantMessages()) : null;
  const watch = target.watchForTakeover();
  // Use the editor's submit path; a programmatic Send click can leave a home draft.
  target.require(deadline);
  const confirmBy = Math.min(deadline, Date.now() + SUBMISSION_CONFIRM_TIMEOUT_MS);
  target.beginSubmission();
  ready.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Enter", code: "Enter", keyCode: 13, which: 13,
    bubbles: true, cancelable: true, composed: true
  }));

  const submitted = await waitFor(() => {
    target.require(confirmBy);
    const composer = findComposer();
    if (!composer) return null;
    const button = findSendButton(composer);
    if (!isSubmissionConfirmed({
      composerPresent: true,
      composerHasExpectedPrompt: readComposerPromptMatch(composer, dispatch.prompt),
      sendButtonEnabled: button ? isSendButtonEnabled(button) : null
    })) return null;
    if (!closeCheck) return true;

    // Start in the DOM-confirming read itself. Even the next microtask can
    // finish streaming before the worker has persisted confirmation.
    const evidence = waitFor(() => target.check() ? closeCheck() : false, deadline, {
      signal: watch.closing, navigation: target.navigation
    }).catch(() => false); // Unreadable response evidence is not a failed submission.
    return { evidence };
  }, confirmBy, { signal: watch.confirmation, navigation: target.navigation });
  if (!submitted) throw new Error(UNCONFIRMED_SUBMISSION);
  if (submitted === true) return null;
  await requireAcknowledgementBy({ type: "confirm-dispatch", dispatchId: dispatch.id }, deadline);
  const pathname = await submitted.evidence;
  return typeof pathname === "string" ? { pathname, deadline } : null;
}

async function reportFailure(dispatchId: string, error: string): Promise<void> {
  console.error(`[Share to ChatGPT] ${error}`);
  try {
    await sendMessage({ type: "fail-dispatch", dispatchId, error });
  } catch (messageError) {
    console.error("[Share to ChatGPT] Could not report the failure:", messageError);
  }
}

export async function runDispatch(dispatchId: string): Promise<void> {
  let claimed = false;
  const target = new DispatchTarget();
  try {
    const claim = await sendMessage({ type: "claim-dispatch", dispatchId });
    if (!claim.ok || !claim.dispatch) {
      throw new Error(claim.ok ? "Dispatch payload was missing." : claim.error);
    }
    claimed = true;
    const payload = claim.dispatch;
    if (payload.id !== dispatchId || payload.status !== "claimed" || !("prompt" in payload) ||
      typeof payload.prompt !== "string" || !payload.prompt.trim()) throw new Error("Invalid claimed prompt.");
    const dispatch = { ...payload, prompt: payload.prompt };
    await preparePrompt(dispatch, target);
    target.require(dispatch.expiresAt);
    const evidence = dispatch.autoSubmit ? await submitAndObserve(dispatch, target) : null;
    const closeTab = evidence !== null && target.canClose() && location.pathname === evidence.pathname &&
      Date.now() < evidence.deadline;
    if (dispatch.autoSubmit && dispatch.autoClose && !closeTab) {
      console.error("[Share to ChatGPT] Submission succeeded, but safe closing could not be verified; leaving the tab open.");
    }
    const completed = await sendMessage({
      type: "complete-dispatch", dispatchId, closeTab,
      ...(closeTab && { closePath: evidence.pathname })
    });
    if (!completed.ok) throw new Error(completed.error);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    // Dispose the response watch without waiting for the failure reply.
    if (claimed) return reportFailure(dispatchId, detail);
    console.error(`[Share to ChatGPT] ${detail}`);
  } finally {
    target.dispose();
  }
}

// Stateless responder in the original marked document. Only the worker can
// authorize a close; this attests neither the dispatch nor the response.
export function answerCloseDocumentCheck(message: unknown, sender: chrome.runtime.MessageSender, reply: (ok: boolean) => void): void {
  if (sender.id !== chrome.runtime.id || !message || typeof message !== "object" ||
      !("type" in message) || message.type !== "verify-close-document") return;
  reply(window === window.top && document.readyState === "complete" && "path" in message &&
    message.path === location.pathname && isPersistedConversationPath(location.pathname));
}

if (typeof location !== "undefined") {
  const dispatchId = takeDispatchId();
  if (dispatchId) {
    chrome.runtime.onMessage.addListener(answerCloseDocumentCheck);
    void runDispatch(dispatchId);
  }
}
