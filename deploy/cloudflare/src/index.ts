/**
 * The only way in to the tester environment. The front page is public and is
 * answered from here. For everything else, Cloudflare Access has already checked
 * who is asking by the time this runs; the server behind it checks the signed
 * token again, so neither one relies on the other being set up right.
 */
import { DurableObject } from "cloudflare:workers";
import { welcome } from "./welcome.ts";

export interface Env {
  COCKPIT: DurableObjectNamespace<Cockpit>;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  PUBLIC_APP_URL: string;
  DATABASE_URL: string;
  SESSION_SECRET: string;
  MESSAGE_ENCRYPTION_KEY: string;
  RESET_SECRET: string;
}

const PORT = 8080;
const SLEEP_AFTER_MS = 10 * 60 * 1000;
const START_TIMEOUT_MS = 60 * 1000;
const RESET_PATH = "/internal/reset";
const RESET_HEADER = "x-wattr-reset-secret";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The server belongs beside the database, which the README puts in Singapore:
 * every page waits for several round trips between the two. Cloudflare reads the
 * hint only when an object is first created and never moves one, so changing
 * the place takes a new name. `constraints` in cloudflare.config.ts keeps the
 * container itself in the same part of the world.
 */
const HOME = { name: "cockpit-apac-se", locationHint: "apac-se" } as const;
/** The object used before, which may still be running a container after the move. */
const FORMER = "cockpit";
const cockpit = (env: Env) => env.COCKPIT.getByName(HOME.name, { locationHint: HOME.locationHint });

/** One container for everyone: testers share a workspace, and it sleeps when nobody is using it. */
export class Cockpit extends DurableObject<Env> {
  private starting?: Promise<void>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (ctx.container?.running) ctx.blockConcurrencyWhile(() => ctx.container!.setInactivityTimeout(SLEEP_AFTER_MS));
  }

  private async boot() {
    const container = this.ctx.container!;
    const env = {
      WATTR_TESTER_MODE: "true",
      ACCESS_TEAM_DOMAIN: this.env.ACCESS_TEAM_DOMAIN,
      ACCESS_AUD: this.env.ACCESS_AUD,
      PUBLIC_APP_URL: this.env.PUBLIC_APP_URL,
      DATABASE_URL: this.env.DATABASE_URL,
      SESSION_SECRET: this.env.SESSION_SECRET,
      MESSAGE_ENCRYPTION_KEY: this.env.MESSAGE_ENCRYPTION_KEY,
      RESET_SECRET: this.env.RESET_SECRET,
    };
    // A container keeps the settings it started with, so one left running
    // across a deploy that changed them has to be replaced.
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(env)));
    const settings = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    if (container.running && await this.ctx.storage.get("settings") !== settings) await container.destroy();
    if (!container.running) {
      await this.replaceFormer();
      // Internet access is for the database and Cloudflare's own signing keys.
      container.start({ enableInternet: true, env });
      await container.setInactivityTimeout(SLEEP_AFTER_MS);
      await this.ctx.storage.put("settings", settings);
    }
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      try {
        // Any answer means the server is up. Without a token that answer is a 401.
        const response = await container.getTcpPort(PORT).fetch("http://container/api/health");
        await response.body?.cancel();
        return;
      } catch {
        if (!container.running) throw new Error("The server stopped while starting. Check its logs.");
        await pause(250);
      }
    }
    throw new Error("The server did not start in time.");
  }

  /** Only one container may run, so the first start here stops the one left at the old place. */
  private async replaceFormer() {
    if (await this.ctx.storage.get("moved")) return;
    try {
      await this.env.COCKPIT.getByName(FORMER).retire();
      await this.ctx.storage.put("moved", true);
    } catch (error) {
      // It also stops by itself when idle, so this must not keep the app from starting.
      console.error("Could not stop the former container.", error);
    }
  }

  async retire() {
    if (this.ctx.container?.running) await this.ctx.container.destroy();
  }

  private async send(request: Request): Promise<Response> {
    // Requests that arrive together share one start, and a failed one can be retried.
    await (this.starting ??= this.boot().catch((error) => { this.starting = undefined; throw error; }));
    if (!this.ctx.container!.running) {
      this.starting = undefined;
      return this.send(request);
    }
    const url = new URL(request.url);
    return this.ctx.container!.getTcpPort(PORT).fetch(new Request(`http://container${url.pathname}${url.search}`, request));
  }

  async fetch(request: Request) {
    return this.send(request);
  }

  async reset() {
    const response = await this.send(new Request(`http://container${RESET_PATH}`, {
      method: "POST",
      headers: { [RESET_HEADER]: this.env.RESET_SECRET },
    }));
    await response.body?.cancel();
    if (!response.ok) throw new Error(`The nightly reset answered ${response.status}`);
  }
}

const refuse = (status: number, error: string) =>
  Response.json({ error }, { status, headers: { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });

export default {
  async fetch(request, env) {
    // Before the token check, and the same answer with or without one.
    const page = welcome(request);
    if (page) return page;
    // If the gate were ever removed by mistake, nothing would be served or woken up.
    if (!request.headers.get("Cf-Access-Jwt-Assertion")) return refuse(403, "Sign in through the invited link");
    const { pathname } = new URL(request.url);
    // Open pages ask this to learn whether their access still stands. Access decides before this line runs.
    if (pathname === "/session-check") return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
    if (pathname.toLowerCase().startsWith("/internal")) return refuse(404, "Not found");
    try {
      const forwarded = new Request(request, { redirect: "manual" });
      forwarded.headers.delete(RESET_HEADER);
      return await cockpit(env).fetch(forwarded);
    } catch (error) {
      console.error("The server could not answer.", error);
      if (request.headers.get("Accept")?.includes("text/html")) {
        return new Response(
          '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="refresh" content="5"><title>Waking up</title><body style="font:16px/1.5 system-ui;display:grid;place-items:center;min-height:90vh;margin:0 1.5rem"><p>Waking the sample environment. This page reloads by itself.</p>',
          { status: 503, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Retry-After": "5" } },
        );
      }
      return refuse(503, "The sample environment is waking up. Try again in a moment.");
    }
  },
  async scheduled(_controller, env) {
    await cockpit(env).reset();
  },
} satisfies ExportedHandler<Env>;
