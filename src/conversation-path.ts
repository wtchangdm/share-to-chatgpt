const UUID_PATTERN = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const PERSISTED_PATH = new RegExp(`^/c/${UUID_PATTERN}/?$`, "i");
const LOCAL_PATH = new RegExp(`^/c/local-chatgpt%3A${UUID_PATTERN}/?$`, "i");

export function isPersistedConversationPath(pathname: string): boolean {
  return PERSISTED_PATH.test(pathname);
}

export function isLocalConversationPath(pathname: string): boolean {
  return LOCAL_PATH.test(pathname);
}
