/**
 * A stand-in for Cloudflare Access in front of the tester Worker, for tests.
 * It applies a gate's public path rules the way Cloudflare documents them, and
 * is otherwise the least helpful gate it could be: on a public path it passes
 * everything the visitor sent straight through, made-up tokens included.
 */
import type { IncomingMessage, ServerResponse } from "node:http";

export type PathRule = { behavior: string; path_pattern: string };

/** A rule covers its own path only; "*" matches within the segment it is written in, and a last "*" everything below. */
export function ruleMatches(pattern: string, path: string) {
  const wanted = pattern.split("/");
  const given = path.split("/");
  if (wanted.at(-1) === "*" ? given.length < wanted.length : given.length !== wanted.length) return false;
  return wanted.every((segment, index) => {
    const [before, after] = segment.split("*");
    return after === undefined ? segment === given[index] : given[index].length >= before.length + after.length && given[index].startsWith(before) && given[index].endsWith(after);
  });
}

export type Edge = {
  /** The gate's rules now; undefined when there is no gate at all. */
  rules: () => PathRule[] | undefined;
  /** The signed token for a session cookie that still stands. */
  tokenFor: (cookie: string | undefined) => string | undefined;
  /** How the gate reads a path before matching it. Cloudflare does not say, so tests try more than one way. */
  readPath?: (path: string) => string;
  loginUrl: (request: IncomingMessage) => string;
  worker: (request: Request) => Promise<Response>;
  /** Test origins are not https; the Worker is told the address it would really have. */
  origin: (request: IncomingMessage) => string;
};

export function createEdge(edge: Edge) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) if (value !== undefined && !name.startsWith(":")) headers.set(name, String(value));
    const raw = req.url!.split("?")[0];
    const path = edge.readPath?.(raw) ?? raw;
    const rules = edge.rules();
    if (rules && !rules.some((rule) => rule.behavior === "public" && ruleMatches(rule.path_pattern, path))) {
      const token = edge.tokenFor(req.headers.cookie?.match(/(?:^|;\s*)CF_Authorization=([^;]+)/)?.[1]);
      if (!token) {
        if (req.headers["x-requested-with"] === "XMLHttpRequest") res.writeHead(401).end();
        else res.writeHead(302, { location: edge.loginUrl(req) }).end();
        return;
      }
      headers.set("cf-access-jwt-assertion", token);
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = req.method === "GET" || req.method === "HEAD" || !chunks.length ? undefined : Buffer.concat(chunks);
    const answer = await edge.worker(new Request(`${edge.origin(req)}${req.url}`, { method: req.method, headers, body, redirect: "manual" }));
    res.writeHead(answer.status, Object.fromEntries(answer.headers));
    res.end(Buffer.from(await answer.arrayBuffer()));
  };
}
