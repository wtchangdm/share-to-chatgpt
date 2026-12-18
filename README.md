# Share to ChatGPT

A Chrome extension that sends page or link URLs to ChatGPT in a background tab, with a customizable prompt and optional automatic submission and closing. Uses your signed-in ChatGPT session; no API key required.

## Build and install

Requires Chrome 120+, Node.js LTS, and npm. A Chrome Web Store release is not yet available.

```sh
npm install
npm run build
```

1. Open `chrome://extensions` and enable **Developer mode**.
2. Choose **Load unpacked** and select this project directory (containing `manifest.json`).
3. Sign in to [ChatGPT](https://chatgpt.com) and pin the extension if desired.

Reload the extension after rebuilding.

## Usage

- **Toolbar button:** share the current page URL.
- **Link context menu → Send link to ChatGPT:** share that link.
- **Command+B** (macOS) / **Ctrl+B** (other platforms): share the hovered link, or the current page if none is hovered. Customize at `chrome://extensions/shortcuts`.

The extension opens a new chat in a background tab, even when the ChatGPT homepage normally opens Dot. Switching to it does not pause sharing: if automatic closing is on, the tab can close while you are viewing it. After the extension presses Enter, editing the composer, clicking or tapping in the page, pressing Enter or Space there, or going back or forward cancels automatic closing if the extension has not yet requested it. If you edit the draft or switch conversations before submission is confirmed, the extension reports the attempt as unconfirmed and does not retry.

In the share tab, the extension replaces an existing text draft with your new prompt. It does not clear ordinary ChatGPT tabs. The source badge shows blue `…` while sharing, brief green `✓` on completion, or red `!` on failure. Hover over `!` for the reason. “Not sent” means the extension did not attempt submission. If the title says to check the ChatGPT tab or that submission could not be confirmed, inspect the conversation before sending again. Navigation clears the badge.

### Options

Right-click the extension icon → **Options**.

| Setting | Default | Behavior |
| --- | --- | --- |
| Prompt | Summary and analysis | Customize it or leave empty for URL-only sharing. Surrounding whitespace is trimmed; internal line breaks and blank lines are preserved. |
| Placement | After URL | Separates the URL and Prompt with a blank line; before-URL placement uses one space. |
| Remove tracking parameters | On | Removes [known tracking parameters](spec.md#tracking-parameter-cleanup), preserving other query data and fragments. Disable if cleanup breaks a signed or single-use link. |
| Automatically submit | On | Sends Enter once after focusing the composer and rechecking the prompt and Send readiness. It never clicks Send or retries. Turn off to prefill without submitting. |
| Close automatically | On | Requires automatic submission. Closes once ChatGPT assigns a conversation URL and starts responding. If Chrome is still loading that conversation, waits for the same document to finish loading. If no canonical URL appears, response completion is the fallback. Waits up to about two minutes, not necessarily for the full answer. |

If settings don’t load, choose **Retry loading settings**. Save stays disabled to protect your preferences.

Saved preferences, including empty prompts and disabled automatic closing, are preserved. **Reset to defaults** immediately saves all defaults, replacing saved preferences and unsaved edits without clearing active dispatches or unrelated local data. See the [settings contract and default prompt](spec.md#settings).

## Privacy and compatibility

- The shared URL and prompt go into the ChatGPT composer, not the navigation URL. **Even with automatic submission off**, ChatGPT can read or retain the draft. Do not share confidential links or sensitive text; tracking cleanup is not a sensitive-data scrubber.
- Settings and temporary dispatch state stay in local extension storage. The extension sends data only to ChatGPT, does not upload page content, and never stores assistant responses. The shortcut uses temporary `activeTab` access, not persistent all-sites access. See [PRIVACY.md](PRIVACY.md).
- The default prompt's memory guidance is not enforced isolation. This extension opens regular chats and does not change ChatGPT settings; the article remains in conversation context. For stronger control, use [Memory settings](https://help.openai.com/en/articles/8590148-memory-in-chatgpt) or manually start a [Temporary Chat](https://help.openai.com/en/articles/8914046-temporary-chat-in-chatgpt).
- Only the current ChatGPT frontend is supported; DOM changes can break integration. Unverified prompts or controls prevent submission; uncertain closing conditions leave the tab open. Early closing cannot guarantee continued generation—disable it if you need the tab to remain open.
- Hovered links work in normal content and open Shadow DOM, not closed Shadow DOM or child frames.

Independent of OpenAI; normal ChatGPT access and usage limits apply.

### “Your account changed. Send your message again”

ChatGPT can show this warning if the account identity changes between submission and processing the message. This can happen as a new tab finishes loading your account, even if you didn’t switch accounts. A visible user message isn’t proof that ChatGPT started a response.

Before sending, the extension waits for the page to finish loading and exactly one visible ChatGPT sidebar profile menu to be present and ready. If readiness can’t be verified in time, it leaves the tab open without sending. If ChatGPT still shows the warning, use **Retry** once in that tab instead of sharing the link again. To send manually, turn off **Automatically submit** in Options.

## Troubleshooting with a live debug session

Debugging a signed-in profile requires Chrome 144+ and a trusted debugger with access to the **whole profile**:

1. Enable **Allow remote debugging** at `chrome://inspect/#remote-debugging`.
2. Agree on the ChatGPT tabs and test conversations, then approve Chrome's connection prompt.
3. Disable remote debugging afterward.

If unavailable, check `chrome://version`. Do not use `--remote-debugging-port` on your everyday profile; Chrome 136+ restricts it for the default data directory. No profile copy or cookie export is needed. Report the actual extension error, not its `content.js` source listing.

See the [debugging workflow](AGENTS.md#live-chatgpt-troubleshooting) and [Chrome documentation](https://developer.chrome.com/docs/devtools/agents/use-cases/auto-connect).

## Development

Run `npm run check` for TypeScript, ESLint, unit tests, and a production build. Do not edit generated `dist/` files.

- [Behavior, architecture, and manual regressions](spec.md)
- [Contributor workflow, benchmarks, and release preparation](AGENTS.md)
- [Store listing and reviewer instructions](store/listing.md)
