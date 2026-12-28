// Builds the static landing page for Vercel into site/.
// Same page as the live demo, switched to data-mode="static": it reads web/proof.json
// (a recorded testnet run, see scripts/record-proof.mjs) instead of the demo server,
// so no key ever leaves this machine.
import { build } from "esbuild";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { vercelConfig } from "./site-config.mjs";

const SITE = (process.env.SITE_URL ?? "https://leash-orbit-mou.vercel.app").replace(/\/$/, "");
const root = fileURLToPath(new URL("..", import.meta.url));
const out = root + "site/";
// Clear the old build but keep the Vercel link (.vercel/), so `vercel deploy` reuses the project.
if (existsSync(out)) for (const f of readdirSync(out)) if (f !== ".vercel") rmSync(out + f, { recursive: true, force: true });
mkdirSync(out + "vendor", { recursive: true });

let html = readFileSync(root + "web/index.html", "utf8");
const swap = (a, b) => { if (!html.includes(a)) throw new Error("build-site: missing " + a); html = html.replace(a, b); };
swap('<html lang="en" data-theme="light">', '<html lang="en" data-theme="light" data-mode="static">');
swap('<meta name="robots" content="index, follow" />', `<meta name="robots" content="index, follow" />\n<link rel="canonical" href="${SITE}/" />\n<meta property="og:url" content="${SITE}/" />`);
html = html.replaceAll('content="/og.png"', `content="${SITE}/og.png"`);
writeFileSync(out + "index.html", html);

for (const f of ["proof.json", "orbit.js", "micro.js", "icon.svg", "favicon.ico", "apple-icon.png", "og.png", "manifest.webmanifest"]) cpSync(root + "web/" + f, out + f);
cpSync(root + "node_modules/motion/dist/motion.js", out + "vendor/motion.js");
cpSync(root + "node_modules/motion/LICENSE.md", out + "vendor/motion.LICENSE.md"); // MIT: the notice travels with the copy
for (const f of ["demo.mp4", "demo-poster.jpg", "demo.vtt", "demo-uncut-v5.mp4"]) if (existsSync(root + "docs/" + f)) cpSync(root + "docs/" + f, out + f);
// The "Try to break it" box: one function, bundled, that signs with public Pepe's published key. It simulates, and sends one capped case for real on POST ...&send=real.
if (existsSync(root + "deployments/public-pepe.json")) {
  await build({ entryPoints: [root + "src/live/api.ts"], bundle: true, platform: "node", target: "node22", format: "cjs", outfile: out + "api/try.js", logLevel: "warning" });
  writeFileSync(out + "api/package.json", '{ "type": "commonjs" }\n');
}
writeFileSync(out + "robots.txt", `User-agent: *\nAllow: /\nSitemap: ${SITE}/sitemap.xml\n`);
writeFileSync(out + "sitemap.xml", `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${SITE}/</loc></url></urlset>\n`);
writeFileSync(out + "vercel.json", JSON.stringify(vercelConfig, null, 2) + "\n");
writeFileSync(out + ".vercelignore", ".env*\n.vercel\n");
console.log(`built site/ for ${SITE}`);
