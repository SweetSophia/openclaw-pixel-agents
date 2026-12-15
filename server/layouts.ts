import { lstatSync } from "node:fs";
import { basename, join } from "node:path";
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

/** Legacy layouts may differ from default.json only by case on case-sensitive storage. */
export function isDefaultLayoutFile(directory: string, file: string): boolean {
  if (file === "default.json") return true;
  if (file.toLowerCase() !== "default.json") return false;
  const options = { bigint: true, throwIfNoEntry: false } as const;
  const builtIn = lstatSync(join(directory, "default.json"), options);
  if (!builtIn) return false;
  const candidate = lstatSync(join(directory, file), options);
  return !!candidate && candidate.dev === builtIn.dev && candidate.ino === builtIn.ino;
}
