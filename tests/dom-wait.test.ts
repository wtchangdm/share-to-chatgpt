import assert from "node:assert/strict";
import test from "node:test";
import { waitFor } from "../src/content";

function installObservationDom() {
  const originals = new Map<string, PropertyDescriptor | undefined>();
  const setGlobal = (name: string, value: unknown): void => {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  };
  const root = { isConnected: true };
  let currentRoot = root;
  let callback = (): void => {};
  const observations: Array<{ target: unknown; options: MutationObserverInit }> = [];
  let disconnects = 0;
  setGlobal("document", { querySelector: () => currentRoot });
  setGlobal("window", {
    setInterval: globalThis.setInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis)
  });
  setGlobal("MutationObserver", class {
    constructor(onMutation: () => void) { callback = onMutation; }
    observe(target: unknown, options: MutationObserverInit): void {
      observations.push({ target, options });
    }
    disconnect(): void { disconnects += 1; }
  });
  return {
    root,
    observations,
    get disconnects() { return disconnects; },
    mutate() { callback(); },
    replaceRoot(detach = true) {
      currentRoot.isConnected = !detach;
      currentRoot = { isConnected: true };
      return currentRoot;
    },
    restore() {
      for (const [name, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    }
  };
}

test("DOM waits observe main and react to in-place Send-to-Stop attribute changes", async () => {
  const dom = installObservationDom();
  try {
    let ready = false;
    const result = waitFor(() => ready ? true : null, Date.now() + 1_000);
    const main = dom.observations.find(({ target }) => target === dom.root);
    assert.ok(main?.options.attributeFilter?.includes("aria-label"));
    assert.ok(main?.options.attributeFilter?.includes("type"));
    ready = true;
    dom.mutate();
    assert.equal(await result, true);
    assert.equal(dom.disconnects, 1);
  } finally { dom.restore(); }
});

test("DOM waits clean up on reader errors, timeout, and a subsequent successful wait", async () => {
  const dom = installObservationDom();
  try {
    let fail = false;
    const result = waitFor(() => {
      if (fail) throw new Error("DOM read failed");
      return null;
    }, Date.now() + 1_000);
    const rejected = assert.rejects(result, /DOM read failed/);
    fail = true;
    dom.mutate();
    await rejected;
    assert.equal(dom.disconnects, 1);
    assert.equal(await waitFor(() => null, Date.now() + 10), null);
    assert.equal(dom.disconnects, 2);
    assert.equal(await waitFor(() => true, Date.now() + 1_000), true);
    assert.equal(dom.disconnects, 2, "an immediately ready read should not install an observer");
  } finally { dom.restore(); }
});

test("expired, aborted and already ready waits skip all observation", async () => {
  const dom = installObservationDom();
  try {
    const read = (): never => { throw new Error("unexpected read"); };
    assert.equal(await waitFor(read, Date.now()), null);
    assert.equal(await waitFor(read, Date.now() + 1_000, { signal: AbortSignal.abort() }), null);
    assert.equal(await waitFor(() => false, Date.now() + 1_000), false);
    assert.equal(dom.observations.length, 0);
  } finally { dom.restore(); }
});

test("DOM waits rebind when the previous active main remains connected", async () => {
  const dom = installObservationDom();
  try {
    let ready = false;
    const result = waitFor(() => ready ? true : null, Date.now() + 1_000);
    const replacement = dom.replaceRoot(false);
    ready = true;
    dom.mutate();
    assert.equal(await result, true);
    assert.equal(dom.root.isConnected, true);
    assert.equal(dom.observations.at(-1)?.target, replacement);
  } finally { dom.restore(); }
});

test("DOM waits rebind after main is replaced rather than observing a detached tree", async () => {
  const dom = installObservationDom();
  try {
    let ready = false;
    const result = waitFor(() => ready ? true : null, Date.now() + 1_000);
    const replacement = dom.replaceRoot();
    dom.mutate();
    assert.equal(dom.observations.at(-1)?.target, replacement);
    ready = true;
    dom.mutate();
    assert.equal(await result, true);
  } finally { dom.restore(); }
});
