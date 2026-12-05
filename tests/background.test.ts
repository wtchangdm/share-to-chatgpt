import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { DEFAULT_SETTINGS } from "../src/prompt";
import type {
  ContentMessage,
  DispatchPayload,
  DispatchResponse
} from "../src/types";

type ActionClickListener = (tab: chrome.tabs.Tab) => void;
type MessageListener = (
  message: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response: DispatchResponse) => void
) => boolean | undefined;
type TabUpdatedListener = (
  tabId: number,
  changeInfo: chrome.tabs.TabChangeInfo,
  tab: chrome.tabs.Tab
) => void;
type TabRemovedListener = (
  tabId: number,
  removeInfo: chrome.tabs.TabRemoveInfo
) => void;

test("the background dispatch lifecycle binds, advances, and consumes state", async (t) => {
  const session = new Map<string, unknown>();
  const createdTabs: chrome.tabs.CreateProperties[] = [];
  const updatedTabs: Array<{
    tabId: number;
    properties: chrome.tabs.UpdateProperties;
    dispatchAtNavigation: DispatchPayload | undefined;
  }> = [];
  const badgeUpdates: chrome.action.BadgeTextDetails[] = [];
  const titleUpdates: chrome.action.TitleDetails[] = [];
  const scheduledTimers: Array<{ callback: () => void; delay?: number }> = [];
  const removedStorageKeys: string[] = [];
  let actionClickListener: ActionClickListener | undefined;
  let messageListener: MessageListener | undefined;
  let tabUpdatedListener: TabUpdatedListener | undefined;
  let tabRemovedListener: TabRemovedListener | undefined;
  let localSettings: Record<string, unknown> | undefined;
  let nextTabId = 20;
  let scans = 0;
  let injections = 0;
  let injectImmediately: boolean | undefined;
  let inject = async (): Promise<string> => "https://example.com/hovered";
  const shortcuts = workerEvent<(command: string, tab: chrome.tabs.Tab) => void>();
  const menus = workerEvent<(info: chrome.contextMenus.OnClickData, tab: chrome.tabs.Tab) => void>();
  let settingsFailure = false;
  let failWritePrefix: string | undefined;
  const activations = workerEvent<(info: { tabId: number; windowId: number }) => void>();
  const sessionChanges = workerEvent<(changes: Record<string, chrome.storage.StorageChange>) => void>();
  const activeTabs = new Set<number>();
  let currentLocation: Pick<chrome.tabs.Tab, "status" | "url" | "pendingUrl"> = {
    status: "complete", url: "https://chatgpt.com/"
  };
  const closedTabs: number[] = [];
  function seed(id: string, targetTabId: number, status: DispatchPayload["status"], expired = false): DispatchPayload {
    const dispatch: DispatchPayload = {
      id, targetTabId, sourceTabId: targetTabId + 1000, status,
      prompt: "https://example.com/test", autoClose: true, autoSubmit: true,
      createdAt: Date.now() - 15_000, expiresAt: Date.now() + (expired ? -1 : 15_000)
    };
    session.set(`dispatch:${id}`, dispatch);
    session.set(`tab-dispatch:${targetTabId}`, id);
    session.set(`source-status:${dispatch.sourceTabId}`, id);
    sessionChanges.listener?.({ [`tab-dispatch:${targetTabId}`]: { newValue: id } });
    return dispatch;
  }
  const visited = seed("persisted-visit", 701, "pending");
  session.set("target-activated:persisted-visit", true);
  const startup = seed("worker-startup-expiry", 100, "confirmed", true);
  seed("interrupted-veto-cleanup", 702, "confirmed");
  session.delete("tab-dispatch:702");

  const recovered = seed("recovered-live", 850, "confirmed");
  const unbound = seed("unbound-live", 851, "pending");
  delete unbound.targetTabId;
  session.delete("tab-dispatch:851");
  const bad = seed("lost-target", 852, "pending");
  session.set("tab-dispatch:852", recovered.id); // Wrong tab for an otherwise valid payload.
  session.set("tab-dispatch:853", "missing-payload");
  session.set("target-activated:missing-payload", true);
  session.set("target-activated:no-index-or-payload", true);
  session.set("tab-dispatch:854", "concurrent-bind");
  session.set("tab-dispatch:855", "orphan-before-reassignment");
  const reassigned = seed("previous-owner", 856, "confirmed");
  const newOwner = seed("current-owner", 856, "confirmed");
  session.set("unrelated:missing-payload", true);

  type ReadKeys = string | string[] | null | undefined;
  let hooks: {
    beforeRead?: (keys: ReadKeys) => void | Promise<void>;
    beforeWrite?: (items: Record<string, unknown>) => void | Promise<void>;
    beforeRemove?: (keys: string | string[]) => void;
    beforeTabGet?: () => void;
    documentProof?: (tabId: number, message: unknown, options: chrome.tabs.MessageSendOptions) => Promise<unknown>;
  } = {};
  t.afterEach(() => { hooks = {}; });
  const storageArea = {
    onChanged: sessionChanges,
    async get(keys?: string | string[] | null): Promise<Record<string, unknown>> {
      const wait = hooks.beforeRead?.(keys);
      if (wait) await wait;
      if (keys === null || keys === undefined) {
        scans++;
        const snapshot = structuredClone(Object.fromEntries(session));
        if (scans === 1) {
          seed("concurrent-bind", 854, "claimed");
          seed("replacement", 855, "pending");
          sessionChanges.listener?.({ "tab-dispatch:853": { newValue: "missing-payload" } });
        }
        return snapshot;
      }
      const requestedKeys = typeof keys === "string" ? [keys] : keys;
      return Object.fromEntries(requestedKeys.flatMap((key) =>
        session.has(key) ? [[key, structuredClone(session.get(key))]] : []
      ));
    },
    async set(items: Record<string, unknown>): Promise<void> {
      const wait = hooks.beforeWrite?.(items);
      if (wait) await wait;
      const prefix = failWritePrefix;
      if (prefix && Object.keys(items).some(key => key.startsWith(prefix))) {
        failWritePrefix = undefined;
        throw new Error("Session write failed.");
      }
      const changes: Record<string, chrome.storage.StorageChange> = {};
      for (const [key, value] of Object.entries(items)) {
        changes[key] = { oldValue: session.get(key), newValue: structuredClone(value) };
        session.set(key, structuredClone(value));
      }
      sessionChanges.listener?.(changes);
    },
    async remove(keys: string | string[]): Promise<void> {
      hooks.beforeRemove?.(keys);
      const changes: Record<string, chrome.storage.StorageChange> = {};
      for (const key of typeof keys === "string" ? [keys] : keys) {
        if (session.has(key)) changes[key] = { oldValue: session.get(key) };
        removedStorageKeys.push(key);
        session.delete(key);
      }
      sessionChanges.listener?.(changes);
    }
  };

  const fakeChrome = {
    storage: {
      session: storageArea,
      local: {
        async get(): Promise<Record<string, unknown>> {
          if (settingsFailure) throw new Error("Settings unavailable.");
          return localSettings ? { settings: localSettings } : {};
        }
      }
    },
    action: {
      onClicked: {
        addListener(listener: ActionClickListener): void {
          actionClickListener = listener;
        }
      },
      async setBadgeBackgroundColor(): Promise<void> {},
      async setBadgeText(details: chrome.action.BadgeTextDetails): Promise<void> {
        badgeUpdates.push(details);
      },
      async setTitle(details: chrome.action.TitleDetails): Promise<void> {
        titleUpdates.push(details);
      }
    },
    tabs: {
      async create(properties: chrome.tabs.CreateProperties): Promise<chrome.tabs.Tab> {
        createdTabs.push(properties);
        return { id: nextTabId++ } as chrome.tabs.Tab;
      },
      async update(
        tabId: number,
        properties: chrome.tabs.UpdateProperties
      ): Promise<chrome.tabs.Tab> {
        updatedTabs.push({
          tabId,
          properties,
          dispatchAtNavigation: dispatchEntries(session).find(
            (dispatch) => dispatch.targetTabId === tabId
          )
        });
        return { id: tabId } as chrome.tabs.Tab;
      },
      async get(tabId: number): Promise<chrome.tabs.Tab> {
        hooks.beforeTabGet?.();
        await Promise.resolve(); // Navigation can change the tab before Chrome replies.
        return { id: tabId, active: activeTabs.has(tabId), ...currentLocation } as chrome.tabs.Tab;
      },
      async sendMessage(tabId: number, message: unknown, options: chrome.tabs.MessageSendOptions) {
        return hooks.documentProof?.(tabId, message, options);
      },
      async remove(tabId: number): Promise<void> { closedTabs.push(tabId); },
      onActivated: activations,
      onUpdated: {
        addListener(listener: TabUpdatedListener): void {
          tabUpdatedListener = listener;
        }
      },
      onRemoved: {
        addListener(listener: TabRemovedListener): void {
          tabRemovedListener = listener;
        }
      }
    },
    scripting: { async executeScript(options: { injectImmediately?: boolean }) {
      injections++;
      injectImmediately = options.injectImmediately;
      return [{ result: await inject() }];
    } },
    contextMenus: {
      async removeAll(): Promise<void> {},
      create(): void {},
      onClicked: menus
    },
    commands: { onCommand: shortcuts },
    runtime: {
      onInstalled: { addListener(): void {} },
      onMessage: {
        addListener(listener: MessageListener): void {
          messageListener = listener;
        }
      }
    }
  } as unknown as typeof chrome;

  const send = (message: ContentMessage, tabId: number, url?: string, active?: boolean) =>
    sendContentMessage(messageListener!, message, tabId, url, active);
  const transition = (d: DispatchPayload, type: "claim-dispatch" | "arm-dispatch" | "confirm-dispatch", tabId = d.targetTabId!) =>
    send({ type, dispatchId: d.id }, tabId);
  const complete = (d: DispatchPayload, closeTab: boolean, closePath?: string, senderUrl?: string) =>
    send(closeTab || closePath !== undefined
      ? { type: "complete-dispatch", dispatchId: d.id, closeTab, closePath }
      : { type: "complete-dispatch", dispatchId: d.id, closeTab }, d.targetTabId!, senderUrl);
  const fail = (d: DispatchPayload, error: string, tabId = d.targetTabId!) =>
    send({ type: "fail-dispatch", dispatchId: d.id, error }, tabId);
  const badge = (tabId: number) => lastBadgeText(badgeUpdates, tabId);
  const title = (tabId: number) => lastActionTitle(titleUpdates, tabId);
  const sharePage = (id: number, path?: string) =>
    actionClickListener!((path === undefined ? { id } : { id, url: `https://example.com/${path}` }) as chrome.tabs.Tab);
  const navigate = (id: number, info: chrome.tabs.TabChangeInfo = { status: "loading" }) =>
    tabUpdatedListener!(id, info, { id } as chrome.tabs.Tab);
  const lastNavigation = () => updatedTabs.at(-1)?.dispatchAtNavigation;
  async function navigationFrom(source: number) {
    await waitUntil(() => lastNavigation()?.sourceTabId === source);
    return lastNavigation()!;
  }
  function deferredCloses() {
    const start = scheduledTimers.length;
    return () => {
      for (const timer of scheduledTimers.slice(start)) if (timer.delay === 0) timer.callback();
      return tick();
    };
  }

  function failReads(match: (keys: ReadKeys) => boolean, limit = Infinity) {
    const before = hooks.beforeRead;
    let attempts = 0;
    hooks.beforeRead = keys => {
      if (match(keys) && ++attempts <= limit) throw new Error("Session read failed.");
      return before?.(keys);
    };
    return () => attempts;
  }
  function pauseWrite(key: string) {
    const blocked = gate();
    let entered = false;
    hooks.beforeWrite = items => {
      if (key in items) { entered = true; return blocked.wait; }
    };
    return {
      waitUntilBlocked: () => waitUntil(() => entered),
      release() { assert.ok(entered, `No write reached ${key}`); blocked.release(); }
    };
  }
  async function nextShare(id: number, path: string) {
    const target = nextTabId;
    sharePage(id, path);
    await waitUntil(() => updatedTabs.at(-1)?.tabId === target);
    const dispatch = lastNavigation();
    assert.equal(dispatch?.targetTabId, target);
    return dispatch!;
  }
  // Chrome's deferred tabs.get can resolve with newer state than the sender reported.
  async function closeResult(d: DispatchPayload, proof: string | undefined, senderUrl?: string, lookup?: typeof currentLocation) {
    const flush = deferredCloses();
    assert.deepEqual(await complete(d, true, proof, senderUrl), { ok: true });
    assert.equal(session.has(`dispatch:${d.id}`), false);
    const settled = flush();
    if (lookup) currentLocation = lookup;
    await settled;
    assert.equal(badge(d.sourceTabId!), "✓");
    return closedTabs.includes(d.targetTabId!);
  }
  const dropPayloads = (...ids: string[]) => { for (const id of ids) session.delete(`dispatch:${id}`); };
  const assertAbsent = (...keys: string[]) => { for (const key of keys) assert.equal(session.has(key), false, key); };
  async function restartTimers() {
    const start = scheduledTimers.length;
    await restartWorker();
    await tick();
    return scheduledTimers.slice(start);
  }
  const originalChrome = globalThis.chrome;
  const originalSetTimeout = globalThis.setTimeout;
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: fakeChrome
  });
  Object.defineProperty(globalThis, "setTimeout", {
    configurable: true,
    value: (callback: () => void, delay?: number) => {
      scheduledTimers.push({ callback, delay });
      return 0;
    }
  });

  try {
    await import("../src/background");
    assert.ok(actionClickListener);
    assert.ok(messageListener);
    assert.ok(tabUpdatedListener);
    assert.ok(tabRemovedListener);

    await waitUntil(() => !session.has(`dispatch:${startup.id}`));
    await t.test("startup consumes a confirmed timeout as submitted", async () => {
      await waitUntil(() => badge(1100) === "✓");
      assert.equal(badge(100), undefined);
      assert.equal(session.has("tab-dispatch:100"), false);
      assert.equal(closedTabs.length, 0);
    });
    await t.test("startup finishes interrupted cleanup of a revoked confirmed binding", async () => {
      await waitUntil(() => !session.has("dispatch:interrupted-veto-cleanup"));
      assert.equal(badge(1702), "✓");
      assert.equal(badge(702), undefined);
    });
    await t.test("startup reconciles orphan metadata without breaking valid or concurrently completed bindings", async (st) => {
      st.after(() => dropPayloads(bad.id, reassigned.id, newOwner.id, "concurrent-bind", "replacement"));
      await tick();
      assertAbsent(`dispatch:${bad.id}`, `dispatch:${reassigned.id}`, "tab-dispatch:852", "tab-dispatch:853",
        "target-activated:missing-payload", "target-activated:no-index-or-payload");
      assert.equal(session.get("tab-dispatch:856"), newOwner.id);
      assert.equal(session.get("tab-dispatch:854"), "concurrent-bind");
      assert.equal(session.get("tab-dispatch:855"), "replacement");
      assert.equal(session.get("tab-dispatch:850"), recovered.id);
      assert.equal(session.has("unrelated:missing-payload"), true);
    });
    await t.test("startup re-arms live confirmed and unbound pending deadlines", async (st) => {
      st.after(() => dropPayloads(recovered.id, unbound.id));
      for (const d of [recovered, unbound]) session.set(`dispatch:${d.id}`, { ...d, expiresAt: Date.now() });
      scheduledTimers.filter(timer => (timer.delay ?? 0) > 2000).forEach(timer => timer.callback());
      await tick();
      assertAbsent(`dispatch:${unbound.id}`, `dispatch:${recovered.id}`);
      assert.equal(badge(recovered.sourceTabId!), "✓");
      assert.equal(badge(unbound.sourceTabId!), "!");
      assert.equal(title(unbound.sourceTabId!), "Share to ChatGPT: timed out before Send; not sent");
    });
    await t.test("a removal event for a stale index cannot consume another tab's live dispatch", async (st) => {
      const valid = seed("correct-removal-owner", 880, "confirmed");
      session.set("tab-dispatch:881", valid.id);
      tabRemovedListener!(881, { isWindowClosing: false, windowId: 1 });
      await tick();
      st.after(() => { dropPayloads(valid.id); session.delete("tab-dispatch:880"); });
      assertAbsent("tab-dispatch:881");
      assert.equal(session.has(`dispatch:${valid.id}`), true);
      assert.equal(session.get("tab-dispatch:880"), valid.id);
    });
    await t.test("an active target can advance despite a prior worker's legacy activation marker", async () => {
      for (const type of ["claim-dispatch", "check-insertion", "arm-dispatch", "confirm-dispatch"] as const) {
        assert.equal((await send({ type, dispatchId: visited.id }, 701, undefined, true)).ok, true, type);
      }
      assert.deepEqual(await complete(visited, false), { ok: true });
      assertAbsent("dispatch:persisted-visit", "target-activated:persisted-visit");
    });
    assert.equal(activations.listener, undefined, "tab switches must not be tracked");
    actionClickListener({
      id: 10,
      url: "https://example.com/article?utm_source=newsletter&item=42#details"
    } as chrome.tabs.Tab);
    await waitUntil(() => updatedTabs.length === 1);

    assert.deepEqual(createdTabs[0], { url: "about:blank", active: false });
    assert.equal(updatedTabs[0]?.tabId, 20);
    assert.equal(
      updatedTabs[0]?.properties.url,
      `https://chatgpt.com/#share-to-chatgpt-dispatch=${updatedTabs[0]?.dispatchAtNavigation?.id}`,
      "navigating with a prompt query can leave the submitted prompt in ChatGPT's home draft"
    );
    assert.equal(updatedTabs[0]?.dispatchAtNavigation?.targetTabId, 20);
    assert.equal(updatedTabs[0]?.dispatchAtNavigation?.status, "pending");
    assert.equal(
      updatedTabs[0]?.dispatchAtNavigation?.prompt,
      `https://example.com/article?item=42#details\n\n${DEFAULT_SETTINGS.optionalText}`
    );

    const pending = dispatchEntries(session)[0];
    assert.ok(pending);
    assert.equal(pending.status, "pending");
    assert.equal(pending.expiresAt - pending.createdAt, 20_000);
    assert.equal(pending.autoClose, true);
    assert.equal(pending.sourceTabId, 10);
    assert.equal(pending.targetTabId, 20);
    assert.equal(lastBadgeText(badgeUpdates, 10), "…");
    assert.equal(
      lastActionTitle(titleUpdates, 10),
      "Share to ChatGPT: dispatch in progress"
    );

    const wrongTabClaim = await sendContentMessage(
      messageListener,
      { type: "claim-dispatch", dispatchId: pending.id },
      21
    );
    assert.deepEqual(wrongTabClaim, {
      ok: false,
      error: "Dispatch belongs to a different tab."
    });

    const concurrentClaims = await Promise.all([
      sendContentMessage(
        messageListener,
        { type: "claim-dispatch", dispatchId: pending.id },
        20
      ),
      sendContentMessage(
        messageListener,
        { type: "claim-dispatch", dispatchId: pending.id },
        20
      )
    ]);
    assert.equal(concurrentClaims.filter((response) => response.ok).length, 1);
    assert.equal(concurrentClaims.filter((response) => !response.ok).length, 1);
    const claim = concurrentClaims.find((response) => response.ok);
    if (!claim?.ok || !claim.dispatch) {
      return;
    }
    assert.equal(claim.dispatch.status, "claimed");

    const duplicateClaim = await sendContentMessage(
      messageListener,
      { type: "claim-dispatch", dispatchId: pending.id },
      20
    );
    assert.deepEqual(duplicateClaim, {
      ok: false,
      error: "Dispatch was already claimed."
    });

    const concurrentArms = await Promise.all([
      sendContentMessage(
        messageListener,
        { type: "arm-dispatch", dispatchId: pending.id },
        20
      ),
      sendContentMessage(
        messageListener,
        { type: "arm-dispatch", dispatchId: pending.id },
        20
      )
    ]);
    assert.equal(concurrentArms.filter((response) => response.ok).length, 1);
    assert.equal(concurrentArms.filter((response) => !response.ok).length, 1);
    const armed = concurrentArms.find((response) => response.ok);
    if (!armed?.ok || !armed.dispatch) {
      assert.fail("The successful arm response did not include its dispatch.");
    }
    assert.equal(armed.dispatch.status, "submitting");
    assert.ok(armed.dispatch.expiresAt - pending.expiresAt > 90_000);
    assert.equal(dispatchEntries(session)[0]?.expiresAt, armed.dispatch.expiresAt);

    await t.test("auto-close requires one bound confirmation before completion", async () => {
      for (const closeTab of [false, true]) {
        const premature = seed(`premature-${closeTab}`, 111, "submitting");
        assert.equal((await complete(premature, closeTab, "/")).ok, false);
        await fail(premature, "unconfirmed");
      }
      assert.equal((await transition(pending, "confirm-dispatch", 21)).ok, false);
      assert.equal((await transition(pending, "confirm-dispatch")).ok, true);
      assert.equal((session.get(`dispatch:${pending.id}`) as DispatchPayload).status, "confirmed");
      assert.equal((await transition(pending, "confirm-dispatch")).ok, false);
      assert.equal((await transition(pending, "arm-dispatch")).ok, false);
    });
    assert.deepEqual(await sendContentMessage(
      messageListener,
      { type: "complete-dispatch", dispatchId: pending.id, closeTab: false },
      20
    ), { ok: true });
    assert.equal(dispatchEntries(session).length, 0);
    assert.equal(session.has("tab-dispatch:20"), false);
    assert.equal(lastBadgeText(badgeUpdates, 10), "✓");
    assert.equal(
      lastActionTitle(titleUpdates, 10),
      "Share to ChatGPT: prompt submitted"
    );

    const successClear = [...scheduledTimers].reverse().find((timer) => timer.delay === 2_000);
    assert.ok(successClear);
    successClear.callback();
    await waitUntil(() => lastBadgeText(badgeUpdates, 10) === "");
    assert.equal(lastActionTitle(titleUpdates, 10), "Send this page to ChatGPT");

    const rateTimerCount = (): number => scheduledTimers.filter((timer) =>
      timer.delay !== undefined && timer.delay > 0 && timer.delay <= 1_000
    ).length;
    const rateTimersBeforeRapidDispatches = rateTimerCount();
    actionClickListener({ id: 30, url: "https://example.com/first" } as chrome.tabs.Tab);
    actionClickListener({ id: 30, url: "https://example.com/second" } as chrome.tabs.Tab);
    await waitUntil(() => updatedTabs.length === 3 && dispatchEntries(session).length === 2);
    assert.equal(rateTimerCount(), rateTimersBeforeRapidDispatches);

    const olderDispatch = dispatchEntries(session).find((entry) => entry.targetTabId === 21);
    const latestDispatch = dispatchEntries(session).find((entry) => entry.targetTabId === 22);
    assert.ok(olderDispatch);
    assert.ok(latestDispatch);
    assert.equal(lastBadgeText(badgeUpdates, 30), "…");

    assert.equal((await Promise.all([
      sendContentMessage(
        messageListener,
        { type: "claim-dispatch", dispatchId: olderDispatch.id },
        21
      ),
      sendContentMessage(
        messageListener,
        { type: "claim-dispatch", dispatchId: latestDispatch.id },
        22
      )
    ])).every((response) => response.ok), true);
    const rateTimersBeforeArming = rateTimerCount();
    assert.equal((await Promise.all([
      sendContentMessage(
        messageListener,
        { type: "arm-dispatch", dispatchId: olderDispatch.id },
        21
      ),
      sendContentMessage(
        messageListener,
        { type: "arm-dispatch", dispatchId: latestDispatch.id },
        22
      )
    ])).every((response) => response.ok), true);
    assert.equal(rateTimerCount(), rateTimersBeforeArming);

    assert.deepEqual(await sendContentMessage(
      messageListener,
      {
        type: "fail-dispatch",
        dispatchId: olderDispatch.id,
        error: "Older dispatch failed."
      },
      21
    ), { ok: true });
    assert.equal(lastBadgeText(badgeUpdates, 30), "…");
    assert.equal(lastBadgeText(badgeUpdates, 21), "!");

    assert.deepEqual(await sendContentMessage(
      messageListener,
      {
        type: "fail-dispatch",
        dispatchId: latestDispatch.id,
        error: "Latest dispatch failed."
      },
      22
    ), { ok: true });
    assert.equal(lastBadgeText(badgeUpdates, 30), "!");

    tabUpdatedListener(30, { status: "loading" }, { id: 30 } as chrome.tabs.Tab);
    await waitUntil(() => lastBadgeText(badgeUpdates, 30) === "");
    assert.equal(lastActionTitle(titleUpdates, 30), "Send this page to ChatGPT");

    localSettings = { optionalText: "", stripTrackingParameters: false };
    const unchangedUrl =
      "https://example.com/article?utm_source=newsletter&item=42#details";
    actionClickListener({ id: 40, url: unchangedUrl } as chrome.tabs.Tab);
    await waitUntil(() => updatedTabs.length === 4);
    assert.equal(updatedTabs[3]?.dispatchAtNavigation?.prompt, unchangedUrl);

    actionClickListener({ id: 50, url: "https://example.com/closed-target" } as chrome.tabs.Tab);
    await waitUntil(() => updatedTabs.length === 5);
    const closedTargetDispatch = dispatchEntries(session).find(
      (entry) => entry.sourceTabId === 50
    );
    assert.ok(closedTargetDispatch?.targetTabId);
    assert.equal(lastBadgeText(badgeUpdates, 50), "…");

    tabRemovedListener(closedTargetDispatch.targetTabId, {
      isWindowClosing: false,
      windowId: 1
    });
    await waitUntil(() =>
      !session.has(`dispatch:${closedTargetDispatch.id}`) &&
      !session.has("source-status:50") &&
      lastBadgeText(badgeUpdates, 50) === "" &&
      removedStorageKeys.includes(`source-status:${closedTargetDispatch.targetTabId}`)
    );
    await Promise.resolve();
    assert.equal(lastActionTitle(titleUpdates, 50), "Send this page to ChatGPT");

    const shareShortcut = (id: number) => shortcuts.listener!("send-hovered-link-to-chatgpt", { id } as chrome.tabs.Tab);
    await t.test("shortcut injection is synchronous, and successful sharing sweeps exactly once", async () => {
      const deadlines = () => scheduledTimers.filter(timer => (timer.delay ?? 0) > 2000).length;
      const before = { injections, scans, deadlines: deadlines() };
      shareShortcut(60);
      const synchronousInjections = injections - before.injections;
      await navigationFrom(60);
      assert.equal(synchronousInjections, 1);
      assert.equal(injectImmediately, true, "do not wait for document idle to sample hover");
      assert.equal(scans - before.scans, 1);
      assert.equal(deadlines() - before.deadlines, 1, "ordinary sweeps must not re-arm older dispatches");
    });
    for (const result of ["failure", "success"] as const) {
      await t.test(`late shortcut ${result} does not reclaim newer context-menu ownership`, async () => {
        let release!: () => void;
        inject = () => new Promise<string>((resolve, reject) => {
          release = () => result === "failure" ? reject(new Error("Cannot access page")) : resolve("https://example.com/late");
        });
        shareShortcut(61);
        await waitUntil(() => Boolean(release));
        const start = updatedTabs.length;
        menus.listener!({ menuItemId: "send-link-to-chatgpt", linkUrl: "https://example.com/newer" } as chrome.contextMenus.OnClickData, { id: 61 } as chrome.tabs.Tab);
        await waitUntil(() => updatedTabs.length > start && lastNavigation()?.prompt === "https://example.com/newer");
        const owner = session.get("source-status:61");
        release();
        await tick();
        assert.equal(session.get("source-status:61"), owner);
        assert.equal(badge(61), "…");
        if (result === "success") assert.equal(lastNavigation()?.prompt, "https://example.com/late");
      });
    }
    await t.test("source navigation invalidates an in-flight shortcut before its URL resolves", async () => {
      let resolve!: (url: string) => void;
      inject = () => new Promise<string>(done => { resolve = done; });
      shareShortcut(62);
      navigate(62);
      await waitUntil(() => Boolean(resolve));
      resolve("https://example.com/after-navigation");
      await navigationFrom(62);
      assert.equal(session.has("source-status:62"), false);
      assert.equal(badge(62), "");
    });
    await t.test("a toolbar invocation with no URL owns its failure", async () => {
      sharePage(63, "older");
      sharePage(63);
      const older = await navigationFrom(63);
      await waitUntil(() => badge(63) === "!");
      assert.notEqual(session.get("source-status:63"), older.id);
    });
    await t.test("settings failure is handled before dispatch allocation", async (st) => {
      const count = createdTabs.length;
      settingsFailure = true;
      st.after(() => { settingsFailure = false; });
      sharePage(64, "failure");
      await tick();
      assert.equal(badge(64), "!");
      assert.equal(createdTabs.length, count);
      assert.equal(dispatchEntries(session).some(record => record.sourceTabId === 64), false);
    });
    for (const prefix of ["source-status:", "dispatch:", "tab-dispatch:"]) {
      await t.test(`a failed ${prefix} write aborts navigation and leaves a clearable failure`, async () => {
        const navigations = updatedTabs.length;
        failWritePrefix = prefix;
        sharePage(65, "storage");
        await tick();
        assert.equal(failWritePrefix, undefined);
        assert.equal(updatedTabs.length, navigations);
        assert.equal(dispatchEntries(session).some(d => d.sourceTabId === 65), false);
        assert.equal(badge(65), "!");
        navigate(65);
        await waitUntil(() => badge(65) === "");
      });
    }
    await t.test("the latest restricted shortcut keeps its failure when an older dispatch completes", async () => {
      localSettings = { autoSubmit: false };
      sharePage(66, "older");
      const d = await navigationFrom(66);
      assert.ok(d?.targetTabId);
      inject = async () => { throw new Error("Cannot access contents of the page"); };
      shareShortcut(66);
      await waitUntil(() => badge(66) === "!");
      assert.equal((await transition(d, "claim-dispatch")).ok, true);
      assert.equal((await complete(d, false)).ok, true);
      assert.equal(badge(66), "!");
      assert.equal(title(66), "Share to ChatGPT: shortcut unavailable on this page");
    });
    await t.test("wrong and unbound senders cannot consume even expired dispatches", async () => {
      for (const targetTabId of [200, undefined]) {
        const d = seed("late", 200, "confirmed", true);
        d.targetTabId = targetTabId;
        const wrong = await fail(d, "late", 201);
        assert.equal(wrong.ok, false);
        assert.equal(session.has("dispatch:late"), true);
      }
      const d = seed("late", 200, "confirmed", true);
      assert.deepEqual(await complete(d, true, "/"), { ok: true });
      assert.equal(session.has("dispatch:late"), false);
      assert.equal(badge(1200), "✓");
      assert.equal(badge(200), undefined);
    });
    await t.test("late failure after confirmation consumes without a red badge", async () => {
      const d = seed("late-fail", 202, "confirmed");
      assert.equal((await fail(d, "observer failed")).ok, true);
      assert.equal(session.has(`dispatch:${d.id}`), false);
      assert.equal(badge(1202), "✓");
      assert.equal(badge(202), undefined);
    });
    for (const [i, phase] of (["claimed", "submitting"] as const).entries()) {
      await t.test(`expired ${phase} message reports only what the worker knows`, async () => {
        const d = seed(`expiry-title-${phase}`, 3200 + i, phase, true);
        await transition(d, "arm-dispatch");
        const expected = phase === "claimed" ? "Share to ChatGPT: timed out before Send; not sent" :
          "Share to ChatGPT: dispatch timed out; check the ChatGPT tab";
        assert.equal(title(d.targetTabId!), expected);
        assert.equal(title(d.sourceTabId!), expected);
      });
    }
    await t.test("confirmation expiry timer consumes without closure", async () => {
      const d = seed("arm-timer", 203, "claimed");
      assert.equal((await transition(d, "arm-dispatch")).ok, true);
      const timer = scheduledTimers.at(-1);
      assert.ok(timer?.delay && timer.delay > 110_000);
      assert.equal((await transition(d, "confirm-dispatch")).ok, true);
      const confirmed = session.get(`dispatch:${d.id}`) as DispatchPayload;
      session.set(`dispatch:${d.id}`, { ...confirmed, expiresAt: Date.now() });
      timer.callback();
      await waitUntil(() => !session.has(`dispatch:${d.id}`) && badge(1203) === "✓");
      assert.equal(badge(203), undefined);
      assert.equal(scheduledTimers.some(item => item.delay === 0), false);
    });
    await t.test("eligible confirmed dispatches close both inactive and active targets", async () => {
      for (const [target, autoSubmit, autoClose, status] of [
        [204, false, true, "claimed"], [205, true, false, "submitting"],
        [206, true, true, "confirmed"], [207, true, true, "confirmed"],
        [208, true, true, "confirmed"]
      ] as const) {
        const d = seed(`complete-${target}`, target, status);
        Object.assign(d, { autoSubmit, autoClose });
        if (status !== "confirmed") assert.equal((await transition(d, "confirm-dispatch")).ok, false);
        const flushCloses = deferredCloses();
        assert.equal((await complete(d, true, "/")).ok, true);
        if (target === 207) activeTabs.add(target); // After completion but before deferred removal.
        const clock = target === 208 ? t.mock.method(Date, "now", () => d.expiresAt) : undefined;
        try {
          await flushCloses();
        } finally { clock?.mock.restore(); }
        assert.equal(session.has(`dispatch:${d.id}`), false);
        assert.equal(title(target + 1000), autoSubmit ? "Share to ChatGPT: prompt submitted" : "Share to ChatGPT: prompt ready in ChatGPT");
      }
      assert.deepEqual(closedTabs, [206, 207]);
    });
    await t.test("fallback permission requires an unexpired claimed binding and does not advance it", async () => {
      const d = seed("insertion", 860, "claimed");
      const check = { type: "check-insertion", dispatchId: d.id } as const;
      assert.equal((await send(check, 861)).ok, false);
      assert.deepEqual(await send(check, 860), { ok: true });
      assert.deepEqual(session.get(`dispatch:${d.id}`), d);
      for (const status of ["pending", "submitting", "confirmed"] as const) {
        seed(d.id, 860, status);
        assert.equal((await send(check, 860)).ok, false);
      }
      seed(d.id, 860, "claimed", true);
      assert.equal((await send(check, 860)).ok, false);
      assert.equal(session.has(`dispatch:${d.id}`), false);
    });
    await t.test("an active target can finish without submission when auto-submit is disabled", async () => {
      const d = seed("active-prefill", 861, "claimed");
      d.autoSubmit = false;
      const complete = { type: "complete-dispatch", dispatchId: d.id, closeTab: false } as const;
      assert.deepEqual(await send(complete, 861, undefined, true), { ok: true });
      assertAbsent(`dispatch:${d.id}`, "tab-dispatch:861");
      assert.equal(closedTabs.includes(861), false);
    });
    await t.test("a failed cleanup cannot authorize deferred removal", async () => {
      const d = seed("failed-cleanup", 718, "confirmed");
      hooks.beforeRemove = keys => {
        if (keys.includes(`dispatch:${d.id}`)) throw new Error("Dispatch cleanup failed.");
      };
      const flush = deferredCloses();
      assert.equal((await complete(d, true, "/")).ok, false);
      await flush();
      assert.equal(closedTabs.includes(718), false);
    });
    await t.test("target failure cannot replace a newer source status, even during its queued write", async () => {
      const d = seed("now-a-source", 720, "claimed");
      const blocked = pauseWrite("source-status:720");
      sharePage(720, "newer");
      await blocked.waitUntilBlocked();
      const failed = fail(d, "older failure");
      await tick();
      blocked.release();
      assert.equal((await failed).ok, true);
      await tick();
      assert.equal(badgeUpdates.some(update => update.tabId === 720 && update.text === "!"), false);
      assert.equal(badge(720), "…");
      assert.equal(badge(d.sourceTabId!), "!");
    });
    for (const [index, mode] of ["timer", "navigation", "target removal"].entries()) {
      await t.test(`a ${mode} clear cannot restore an older target's failure ownership`, async () => {
        const tabId = 865 + index;
        const older = seed(`former-target-${mode}`, tabId, "claimed");
        localSettings = { autoSubmit: false };
        sharePage(tabId, "newer");
        const newer = await navigationFrom(tabId);
        if (mode === "timer") {
          await transition(newer, "claim-dispatch");
          await complete(newer, false);
          assert.equal(badge(tabId), "✓");
          scheduledTimers.at(-1)!.callback();
        } else if (mode === "navigation") navigate(tabId);
        else tabRemovedListener!(newer.targetTabId!, { isWindowClosing: false, windowId: 1 });
        await waitUntil(() => badge(tabId) === "");
        assert.deepEqual(await fail(older, "older"), { ok: true });
        assert.equal(badge(tabId), "");
        assert.equal(title(tabId), "Send this page to ChatGPT");
        assert.equal([...session.keys()].some(key => key.endsWith(`:${older.id}`)), false);
        assert.equal(session.has(`source-status:${tabId}`), false);
      });
    }
    await t.test("a worker-only refusal logs once without data and never changes success", async (st) => {
      const log = st.mock.method(console, "error", () => {});
      for (const [index, phase] of ["sender", "deferred", "lookup-error"].entries()) {
        const tabId = 870 + index;
        const d = seed(`private-id-${phase}`, tabId, "confirmed");
        currentLocation = { status: "complete", url: "https://chatgpt.com/private-route" };
        if (phase === "lookup-error") hooks.beforeTabGet = () => { throw new Error("private-detail"); };
        assert.equal(await closeResult(d, "/", phase === "sender" ? currentLocation.url : undefined), false);
        assert.equal(log.mock.callCount(), index + 1);
        const args = log.mock.calls[index]!.arguments;
        assert.equal(args.length, 1);
        const reasons = ["sender path not verified", "current tab path changed", "Chrome tab lookup failed"];
        assert.equal(args[0], `[Share to ChatGPT] Automatic close skipped: ${reasons[index]}; leaving the tab open.`);
        assert.doesNotMatch(String(args[0]), /private|https?:/i);
      }
    });
    await t.test("close evidence is required and cannot be substituted by matching Chrome snapshots", async () => {
      const canonical = "/c/00000000-0000-0000-0000-000000000001";
      for (const [i, [path, proof]] of [
        [canonical, undefined], ["/settings", canonical], ["/settings", "/settings"],
        [canonical, canonical.replace(/1$/, "2")]
      ].entries()) {
        const id = 810 + i;
        const d = seed(`proof-${i}`, id, "confirmed");
        const url = `https://chatgpt.com${path}`;
        currentLocation = { url, status: "complete" };
        assert.equal(await closeResult(d, proof, url), false, `case ${i}`);
      }
    });
    for (const [i, phase] of ["queued", "deferred", "tabs.get", "away-and-back"].entries()) {
      await t.test(`navigation during ${phase} invalidates even matching settled paths`, async () => {
        const tabId = 815 + i;
        const d = seed(`reload-${phase}`, tabId, "confirmed");
        currentLocation = { url: "https://chatgpt.com/", status: "complete" };
        const reload = () => {
          navigate(tabId);
          navigate(tabId, { status: "complete" });
        };
        if (phase === "tabs.get") hooks.beforeTabGet = reload;
        const flushCloses = deferredCloses();
        const completion = complete(d, true, "/");
        if (phase === "queued") reload();
        if (phase === "away-and-back") {
          for (const url of ["https://chatgpt.com/settings", "https://chatgpt.com/"]) {
            navigate(tabId, { url });
          }
        }
        assert.equal((await completion).ok, true);
        if (phase === "deferred") reload();
        await flushCloses();
        assert.equal(closedTabs.includes(tabId), false);
      });
    }
    await t.test("deferred removal requires the sender's exact conversation path on a settled tab", async () => {
      const conversation = "https://chatgpt.com/c/00000000-0000-0000-0000-000000000001";
      const local = conversation.replace("/c/", "/c/local-chatgpt%3A");
      const cases = [
        [conversation, { url: `${conversation}?view=1#tail` }, true],
        [local, { url: local }, true],
        [conversation, { url: conversation.replace(/1$/, "2") }, false],
        [local, { url: conversation }, false],
        [conversation, { url: conversation.replace("chatgpt.com", "example.com") }, false],
        [conversation, {}, false],
        [conversation, { url: conversation, pendingUrl: conversation }, false],
        [conversation, { url: conversation, status: "loading" }, false],
        ["", { url: "https://chatgpt.com/" }, false],
        ["https://example.com/", { url: "https://example.com/" }, false]
      ] as const;
      const actual = [];
      for (const [index, [senderUrl, location]] of cases.entries()) {
        const tabId = 300 + index;
        const d = seed(`nav-${index}`, tabId, "confirmed");
        currentLocation = { url: senderUrl, status: "complete" };
        const path = senderUrl ? new URL(senderUrl).pathname : "/";
        actual.push(await closeResult(d, path, senderUrl, { status: "complete", ...location }));
      }
      assert.deepEqual(actual, cases.map(([, , expected]) => expected));
    });
    const canonical = "/c/00000000-0000-0000-0000-000000000001";
    const originalDocument = { frameId: 0, documentId: "00000000000000000000000000000002" };
    for (const [i, mode] of ["pending", "replaced", "same document", "temporary path", "missing document"].entries()) {
      await t.test(`loading at receipt but complete at lookup: ${mode}`, async () => {
        const tabId = 1250 + i;
        const path = mode === "temporary path" ? "/" : canonical;
        const url = `https://chatgpt.com${path}`;
        const d = seed(`receipt-${i}`, tabId, "confirmed");
        navigate(tabId); // This load started before the close request could latch events.
        let proofs = 0;
        hooks.documentProof = async (id, _, address) => {
          assert.equal(id, tabId);
          assert.deepEqual(address, originalDocument);
          proofs++;
          return mode !== "replaced";
        };
        const flush = deferredCloses();
        const completion = sendContentMessage(messageListener!, {
          type: "complete-dispatch", dispatchId: d.id, closeTab: true, closePath: path
        }, tabId, url, false, mode === "missing document" ? {} : originalDocument,
        { status: "loading", ...(mode === "pending" && { pendingUrl: url }) });
        navigate(tabId, { status: "complete" });
        currentLocation = { status: "complete", url };
        assert.deepEqual(await completion, { ok: true });
        await flush();
        assert.equal(closedTabs.includes(tabId), mode === "same document");
        assert.equal(proofs, Number(mode === "replaced" || mode === "same document"));
        assertAbsent(`dispatch:${d.id}`, `tab-dispatch:${tabId}`);
      });
    }
    async function startLoadingClose(tabId: number, path = canonical,
      senderDocument: Pick<chrome.runtime.MessageSender, "frameId" | "documentId"> = originalDocument) {
      const url = `https://chatgpt.com${path}`;
      currentLocation = { url, status: "loading" };
      const dispatch = seed(`loading-${tabId}`, tabId, "confirmed");
      const flush = deferredCloses();
      assert.deepEqual(await sendContentMessage(messageListener!, {
        type: "complete-dispatch", dispatchId: dispatch.id, closeTab: true, closePath: path
      }, tabId, url, false, senderDocument), { ok: true });
      assertAbsent(`dispatch:${dispatch.id}`, `tab-dispatch:${tabId}`);
      await flush();
      return dispatch;
    }
    for (const earlyComplete of [false, true]) {
      await t.test(`loading canonical close proves the original document after completion (early=${earlyComplete})`, async () => {
        const tabId = 930 + Number(earlyComplete);
        const calls: unknown[][] = [];
        let reads = 0;
        hooks.beforeTabGet = () => {
          if (++reads === 1 && earlyComplete) navigate(tabId, { status: "complete" });
        };
        const proof = gate();
        hooks.documentProof = async (...args) => { calls.push(args); await proof.wait; return true; };
        await startLoadingClose(tabId);
        if (!earlyComplete) {
          navigate(tabId + 1, { status: "complete" });
          await tick();
          assert.equal(calls.length, 0);
          navigate(tabId, { status: "complete" });
        }
        navigate(tabId, { status: "complete" });
        await tick();
        assert.deepEqual(calls, [[tabId, { type: "verify-close-document", path: canonical }, originalDocument]]);
        assert.equal(closedTabs.includes(tabId), false);
        currentLocation.status = "complete";
        proof.release();
        await tick();
        assert.equal(reads, 2, "a fresh snapshot must follow proof");
        assert.deepEqual(closedTabs.filter(id => id === tabId), [tabId]);
      });
    }
    for (const [i, mode] of ["complete", "pending", "path changed", "lookup failure", "expired"].entries()) {
      await t.test(`a long loading wait rechecks Chrome before idle shutdown: ${mode}`, async (st) => {
        let poll: (() => void) | undefined;
        st.mock.method(globalThis, "setInterval", (callback: () => void, delay: number) => {
          assert.equal(delay, 10_000);
          poll = callback;
          return 17;
        });
        const clear = st.mock.method(globalThis, "clearInterval", () => {});
        let proofs = 0;
        let reads = 0;
        hooks.beforeTabGet = () => { reads++; };
        hooks.documentProof = async () => { proofs++; return true; };
        const tabId = 980 + i;
        const d = await startLoadingClose(tabId);
        assert.ok(poll, "the load wait must not depend on a dormant worker's in-memory event listener");
        poll(); poll(); // One Chrome read at a time, never close a still-loading tab.
        await tick();
        assert.equal(reads, 2);
        assert.equal(closedTabs.includes(tabId), false);
        currentLocation.status = "complete";
        if (mode === "pending") currentLocation.pendingUrl = "https://chatgpt.com/";
        if (mode === "path changed") currentLocation.url = "https://chatgpt.com/";
        if (mode === "lookup failure") hooks.beforeTabGet = () => { throw new Error("private detail"); };
        if (mode === "expired") st.mock.method(Date, "now", () => d.expiresAt);
        poll(); // No complete event delivered.
        await tick();
        assert.deepEqual(clear.mock.calls.map(call => call.arguments), [[17]]);
        assert.equal(proofs, Number(mode === "complete"));
        assert.equal(closedTabs.includes(tabId), mode === "complete");
        const finalReads = reads;
        poll(); navigate(tabId, { status: "complete" });
        await tick();
        assert.equal(reads, finalReads, "no checks after consumption");
      });
    }
    await t.test("only an exact, canonical loading snapshot and a top-frame sender document permit waiting", async (st) => {
      const log = st.mock.method(console, "error", () => {});
      let proofs = 0;
      hooks.documentProof = async () => { proofs++; return true; };
      const cases = [
        ["/", originalDocument, {}], [canonical.replace("/c/", "/c/local-chatgpt%3A"), originalDocument, {}],
        [canonical, { frameId: 1, documentId: originalDocument.documentId }, {}], [canonical, { frameId: 0 }, {}],
        [canonical, { documentId: originalDocument.documentId }, {}], [canonical, { frameId: 0, documentId: "" }, {}],
        [canonical, originalDocument, { pendingUrl: "https://chatgpt.com/" }],
        [canonical, originalDocument, { url: "https://chatgpt.com/" }], [canonical, originalDocument, { status: "unloaded" }]
      ] as const;
      for (const [i, [path, sender, snapshot]] of cases.entries()) {
        const tabId = 940 + i;
        hooks.beforeTabGet = () => { Object.assign(currentLocation, snapshot); };
        await startLoadingClose(tabId, path, sender);
        assert.equal(log.mock.callCount(), i + 1, `case ${i} must refuse immediately`);
        currentLocation.status = "complete";
        navigate(tabId, { status: "complete" });
        await tick();
        assert.equal(proofs, 0);
        assert.equal(closedTabs.includes(tabId), false);
      }
    });
    for (const [i, mode] of ["reload", "away-and-back", "removed", "rebound", "load-timeout", "proof-timeout", "reload-during-proof", "conflicting-complete"].entries()) {
      await t.test(`loading close releases its wait on ${mode} and ignores late events and replies`, async (st) => {
        const tabId = 950 + i;
        const log = st.mock.method(console, "error", () => {});
        const clear = st.mock.method(globalThis, "clearTimeout", () => {});
        const proof = gate();
        let proofs = 0;
        let reads = 0;
        hooks.beforeTabGet = () => { reads++; };
        hooks.documentProof = async () => { proofs++; await proof.wait; return true; };
        const start = scheduledTimers.length;
        const startedAt = Date.now();
        const d = await startLoadingClose(tabId);
        const deadline = scheduledTimers.slice(start).filter(timer => (timer.delay ?? 0) > 2000);
        assert.equal(deadline.length, 1, "one deadline spans the event and the reply");
        assert.ok(deadline[0]!.delay! <= d.expiresAt - startedAt);
        const duringProof = mode === "proof-timeout" || mode === "reload-during-proof";
        if (duringProof) {
          navigate(tabId, { status: "complete" });
          await tick();
          assert.equal(proofs, 1);
        }
        if (mode.endsWith("timeout")) {
          st.mock.method(Date, "now", () => d.expiresAt);
          deadline[0]!.callback();
        } else if (mode === "conflicting-complete") {
          tabUpdatedListener!(tabId, { status: "complete" }, { id: tabId, url: "https://chatgpt.com/" } as chrome.tabs.Tab);
        } else if (mode === "removed") tabRemovedListener!(tabId, { isWindowClosing: false, windowId: 1 });
        else if (mode === "rebound") sessionChanges.listener?.({ [`tab-dispatch:${tabId}`]: { newValue: "new-owner" } });
        else if (mode === "away-and-back") {
          navigate(tabId, { url: "https://chatgpt.com/" });
          navigate(tabId, { url: `https://chatgpt.com${canonical}` });
        } else navigate(tabId, { status: "loading" });
        await tick();
        assert.equal(clear.mock.callCount(), 1);
        assert.equal(log.mock.callCount(), 1);
        proof.release();
        currentLocation.status = "complete";
        navigate(tabId, { status: "complete" });
        deadline[0]!.callback();
        await tick();
        assert.equal(log.mock.callCount(), 1);
        assert.equal(proofs, Number(duringProof));
        assert.equal(reads, 1);
        assert.equal(closedTabs.includes(tabId), false);
      });
    }
    await t.test("proof must reply exactly true and a fresh settled lookup must still authorize removal", async (st) => {
      const log = st.mock.method(console, "error", () => {});
      for (const [i, mode] of ["false", "object", "error", "loading", "pending", "different-path", "owner", "expired"].entries()) {
        const tabId = 960 + i;
        let reads = 0;
        hooks.beforeTabGet = () => {
          if (++reads === 2 && mode === "owner") sessionChanges.listener?.({ [`tab-dispatch:${tabId}`]: { newValue: "new-owner" } });
        };
        const d = await startLoadingClose(tabId);
        let calls = 0;
        hooks.documentProof = async () => {
          calls++;
          if (mode === "false") return false;
          if (mode === "object") return { ok: true };
          if (mode === "error") throw new Error("private-proof-detail");
          return true;
        };
        currentLocation.status = mode === "loading" ? "loading" : "complete";
        if (mode === "pending") currentLocation.pendingUrl = currentLocation.url;
        if (mode === "different-path") currentLocation.url = "https://chatgpt.com/";
        navigate(tabId, { status: "complete" });
        const clock = mode === "expired" ? st.mock.method(Date, "now", () => d.expiresAt) : undefined;
        try { await tick(); } finally { clock?.mock.restore(); }
        assert.equal(calls, 1);
        assert.equal(log.mock.callCount(), i + 1);
        const failedProof = i < 3;
        assert.equal(reads, failedProof ? 1 : 2);
        if (failedProof) assert.match(String(log.mock.calls[i]!.arguments[0]), /original document not verified/);
        assert.equal(closedTabs.includes(tabId), false);
      }
    });
    await t.test("cleared newer status still suppresses an older target after a fresh worker starts", async () => {
      const older = seed("older-after-restart", 875, "claimed");
      sharePage(875, "newer");
      await navigationFrom(875);
      navigate(875);
      await waitUntil(() => badge(875) === "");
      await restartWorker();
      assert.equal((await fail(older, "older")).ok, true);
      assert.equal(badge(875), "");
      assert.equal([...session.keys()].some(key => key.endsWith(`:${older.id}`)), false);
    });
    const coldReads = [["healthy", 0], ["transiently failing", 1], ["persistently failing", Infinity]] as const;
    for (const [index, [health, failures]] of coldReads.entries()) {
      await t.test(`a ${health} cold binding lookup preserves latest source status`, async () => {
        const older = seed(`older-source-${index}`, 920 + index, "confirmed");
        const tabId = older.sourceTabId!;
        const key = `source-status:${tabId}`;

        const startup = gate();
        let scans = 0;
        hooks.beforeRead = keys => { if (keys === null && ++scans === 1) return startup.wait; };
        const reads = failReads(keys => keys === `tab-dispatch:${tabId}`, failures);
        try {
          await restartWorker();
          const count = createdTabs.length;
          sharePage(tabId, "newer");
          await tick();
          const failed = failures === Infinity;
          assert.deepEqual(await complete(older, false), { ok: true });
          assert.equal(badge(tabId), failed ? "!" : "…");
          assert.equal(reads(), failures === 0 ? 1 : 2);
          assert.notEqual(session.get(key), older.id);
          assert.equal(createdTabs.length, count + (failed ? 0 : 1));
          if (!failed) assert.equal(session.get(key), lastNavigation()!.id);
          else {
            navigate(tabId);
            await waitUntil(() => badge(tabId) === "");
          }
        } finally { startup.release(); await tick(); }
        const warm = reads();
        await nextShare(tabId, "newer");
        assert.equal(reads(), warm, "the warm source path must not look up the binding");
      });
    }
    await t.test("a persistent repair failure backs off without replaying siblings or blocking a fresh share", async () => {
      const d = seed("persistently-unreadable", 895, "confirmed");
      const healthy = seed("sibling-deadline", 896, "claimed");
      healthy.expiresAt = Date.now() + 60_000;

      const failures = failReads(keys => Array.isArray(keys) && keys.includes(`dispatch:${d.id}`));
      const timers = await restartTimers();
      assert.equal(failures(), 2);
      assert.equal(timers.filter(timer => (timer.delay ?? 0) > 55_000).length, 1);
      const retry = timers.filter(timer => (timer.delay ?? 0) > 0 && timer.delay! < 2000);
      assert.equal(retry.length, 1);
      const beforeRetry = scheduledTimers.length;
      retry[0]!.callback();
      await tick();
      assert.equal(failures(), 3);
      assert.equal(scheduledTimers.length, beforeRetry);
      const fresh = await nextShare(897, "during-fault");
      assert.equal((await transition(fresh, "claim-dispatch")).ok, true);
    });
    for (const fault of ["scan", "repair"] as const) {
      await t.test(`one transient startup ${fault} error still restores deadlines`, async () => {
        const d = seed(`retry-${fault}`, 891, "confirmed");
        const attempts = failReads(keys => fault === "scan" ? keys === null : Array.isArray(keys) && keys.includes(`dispatch:${d.id}`), 1);
        const timers = await restartTimers();
        assert.ok(attempts() > 0);
        session.set(`dispatch:${d.id}`, { ...d, expiresAt: Date.now() });
        timers.filter(timer => (timer.delay ?? 0) > 2000).forEach(timer => timer.callback());
        await tick();
        assert.equal(session.has(`dispatch:${d.id}`), false, "the live deadline must have been restored");
        const dispatched = await nextShare(892, "after-retry");
        assert.equal((await transition(dispatched, "claim-dispatch")).ok, true);
      });
    }
  } finally {
    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: originalChrome
    });
    Object.defineProperty(globalThis, "setTimeout", {
      configurable: true,
      value: originalSetTimeout
    });
  }
});

// A restart registers a new worker against the same Chrome events and session storage.
function workerEvent<T>() {
  return { listener: undefined as T | undefined, addListener(listener: T) { this.listener = listener; } };
}

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(done => { release = done; });
  return { wait, release };
}

let workerNumber = 0;
async function restartWorker(): Promise<void> {
  // Resolve at runtime so the test bundle does not include esbuild's binary loader.
  const { buildSync } = createRequire(`${process.cwd()}/package.json`)("esbuild") as typeof import("esbuild");
  const bundle = buildSync({ entryPoints: ["src/background.ts"], bundle: true, format: "esm", write: false });
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0]!.contents).toString("base64")}#${++workerNumber}`);
}

function lastBadgeText(
  updates: chrome.action.BadgeTextDetails[],
  tabId: number
): string | undefined {
  return updates.filter((update) => update.tabId === tabId).at(-1)?.text;
}

function lastActionTitle(
  updates: chrome.action.TitleDetails[],
  tabId: number
): string | undefined {
  return updates.filter((update) => update.tabId === tabId).at(-1)?.title;
}

function dispatchEntries(session: Map<string, unknown>): DispatchPayload[] {
  return Array.from(session.entries())
    .filter(([key]) => key.startsWith("dispatch:"))
    .map(([, value]) => value as DispatchPayload);
}

async function sendContentMessage(
  listener: MessageListener,
  message: ContentMessage,
  tabId: number,
  senderUrl = "https://chatgpt.com/",
  active = false,
  senderDocument: Pick<chrome.runtime.MessageSender, "frameId" | "documentId"> = {},
  senderLoad: Pick<chrome.tabs.Tab, "status" | "pendingUrl"> = { status: "complete" }
): Promise<DispatchResponse> {
  return await new Promise((resolve, reject) => {
    const keepChannelOpen = listener(message, {
      // Chromium keeps the document's starting URL after same-document navigation.
      url: "https://chatgpt.com/",
      ...senderDocument,
      tab: { id: tabId, url: senderUrl || undefined, active, ...senderLoad } as chrome.tabs.Tab
    }, resolve);
    if (keepChannelOpen !== true) {
      reject(new Error("The background listener did not keep the response channel open."));
    }
  });
}

async function waitUntil(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (condition()) {
      return;
    }
    await Promise.resolve();
  }
  throw new Error("Timed out waiting for background work.");
}
