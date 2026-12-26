import { randomBytes } from "node:crypto";

export const DATASET_PULL_GROUP = "dataset-pull";
export const BENCHMARK_PREPARATION_GROUP = "benchmark-preparation";

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const generatedId = new RegExp(`^[0-9]{8}-[0-9]{6}-[${ALPHABET}]{4}(?:[${ALPHABET}]{12})?$`);

/** Earlier releases generated four random characters instead of sixteen. */
export function isGeneratedId(name: string): boolean {
  return generatedId.test(name);
}

/** Sortable, readable id: `20260930-104233-k3m9y6v5d0fj7ch2`. */
export function newId(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  const rand = [...randomBytes(16)].map((b) => ALPHABET[b % 32]).join("");
  return `${stamp}-${rand}`;
}

export const nowIso = () => new Date().toISOString();
