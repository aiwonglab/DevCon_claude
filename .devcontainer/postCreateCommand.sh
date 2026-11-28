#!/bin/bash

set -euo pipefail  # Exit on error, undefined vars, and pipeline failures
IFS=$'\n\t'       # Stricter word splitting
echo "--- pre firewall"
sudo "/usr/local/bin/init-firewall.sh"
echo "--- past firewall"

# Keep Claude Code history two years unless already set (default is 30 days).
# This script runs as root via sudo; settings belong to the node user.
echo "--- Claude defaults"
CLAUDE_RETENTION_DAYS="${CLAUDE_RETENTION_DAYS:-730}"
sudo -u node node -e '
const fs = require("fs");
const [dir, days] = process.argv.slice(1);
const file = dir + "/settings.json";
let s = {};
try { s = JSON.parse(fs.readFileSync(file, "utf8")); }
catch (e) { if (e.code !== "ENOENT") throw e; }
if (s.cleanupPeriodDays === undefined) {
  s.cleanupPeriodDays = Number(days);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(s, null, 2) + "\n");
  console.log("cleanupPeriodDays set to " + days);
}' /home/node/.claude "$CLAUDE_RETENTION_DAYS" ||
  echo "WARN: could not set cleanupPeriodDays (check ~/.claude/settings.json)"
