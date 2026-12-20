import type { ScheduleTrace } from "@zjunlp/orbit/contracts";

const limitBytes = 256 * 1024 * 1024;
const tooLarge =
  "Schedule exceeds 256 MiB uncompressed. Export fewer jobs or select a time range with --from-ms and --to-ms.";

export async function readScheduleFile(
  file: File,
  signal: AbortSignal,
  maxBytes = limitBytes,
): Promise<unknown> {
  const head = new Uint8Array(await file.slice(0, 2).arrayBuffer());
  signal.throwIfAborted();
  const gzip = /\.gz$/i.test(file.name) || (head[0] === 0x1f && head[1] === 0x8b);
  if (!gzip && file.size > maxBytes) throw new Error(tooLarge);
  if (gzip && typeof DecompressionStream === "undefined")
    throw new Error("This browser cannot decompress gzip. Open an uncompressed JSON file.");
  const data = gzip
    ? file.stream().pipeThrough(new DecompressionStream("gzip"), { signal })
    : file.stream();
  let size = 0;
  const bounded = data.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength;
        if (size > maxBytes) throw new Error(tooLarge);
        controller.enqueue(chunk);
      },
    }),
    { signal },
  );
  let text: string;
  try {
    text = await new Response(bounded).text();
  } catch (e) {
    signal.throwIfAborted();
    if (size > maxBytes) throw new Error(tooLarge);
    if (gzip) throw new Error("Invalid or truncated gzip file. Check the file and try again.");
    throw e;
  }
  signal.throwIfAborted();
  return JSON.parse(text);
}

export async function scheduleBlob(trace: ScheduleTrace, gzip: boolean) {
  const json = new Blob([JSON.stringify(trace)], { type: "application/json" });
  if (!gzip) return json;
  if (typeof CompressionStream === "undefined")
    throw new Error(
      "Gzip export requires a browser with CompressionStream. Choose Download for JSON.",
    );
  return new Response(json.stream().pipeThrough(new CompressionStream("gzip")), {
    headers: { "Content-Type": "application/gzip" },
  }).blob();
}
