/*
 * Nox - Instagram wideo yukleyici sunucusu
 *
 *   GET /igdl?url=<instagram linki>  -> { url: [ { url, thumbnail, type } ] }
 *   GET /dl?u=<baglanti>&name=<ad>   -> dosyayi (ilerleme gosterebilecek sekilde) akitir
 *
 * Iki kaynak sirayla denenir: 1) snapsave.app  2) Instagram embed sayfasi.
 * Hangisi calisirsa onun sonucu doner. Hepsi basarisiz olursa hata nedeni yazilir.
 */
const express = require("express");
const { Readable } = require("stream");

const app = express();
const port = process.env.PORT || 3000;

const UA_DESK =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const UA_MOB =
  "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36";

/* ---------- CORS: Nox uygulamasi baglanabilsin ---------- */
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Expose-Headers", "Content-Length, Content-Disposition");
  next();
});

/* ---------- /dl icin izin listesi (acik proxy olmasin) ---------- */
const allowed = new Map();
const TTL = 30 * 60 * 1000;
function remember(items) {
  const now = Date.now();
  for (const [k, t] of allowed) if (t < now) allowed.delete(k);
  for (const it of items) allowed.set(it.url, now + TTL);
}

/* ---------- yardimcilar ---------- */
const IMG_RE = /\.(jpe?g|png|webp|gif)(\?|$)/i;
const typeOf = (u) => (IMG_RE.test(u) ? "Surat" : "Wideo");
const sig = (ms) => AbortSignal.timeout(ms);

function unescapeJs(s) {
  return s
    .replace(/\\+u0026/gi, "&")
    .replace(/\\+u0025/gi, "%")
    .replace(/\\+\//g, "/")
    .replace(/&amp;/g, "&");
}

/* ---------- linki duzenle (share linklerini coz) ---------- */
async function normalize(input) {
  let u;
  try {
    u = new URL(String(input).trim());
  } catch (e) {
    throw new Error("link nadogry");
  }
  if (!/(^|\.)instagram\.com$|(^|\.)instagr\.am$/i.test(u.hostname)) {
    throw new Error("diňe Instagram linki");
  }
  const orig = u.href;
  if (/^\/share\//.test(u.pathname)) {
    try {
      const r = await fetch(u.href, {
        redirect: "follow",
        headers: { "User-Agent": UA_DESK },
        signal: sig(15000),
      });
      let fin = r.url || "";
      const nx = /[?&]next=([^&]+)/.exec(fin);
      if (nx && /accounts\/login/.test(fin)) fin = decodeURIComponent(nx[1]);
      u = new URL(fin, "https://www.instagram.com");
    } catch (e) {
      /* cozulmezse orijinal linkle devam */
    }
  }
  const m = /\/(p|reels?|tv)\/([\w-]+)/.exec(u.pathname);
  if (m) {
    const kind = m[1] === "reels" ? "reel" : m[1];
    return { href: "https://www.instagram.com/" + kind + "/" + m[2] + "/", code: m[2], orig };
  }
  return { href: u.href, code: null, orig };
}

/* ---------- 1) snapsave.app ---------- */
// Cevap, "eval(function(h,u,n,t,e,r){...}(ARGS))" seklinde paketlenmis bir JS'dir.
// ARGS: kodlanmis metin, kullanilmayan, harf listesi, kaydirma, taban, kullanilmayan
function snapArgs(text) {
  const part = text.split("decodeURIComponent(escape(r))}(")[1];
  if (!part) return null;
  const raw = part.split("))")[0];
  return raw.split(",").map((v) => v.replace(/"/g, "").trim());
}
function unpack(args) {
  const h = args[0];
  const n = args[2];
  const off = parseInt(args[3], 10);
  const base = parseInt(args[4], 10);
  const delim = n[base];
  let out = "";
  for (const tok of h.split(delim)) {
    if (!tok) continue;
    let num = 0;
    for (const ch of tok) num = num * base + n.indexOf(ch);
    out += String.fromCharCode(num - off);
  }
  return Buffer.from(out, "latin1").toString("utf8");
}
function snapDecode(text) {
  let cur = text;
  for (let i = 0; i < 3; i++) {
    const a = snapArgs(cur);
    if (!a) break;
    cur = unpack(a);
  }
  const m = /download-section"\)\.innerHTML\s*=\s*"([\s\S]*?)";\s*document\.getElementById\("inputData"\)/.exec(cur);
  return m ? m[1].replace(/\\(.)/g, "$1") : cur;
}
function snapParse(html) {
  const items = [];
  const seen = new Set();
  const bad = /(^|\.)(snapsave\.app|google\.com|play\.google\.com|apple\.com|facebook\.com|t\.me|twitter\.com|instagram\.com)$/i;
  const re = /<a\b[^>]*?href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html))) {
    const url = unescapeJs(m[1]);
    let host = "";
    try {
      host = new URL(url).hostname;
    } catch (e) {
      continue;
    }
    if (bad.test(host) || seen.has(url)) continue;
    seen.add(url);
    items.push({ url, thumbnail: "", type: typeOf(url) });
  }
  return items;
}
async function viaSnapsave(info) {
  const r = await fetch("https://snapsave.app/action.php?lang=en", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: "https://snapsave.app",
      Referer: "https://snapsave.app/",
      "User-Agent": UA_DESK,
      Accept: "*/*",
    },
    body: "url=" + encodeURIComponent(info.href),
    signal: sig(25000),
  });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const html = snapDecode(await r.text());
  const items = snapParse(html);
  if (!items.length) {
    const msg = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 90);
    throw new Error("baglanty tapylmady" + (msg ? " (" + msg + ")" : ""));
  }
  return items;
}

/* ---------- 2) Instagram embed sayfasi ---------- */
async function viaEmbed(info) {
  if (!info.code) throw new Error("gönükdirilen post däl");
  const r = await fetch("https://www.instagram.com/p/" + info.code + "/embed/captioned/", {
    headers: { "User-Agent": UA_MOB, "Accept-Language": "en-US,en;q=0.9" },
    signal: sig(20000),
  });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const html = await r.text();
  const items = [];
  const seen = new Set();
  const add = (u, th) => {
    u = unescapeJs(u);
    if (/^https?:\/\//.test(u) && !seen.has(u)) {
      seen.add(u);
      items.push({ url: u, thumbnail: th || "", type: typeOf(u) });
    }
  };
  let m = /video_url\\*":\\*"(https:[^"\\]*(?:\\+[^"\\]*)*?)\\*"/.exec(html);
  if (m) add(m[1].replace(/\\+\//g, "/"));
  if (!items.length) {
    m = /<video\b[^>]*\ssrc="([^"]+)"/i.exec(html);
    if (m) add(m[1]);
  }
  if (!items.length) throw new Error("wideo tapylmady (post ýapyk bolup biler)");
  return items;
}

/* ---------- /igdl ---------- */
app.get("/", (req, res) => res.json({ name: "nox-igdl", ok: true }));

app.get("/igdl", async (req, res) => {
  const link = req.query.url;
  if (!link) return res.status(400).json({ error: "url ýok" });
  let info;
  try {
    info = await normalize(link);
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  const errors = [];
  for (const [name, fn] of [
    ["snapsave", viaSnapsave],
    ["embed", viaEmbed],
  ]) {
    try {
      const items = await fn(info);
      remember(items);
      return res.json({ source: name, url: items });
    } catch (e) {
      errors.push(name + ": " + (e && e.message ? e.message : "ýalňyşlyk"));
    }
  }
  console.error("igdl hata:", errors.join(" | "));
  res.status(502).json({ error: errors.join(" | ") });
});

/* ---------- /dl : dosyayi akit ---------- */
app.get("/dl", async (req, res) => {
  const u = String(req.query.u || "");
  const name =
    String(req.query.name || "instagram.mp4").replace(/[^\w.\-]/g, "_").slice(0, 80) || "instagram.mp4";
  if (!allowed.has(u) || allowed.get(u) < Date.now()) {
    return res.status(403).json({ error: "link rugsat berilmedik ýa-da möhleti geçdi" });
  }
  try {
    const up = await fetch(u, { headers: { "User-Agent": UA_DESK }, signal: sig(60000) });
    const ct = up.headers.get("content-type") || "application/octet-stream";
    if (!up.ok || /text\/html/i.test(ct) || !up.body) {
      return res.status(502).json({ error: "çeşme " + up.status });
    }
    res.setHeader("Content-Type", ct);
    const len = up.headers.get("content-length");
    if (len) res.setHeader("Content-Length", len);
    res.setHeader("Content-Disposition", 'attachment; filename="' + name + '"');
    const stream = Readable.fromWeb(up.body);
    stream.on("error", () => res.destroy());
    res.on("close", () => stream.destroy());
    stream.pipe(res);
  } catch (e) {
    if (!res.headersSent) res.status(502).json({ error: "ýüklenmedi" });
    else res.destroy();
  }
});

if (require.main === module) {
  app.listen(port, () => console.log("nox-igdl işleýär: port " + port));
}
module.exports = { app, unpack, snapArgs, snapDecode, snapParse, viaSnapsave, viaEmbed, normalize };
