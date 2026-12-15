#!/bin/zsh
cd "$(dirname "$0")"
[ -d node_modules ] || npm install
(sleep 1.5 && open http://localhost:5173) &
node server.js
