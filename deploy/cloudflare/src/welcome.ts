/**
 * The public front page: the only thing answered without a sign-in. Its files
 * are part of this Worker, so showing it never wakes the container or the
 * database, and there is nothing else here to reach.
 */
import files from "../welcome/files.json" with { type: "json" };
import { PUBLIC_PATHS } from "./public-paths.ts";

type WelcomeFile = { path: string; type: string; etag: string; body: string; base64?: boolean };

const pages = new Map<string, WelcomeFile>();
for (const file of files as WelcomeFile[]) if ((PUBLIC_PATHS as readonly string[]).includes(file.path)) pages.set(file.path, file);

const HEADERS = {
  // The page may load its own files and its font, and can send nothing anywhere.
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Robots-Tag": "noindex, nofollow",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "same-origin",
};

/** What a path comes to once encoding, case, extra slashes, dots and ";" are undone, however often they were applied. */
function plainPath(pathname: string) {
  let path = pathname;
  for (let round = 0; round < 5; round += 1) {
    try {
      const decoded = decodeURIComponent(path);
      if (decoded === path) break;
      path = decoded;
    } catch { break; }
  }
  const parts: string[] = [];
  for (const part of path.toLowerCase().split(/[/\\]+/)) {
    const name = part.split(";")[0].trim();
    if (name === "..") parts.pop();
    else if (name && name !== ".") parts.push(name);
  }
  return `/${parts.join("/")}`;
}

/**
 * Answers for the public paths, or undefined when the request is not for one.
 *
 * Access and this Worker each read the path. If Access ever took a disguised
 * spelling of a public path for the real one, it would let the request through
 * unchecked, along with any made-up token in it. So only the exact spelling is
 * served, and every other spelling is refused here, whatever token it carries.
 */
export function welcome(request: Request): Response | undefined {
  const { pathname, searchParams } = new URL(request.url);
  const refuse = (status: number, error: string, headers = {}) => Response.json({ error }, { status, headers: { ...HEADERS, "Cache-Control": "no-store", ...headers } });
  const file = pages.get(pathname);
  if (!file) {
    const plain = plainPath(pathname);
    const lookalike = (PUBLIC_PATHS as readonly string[]).includes(plain) || plain === "/welcome" || plain.startsWith("/welcome/");
    return lookalike ? refuse(404, "Not found") : undefined;
  }
  if (request.method !== "GET" && request.method !== "HEAD") return refuse(405, "Method not allowed", { Allow: "GET, HEAD" });
  const etag = `"${file.etag}"`;
  const headers = {
    ...HEADERS,
    "Content-Type": file.type,
    ETag: etag,
    // A file asked for by its version never changes; anything else is checked each time.
    "Cache-Control": searchParams.get("v") === file.etag ? "public, max-age=31536000, immutable" : "public, max-age=0, must-revalidate",
  };
  if (request.headers.get("If-None-Match")?.replace(/^W\//, "") === etag) return new Response(null, { status: 304, headers });
  if (request.method === "HEAD") return new Response(null, { headers });
  return new Response(file.base64 ? Uint8Array.from(atob(file.body), (char) => char.charCodeAt(0)) : file.body, { headers });
}
