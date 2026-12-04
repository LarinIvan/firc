#!/usr/bin/env node
// Local build of a firc .ipk without the Entware SDK: takes an official release .ipk (its fircd and
// tunvless binaries, conffiles and control fields) and swaps in this checkout's WebUI build and
// package scripts. Valid only while the backend sources match the release the binaries came from.
//
//   node tools/local-ipk/repack.mjs <official.ipk> <version-revision> <out-dir>
//   e.g. node tools/local-ipk/repack.mjs firc_0.8.6-1_entware_aarch64-3.10_kn.ipk 0.8.6-1beta1 .build
//
// Needs src/frontend/dist (npm run build). Pure Node: no tar, ar or SDK on PATH.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const [officialIpk, version, outDir] = process.argv.slice(2);
if (!officialIpk || !version || !outDir) {
  console.error("usage: repack.mjs <official.ipk> <version-revision> <out-dir>");
  process.exit(2);
}

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, "$1")), "../..");
const DIST = path.join(ROOT, "src/frontend/dist");
if (!fs.existsSync(path.join(DIST, "index.html"))) throw new Error(`no WebUI build in ${DIST}`);

const MTIME = Math.floor(Date.now() / 1000);

/* ---- minimal ustar writer ---- */
function header(name, { size = 0, mode, type }) {
  const h = Buffer.alloc(512, 0);
  let prefix = "";
  let base = name;
  if (Buffer.byteLength(name) > 100) {
    const cut = name.lastIndexOf("/", 154);
    prefix = name.slice(0, cut);
    base = name.slice(cut + 1);
    if (Buffer.byteLength(base) > 100 || Buffer.byteLength(prefix) > 155) throw new Error(`path too long: ${name}`);
  }
  const put = (str, off, len) => h.write(str, off, len, "utf8");
  const oct = (n, len) => n.toString(8).padStart(len - 1, "0") + "\0";
  put(base, 0, 100);
  put(oct(mode, 8), 100, 8);
  put(oct(0, 8), 108, 8);
  put(oct(0, 8), 116, 8);
  put(oct(size, 12), 124, 12);
  put(oct(MTIME, 12), 136, 12);
  put("        ", 148, 8);
  put(type, 156, 1);
  put("ustar\0", 257, 6);
  put("00", 263, 2);
  put("root", 265, 32);
  put("root", 297, 32);
  put(prefix, 345, 155);
  let sum = 0;
  for (const b of h) sum += b;
  put(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
  return h;
}

/* entries: [{ name: "./opt/bin/fircd", data?: Buffer, mode }] — a name ending in "/" is a directory. */
function tarGz(entries) {
  const parts = [];
  for (const e of entries) {
    if (e.name.endsWith("/")) {
      parts.push(header(e.name, { mode: e.mode ?? 0o755, type: "5" }));
    } else {
      parts.push(header(e.name, { size: e.data.length, mode: e.mode, type: "0" }));
      parts.push(e.data);
      const pad = (512 - (e.data.length % 512)) % 512;
      if (pad) parts.push(Buffer.alloc(pad, 0));
    }
  }
  parts.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(parts), { level: 9 });
}

/* Unix modes as the official package sets them; everything else under the WebUI is 0644. */
function modeOf(rel) {
  if (/^opt\/bin\//.test(rel) || /^opt\/etc\/init\.d\//.test(rel) || /^opt\/etc\/ndm\//.test(rel)) return 0o755;
  if (/^opt\/etc\/firc\//.test(rel)) return 0o600;
  return 0o644;
}

/* LF only: a CRLF checkout must not reach /bin/sh on the router. */
const lf = (buf) => Buffer.from(buf.toString("utf8").replace(/\r\n/g, "\n"), "utf8");

function walk(dir, rel = "") {
  const out = [];
  for (const ent of fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const r = rel ? `${rel}/${ent.name}` : ent.name;
    if (ent.isDirectory()) out.push({ dir: true, rel: r }, ...walk(dir, r));
    else out.push({ dir: false, rel: r });
  }
  return out;
}

/* ---- minimal ustar reader: unpacks into `into`, returns { "rel/path": mode } ---- */
function untarGz(buf, into) {
  const tar = zlib.gunzipSync(buf);
  const modes = {};
  let longName = null;
  for (let off = 0; off + 512 <= tar.length; ) {
    const h = tar.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const str = (o, l) => h.subarray(o, o + l).toString("utf8").replace(/\0.*$/s, "");
    const size = parseInt(str(124, 12).trim() || "0", 8);
    const type = str(156, 1) || "0";
    const prefix = str(257, 6).startsWith("ustar") ? str(345, 155) : "";
    let name = longName ?? (prefix ? `${prefix}/${str(0, 100)}` : str(0, 100));
    longName = null;
    const body = tar.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") {
      longName = body.toString("utf8").replace(/\0.*$/s, "");
      continue;
    }
    const rel = name.replace(/^\.\//, "").replace(/\/$/, "");
    if (!rel || rel.split("/").includes("..")) continue;
    modes[rel] = parseInt(str(100, 8).trim() || "644", 8) & 0o7777;
    const dest = path.join(into, rel);
    if (type === "5") fs.mkdirSync(dest, { recursive: true });
    else if (type === "0" || type === "\0") {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, body);
    } else throw new Error(`unsupported tar entry type ${type} for ${name}`);
  }
  return modes;
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), "firc-repack-"));
const outer = path.join(work, "outer");
const data = path.join(work, "data");
const control = path.join(work, "control");
for (const d of [outer, data, control]) fs.mkdirSync(d);
untarGz(fs.readFileSync(path.resolve(officialIpk)), outer);
const releaseModes = untarGz(fs.readFileSync(path.join(outer, "data.tar.gz")), data);
untarGz(fs.readFileSync(path.join(outer, "control.tar.gz")), control);

/* WebUI: replaced as a whole. */
const skin = path.join(data, "opt/usr/share/firc/skins/default");
fs.rmSync(skin, { recursive: true, force: true });
fs.cpSync(DIST, skin, { recursive: true });
/* A Windows checkout (core.autocrlf) copies static files with CRLF; the release ships LF. */
for (const e of walk(skin)) {
  if (e.dir || !/\.(js|json|svg|html|css|txt|md)$/.test(e.rel)) continue;
  const file = path.join(skin, e.rel);
  fs.writeFileSync(file, lf(fs.readFileSync(file)));
}

/* Scripts and config the package ships, from this checkout. */
const FILES = {
  "files/entware_kn/etc/init.d/S99firc": "opt/etc/init.d/S99firc",
  "files/entware_kn/etc/ndm/netfilter.d/100-firc": ["opt/etc/ndm/netfilter.d/100-firc", "opt/etc/ndm/iflayerchanged.d/100-firc"],
  "files/common/etc/firc/firc.conf": "opt/etc/firc/firc.conf",
  "files/common/etc/firc/groups.yaml": "opt/etc/firc/groups.yaml",
};
for (const [src, dsts] of Object.entries(FILES)) {
  for (const dst of [dsts].flat()) fs.writeFileSync(path.join(data, dst), lf(fs.readFileSync(path.join(ROOT, src))));
}

const dataEntries = [{ name: "./", mode: 0o755 }];
let installed = 0;
for (const e of walk(data)) {
  if (e.dir) dataEntries.push({ name: `./${e.rel}/`, mode: 0o755 });
  else {
    const buf = fs.readFileSync(path.join(data, e.rel));
    installed += buf.length;
    dataEntries.push({ name: `./${e.rel}`, data: buf, mode: releaseModes[e.rel] ?? modeOf(e.rel) });
  }
}
const dataTgz = tarGz(dataEntries);

/* control: the release's fields, with this version and size. */
let fields = fs.readFileSync(path.join(control, "control"), "utf8").replace(/\r\n/g, "\n");
fields = fields
  .replace(/^Version: .*$/m, `Version: ${version}`)
  .replace(/^Installed-Size: .*$/m, `Installed-Size: ${installed}`)
  .replace(/^SourceDateEpoch: .*$/m, `SourceDateEpoch: ${MTIME}`);
const arch = /^Architecture: (.*)$/m.exec(fields)[1];
const controlTgz = tarGz([
  { name: "./", mode: 0o755 },
  { name: "./conffiles", data: lf(fs.readFileSync(path.join(control, "conffiles"))), mode: 0o644 },
  { name: "./control", data: Buffer.from(fields, "utf8"), mode: 0o644 },
  { name: "./postinst", data: lf(fs.readFileSync(path.join(ROOT, "files/entware/_ipk/control/postinst"))), mode: 0o755 },
  { name: "./prerm", data: lf(fs.readFileSync(path.join(ROOT, "files/entware/_ipk/control/prerm"))), mode: 0o755 },
]);

const ipk = tarGz([
  { name: "./debian-binary", data: Buffer.from("2.0\n"), mode: 0o644 },
  { name: "./data.tar.gz", data: dataTgz, mode: 0o644 },
  { name: "./control.tar.gz", data: controlTgz, mode: 0o644 },
]);

const target = /_entware_(.+)\.ipk$/.exec(path.basename(officialIpk))?.[1] ?? arch;
fs.mkdirSync(outDir, { recursive: true });
const out = path.join(outDir, `firc_${version}_entware_${target}.ipk`);
fs.writeFileSync(out, ipk);
fs.rmSync(work, { recursive: true, force: true });
console.log(out);
