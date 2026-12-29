/**
 * The last `keep` bytes of a response body, read as it streams; null once the body passes `max` bytes
 * (by its Content-Length, or as it arrives: the read stops there, so a huge or endless body never sits
 * in memory). `keep = max` gives the whole body. The text may start mid-line, and a cut multi-byte
 * character decodes as a replacement character, never an error. A failed read throws the stream's error.
 */
export async function readBodyTail(response: Response, keep: number, max: number): Promise<string | null> {
  const declared = Number(response.headers.get("content-length") ?? "NaN");
  if (Number.isFinite(declared) && declared > max) {
    await response.body?.cancel();
    return null;
  }
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let kept = 0;
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
    kept += value.byteLength;
    while (chunks.length > 1 && kept - chunks[0]!.byteLength >= keep) kept -= chunks.shift()!.byteLength;
  }
  const joined = new Uint8Array(kept);
  let at = 0;
  for (const chunk of chunks) {
    joined.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(joined.subarray(Math.max(0, kept - keep)));
}
