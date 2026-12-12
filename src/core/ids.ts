import { randomUUID } from "node:crypto";

/** Opaque stable identifier (UUID v4). */
export function newId(): string {
  return randomUUID();
}

/** Short, human-friendly suffix derived from an id (first 4 hex chars). */
export function shortId(id: string): string {
  return id.replaceAll("-", "").slice(0, 4);
}
