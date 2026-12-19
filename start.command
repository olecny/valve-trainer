#!/bin/bash
# Double-click to start Valve trainer (works offline).
cd "$(dirname "$0")"
if ! lsof -i :8650 -sTCP:LISTEN >/dev/null 2>&1; then
  python3 server.py &
  sleep 1
fi
open -a "Google Chrome" "http://localhost:8650" 2>/dev/null || open "http://localhost:8650"
wait
