// Talks to the Pen desktop app through its bundled MCP server and turns a set of nodes
// into the design.json contract the Figma plugin consumes. No LLM involved.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { existsSync, mkdirSync, writeFileSync, readFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, basename } from "node:path";
import { homedir, tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

export const PEN_MCP = "/Applications/Pen.app/Contents/Resources/app.asar.unpacked/out/mcp-server-darwin-arm64";
const HERE = dirname(fileURLToPath(import.meta.url));
const ICON_CACHE = join(homedir(), ".pen2figma", "icons");
const ICON_SOURCES = {
  lucide: (n) => [
    `https://cdn.jsdelivr.net/npm/lucide-static/icons/${n}.svg`,
    `https://unpkg.com/lucide-static/icons/${n}.svg`,
  ],
  phosphor: (n) => [
    `https://cdn.jsdelivr.net/npm/@phosphor-icons/core/assets/regular/${n}.svg`,
    `https://unpkg.com/@phosphor-icons/core/assets/regular/${n}.svg`,
  ],
  tabler: (n) => [`https://cdn.jsdelivr.net/npm/@tabler/icons/icons/outline/${n}.svg`],
  feather: (n) => [`https://cdn.jsdelivr.net/npm/feather-icons/dist/icons/${n}.svg`],
};
for (const style of ["Outlined", "Rounded", "Sharp"]) {
  ICON_SOURCES[`Material Symbols ${style}`] = (n, w) => [
    `https://cdn.jsdelivr.net/npm/@material-symbols/svg-${w}/${style.toLowerCase()}/${n}.svg`,
    `https://unpkg.com/@material-symbols/svg-${w}/${style.toLowerCase()}/${n}.svg`,
  ];
}

// Material Symbols ship one SVG set per weight (100-700); other libraries have a single weight.
// Mirrored in plugin/code.js.
export function iconKey(n) {
  const lib = n.library || "lucide";
  if (!lib.startsWith("Material Symbols")) return { key: `${lib}/${n.icon}`, lib, name: n.icon, weight: null };
  const weight = Math.min(700, Math.max(100, Math.round((typeof n.weight === "number" ? n.weight : 400) / 100) * 100));
  return { key: `${lib}/${n.icon}@${weight}`, lib, name: n.icon, weight };
}

// Nodes Figma can't rebuild natively. They're exported from Pen as PNG and placed as images.
const RASTER_TYPES = new Set(["browser", "script", "note", "prompt", "context"]);
const list = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);
function needsRaster(n) {
  return RASTER_TYPES.has(n.type)
    || list(n.fill).some((f) => f && (f.type === "shader" || f.type === "mesh_gradient"))
    || list(n.effect).some((e) => e && e.type === "shader");
}

// Tight bounding box [x, y, w, h] of an SVG path. Since Pen 2.0 a path without `viewBox` maps this box onto
// the node box, so the export fills it in and the plugin keeps reading `viewBox`. Curves use their real
// extrema, not their control points; arcs are sampled.
export function pathBounds(d) {
  const re = /([MmLlHhVvCcSsQqTtAaZz])|([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)/g;
  const toks = [];
  for (const m of d.matchAll(re)) toks.push(m[1] || Number(m[2]));
  let i = 0, cmd = null, x = 0, y = 0, sx = 0, sy = 0, cx = 0, cy = 0, qx = 0, qy = 0;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const add = (px, py) => { x0 = Math.min(x0, px); y0 = Math.min(y0, py); x1 = Math.max(x1, px); y1 = Math.max(y1, py); };
  // roots in (0,1) of the derivative of a cubic Bézier along one axis
  const cubicT = (a, b, c, e) => {
    const A = -a + 3 * b - 3 * c + e, B = 2 * (a - 2 * b + c), C = b - a;
    if (Math.abs(A) < 1e-12) return Math.abs(B) < 1e-12 ? [] : [-C / B];
    const disc = B * B - 4 * A * C;
    if (disc < 0) return [];
    const s = Math.sqrt(disc);
    return [(-B + s) / (2 * A), (-B - s) / (2 * A)];
  };
  const cubic = (p1x, p1y, p2x, p2y, ex, ey) => {
    const at = (t, a, b, c, e) => { const u = 1 - t; return u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * e; };
    for (const t of [...cubicT(x, p1x, p2x, ex), ...cubicT(y, p1y, p2y, ey)]) {
      if (t > 0 && t < 1) add(at(t, x, p1x, p2x, ex), at(t, y, p1y, p2y, ey));
    }
    add(ex, ey);
  };
  const arc = (rx, ry, rot, large, sweep, ex, ey) => {
    // SVG arc to center form (SVG 1.1 implementation notes F.6.5), then sample it
    rx = Math.abs(rx); ry = Math.abs(ry);
    if (!rx || !ry) return add(ex, ey);
    const phi = (rot * Math.PI) / 180, cos = Math.cos(phi), sin = Math.sin(phi);
    const dx = (x - ex) / 2, dy = (y - ey) / 2;
    const xp = cos * dx + sin * dy, yp = -sin * dx + cos * dy;
    const lam = (xp * xp) / (rx * rx) + (yp * yp) / (ry * ry);
    if (lam > 1) { rx *= Math.sqrt(lam); ry *= Math.sqrt(lam); }
    const num = rx * rx * ry * ry - rx * rx * yp * yp - ry * ry * xp * xp;
    const k = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, num / (rx * rx * yp * yp + ry * ry * xp * xp)));
    const cxp = (k * rx * yp) / ry, cyp = (-k * ry * xp) / rx;
    const ccx = cos * cxp - sin * cyp + (x + ex) / 2, ccy = sin * cxp + cos * cyp + (y + ey) / 2;
    const ang = (ux, uy, vx, vy) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
    const t0 = ang(1, 0, (xp - cxp) / rx, (yp - cyp) / ry);
    let dt = ang((xp - cxp) / rx, (yp - cyp) / ry, (-xp - cxp) / rx, (-yp - cyp) / ry);
    if (!sweep && dt > 0) dt -= 2 * Math.PI; else if (sweep && dt < 0) dt += 2 * Math.PI;
    for (let s = 1; s <= 64; s++) {
      const t = t0 + (dt * s) / 64;
      add(ccx + rx * Math.cos(t) * cos - ry * Math.sin(t) * sin, ccy + rx * Math.cos(t) * sin + ry * Math.sin(t) * cos);
    }
    add(ex, ey);
  };
  const n = () => toks[i++];
  while (i < toks.length) {
    if (typeof toks[i] === "string") cmd = toks[i++];
    else if (cmd === "M") cmd = "L"; else if (cmd === "m") cmd = "l"; // extra pairs after a move are lines
    const rel = cmd === cmd.toLowerCase(), ox = rel ? x : 0, oy = rel ? y : 0;
    let nqx = null, nqy = null, ncx = null, ncy = null;
    switch (cmd.toUpperCase()) {
      case "M": x = ox + n(); y = oy + n(); sx = x; sy = y; add(x, y); break;
      case "L": x = ox + n(); y = oy + n(); add(x, y); break;
      case "H": x = ox + n(); add(x, y); break;
      case "V": y = oy + n(); add(x, y); break;
      case "C": { const a = ox + n(), b = oy + n(); ncx = ox + n(); ncy = oy + n(); const ex = ox + n(), ey = oy + n(); cubic(a, b, ncx, ncy, ex, ey); x = ex; y = ey; break; }
      case "S": { const a = 2 * x - cx, b = 2 * y - cy; ncx = ox + n(); ncy = oy + n(); const ex = ox + n(), ey = oy + n(); cubic(a, b, ncx, ncy, ex, ey); x = ex; y = ey; break; }
      case "Q": { nqx = ox + n(); nqy = oy + n(); const ex = ox + n(), ey = oy + n(); cubic(x + (2 / 3) * (nqx - x), y + (2 / 3) * (nqy - y), ex + (2 / 3) * (nqx - ex), ey + (2 / 3) * (nqy - ey), ex, ey); x = ex; y = ey; break; }
      case "T": { nqx = 2 * x - qx; nqy = 2 * y - qy; const ex = ox + n(), ey = oy + n(); cubic(x + (2 / 3) * (nqx - x), y + (2 / 3) * (nqy - y), ex + (2 / 3) * (nqx - ex), ey + (2 / 3) * (nqy - ey), ex, ey); x = ex; y = ey; break; }
      case "A": { const rx = n(), ry = n(), rot = n(), large = n(), sweep = n(); arc(rx, ry, rot, large, sweep, ox + n(), oy + n()); x = ox + toks[i - 2]; y = oy + toks[i - 1]; break; }
      case "Z": x = sx; y = sy; break;
      default: i++; // unknown token; skip it
    }
    // S and T reflect the previous command's control point, or use the current point
    cx = ncx ?? x; cy = ncy ?? y; qx = nqx ?? x; qy = nqy ?? y;
  }
  return x0 === Infinity ? null : [x0, y0, x1 - x0, y1 - y0];
}

function text(res) {
  return (res.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
}

function printOutput(s) {
  const m = s.split("## Print output\n")[1];
  if (!m) throw new Error(`pen execute returned no Print output:\n${s.slice(0, 500)}`);
  return m.trim().split("\n")[0];
}

// Pen 2.0 lists every open document, most recently focused first:
// - `file:///Users/me/app.pen`: app.pen (most recently focused)
// Selection and top-level nodes are no longer in it; getState reads them through execute.
export function parseOpenDoc(s) {
  const raw = s.match(/^- `(file:[^`]+)`/m)?.[1];
  return raw ? fileURLToPath(raw) : null;
}

export function walk(n, fn) {
  fn(n);
  for (const c of n.children || []) walk(c, fn);
}

async function fetchIcon(lib, name, weight) {
  const file = weight ? `${name}@${weight}.svg` : `${name}.svg`;
  const cached = join(ICON_CACHE, lib, file);
  const bundled = join(HERE, "..", "icons", lib, file);
  for (const p of [cached, bundled]) if (existsSync(p)) return readFileSync(p, "utf8");
  const urls = ICON_SOURCES[lib]?.(name, weight);
  if (!urls) return null;
  for (const u of urls) {
    try {
      // jsdelivr sometimes takes minutes to answer an uncached file; move on to the next mirror instead
      const r = await fetch(u, { redirect: "follow", signal: AbortSignal.timeout(10000) });
      if (!r.ok) continue;
      // lucide-static prefixes a license comment; keep only the <svg> element.
      const svg = (await r.text()).replace(/^[\s\S]*?(?=<svg[\s>])/, "").trim();
      if (!svg.startsWith("<svg")) continue;
      mkdirSync(dirname(cached), { recursive: true });
      writeFileSync(cached, svg);
      return svg;
    } catch {}
  }
  return null;
}

// Downloads an image fill.
async function fetchImage(url) {
  try {
    const r = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(15000) });
    return r.ok ? Buffer.from(await r.arrayBuffer()) : null;
  } catch { return null; }
}

// figma.createImage only takes PNG, JPEG and GIF up to 4096 px a side. Anything else (WebP, AVIF, HEIC, SVG,
// oversized images) is converted with macOS's sips: to JPEG when it has no alpha (PNG would be ~5-10x larger),
// else to PNG. Returns { data, ext }, or null if sips can't read it.
const FIGMA_FORMATS = { png: "png", jpeg: "jpg", gif: "gif" };
const FIGMA_MAX = 4096;
export function figmaImage(data) {
  const tmp = mkdtempSync(join(tmpdir(), "pen2figma-img-"));
  try {
    // sips sniffs most formats from the bytes, but SVG is text and needs its extension
    const src = join(tmp, /^\s*(<\?xml|<svg)/.test(data.subarray(0, 256).toString("utf8")) ? "in.svg" : "in");
    writeFileSync(src, data);
    const sips = (args, opts) => execFileSync("sips", args, { timeout: 30000, ...opts });
    const info = sips(["-g", "format", "-g", "pixelWidth", "-g", "pixelHeight", "-g", "hasAlpha", src], { encoding: "utf8" });
    const get = (k) => (info.match(new RegExp(`${k}: (\\S+)`)) || [])[1];
    const big = Math.max(Number(get("pixelWidth")) || 0, Number(get("pixelHeight")) || 0) > FIGMA_MAX;
    const ext = FIGMA_FORMATS[get("format")];
    if (ext && !big) return { data, ext };
    // sips says SVG and PDF have no alpha even when transparent, so vectors always go to PNG
    const opaque = get("hasAlpha") === "no" && !["svg", "pdf"].includes(get("format"));
    const to = ext === "jpg" || (!ext && opaque) ? "jpeg" : "png";
    const out = join(tmp, `out.${to}`);
    sips(["-s", "format", to, ...(big ? ["-Z", String(FIGMA_MAX)] : []), src, "--out", out], { stdio: "ignore" });
    return { data: readFileSync(out), ext: FIGMA_FORMATS[to] };
  } catch { return null; } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// Runs fn(client) against a fresh connection to the Pen app, always closing it after.
// If Pen still stops answering a connection, a fresh connection recovers.
// Normal calls finish in under 2 s, so give up after 20 s and retry once on a new connection.
const CALL_TIMEOUT = 20000;

// Pen's MCP binary drops a request sent before it has finished its handshake with the app, and the call then
// hangs until CALL_TIMEOUT (about 1 connection in 6). Its log says "attempting to send agent name" once the
// handshake is done, so wait for that line, or 5 s if Pen ever stops logging it.
const HANDSHAKE_WAIT = 5000;

async function connect() {
  const transport = new StdioClientTransport({ command: PEN_MCP, args: ["--app", "desktop", "--agent", "pen2figma"], stderr: "pipe" });
  const handshake = new Promise((resolve) => {
    const timer = setTimeout(resolve, HANDSHAKE_WAIT);
    let log = "";
    transport.stderr.on("data", (d) => {
      if (log === null) return; // keep draining the pipe after the handshake
      log += d;
      if (log.includes("attempting to send agent name")) { log = null; clearTimeout(timer); resolve(); }
    });
  });
  const client = new Client({ name: "pen2figma", version: "0.1.0" });
  try {
    await client.connect(transport);
  } catch (e) {
    throw new Error(`could not reach the Pen app. Is Pen open? (${e.message})`);
  }
  await handshake;
  return client;
}

export async function withPen(fn) {
  if (!existsSync(PEN_MCP)) throw new Error(`Pen app not found at ${PEN_MCP}`);
  let client = await connect();
  const pen = {
    async callTool(req) {
      try {
        return await client.callTool(req, undefined, { timeout: CALL_TIMEOUT });
      } catch (e) {
        if (e.code !== -32001) throw e; // McpError RequestTimeout
        await client.close().catch(() => {});
        client = await connect();
        return await client.callTool(req, undefined, { timeout: CALL_TIMEOUT });
      }
    },
  };
  try {
    return await fn(pen);
  } finally {
    await client.close();
  }
}

async function exec(client, doc, script) {
  const raw = text(await client.callTool({ name: "execute", arguments: { uri: pathToFileURL(doc).href, input: script } }));
  if (!raw.startsWith("OK")) throw new Error(`pen execute failed:\n${raw.slice(0, 800)}`);
  return raw;
}

async function run(client, doc, script) {
  return JSON.parse(printOutput(await exec(client, doc, script)));
}

export async function getState(client) {
  const doc = parseOpenDoc(text(await client.callTool({ name: "get_app_state", arguments: {} })));
  if (!doc) return { doc: null, selected: [], top: [] };
  // Pen 2.0 documents hold pages; list the top-level nodes of the page the designer has open.
  const { selected, top } = await run(client, doc, `const p=Pages().find((p)=>p.isActive)||Pages()[0];`
    + `Print(JSON.stringify({selected:Selection(),top:Get(p.id,(n,c)=>{if(c.depth!==1)return;c.skipChildren();return {id:n.id,type:n.type,name:n.name}})}))`);
  return { doc, selected, top };
}

// Returns { design, assetBytes: { url: Buffer }, missingAssets, missingIcons, missingRasters, nodeCount }.
export async function exportNodes(client, { doc, ids, icons = true }) {
  // One execute per node: each call gets its own MCP timeout instead of the whole export sharing one.
  const { variables, themes } = await run(client, doc, `Print(JSON.stringify(GetVariables()))`);
  const data = { vars: variables, nodes: [] };
  const resolved = (id) => run(client, doc, `Print(JSON.stringify(Get(${JSON.stringify(id)},{depth:200,resolveInstances:true,includePathGeometry:true})))`);
  // The resolved tree drops which component an instance came from. Read the unresolved tree's `ref` nodes:
  // their id matches the instance root in the resolved tree, `descendants` holds the overrides.
  const refsOf = (id) => run(client, doc, `Print(JSON.stringify(Get(${JSON.stringify(id)},(n)=>n.type==="ref"?{id:n.id,ref:n.ref,descendants:n.descendants||{}}:undefined)))`);
  for (const id of ids) data.nodes.push(await resolved(id));

  // Components used by the selection but not part of it are exported too, so instances can link to them.
  const refs = {};
  const components = [];
  const known = new Set(ids);
  const queue = [...ids];
  while (queue.length) {
    const id = queue.shift();
    let found;
    try { found = await refsOf(id); } catch { continue; } // e.g. a component from an imported .pen file
    for (const r of found) {
      refs[r.id] = { ref: r.ref, descendants: r.descendants };
      if (known.has(r.ref)) continue;
      known.add(r.ref);
      try { components.push(await resolved(r.ref)); queue.push(r.ref); } catch {}
    }
  }

  const assets = new Set();
  const remoteFills = new Map(); // http(s) url → fill objects using it
  const iconRefs = new Map();
  const rasterIds = [];
  let nodeCount = 0;
  for (const n of [...data.nodes, ...components]) walk(n, (x) => {
    nodeCount++;
    if (x.type === "path" && !x.viewBox && typeof x.geometry === "string") {
      const vb = pathBounds(x.geometry);
      // a straight line has no height (or width): give that axis the node's size, centred on the line
      if (vb) for (const [p, s, k] of [[0, 2, "width"], [1, 3, "height"]]) {
        if (vb[s] > 1e-9) continue;
        vb[s] = typeof x[k] === "number" && x[k] > 0 ? x[k] : 1;
        vb[p] -= vb[s] / 2;
      }
      if (vb) x.viewBox = vb;
    }
    if (needsRaster(x)) rasterIds.push(x.id);
    const fills = Array.isArray(x.fill) ? x.fill : [x.fill];
    for (const f of fills) {
      if (!f || typeof f !== "object" || f.type !== "image" || !f.url) continue;
      if (/^https?:/.test(f.url)) remoteFills.set(f.url, [...(remoteFills.get(f.url) || []), f]);
      else assets.add(f.url);
    }
    if (x.type === "icon" && x.icon) { const k = iconKey(x); iconRefs.set(k.key, k); }
  });

  const docDir = dirname(doc);
  const assetBytes = {};
  const missingAssets = [];
  for (const url of assets) {
    const src = join(docDir, url);
    // keeps its url even when converted: the plugin reads the bytes, not the extension
    const img = existsSync(src) && figmaImage(readFileSync(src));
    if (img) assetBytes[url] = img.data; else missingAssets.push(url);
  }
  // Web images (e.g. Unsplash photos Pen places) are downloaded and renamed to a file-safe local url,
  // so the helper and the export folder hand the plugin the same thing as a local image.
  // download all at once, convert one by one afterwards: sips blocks, and would eat into the other downloads' timeouts
  const downloads = await Promise.all([...remoteFills.keys()].map(fetchImage));
  [...remoteFills].forEach(([url, fills], i) => {
    const bytes = downloads[i] && figmaImage(downloads[i]);
    if (!bytes) { assets.add(url); missingAssets.push(url); return; }
    const local = `remote/${createHash("sha1").update(url).digest("hex").slice(0, 16)}.${bytes.ext}`;
    for (const f of fills) f.url = local;
    assets.add(local);
    assetBytes[local] = bytes.data;
  });

  // Export each raster node into its own folder: Pen names files after the last id segment,
  // so two instances of one component would otherwise overwrite each other.
  const rasters = {};
  const missingRasters = [];
  const tmp = mkdtempSync(join(tmpdir(), "pen2figma-"));
  try {
    for (const [i, id] of rasterIds.entries()) {
      const dir = join(tmp, String(i));
      try {
        await exec(client, doc, `Export(${JSON.stringify([id])},"png",${JSON.stringify(dir)},{scale:2})`);
        const png = readFileSync(join(dir, readdirSync(dir).find((f) => f.endsWith(".png"))));
        const url = `raster/${i}.png`;
        assetBytes[url] = figmaImage(png)?.data || png; // a tall frame at 2x can pass 4096 px
        assets.add(url);
        // PNG IHDR: width and height are big-endian uint32 at bytes 16 and 20; exported at 2x.
        rasters[id] = { url, width: png.readUInt32BE(16) / 2, height: png.readUInt32BE(20) / 2 };
      } catch { missingRasters.push(id); }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  const iconSvgs = {};
  const missingIcons = [];
  if (icons) {
    for (const { key, lib, name, weight } of iconRefs.values()) {
      const svg = await fetchIcon(lib, name, weight);
      if (svg) iconSvgs[key] = svg; else missingIcons.push(key);
    }
  }

  const design = {
    name: basename(doc, ".pen"),
    source: doc,
    exportedAt: new Date().toISOString(),
    vars: data.vars,
    themes: themes || null,
    nodes: data.nodes,
    components,
    refs,
    icons: iconSvgs,
    rasters,
    assets: [...assets],
  };
  return { design, assetBytes, missingAssets, missingIcons, missingRasters, nodeCount };
}
