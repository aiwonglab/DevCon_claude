#!/usr/bin/env node
// Move Claude Code sessions, memory and prompt history between machines.
//
//   node claude-sync.js pack  <claude-dir> <from-cwd> <to-cwd> <out-dir>
//   node claude-sync.js merge <pack-dir> [claude-dir]
//
// pack:  copy projects/<enc(from)>/ (sessions + memory) and the matching
//        history.jsonl lines into out-dir, rewriting paths from -> to.
// merge: fold a pack into claude-dir (default $CLAUDE_CONFIG_DIR or ~/.claude)
//        without overwriting: new files are copied, identical ones skipped, a
//        session that grew on the source replaces its shorter copy, MEMORY.md
//        gains missing lines, prompt history gains missing lines. A file that
//        changed on both sides keeps the local copy and adds the incoming one
//        beside it (a session gets a new id, so --resume lists both).
"use strict";
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

// Claude Code names a project folder after its cwd, non-alphanumerics -> "-".
const enc = (cwd) => cwd.replace(/[^A-Za-z0-9]/g, "-");
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function walk(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p, base) : [path.relative(base, p)];
  });
}

function pack(claudeDir, from, to, out) {
  const src = path.join(claudeDir, "projects", enc(from));
  if (!fs.existsSync(src)) throw new Error(`no sessions for ${from} in ${src}`);
  const dest = path.join(out, "projects", enc(to));
  // "cwd":"/from" or "cwd":"/from/sub" -> "/to..." (JSON-encoded strings).
  const cwdRe = new RegExp(`("cwd":)${escapeRe(JSON.stringify(from).slice(0, -1))}(?=[/"])`, "g");
  const toJson = JSON.stringify(to).slice(0, -1);
  let files = 0;
  for (const rel of walk(src)) {
    const target = path.join(dest, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (rel.endsWith(".jsonl") && from !== to) {
      const text = fs.readFileSync(path.join(src, rel), "utf8");
      fs.writeFileSync(target, text.replace(cwdRe, `$1${toJson}`));
    } else {
      fs.copyFileSync(path.join(src, rel), target);
    }
    files++;
  }
  const history = path.join(claudeDir, "history.jsonl");
  const lines = [];
  if (fs.existsSync(history)) {
    for (const line of fs.readFileSync(history, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      const p = entry.project;
      if (typeof p !== "string" || !(p === from || p.startsWith(from + "/"))) continue;
      entry.project = to + p.slice(from.length);
      lines.push(JSON.stringify(entry));
    }
  }
  fs.writeFileSync(path.join(out, "history.jsonl"), lines.map((l) => l + "\n").join(""));
  fs.writeFileSync(path.join(out, "source.txt"), os.hostname() + "\n");
  console.log(`packed ${files} files and ${lines.length} prompt-history lines from ${from}`);
}

function appendMissingLines(target, incoming) {
  const have = new Set(fs.readFileSync(target, "utf8").split("\n"));
  const add = incoming.split("\n").filter((l) => l.trim() && !have.has(l));
  if (add.length) {
    const text = fs.readFileSync(target, "utf8");
    fs.appendFileSync(target, (text.endsWith("\n") || !text ? "" : "\n") + add.join("\n") + "\n");
  }
  return add.length;
}

const isPrefix = (short, long) =>
  short.length <= long.length && long.subarray(0, short.length).equals(short);

// Fold bytes b into file `to`: "copied", "same", "grown" or "conflict".
function mergeBytes(to, b) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  if (!fs.existsSync(to)) { fs.writeFileSync(to, b); return "copied"; }
  const a = fs.readFileSync(to);
  const log = to.endsWith(".jsonl");
  if (a.equals(b) || (log && isPrefix(b, a))) return "same";
  if (log && isPrefix(a, b)) { fs.writeFileSync(to, b); return "grown"; }
  return "conflict";
}

const SESSION = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;
const SID = /"sessionId":"[0-9a-f-]{36}"/g;
const reid = (buf, id) => Buffer.from(buf.toString("utf8").replace(SID, `"sessionId":"${id}"`));
// A session's turns with its id blanked, to spot one conversation under two ids.
const turns = (buf) => buf.toString("utf8").replace(SID, '"sessionId":""');
const firstLine = (s) => s.slice(0, s.indexOf("\n") + 1);

// File `to` (new, or changed on both sides) may already be here under another
// name, e.g. as the copy kept on an earlier merge. For a session: if another
// session in its folder holds these turns, nothing is new ("same"); if it holds
// the start of them, it gets the rest ("grown"). Otherwise null.
function mergeElsewhere(to, data, cache) {
  const dir = path.dirname(to);
  if (!fs.existsSync(dir)) return null;
  if (!SESSION.test(path.basename(to))) {
    // Other files: skip if it or a kept copy of it (x.md, x.<source>.md) is here.
    const base = (f) => f.split(".")[0] + path.extname(f);
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isFile() && p !== to && base(e.name) === base(path.basename(to)) &&
          fs.readFileSync(p).equals(data))
        return { r: "same", rel: e.name };
    }
    return null;
  }
  const b = turns(data);
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    if (!SESSION.test(f) || p === to) continue;
    if (!cache.has(p)) cache.set(p, firstLine(turns(fs.readFileSync(p))));
    if (cache.get(p) !== firstLine(b)) continue;
    const a = turns(fs.readFileSync(p));
    if (a.startsWith(b)) return { r: "same", rel: f };
    if (b.startsWith(a)) {
      fs.writeFileSync(p, reid(data, path.basename(f, ".jsonl")));
      return { r: "grown", rel: f };
    }
  }
  return null;
}

// Where to keep the incoming side of a conflict, so neither side is lost. A
// session becomes a new session (same turns, new id) that --resume lists next
// to the local one; other files get the source in their name.
function keepBoth(rel, data, label) {
  const m = path.basename(rel).match(SESSION);
  if (!m || path.dirname(rel).includes(path.sep)) {
    const ext = path.extname(rel);
    return { rel: rel.slice(0, rel.length - ext.length) + `.${label}${ext}`, data };
  }
  const h = crypto.createHash("sha256").update(`${m[1]}\0${label}`).digest("hex");
  const v = ((parseInt(h[16], 16) & 3) | 8).toString(16);
  const id = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${v}${h.slice(17, 20)}-${h.slice(20, 32)}`;
  return { rel: path.join(path.dirname(rel), `${id}.jsonl`), data: reid(data, id) };
}

function sourceLabel(packDir) {
  const f = path.join(packDir, "source.txt");
  const host = fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim() : "";
  return host.replace(/[^A-Za-z0-9_.-]/g, "-") || "incoming";
}

function merge(packDir, claudeDir) {
  const n = { copied: 0, same: 0, grown: 0, lines: 0, both: [], conflicts: [] };
  const label = sourceLabel(packDir);
  const cache = new Map();
  const projects = path.join(packDir, "projects");
  for (const rel of fs.existsSync(projects) ? walk(projects) : []) {
    const to = path.join(claudeDir, "projects", rel);
    const b = fs.readFileSync(path.join(projects, rel));
    if (path.basename(rel) === "MEMORY.md" && fs.existsSync(to)) {
      n.lines += appendMissingLines(to, b.toString("utf8"));
      continue;
    }
    if (!fs.existsSync(to)) {
      const e = mergeElsewhere(to, b, cache);
      if (e) { n[e.r]++; continue; }
    }
    let r = mergeBytes(to, b);
    if (r === "conflict") {
      const e = mergeElsewhere(to, b, cache);
      if (e) {
        if (e.r === "grown") n.both.push(`${rel}: updated its kept copy ${e.rel}`);
        else n.same++;
        continue;
      }
      const copy = keepBoth(rel, b, label);
      r = mergeBytes(path.join(claudeDir, "projects", copy.rel), copy.data);
      if (r === "conflict") { n.conflicts.push(rel); continue; }
      if (r !== "same") { n.both.push(`${rel}: kept both, incoming as ${copy.rel}`); continue; }
    }
    n[r]++;
  }
  const hist = path.join(packDir, "history.jsonl");
  let prompts = 0;
  if (fs.existsSync(hist)) {
    const target = path.join(claudeDir, "history.jsonl");
    if (!fs.existsSync(target)) fs.writeFileSync(target, "");
    prompts = appendMissingLines(target, fs.readFileSync(hist, "utf8"));
  }
  console.log(
    `merged into ${claudeDir}: ${n.copied} new, ${n.grown} updated, ${n.same} unchanged, ` +
      `${n.lines} MEMORY.md lines, ${prompts} prompt-history lines`
  );
  for (const c of n.both) console.log(`  changed on both sides: ${c}`);
  for (const c of n.conflicts) console.log(`  kept existing (differs on both sides): ${c}`);
}

const [cmd, ...args] = process.argv.slice(2);
try {
  if (cmd === "pack" && args.length === 4) pack(...args);
  else if (cmd === "merge" && args.length >= 1)
    merge(args[0], args[1] || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"));
  else {
    console.error("usage: claude-sync.js pack <claude-dir> <from> <to> <out> | merge <pack> [claude-dir]");
    process.exit(2);
  }
} catch (e) {
  console.error(`claude-sync: ${e.message}`);
  process.exit(1);
}
