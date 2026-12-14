// Renders each assets/src/<name>.html to assets/<out>.png at 2x. Run: node assets/src/render.mjs
import { chromium } from "/Users/apple/Desktop/my-portfolio/site/node_modules/playwright/index.mjs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const jobs = { hero: "hero-banner", arch: "architecture-top-level", console: "mockup-workspace-console", usecases: "mockup-use-cases", bench: "benchmarks-scale" };
const b = await chromium.launch();
for (const [src, out] of Object.entries(jobs)) {
  const p = await b.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  await p.goto("file://" + join(here, src + ".html"));
  await p.evaluate(() => document.fonts.ready);
  const h = await p.evaluate(() => document.body.scrollHeight);
  await p.setViewportSize({ width: 1440, height: h });
  await p.screenshot({ path: join(here, "..", out + ".png"), clip: { x: 0, y: 0, width: 1440, height: h } });
  console.log(out, h);
}
await b.close();
