import { basename } from "node:path";
import { isSafePersistedFilename } from "./persistence";

/** Return a single filename or reject the entire ID, never strip a path prefix. */
export function layoutFilename(id: unknown): string | null {
  if (typeof id !== "string" || id.length > 64 || !/^[a-zA-Z0-9_-]+$/.test(id)) return null;
  const name = `${id}.json`;
  const leaf = basename(name);
  return leaf === name && isSafePersistedFilename(leaf) ? leaf : null;
}

export function isValidLayoutId(id: unknown): boolean {
  return layoutFilename(id) !== null;
}
