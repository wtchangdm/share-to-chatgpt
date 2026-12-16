import assert from "node:assert/strict";
import { build } from "esbuild";

const ITERATIONS = 200_000;
const SAMPLES = 7;
const WARMUP_ITERATIONS = 20_000;

const result = await build({
  stdin: {
    contents: `
      export { createAutoCloseCheck } from "./src/content.ts";
      export { ASSISTANT_MESSAGE_SELECTOR, RESPONSE_STOP_BUTTON_SELECTOR } from "./src/selectors.ts";
    `,
    resolveDir: process.cwd()
  },
  bundle: true, write: false, format: "esm", platform: "node", target: "node20"
});
const { createAutoCloseCheck, ASSISTANT_MESSAGE_SELECTOR, RESPONSE_STOP_BUTTON_SELECTOR } =
  await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].contents).toString("base64")}`);

class HTMLButtonElement {
  disabled = false;
  getAttribute() { return null; }
}
class HTMLFormElement {
  querySelector(selector) {
    return selector === RESPONSE_STOP_BUTTON_SELECTOR && streaming ? stop : null;
  }
}
class HTMLTextAreaElement {
  closest(selector) { return selector === "form" ? form : null; }
}
Object.assign(globalThis, { HTMLButtonElement, HTMLFormElement, HTMLTextAreaElement });
const form = new HTMLFormElement();
const composer = new HTMLTextAreaElement();
const stop = new HTMLButtonElement();
const markdown = { textContent: "", closest() { return this; } };
const messages = [markdown];
let streaming;
let scans;
globalThis.location = { pathname: "/" };
globalThis.document = {
  querySelector() { return composer; },
  querySelectorAll(selector) {
    if (selector !== ASSISTANT_MESSAGE_SELECTOR) throw new Error("Unexpected selector");
    scans++;
    return messages;
  }
};

const id = "6a76e003-92b8-83e8-90ef-22ce9ea8e8a3";
const local = `/c/local-chatgpt%3A${id}`;
const canonical = `/c/${id}`;
const scenarios = [
  { name: "canonical Stop", scans: 0, steps: [[local, true, ""], [canonical, true, ""]] },
  { name: "canonical markdown", scans: 2, steps: [[canonical, false, " "], [canonical, false, "Answer"]] },
  { name: "local completion", scans: 1, steps: [[local, true, "Answer"], [local, false, "Answer"]] }
];

// Each dispatch starts with zero assistant turns. Only the final observation may resolve.
function run({ steps, scans: expected }, iterations) {
  scans = 0;
  for (let i = 0; i < iterations; i++) {
    const check = createAutoCloseCheck(0);
    for (let j = 0; j < steps.length; j++) {
      const [path, showingStop, text] = steps[j];
      location.pathname = path;
      streaming = showingStop;
      markdown.textContent = text;
      if (check() !== (j === steps.length - 1 ? path : null)) throw new Error("Unexpected close decision");
    }
  }
  assert.equal(scans, iterations * expected);
}

console.log(`Node ${process.version} on ${process.platform}/${process.arch}`);
console.log(`${SAMPLES} samples × ${ITERATIONS} sequences; ${WARMUP_ITERATIONS} warmup sequences.`);
for (const scenario of scenarios) {
  run(scenario, WARMUP_ITERATIONS);
  const samples = [];
  for (let sample = 0; sample < SAMPLES; sample++) {
    globalThis.gc?.();
    const start = process.hrtime.bigint();
    run(scenario, ITERATIONS);
    samples.push(Number(process.hrtime.bigint() - start) / ITERATIONS);
  }
  samples.sort((a, b) => a - b);
  console.log(`${scenario.name}: ${Math.round(samples[Math.floor(SAMPLES / 2)])} ns/sequence (median)`);
}
