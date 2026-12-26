import { Transform } from "node:stream";

export const REDACTED = "[redacted]";
/** Shorter values are too likely to occur by chance to be replaced safely. */
const MIN_SECRET = 8;

export function safeUtf8End(buf: Buffer): number {
  // Walk back over continuation bytes to the lead byte and drop the sequence if incomplete.
  let i = buf.length - 1;
  let cont = 0;
  while (i >= 0 && ((buf[i] ?? 0) & 0xc0) === 0x80 && cont < 3) {
    i--;
    cont++;
  }
  if (i < 0) return buf.length;
  const lead = buf[i] ?? 0;
  const need = lead >= 0xf0 ? 3 : lead >= 0xe0 ? 2 : lead >= 0xc0 ? 1 : 0;
  return need > cont ? i : buf.length;
}

/** Replaces every occurrence of known secrets. */
export class Redactor {
  private readonly secrets: string[];

  constructor(secrets: Iterable<string>) {
    this.secrets = [...new Set([...secrets].filter((s) => s.length >= MIN_SECRET))].sort(
      (a, b) => b.length - a.length,
    );
  }

  get empty(): boolean {
    return this.secrets.length === 0;
  }

  /** Maximum UTF-8 byte length, for log windows read by byte offset. */
  get maxLength(): number {
    return Math.max(0, ...this.secrets.map((s) => Buffer.byteLength(s)));
  }

  apply(text: string): string {
    if (!this.secrets.some((secret) => text.includes(secret))) return text;
    const buf = Buffer.from(text);
    return this.applyWindow(buf, 0, buf.length);
  }

  /** Redact a byte window using its surrounding context, keeping offsets in the original file. */
  applyWindow(buf: Buffer, from: number, to: number): string {
    const matches: [number, number][] = [];
    for (const secret of this.secrets) {
      const value = Buffer.from(secret);
      let previous: [number, number] | undefined;
      for (let at = buf.indexOf(value); at >= 0 && at < to; at = buf.indexOf(value, at + 1)) {
        const end = at + value.length;
        if (end <= from) continue;
        if (previous && at < previous[1]) previous[1] = end;
        else {
          previous = [at, end];
          matches.push(previous);
        }
      }
    }
    matches.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    let cursor = from;
    let out = "";
    for (const [start, end] of matches) {
      if (end <= cursor) continue;
      if (start >= cursor) out += buf.subarray(cursor, start).toString("utf8") + REDACTED;
      cursor = end;
    }
    return out + buf.subarray(Math.min(cursor, to), to).toString("utf8");
  }

  /** Keep raw bytes on both sides of the cut so overlapping values stay masked across chunks. */
  stream({ final = true }: { final?: boolean } = {}): Transform {
    const keep = Math.max(0, this.maxLength - 1);
    let carry: Buffer = Buffer.alloc(0);
    let from = 0;
    return new Transform({
      transform: (chunk: Buffer, _enc, done) => {
        const input = carry.length ? Buffer.concat([carry, chunk]) : chunk;
        const end = Math.max(from, input.length - keep);
        const to = from + safeUtf8End(input.subarray(from, end));
        const output = this.applyWindow(input, from, to);
        const start = Math.max(0, to - keep);
        carry = input.subarray(start);
        from = to - start;
        done(null, output);
      },
      flush: (done) => done(null, final ? this.applyWindow(carry, from, carry.length) : ""),
    });
  }
}

/** `sk-…a1b2`-style hint that identifies a secret without revealing it. */
export function maskSecret(secret: string): string {
  const s = secret.trim();
  if (s.length < 12) return "…";
  const prefix = /^[A-Za-z]{2,8}[-_]/.exec(s)?.[0] ?? "";
  return `${prefix}…${s.slice(-4)}`;
}

const PATTERNS = [
  /\bsk-(?:proj-|ant-api\d+-)?[A-Za-z0-9_-]{20,}/,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{30,})\b/,
  /\bAIza[A-Za-z0-9_-]{30,}/,
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}/i,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:]+:[^\s/@]{8,}@/i,
  /\b(?:[A-Za-z0-9]{1,32}[_-]){0,8}(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|password|passwd|client[_-]?secret|private[_-]?key)["']?\s*[=:]\s*["']?[A-Za-z0-9_+./=-]{8,}/i,
];

export const hasSecretPattern = (text: string): boolean =>
  PATTERNS.some((pattern) => pattern.test(text));

const SENSITIVE_KEY =
  /^(?:[A-Za-z0-9]{1,32}[_-]){0,8}(?:(?:api|access|auth|refresh)[_-]?(?:key|token)|password|passwd|client[_-]?secret|private[_-]?key|token|secret)$/i;
const PLACEHOLDER = /^(?:\[redacted\]|\$\{[^}]+\}|<[^>]+>)$/i;

export const isSecretField = (key: string, value: unknown): boolean =>
  SENSITIVE_KEY.test(key) &&
  typeof value === "string" &&
  value.length >= 8 &&
  !PLACEHOLDER.test(value);
