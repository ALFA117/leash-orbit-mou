// Builds the static landing page for Vercel into site/.
// Same page as the live demo, switched to data-mode="static": it reads web/proof.json
// (a recorded testnet run, see scripts/record-proof.mjs) instead of the demo server,
// so no key ever leaves this machine.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const SITE = (process.env.SITE_URL ?? "https://leash-orbit-mou.vercel.app").replace(/\/$/, "");
const root = new URL("..", import.meta.url).pathname;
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

for (const f of ["ambient.js", "proof.json", "icon.svg", "apple-icon.png", "og.png", "manifest.webmanifest"]) cpSync(root + "web/" + f, out + f);
cpSync(root + "node_modules/motion/dist/motion.js", out + "vendor/motion.js");
for (const f of ["demo.mp4", "demo-poster.jpg"]) if (existsSync(root + "docs/" + f)) cpSync(root + "docs/" + f, out + f);
writeFileSync(out + "robots.txt", `User-agent: *\nAllow: /\nSitemap: ${SITE}/sitemap.xml\n`);
writeFileSync(out + "sitemap.xml", `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${SITE}/</loc></url></urlset>\n`);
writeFileSync(out + "vercel.json", JSON.stringify({ cleanUrls: true, headers: [{ source: "/(.*)", headers: [{ key: "X-Content-Type-Options", value: "nosniff" }, { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" }] }] }, null, 2) + "\n");
writeFileSync(out + ".vercelignore", ".env*\n.vercel\n");
console.log(`built site/ for ${SITE}`);
