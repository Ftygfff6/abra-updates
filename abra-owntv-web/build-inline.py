#!/usr/bin/env python3
"""Regenerate index.html with styles.css + shim/app/account/gamepad inlined.

Why: the Altare accounts server sends a strict CSP
(script-src/style-src 'unsafe-inline' only) for /app, which blocked the
external styles.css/*.js and Safari rendered the page unstyled.
Inlining the SAME files (design unchanged) makes the page work under
that CSP and on GitHub Pages alike. Edit the source files, then rerun:
  python3 build-inline.py
"""
import pathlib
import re
d = pathlib.Path(__file__).parent
html = (d / "index.template.html").read_text()
css = (d / "styles.css").read_text()
html, n = re.subn(r'<link rel="stylesheet" href="\./styles\.css\?v=[^"]+">',
                  lambda m: "<style>\n" + css + "\n</style>", html)
assert n == 1
for name in ("shim", "app", "account", "gamepad"):
    js = (d / (name + ".js")).read_text()
    assert "</script" not in js
    html, n = re.subn(r'<script src="\./%s\.js\?v=[^"]+"></script>' % name,
                      lambda m, js=js: "<script>\n" + js + "\n</script>", html)
    assert n == 1, name
assert "./styles.css" not in html and "./app.js" not in html and "./gamepad.js" not in html
(d / "index.html").write_text(html)
print("index.html inlined:", len(html), "bytes")
