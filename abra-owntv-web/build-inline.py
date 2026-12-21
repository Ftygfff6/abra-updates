#!/usr/bin/env python3
"""Regenerate index.html with styles.css + shim/app/account inlined.

Why: the Altare accounts server sends a strict CSP
(script-src/style-src 'unsafe-inline' only) for /app, which blocked the
external styles.css/*.js and Safari rendered the page unstyled.
Inlining the SAME files (design unchanged) makes the page work under
that CSP and on GitHub Pages alike. Edit the source files, then rerun:
  python3 build-inline.py
"""
import pathlib
d = pathlib.Path(__file__).parent
html = (d / "index.template.html").read_text()
css = (d / "styles.css").read_text()
html = html.replace('<link rel="stylesheet" href="./styles.css?v=1.1.1">',
                    "<style>\n" + css + "\n</style>")
for name in ("shim", "app", "account"):
    js = (d / (name + ".js")).read_text()
    assert "</script" not in js
    html = html.replace('<script src="./%s.js?v=1.1.1"></script>' % name,
                        "<script>\n" + js + "\n</script>")
assert "./styles.css" not in html and "./app.js" not in html
(d / "index.html").write_text(html)
print("index.html inlined:", len(html), "bytes")
