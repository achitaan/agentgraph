#!/bin/sh
set -eu
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
# A browser: $CHROME if set, else the macOS app, else the first of these names found on the PATH.
if [ -z "${CHROME:-}" ]; then
  MAC_CHROME='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  if [ -x "$MAC_CHROME" ]; then
    CHROME=$MAC_CHROME
  else
    for NAME in google-chrome google-chrome-stable chromium chromium-browser; do
      if FOUND=$(command -v "$NAME" 2>/dev/null); then CHROME=$FOUND; break; fi
    done
  fi
fi
if [ -z "${CHROME:-}" ]; then
  echo "run.sh: no Chrome or Chromium found; install one or set CHROME to its path" >&2
  exit 1
fi
BASE=${TMPDIR:-/tmp}
WORK=$(mktemp -d "$BASE/agentgraph-view.XXXXXX")
# A browser that was just stopped may still be writing into its profile for a moment: try the removal again.
cleanup() { for _ in 1 2 3 4 5; do rm -rf "$WORK" 2>/dev/null && return 0; sleep 1; done; return 0; }
trap cleanup EXIT HUP INT TERM
python3 - "$HERE" "$WORK" <<'PY'
import json, pathlib, sys
from html.parser import HTMLParser
here, work = map(pathlib.Path, sys.argv[1:])
class Scripts(HTMLParser):
    def __init__(self): super().__init__(); self.active = False; self.parts = []
    def handle_starttag(self, tag, attrs):
        if tag == 'script': self.active = not dict(attrs).get('src')
    def handle_endtag(self, tag):
        if tag == 'script': self.active = False
    def handle_data(self, data):
        if self.active: self.parts.append(data)
parser = Scripts(); parser.feed((here.parent / 'index.html').read_text())
page = (here / 'view-test.html').read_text().replace('/* VIEW_SOURCE */', (here.parent / 'app.js').read_text()).replace('/* VIEW_CSS */', (here.parent / 'style.css').read_text()).replace('/* INDEX_BOOTSTRAP */', json.dumps('\n'.join(parser.parts)))
(work / 'view-test.html').write_text(page)
PY
# Real frames matter here: Chrome's virtual-time clock can exhaust its budget
# while requestAnimationFrame/ResizeObserver are still waiting to run.
node "$HERE/run.mjs" "$CHROME" "$WORK"
