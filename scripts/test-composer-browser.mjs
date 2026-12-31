import { spawnSync } from "node:child_process";
import { build } from "esbuild";

// Requires an installed agent-browser and Chromium; never attaches to a user's profile.
function browser(args, input) {
  const result = spawnSync("agent-browser", args, { encoding: "utf8", input });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr || result.stdout);
  return result.stdout.trim();
}

const session = browser(["session", "id", "--scope", "worktree", "--prefix", "composer-test"])
  + `-${process.pid}`;
const bundle = await build({
  entryPoints: ["tests/browser/composer.ts"],
  bundle: true,
  write: false,
  format: "iife",
  globalName: "composerChecks",
  platform: "browser",
  target: "chrome120",
  logLevel: "silent"
});
try {
  browser(["open", "about:blank", "--session", session, "--json"]);
  // Fulfill the new-chat root locally. Chromium supplies real history/navigation
  // events and visibility without reaching ChatGPT or needing a test server.
  if (!process.argv.includes("--benchmark")) {
    browser(["network", "route", "http://127.0.0.1/*", "--body", "{}", "--session", session, "--json"]);
    browser(["open", "http://127.0.0.1/", "--session", session, "--json"]);
  }
  const output = JSON.parse(browser(
    ["eval", "--stdin", "--session", session, "--json"],
    `${bundle.outputFiles[0].text}\n${process.argv.includes("--benchmark-wakeups")
      ? `composerChecks.benchmarkWakeups(${process.argv.includes("--late-sidebar")})`
      : process.argv.includes("--benchmark-submission")
      ? "composerChecks.benchmarkSubmission()"
      : process.argv.includes("--benchmark")
      ? "composerChecks.benchmarkComposerReading()"
      : "(async () => ({ insertion: composerChecks.checkComposerInsertion(), " +
        "activePage: await composerChecks.checkActivePageSelectors(), " +
        "takeover: await composerChecks.checkSubmissionTakeover() }))()"};`
  ));
  if (!output.success) throw new Error(JSON.stringify(output.error));
  console.log(JSON.stringify(output.data.result));
} finally {
  browser(["close", "--session", session, "--json"]);
}
