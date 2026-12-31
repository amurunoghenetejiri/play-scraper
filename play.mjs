import puppeteer from "puppeteer";
import fs from "fs";

const base = process.env.BASE_URL.replace(/\/$/, "");
const searchPath = process.env.SEARCH_PATH || "/search";
const query = process.env.QUERY || "moana";
const networkMedia = [];
const responseTypes = {};

const browser = await puppeteer.launch({
  headless: true,
  args: ["--no-sandbox", "--disable-setuid-sandbox", "--autoplay-policy=no-user-gesture-required"]
});
const page = await browser.newPage();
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
        iframes: [...document.querySelectorAll("iframe")].map(f => f.src)
      }));
      frames.push(data);
    } catch (e) {
      frames.push({ url: frame.url(), error: String(e).slice(0, 200) });
    }
  }
  console.log(label, JSON.stringify(frames, null, 2));
  return frames;
}

let searchUrl = searchPath.includes("{query}")
  ? base + searchPath.replace("{query}", encodeURIComponent(query))
  : base + searchPath;

console.log("Opening:", searchUrl);
await page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
await new Promise(r => setTimeout(r, 4000));

if (!searchPath.includes("{query}")) {
  const input = await page.$("input[type='search'], input[placeholder*='earch' i], input[name*='search' i], input[type='text']");
  if (input) {
    await input.click();
    await input.type(query, { delay: 80 });
    await page.keyboard.press("Enter");
    await new Promise(r => setTimeout(r, 6000));
  }
}

const results = await page.evaluate((q) => {
  const bad = /^(home|movies|tv|series|genre|login|sign|search|menu)$/i;
  const seen = new Set();
  return [...document.querySelectorAll("a[href]")]
    .map(a => ({ text: (a.innerText || a.title || "").trim().replace(/\s+/g, " "), href: a.href }))
    .filter(x => x.text.length > 2 && x.href.startsWith(location.origin) && !bad.test(x.text))
    .filter(x => !seen.has(x.href) && seen.add(x.href))
    .sort((a, b) => (b.text.toLowerCase().includes(q.toLowerCase()) - a.text.toLowerCase().includes(q.toLowerCase())))
    .slice(0, 30);
}, query);

console.log("RESULTS:", JSON.stringify(results, null, 2));
const searchFrames = await inspect("SEARCH PAGE:");
let movieFrames = [];

if (results[0]) {
  console.log("Opening first result:", results[0].href);
  await page.goto(results[0].href, { waitUntil: "domcontentloaded", timeout: 60000 }).catch(e => console.log(e.message));
  await new Promise(r => setTimeout(r, 8000));
  // try click play-like buttons
  await page.evaluate(() => {
    const el = [...document.querySelectorAll("button, a, div")].find(e => /^(play|watch now|watch)$/i.test((e.innerText || "").trim()));
    el?.click();
  }).catch(() => {});
  await new Promise(r => setTimeout(r, 8000));
  movieFrames = await inspect("MOVIE PAGE:");
}

fs.writeFileSync("diagnostics.json", JSON.stringify({
  testedAt: new Date().toISOString(), base, searchPath, query,
  finalUrl: page.url(), results, searchFrames, movieFrames, responseTypes, networkMedia
}, null, 2));

console.log("DONE. Media found:", networkMedia.length);
await browser.close();
