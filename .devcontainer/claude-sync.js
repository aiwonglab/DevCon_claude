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
//        gains missing lines, prompt history gains missing lines. Anything that
//        differs on both sides is kept as is and reported.
"use strict";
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

function merge(packDir, claudeDir) {
  const n = { copied: 0, same: 0, grown: 0, lines: 0, conflicts: [] };
  const projects = path.join(packDir, "projects");
  for (const rel of fs.existsSync(projects) ? walk(projects) : []) {
    const from = path.join(projects, rel);
    const to = path.join(claudeDir, "projects", rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (!fs.existsSync(to)) { fs.copyFileSync(from, to); n.copied++; continue; }
    const a = fs.readFileSync(to, "utf8");
    const b = fs.readFileSync(from, "utf8");
    if (a === b) { n.same++; continue; }
    if (path.basename(rel) === "MEMORY.md") { n.lines += appendMissingLines(to, b); continue; }
    if (rel.endsWith(".jsonl") && b.startsWith(a)) { fs.writeFileSync(to, b); n.grown++; continue; }
    if (rel.endsWith(".jsonl") && a.startsWith(b)) { n.same++; continue; }
    n.conflicts.push(rel);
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
