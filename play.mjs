import puppeteer from "puppeteer";
import fs from "fs";

const base = process.env.BASE_URL.replace(/\/$/, "");
const searchPath = process.env.SEARCH_PATH || "/search";
const query = process.env.QUERY || "moana";
const slug = query.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const networkMedia = [];
const responseTypes = {};

const browser = await puppeteer.launch({
  headless: true,
  args: ["--no-sandbox", "--disable-setuid-sandbox", "--autoplay-policy=no-user-gesture-required"]
});
const page = await browser.newPage();
await page.setViewport({ width: 1366, height: 768 });
await page.setUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36");

page.on("response", response => {
  const url = response.url();
  const type = response.headers()["content-type"] || "";
  responseTypes[type] = (responseTypes[type] || 0) + 1;
  const isMedia = /\.(m3u8|mpd|mp4|webm|vtt|srt)(\?|$)/i.test(url) ||
    type.includes("mpegurl") || type.includes("dash+xml") ||
    type.startsWith("video/") || type.includes("text/vtt");
  if (!isMedia) return;
  networkMedia.push({
    url, status: response.status(), contentType: type,
    frameUrl: response.frame()?.url() || null,
    requestHeaders: response.request().headers(),
    time: new Date().toISOString()
  });
  console.log("MEDIA:", response.status(), type, url.slice(0, 180));
});

async function inspect(label) {
  const frames = [];
  for (const frame of page.frames()) {
    try {
      const data = await frame.evaluate(() => ({
        url: location.href,
        title: document.title,
        cloudflare: /just a moment|checking your browser/i.test(document.body?.innerText || ""),
        videos: [...document.querySelectorAll("video")].map(v => ({ src: v.src, currentSrc: v.currentSrc, poster: v.poster })),
        sources: [...document.querySelectorAll("source")].map(s => s.src),
        iframes: [...document.querySelectorAll("iframe")].map(f => f.src),
        buttons: [...document.querySelectorAll("button, a, [role='button']")]
          .map(e => ({
            text: (e.innerText || "").trim().replace(/\s+/g, " ").slice(0, 80),
            aria: e.getAttribute("aria-label") || "",
            title: e.getAttribute("title") || "",
            href: e.href || ""
          }))
          .filter(x => x.text || x.aria || x.title)
          .slice(0, 60)
      }));
      frames.push(data);
    } catch (e) {
      frames.push({ url: frame.url(), error: String(e).slice(0, 200) });
    }
  }
  console.log(label, JSON.stringify(frames, null, 2));
  return frames;
}

async function tryPlay(label) {
  const clicked = await page.evaluate(() => {
    const els = [...document.querySelectorAll("button, a, [role='button'], div")];
    const el = els.find(e => {
      const t = ((e.innerText || "") + " " + (e.getAttribute?.("aria-label") || "")).trim().toLowerCase();
      return t === "play" || t === "watch" || t === "watch now" || t.includes("play movie") || t.includes("watch movie");
    });
    if (el) { el.click(); return (el.innerText || el.getAttribute("aria-label") || el.tagName).trim().slice(0, 80); }
    return null;
  }).catch(() => null);
  console.log("TRY PLAY", label, "clicked:", clicked);
  await new Promise(r => setTimeout(r, 10000));
  await page.evaluate(() => document.querySelector("video")?.play().catch(() => {})).catch(() => {});
  await new Promise(r => setTimeout(r, 5000));
}

let searchUrl = searchPath.includes("{query}")
  ? base + searchPath.replace("{query}", slug)
  : base + searchPath;

console.log("Opening:", searchUrl);
await page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
await new Promise(r => setTimeout(r, 5000));

if (!searchPath.includes("{query}")) {
  const input = await page.$("input[type='search'], input[placeholder*='earch' i], input[name*='search' i], input[type='text']");
  if (input) {
    await input.click();
    await input.type(query, { delay: 80 });
    await page.keyboard.press("Enter");
    await new Promise(r => setTimeout(r, 6000));
  }
}

const results = await page.evaluate((q, s) => {
  const badText = /^(home|movies|tv|series|tv series|genre|genres|login|sign in|search|menu|anime|shorts|trending|latest|downloads|upload movie|p-stream)$/i;
  const badPath = /\/(tv-series|anime|shorts|trending|latest|genres|downloads|upload|login|search)\/?$/i;
  const seen = new Set();
  return [...document.querySelectorAll("a[href]")]
    .map(a => ({ text: (a.innerText || a.title || "").trim().replace(/\s+/g, " "), href: a.href }))
    .filter(x => x.text.length > 2 && x.href.startsWith(location.origin))
    .filter(x => !badText.test(x.text) && !badPath.test(new URL(x.href).pathname))
    .filter(x => x.href !== location.href)
    .filter(x => !seen.has(x.href) && seen.add(x.href))
    .sort((a, b) => {
      const score = x => (x.text.toLowerCase().includes(q.toLowerCase()) ? 2 : 0) + (x.href.toLowerCase().includes(s) ? 1 : 0);
      return score(b) - score(a);
    })
    .slice(0, 30);
}, query, slug);

console.log("RESULTS:", JSON.stringify(results, null, 2));
const searchFrames = await inspect("SEARCH PAGE:");
let movieFrames = [];

if (results[0]) {
  console.log("Opening first result:", results[0].href);
  await page.goto(results[0].href, { waitUntil: "domcontentloaded", timeout: 60000 })
    .catch(e => console.log(e.message));
  await new Promise(r => setTimeout(r, 8000));
  movieFrames = await inspect("MOVIE PAGE BEFORE PLAY:");
  await tryPlay("first");
  movieFrames = await inspect("MOVIE PAGE AFTER PLAY:");
  if (networkMedia.length === 0) {
    await tryPlay("second");
    movieFrames = await inspect("MOVIE PAGE AFTER SECOND PLAY:");
  }
}

fs.writeFileSync("diagnostics.json", JSON.stringify({
  testedAt: new Date().toISOString(), base, searchPath, query, slug,
  finalUrl: page.url(), results, searchFrames, movieFrames, responseTypes, networkMedia
}, null, 2));

console.log("DONE. Media found:", networkMedia.length);
await browser.close();
