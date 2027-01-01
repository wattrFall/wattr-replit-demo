import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// No public folder: Cloudflare would serve what is in one without asking the Worker.
export default defineConfig({ plugins: [cloudflare()], publicDir: false });
