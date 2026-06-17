"""
Dev server for the docker-in-browser prototype.

The two headers below are REQUIRED for SharedArrayBuffer, which container2wasm
needs for its emulated CPU/memory model. Without them the WASM will not start.
"""

import mimetypes
import os
from flask import Flask, send_from_directory, make_response

app = Flask(__name__, static_folder="static")
STATIC_DIR = os.path.join(os.path.dirname(__file__), "static")

COOP_HEADERS = {
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
    "Cross-Origin-Resource-Policy": "same-origin",
}


def _with_coop(response):
    for k, v in COOP_HEADERS.items():
        response.headers[k] = v
    return response


@app.route("/")
def index():
    return _with_coop(send_from_directory(STATIC_DIR, "index.html"))


@app.route("/<path:path>")
def static_files(path):
    # Serve .wasm with the correct MIME type (some servers default to octet-stream,
    # which causes browsers to refuse to instantiate the module).
    full = os.path.join(STATIC_DIR, path)
    if not os.path.isfile(full):
        return make_response("Not found", 404)
    mime = "application/wasm" if path.endswith(".wasm") else None
    resp = send_from_directory(STATIC_DIR, path, mimetype=mime)
    return _with_coop(resp)


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 8080))
    missing = [f for f in ("out.wasm", "browser.js") if not os.path.exists(os.path.join(STATIC_DIR, f))]
    if missing:
        print(f"WARNING: static/{', '.join(missing)} not found. Run ./build.sh first.")
    print(f"Serving on http://localhost:{port}")
    app.run(host="0.0.0.0", port=port, debug=False)
