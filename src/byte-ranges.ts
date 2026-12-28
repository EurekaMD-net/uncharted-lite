import type { Context, Next } from "hono";

/**
 * Range requests (RFC 9110 §14) in front of serveStatic, which in
 * @hono/node-server 1.x throws on a start past the end of the file (a 500)
 * and misreads `bytes=-N` and `bytes=0-0`. It never sees the header here: it
 * answers with the whole file and this cuts the piece out. That buffers the
 * file, which is fine for a web build of small assets.
 *
 * One range is served. Anything else (several ranges, another unit, a
 * malformed value) is ignored, as the RFC allows: the whole file, 200.
 */
export async function byteRanges(c: Context, next: Next): Promise<void> {
  const header = c.req.header("range");
  if (header === undefined) return next();
  c.req.raw.headers.delete("range");
  await next();

  const range = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!range || c.req.method !== "GET" || c.res.status !== 200) return;
  const [, first, last] = range;
  if (!first && !last) return;
  if (first && last && Number(last) < Number(first)) return;

  const file = await c.res.arrayBuffer();
  const size = file.byteLength;
  // Without a first position, `last` counts bytes from the end of the file.
  const start = first ? Number(first) : Math.max(size - Number(last), 0);
  const end = first && last ? Math.min(Number(last), size - 1) : size - 1;

  const headers = new Headers(c.res.headers);
  c.res = undefined; // otherwise hono copies the old headers over the new ones
  if (start >= size) {
    headers.delete("Content-Type");
    headers.set("Content-Length", "0");
    headers.set("Content-Range", `bytes */${size}`);
    c.res = new Response(null, { status: 416, headers });
    return;
  }
  headers.set("Accept-Ranges", "bytes");
  headers.set("Content-Length", String(end - start + 1));
  headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
  c.res = new Response(file.slice(start, end + 1), { status: 206, headers });
}
