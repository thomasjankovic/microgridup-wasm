"""
Minimal stand-in for the microgridup pipeline.

/data is bind-mounted from the browser's Module.FS (see static/main.js,
which writes "m: /data" to /pack/info). Reads /data/input/config.json,
writes /data/output/result.html. Replace this with the real microgridup
entrypoint when testing the full image.
"""

import json
import os
import time

INPUT_PATH = "/data/input/config.json"
OUTPUT_DIR = "/data/output"
OUTPUT_HTML = os.path.join(OUTPUT_DIR, "result.html")

os.makedirs(OUTPUT_DIR, exist_ok=True)

config = {}
if os.path.exists(INPUT_PATH):
    with open(INPUT_PATH) as f:
        config = json.load(f)
    print(f"Loaded config: {config}")
else:
    print("No input config found, using defaults.")

print("Running simulation (3 steps)...")
for i in range(1, 4):
    time.sleep(1)
    print(f"  Step {i}/3 done")

html = f"""<!doctype html>
<html>
<head><meta charset="utf-8"><title>Result</title></head>
<body>
  <h1>microgridup result</h1>
  <p>Config used: <code>{json.dumps(config)}</code></p>
  <p>Computation complete. Replace this with real outputs.</p>
</body>
</html>"""

with open(OUTPUT_HTML, "w") as f:
    f.write(html)

print(f"Wrote output to {OUTPUT_HTML}")

# Emit result as base64 so the browser can capture it from terminal output.
# (9p virtfs write-back to Emscripten MEMFS is unreliable; stdout is not.)
import base64 as _b64
_enc = _b64.b64encode(html.encode("utf-8")).decode()
print("__RESULT_BEGIN__", flush=True)
for _i in range(0, len(_enc), 100):
    print(_enc[_i:_i + 100], flush=True)
print("__RESULT_END__", flush=True)
