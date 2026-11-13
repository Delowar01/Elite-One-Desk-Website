import { NextResponse, type NextRequest } from "next/server";

import { DEFAULT_LOCALE, LOCALES } from "@/lib/i18n/config";

/**
 * Two jobs, both of which have to happen before a route is resolved:
 *
 *  1. Language routing. English is served from the root (`/about`) and Arabic
 *     from `/ar/about`; internally both are the same `[lang]` route, so `/about`
 *     is rewritten onto `/en/about`. `/en/...` is a 301 back to the clean form
 *     so one page never has two indexable addresses.
 *
 *  2. Content-Security-Policy with a per-request nonce. Next's bootstrap is an
 *     inline script, so a policy worth having needs a nonce rather than
 *     `unsafe-inline`; the nonce travels to the renderer on a request header.
 */

const PUBLIC_FILE = /\.(?:png|jpe?g|gif|webp|avif|svg|ico|css|js|map|txt|xml|woff2?|ttf|pdf|mp4|webm)$/i;

const SKIP_PREFIXES = ["/_next", "/api", "/media", "/admin", "/monitoring"];

/**
 * Marks the request a rewrite produced.
 *
 * A rewrite re-enters middleware in a production build, so the second pass sees
 * `/en/about` and would 301 it straight back to `/about` — the request the
 * rewrite had just created. This header is how the second pass recognises
 * itself. It is a hint, not a control: a client that forged it would reach
 * `/en/about` without the redirect, which renders the same page and still
 * carries `/about` as its canonical address.
 */
const REWRITE_MARKER = "x-eod-rewritten";

function buildCsp(nonce: string, isDev: boolean): string {
  const directives: Array<[string, string]> = [
    ["default-src", "'self'"],
    ["base-uri", "'self'"],
    ["object-src", "'none'"],
    ["frame-ancestors", "'self'"],
    ["form-action", "'self'"],
    [
      "script-src",
      [
        "'self'",
        `'nonce-${nonce}'`,
        "'strict-dynamic'",
        // Ignored wherever 'strict-dynamic' is understood; the documented
        // fallback for browsers that are not there yet.
        "'unsafe-inline'",
        "https:",
        isDev ? "'unsafe-eval'" : "",
      ]
        .filter(Boolean)
        .join(" "),
    ],
    // React and Tailwind both emit inline <style>; there is no nonce path for
    // them today, and a style injection cannot exfiltrate on its own.
    ["style-src", "'self' 'unsafe-inline'"],
    ["img-src", "'self' data: blob: https://i.ytimg.com https://img.youtube.com https://*.googleusercontent.com"],
    ["font-src", "'self'"],
    [
      "connect-src",
      [
        "'self'",
        "https://www.google-analytics.com",
        "https://analytics.google.com",
        "https://*.analytics.google.com",
        "https://*.google-analytics.com",
        "https://stats.g.doubleclick.net",
        "https://connect.facebook.net",
        isDev ? "ws:" : "",
      ]
        .filter(Boolean)
        .join(" "),
    ],
    [
      // 'self' is the admin preview framing the real public page; the rest are
      // the embeds the site is allowed to show.
      "frame-src",
      "'self' https://www.youtube-nocookie.com https://www.youtube.com https://www.google.com https://maps.google.com https://www.googletagmanager.com",
    ],
    ["media-src", "'self'"],
    ["worker-src", "'self' blob:"],
    ["manifest-src", "'self'"],
  ];
  if (!isDev) directives.push(["upgrade-insecure-requests", ""]);
  return directives.map(([k, v]) => (v ? `${k} ${v}` : k)).join("; ");
}

export function middleware(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const isDev = process.env.NODE_ENV !== "production";

  const isSubRequest = request.headers.get(REWRITE_MARKER) === "1";

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("x-pathname", pathname);

  const finish = (response: NextResponse) => {
    response.headers.set("Content-Security-Policy", buildCsp(nonce, isDev));
    /**
     * A Version Compare pane (Batch 16) is a page of this site showing a state
     * it no longer has, to a signed-in editor. It is never a search result and
     * never stored by anything between the server and that editor — whether
     * the session turned out to be allowed to see it or not, so the answer
     * does not depend on anything the request cannot see.
     *
     * A reusable component's own preview (Batch 17) is the same kind of
     * thing — a signed-in editor looking at content that is not live — and
     * gets the same headers, for the same reasons. So does a draft preview,
     * the Visual Editor's canvas included (Batch 21): a page asked for with
     * `?preview` may be showing unpublished drafts, and nothing between the
     * server and the editor should keep a copy of it.
     */
    if (
      request.nextUrl.searchParams.has("compare") ||
      request.nextUrl.searchParams.has("component") ||
      request.nextUrl.searchParams.has("preview")
    ) {
      response.headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
      response.headers.set("Cache-Control", "private, no-store, max-age=0");
    }
    return response;
  };

  const skip =
    SKIP_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`)) ||
    PUBLIC_FILE.test(pathname);

  if (skip) {
    return finish(NextResponse.next({ request: { headers: requestHeaders } }));
  }

  // `/en/about` is the internal shape, never a public address. Only a request
  // that actually arrived that way is redirected; the identical path produced
  // by the rewrite below is left alone.
  if (
    !isSubRequest &&
    (pathname === `/${DEFAULT_LOCALE}` || pathname.startsWith(`/${DEFAULT_LOCALE}/`))
  ) {
    const target = pathname.slice(DEFAULT_LOCALE.length + 1) || "/";
    const publicOrigin =
      process.env.NODE_ENV === "production" && process.env.NEXT_PUBLIC_SITE_URL
        ? process.env.NEXT_PUBLIC_SITE_URL.replace(/\/+$/, "")
        : request.nextUrl.origin;

    return finish(
      NextResponse.redirect(new URL(`${target}${search}`, publicOrigin), 301),
    );
  }

  const hasLocale = LOCALES.some(
    (l) => pathname === `/${l}` || pathname.startsWith(`/${l}/`),
  );
  if (hasLocale) {
    return finish(NextResponse.next({ request: { headers: requestHeaders } }));
  }

  const url = request.nextUrl.clone();

  // This rewrite is an internal hop back to the local Next.js server.
  // The public request may arrive through Nginx as HTTPS, but port 3000
  // itself serves plain HTTP only.
  url.protocol = "http:";
  url.hostname = "127.0.0.1";
  url.port = process.env.PORT ?? "3000";
  url.pathname = `/${DEFAULT_LOCALE}${pathname === "/" ? "" : pathname}`;

  requestHeaders.set(REWRITE_MARKER, "1");
  /**
   * The hop gets a connection of its own (Batch 28, REL-OD1).
   *
   * Next serves this rewrite by proxying it back into this server: it reads the
   * URL above as `localhost`, a different origin from the `127.0.0.1` it listens
   * on. Its proxy (httpxy) sends the hop through a shared keep-alive pool with
   * no idle timeout, while Node closes an idle connection after its own
   * keep-alive timeout (about 6 s). A request that took a pooled connection in
   * the same moment failed — "Failed to proxy … read ECONNRESET" or "socket
   * hang up" — and the visitor got a 500.
   *
   * The proxy copies this request's headers onto the hop. With
   * `Connection: close` there, this server answers the hop with `close` and
   * closes it, and the proxy's client destroys that socket instead of returning
   * it to the pool — which is what Next 15's proxy did for every rewrite.
   * Nothing is left in the pool, so nothing can go stale there. That holds while
   * this rewrite is the only request proxied to the server's own port: a
   * proxied request without the header would leave a pooled socket that an
   * English hop could take.
   *
   * The proxy also copies the hop's answer headers back, so an English page
   * answers `Connection: close` to its client as well, as on Next 15. Behind
   * nginx's default upstream (HTTP/1.0) that changes nothing. Behind a
   * keep-alive upstream, such as deploy/nginx.conf's, nginx opens a new
   * connection to this server for each English page. tests/self-proxy.test.ts.
   */
  requestHeaders.set("connection", "close");
  return finish(NextResponse.rewrite(url, { request: { headers: requestHeaders } }));
}

export const config = {
  matcher: [
    // Everything except Next's own asset pipeline and the favicon shortcuts.
    "/((?!_next/static|_next/image|favicon.ico).*)",
  ],
};
