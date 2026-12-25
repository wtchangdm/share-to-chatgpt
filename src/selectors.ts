export type ComposerElement = HTMLTextAreaElement | HTMLElement;

const ACTIVE_PAGE = "data-app-shell-active-page";
const ACTIVE_MAIN_SELECTOR = `[${ACTIVE_PAGE}="true"] main`;
const COMPOSER_SELECTORS = [
  `${ACTIVE_MAIN_SELECTOR} form[data-chatgpt-composer] [data-composer-markdown][contenteditable="true"][role="textbox"]`,
  `${ACTIVE_MAIN_SELECTOR} form [contenteditable="true"][role="textbox"]`,
  `${ACTIVE_MAIN_SELECTOR} form textarea[name="prompt"]`
] as const;
const INLINE_LINK_ATTRIBUTES = [
  "class", "text-link-href", "rich-link-source-app-id", "data-appearance", "data-layout",
  "data-font-weight", "data-tone", "data-underline-on-hover", "data-breakable-url",
  "data-rich-text-generated-autolink"
];
const TURN_SELECTOR = '[data-turn-key]';
export const ASSISTANT_MESSAGE_SELECTOR =
  `${ACTIVE_MAIN_SELECTOR} [data-chatgpt-conversation-selection-target] ` +
  `${TURN_SELECTOR} [data-markdown-text-style="assistant-message"]`;
export const RESPONSE_STOP_BUTTON_SELECTOR = 'button[type="button"][aria-label="Stop"]';
export const SEND_BUTTON_SELECTORS = ['button[type="submit"]'] as const;
const OBSERVED_ATTRIBUTES = [
  ACTIVE_PAGE,
  "disabled", "aria-disabled", "contenteditable", "aria-label", "type",
  "data-markdown-text-style"
];

export function findObservationRoot(): Node {
  return document.querySelector(ACTIVE_MAIN_SELECTOR) ?? document;
}

export function observeReadiness(observer: MutationObserver, root: Node, startup: boolean): void {
  // A retained main cannot see its own page being deactivated.
  if (root !== document) observer.observe(document, { subtree: true, attributeFilter: [ACTIVE_PAGE] });
  if (startup) {
    document.querySelectorAll("aside").forEach((sidebar) => {
      observer.observe(sidebar, {
        childList: true, subtree: true,
        attributeFilter: ["aria-busy", "disabled", "aria-disabled", "aria-hidden", "hidden", "inert", "aria-label", "type"]
      });
    });
  }
  observer.observe(root, {
    childList: true, subtree: true, characterData: true, attributeFilter: OBSERVED_ATTRIBUTES
  });
}

export function findComposer(): ComposerElement | null {
  for (const selector of COMPOSER_SELECTORS) {
    const element = document.querySelector(selector);
    if (element instanceof HTMLTextAreaElement ||
      (element instanceof HTMLElement && element.isContentEditable)) {
      return element;
    }
  }
  return null;
}

export function findComposerForm(composer: ComposerElement): HTMLFormElement | null {
  const form = composer.closest("form");
  return form instanceof HTMLFormElement ? form : null;
}

export function findSendButton(composer: ComposerElement): HTMLButtonElement | null {
  const button = findComposerForm(composer)?.querySelector(SEND_BUTTON_SELECTORS[0]);
  return button instanceof HTMLButtonElement ? button : null;
}

export function isModelSelectorEnabled(composer: ComposerElement): boolean {
  const button = findComposerForm(composer)?.querySelector(
    'button[type="button"][aria-label="Select ChatGPT model"]'
  );
  return button instanceof HTMLButtonElement && isSendButtonEnabled(button);
}

export function isChatGPTStartupReady(): boolean {
  if (document.readyState !== "complete") return false;
  // The sidebar can retain an inactive copy with stale loading state.
  const profiles = document.querySelectorAll<HTMLButtonElement>(
    'aside button[type="button"][aria-label="Open profile menu"]'
  );
  let profile: HTMLButtonElement | undefined;
  for (let i = 0; i < profiles.length; i += 1) {
    const button = profiles[i]!;
    if (button.closest('[inert], [hidden], [aria-hidden="true"]') ||
      !button.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
    if (profile) return false;
    profile = button;
  }
  if (!profile || !isSendButtonEnabled(profile)) return false;
  const busy = profile.getAttribute("aria-busy");
  return busy === null || busy === "false";
}

export function findResponseStopButton(composer: ComposerElement): HTMLButtonElement | null {
  const button = findComposerForm(composer)?.querySelector(RESPONSE_STOP_BUTTON_SELECTOR);
  return button instanceof HTMLButtonElement ? button : null;
}

export function isSendButtonEnabled(button: HTMLButtonElement): boolean {
  return !button.disabled && button.getAttribute("aria-disabled") !== "true";
}

function readComposerLine(element: HTMLElement, inLink = false): string | null {
  let text = "";
  for (let node = element.firstChild; node; node = node.nextSibling) {
    if (node.nodeType === Node.TEXT_NODE) {
      text += node.textContent ?? "";
    } else if (node instanceof HTMLBRElement) {
      // Observed editor placeholder, not a user-authored hard line break.
      if (node === element.lastChild && node.classList.contains("ProseMirror-trailingBreak")) {
        continue;
      }
      text += "\n";
    } else if (node instanceof HTMLSpanElement) {
      // The current editor decorates URLs with an inline icon and label spans.
      // Only a text-free, explicitly hidden URL icon may be omitted.
      if (inLink && node.matches(
        '[data-inline-url-icon][aria-hidden="true"][contenteditable="false"]'
      )) {
        if (node.textContent !== "") return null;
        continue;
      }
      const link = !inLink && node.matches(
        '[text-link-href][data-appearance="inline-mention"][data-layout="inline-flow"][data-breakable-url]'
      );
      if (!node.getAttributeNames().every((name) =>
        link ? INLINE_LINK_ATTRIBUTES.includes(name) : name === "class"
      )) return null;
      const label = readComposerLine(node, inLink || link);
      if (label === null || (link && label !== node.getAttribute("text-link-href"))) return null;
      text += label;
    } else {
      // Do not silently omit unfamiliar rich content or infer its formatting.
      return null;
    }
  }
  return text;
}

export function readComposerText(composer: ComposerElement): string | null {
  if (composer instanceof HTMLTextAreaElement) return composer.value;
  if (!(composer.firstChild instanceof HTMLParagraphElement)) return readComposerLine(composer);

  // ChatGPT represents each input line as a paragraph. innerText adds visual
  // paragraph spacing, so it cannot verify the editor's logical line breaks.
  const lines: string[] = [];
  for (let node: ChildNode | null = composer.firstChild; node; node = node.nextSibling) {
    if (!(node instanceof HTMLParagraphElement)) return null;
    const line = readComposerLine(node);
    if (line === null) return null;
    lines.push(line);
  }
  return lines.join("\n");
}

export function countStartedAssistantMessages(): number {
  // A turn contains the user prompt as well as the response. Only assistant
  // markdown qualifies; message IDs are not assigned until streaming finishes.
  const turns = new Set<Element>();
  document.querySelectorAll(ASSISTANT_MESSAGE_SELECTOR).forEach((markdown) => {
    if (!markdown.textContent?.trim()) {
      return;
    }
    const turn = markdown.closest(TURN_SELECTOR);
    if (turn) {
      turns.add(turn);
    }
  });
  return turns.size;
}
