import type { IncomingMessage } from "http";

export function readBody(req: IncomingMessage, maxBytes = Infinity): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += Buffer.byteLength(chunk);
      if (size > maxBytes) {
        chunks.length = 0;
        reject(new RangeError("Request body too large."));
        return;
      }
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString()));
    req.on("error", reject);
  });
}

export async function readJsonBody<T>(req: IncomingMessage, maxBytes = Infinity): Promise<T> {
  const raw = await readBody(req, maxBytes);
  return raw ? (JSON.parse(raw) as T) : ({} as T);
}
