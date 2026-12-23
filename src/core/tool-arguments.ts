const UNREADABLE_KEY = "__unparsedToolInput";

export const UNREADABLE_CALL_ADVICE =
  "The arguments were not valid JSON, so nothing ran. Send the same call again with valid JSON.";

export function isUnreadableCall(args: Readonly<Record<string, unknown>>): boolean {
  return Object.hasOwn(args, UNREADABLE_KEY);
}
