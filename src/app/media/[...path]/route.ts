import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";

import { resolveUpload } from "@/lib/media/store";
import { shareFile } from "@/lib/media/url";

const TYPES: Record<string, string> = {
  webp: "image/webp",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  avif: "image/avif",
  gif: "image/gif",
  svg: "image/svg+xml",
};

/**
 * Serves uploaded media from UPLOAD_DIR.
 *
 * Files are immutable once written — a replacement is a new upload with a new
 * name — so everything is cached for a year. `deploy/nginx.conf` serves this
 * directory straight off disk, but the production server's vhost has no such
 * alias and sends `/media/` here (Batch 28's record of its nginx; corrected in
 * Batch 29), so this route serves production's pictures as well as
 * development's.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ path: string[] }> },
) {
  const found = await locate(params);
  if (found instanceof Response) return found;
  const stream = Readable.toWeb(createReadStream(found.full)) as WebReadableStream<Uint8Array>;
  return new Response(stream as unknown as BodyInit, { headers: found.headers });
}

/**
 * HEAD answers with GET's headers and no body, and never opens the file.
 *
 * Without its own handler Next answers a HEAD by running GET and discarding
 * the stream, which the December 2026 Next.js security release names as a
 * denial-of-service path for streaming route handlers (GHSA-88fg-wmqf-r2vf;
 * the advisory's own workaround is this export). Batch 29.
 */
export async function HEAD(
  _request: Request,
  { params }: { params: Promise<{ path: string[] }> },
) {
  const found = await locate(params);
  if (found instanceof Response) return new Response(null, { status: found.status });
  return new Response(null, { headers: found.headers });
}

async function locate(
  params: Promise<{ path: string[] }>,
): Promise<Response | { full: string; headers: Headers }> {
  const { path: segments } = await params;
  // The store is flat: one segment, and nothing that looks like a traversal —
  // or `share/<stem>.webp`, a share image's 1600 rendition at the address
  // crawlers may fetch (`shareSrc`, Batch 26). That form names a rendition and
  // nothing else: never an original, never an SVG, which has none.
  const name =
    segments.length === 1 ? segments[0]! : segments.length === 2 && segments[0] === "share" ? shareFile(segments[1]!) : null;
  if (!name) return new Response("Not found", { status: 404 });

  const full = await resolveUpload(name);
  if (!full) return new Response("Not found", { status: 404 });

  let info;
  try {
    info = await stat(full);
    if (!info.isFile()) return new Response("Not found", { status: 404 });
  } catch {
    return new Response("Not found", { status: 404 });
  }

  const extension = name.split(".").pop()?.toLowerCase() ?? "";
  const contentType = TYPES[extension];
  if (!contentType) return new Response("Not found", { status: 404 });

  const headers = new Headers({
    "content-type": contentType,
    "content-length": String(info.size),
    "cache-control": "public, max-age=31536000, immutable",
    "x-content-type-options": "nosniff",
  });

  // An SVG is a document, not just pixels: even after sanitising, it is served
  // with nothing it could use if something slipped through.
  if (contentType === "image/svg+xml") {
    headers.set(
      "content-security-policy",
      "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    );
  }

  return { full, headers };
}
