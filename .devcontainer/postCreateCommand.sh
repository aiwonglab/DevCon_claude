#!/bin/bash

set -euo pipefail  # Exit on error, undefined vars, and pipeline failures
IFS=$'\n\t'       # Stricter word splitting
echo "--- pre firewall"
sudo --preserve-env=FIREWALL_PROFILE,FIREWALL_CATEGORIES,FIREWALL_CONFIG_DIR \
  "/usr/local/bin/init-firewall.sh"
echo "--- past firewall"
