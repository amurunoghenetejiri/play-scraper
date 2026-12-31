import puppeteer from "puppeteer";
import fs from "fs";

const base = process.env.BASE_URL.replace(/\/$/, "");
const searchPath = process.env.SEARCH_PATH || "/search";
const query = process.env.QUERY || "moana";
const slug = query.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const networkMedia = [];
const responseTypes = {};
const sleep = ms => new Promise(r => setTimeout(r, ms));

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
  if (!isMedia || networkMedia.some(m => m.url === url)) return;
  networkMedia.push({
    url, status: response.status(), contentType: type,
    frameUrl: response.frame()?.url() || null,
    requestHeaders: response.request().headers(),
    time: new Date().toISOString()
  });
  console.log("MEDIA GRABBED:", response.status(), type, url.slice(0, 180));
});

async function pageState() {
  return page.evaluate(() => {
    const text = (document.body?.innerText || "").trim();
    const v = document.querySelector("video");
    if (v) { v.muted = true; v.play().catch(() => {}); }
    return {
      text: text.replace(/\n+/g, " | ").slice(0, 800),
      searching: /searching|loading|scraping|finding source/i.test(text),
      failed: /no sources|failed|error|not found|unavailable|could not/i.test(text),
      blank: text.length < 20,
      hasVideo: !!v,
      videoSrc: v?.currentSrc || "",
      readyState: v?.readyState || 0,
      buttons: [...document.querySelectorAll("button, a, [role='button']")]
        .map(e => (e.innerText || e.getAttribute("aria-label") || "").trim())
        .filter(Boolean).slice(0, 30)
    };
  }).catch(() => ({ text: "", searching: false, failed: false, blank: true, hasVideo: false, buttons: [] }));
}

async function inspect(label) {
  const s = await pageState();
  console.log(label, JSON.stringify(s, null, 2));
  return s;
}

async function clickRefresh() {
  return page.evaluate(() => {
    const el = [...document.querySelectorAll("button, a, [role='button']")]
      .find(e => ((e.innerText || "") + " " + (e.getAttribute("aria-label") || "")).trim().toLowerCase() === "refresh");
    if (el) { el.click(); return true; }
    return false;
  }).catch(() => false);
}

// Wait while sources searching, refresh only on fail/blank/timeout, stop when playback link grabbed
async function waitPlaybackWithRefresh(maxAttempts = 6) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    console.log(`\n--- Attempt ${attempt}/${maxAttempts} ---`);
    let lastText = "";
    let sameTextSeconds = 0;

    for (let sec = 0; sec < 60; sec++) {
      if (networkMedia.length) return true;
      const s = await pageState();
      if (networkMedia.length) return true;

      if (s.text !== lastText) {
        console.log(`[${sec}s]`, s.text.slice(0, 220));
        lastText = s.text;
        sameTextSeconds = 0;
      } else {
        sameTextSeconds++;
      }

      // Still searching sources, wait, do not refresh
      if (s.searching && sameTextSeconds < 45) { await sleep(2000); sec++; continue; }

      // Sources failed or page blank, refresh now
      if ((s.failed || s.blank) && sec > 5) {
        console.log("Sources failed/blank, refreshing...");
        break;
      }

      // Stuck same screen too long, refresh
      if (sameTextSeconds >= 45) {
        console.log("Stuck too long, refreshing...");
        break;
      }

      await sleep(2000); sec++;
    }

    if (networkMedia.length) return true;
    if (attempt < maxAttempts) {
      const clicked = await clickRefresh();
      console.log("Refresh clicked:", clicked);
      if (!clicked) await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
      await sleep(5000);
    }
  }
  return networkMedia.length > 0;
}

let searchUrl = searchPath.includes("{query}")
  ? base + searchPath.replace("{query}", slug)
  : base + searchPath;

console.log("Opening:", searchUrl);
await page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
await sleep(5000);

if (!searchPath.includes("{query}")) {
  const input = await page.$("input[type='search'], input[placeholder*='earch' i], input[name*='search' i], input[type='text']");
  if (input) {
    await input.click();
    await input.type(query, { delay: 80 });
    await page.keyboard.press("Enter");
    await sleep(6000);
  }
}

const results = await page.evaluate((q, s) => {
  const badText = /^(home|movies|tv|series|tv series|genre|genres|login|sign in|search|menu|anime|shorts|trending|latest|downloads|upload movie|p-stream)$/i;
  const badPath = /\/(tv-series|anime|shorts|trending|latest|genres|downloads|upload|login|search)\/?$/i;
  const seen = new Set();
  const thisYear = new Date().getFullYear();
  return [...document.querySelectorAll("a[href]")]
    .map(a => ({ text: (a.innerText || a.title || "").trim().replace(/\s+/g, " "), href: a.href }))
    .filter(x => x.text.length > 2 && x.href.startsWith(location.origin))
    .filter(x => !badText.test(x.text) && !badPath.test(new URL(x.href).pathname))
    .filter(x => x.href !== location.href)
    .filter(x => !seen.has(x.href) && seen.add(x.href))
    .map(x => {
      const year = Number((x.text.match(/\b(19|20)\d{2}\b/) || [0])[0]);
      let score = 0;
      if (x.text.toLowerCase().includes(q.toLowerCase())) score += 2;
      if (x.href.toLowerCase().includes(s)) score += 1;
      if (year && year <= thisYear) score += 3;
      if (year > thisYear) score -= 10;
      return { ...x, year: year || null, score };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 30);
}, query, slug);

console.log("RESULTS:", JSON.stringify(results, null, 2));
const searchState = await inspect("SEARCH PAGE:");
let movieState = null;

if (results[0]) {
  console.log("Opening first result:", results[0].href);
  await page.goto(results[0].href, { waitUntil: "domcontentloaded", timeout: 60000 })
    .catch(e => console.log(e.message));
  await sleep(4000);

  if (networkMedia.length) {
    console.log("Direct media already found, d4 style, no refresh needed.");
  } else {
    await waitPlaybackWithRefresh(6);
  }
  movieState = await inspect("FINAL MOVIE PAGE:");
}

fs.writeFileSync("diagnostics.json", JSON.stringify({
  testedAt: new Date().toISOString(), base, searchPath, query, slug,
  finalUrl: page.url(), results, searchState, movieState, responseTypes, networkMedia
}, null, 2));

console.log("\n===== FINAL LINKS =====");
if (!networkMedia.length) console.log("No media link found after all attempts");
networkMedia.forEach((m, i) => {
  console.log(`${i + 1}. [${m.status}] ${m.contentType}`);
  console.log(m.url);
});
console.log("=======================");
console.log("DONE. Media found:", networkMedia.length);
await browser.close();
