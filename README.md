# MicrogridUP in Browser — Prototype

**Problem:** NRECA IT policy doesn't let us host MicrogridUP as a web app because it touches confidential utility data. Installing and using Docker to run the app locally can be a technical barrier for MicrogridUP users.

**Research question:** Can we run MicrogridUP in the browser in a containerized environment, eliminating the need for a Docker install and ensuring that data never touches a server?

---

## How it works

```
Dockerfile
    │
    │  build.sh (Docker must be running for this step only)
    ▼
qemu-system-x86_64.wasm  +  qemu-system-x86_64.data
    │
    │  browser loads and runs the .wasm
    ▼
QEMU emulating an x86-64 PC (inside WebAssembly)
    │  boots a real Linux kernel
    │  runs the Docker image's filesystem as the VM's disk
    │  user's input config injected as in-memory file via 9p/virtfs
    ▼
container entrypoint runs (Python, numpy, OpenDSS, etc.)
    │
    ▼
result.html written to OPFS → opened in a new tab
```

The server only serves the static files. It never sees the user's input data or outputs.

---

## Parts of the tool

- **WebAssembly (WASM):** low-level binary instruction format that runs in the browser at near-native speed. Docker containers can be compiled into WASM.
- **QEMU:** a virtual machine emulator. QEMU lets us boot Linux inside a Linux/Mac/Windows host.
- **container2wasm:** compiles a QEMU VM into WebAssembly. We use it to create `qemu-system-x86_64.wasm`, which emulates an x86-64 PC in the browser and boots a Linux kernel with the Docker image's filesystem as the VM's disk.
- **Docker:** only used at build time to assemble the image into a filesystem blob (`qemu-system-x86_64.data`).
- **Emscripten:** compiler that turns QEMU's C source code into WebAssembly.
- **xterm.js + xterm-pty:** terminal emulator library for the browser, plus a bridge to the Linux VM's PTY.
- **9p / virtfs:** QEMU mechanism for sharing files between the emulated VM and the host (in this case, the browser's in-memory filesystem, MEMFS). Somewhat buggy in this context — we use `Module.FS.readFile` to read outputs rather than relying on write-back.
- **Origin Private File System (OPFS):** browser API for a private, persistent file system scoped per website. Result files are saved here at the end of a run.

---

## Why we need a VM (QEMU)

MicrogridUP depends on machine-code binaries that can't run in plain WASM:

- **OpenDSSDirect.py** relies on `dss_python_backend`, which ships architecture-specific `.so` compiled binaries for x86-64 Linux.
- **Julia's JIT compiler** requires native binaries — LLVM compiles functions to machine code for a specific CPU at call time.
  - Can Julia's JIT emit WASM instead of machine code? Two experimental attempts: [WebAssemblyCompiler.jl](https://github.com/tshort/WebAssemblyCompiler.jl) and [julia-wasm](https://github.com/Keno/julia-wasm)
  - Even if we solve JIT → WASM, Julia Tasks rely on swapping CPU stack pointers cheaply. WASM doesn't expose that. Experimental: [stack-switching](https://github.com/WebAssembly/stack-switching)
- **Other MicrogridUP machine code:** pulp, nrel-pysam, pandapower, shapely, pyproj, numpy, scipy, scikit-learn — all ship `.so` files built for specific CPU + OS + Python versions.

For security reasons, browsers never give a webpage direct access to run native binaries — browsers can only execute WASM. WASM can't run a `.so` built for a specific Python + OS + CPU combination.

The only alternative to emulating the CPU in the browser is recompiling everything to WASM natively. [Pyodide](https://pyodide.org) offers numpy, scipy, pandas, and scikit-learn. No WASM compiler exists for OpenDSS, the CBC solver, or Julia.

---

## Prototype

`build.sh` converts the Docker image to WASM (Docker must be running for this step only).

Open the webpage at `localhost:8080` and click **Start container** → Linux boots inside QEMU-inside-WASM. The entrypoint script runs three proof layers:

1. **Linux environment fingerprint:** kernel version, CPU model (reported as `QEMU Virtual CPU version 2.5+`), core count, distro, Python version.
2. **numpy computation:** imports numpy (which relies on compiled native x86-64 `.so` libraries), reports the extension filename to prove architecture-specific code ran (`_multiarray_umath.cpython-311-x86_64-linux-gnu.so`), and runs a 200×200 matrix multiplication.
3. **OpenDSS native library:** imports OpenDSSDirect.py (which relies on `dss_python_backend` compiled native libraries), reports the engine version and native `.so` filenames. Full power flow solve is skipped — the C++ sparse-matrix solver is too slow under emulation without JIT'd native code, but the library loads and runs.

The result page is opened from OPFS. No data is ever transferred to the server. No calculations happen on the server. The server only serves the static webpage. The `.wasm` bundle houses everything: the Linux boot, Docker container, numpy, OpenDSS, Python files, and HTML result generation.

---

## What gets hosted

If deployed to AWS (CloudFront + S3, or EC2), users only need a browser — no local install:

| File | Size | Description |
|---|---|---|
| `index.html` | 3.4 KB | page UI |
| `main.js` | 10 KB | container2wasm wiring + OPFS output handling |
| `out.js` | 271 KB | Emscripten glue code |
| `load.js` | 7 KB | container2wasm loader |
| `arg-module.js` | 1 KB | argument handling |
| `qemu-system-x86_64.wasm` | 39 MB | QEMU compiled to WASM |
| `qemu-system-x86_64.data` | 366 MB | Docker image filesystem blob |

Users open the URL, the browser downloads everything, all computation happens locally. The first load is slow (405 MB download); subsequent visits use the browser cache.

**Hosting note:** the two COOP/COEP headers (`Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`) are required for `SharedArrayBuffer`, which QEMU needs. Plain S3 static hosting can't set custom headers — use CloudFront with a Response Headers Policy, or run the included `server.py` on EC2/ECS.

---

## Scaling issues

- The MicrogridUP Docker image is ~4 GB. Packaged as a WASM-bootable disk blob, it became an 11 GB `qemu-system-x86_64.data` file.
- The browser hung and became unresponsive trying to load the 11 GB file.
- WASM (wasm32) has a hard 4 GB linear memory address limit — the full image is fundamentally infeasible today.
- The prototype `.data` file is 366 MB by comparison.

---

## Future investigation

- **wasm64:** raises the memory ceiling to 16 GB. Browser support is still experimental but actively developing. This is the most direct path to running the full MicrogridUP image.
- **CheerpX:** JIT-compiles x86 to WASM at runtime (~2–5× slower than native vs. our current ~10–20×). Requires serving the image as a network block device rather than a flat file — more infrastructure work but better performance.
- **Trimmed image:** strip dev tools, test dependencies, and unused packages from the MicrogridUP image to reduce the `.data` size as much as possible before tackling the memory ceiling.

---

## Build

```bash
# Docker must be running
chmod +x build.sh
./build.sh
```

Produces `static/qemu-system-x86_64.wasm` and `static/qemu-system-x86_64.data` (both gitignored — too large for git).

## Run

```bash
python -m venv venv && source venv/bin/activate
pip install -r requirements.txt
python server.py
```

Open **http://localhost:8080** in Chrome or Edge (Chromium required for OPFS).
