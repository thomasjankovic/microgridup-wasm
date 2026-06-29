// main.js — wires container2wasm's Emscripten output to xterm.js + OPFS
//
// container2wasm --to-js produces three files alongside out.wasm:
//   load.js       — sets up the global Module object (loaded via <script> in index.html)
//   arg-module.js — argument handling (imported below)
//   out.js        — Emscripten-compiled QEMU module (imported below)
//
// The PTY bridge uses xterm-pty: openpty() returns { master, slave }.
// master is an xterm.js addon; slave is passed to Module.pty.

import './arg-module.js';
import initEmscriptenModule from './out.js';

const startBtn      = document.getElementById('startBtn');
const openOutputBtn = document.getElementById('openOutputBtn');
const statusMsg     = document.getElementById('statusMsg');
const configInput   = document.getElementById('configInput');
const opfsStatus    = document.getElementById('opfsStatus');

function setStatus(msg, cls) {
  statusMsg.textContent = msg;
  statusMsg.className = 'status ' + (cls || '');
}

// ── Terminal ──────────────────────────────────────────────────────────────────
const term = new Terminal({
  cols: 120, rows: 30, cursorBlink: true, scrollback: 10000,
  theme: { background: '#0d0d0d', foreground: '#e0e0e0' },
  fontFamily: 'Menlo, Monaco, "Courier New", monospace',
  fontSize: 13,
});
term.open(document.getElementById('terminal'));

// Intercept every write to the terminal to capture raw PTY output.
// Scanning the xterm.js buffer is unreliable (viewport/scrollback indexing
// quirks mean lines can be missed). The raw write stream is authoritative.
let rawCapture = '';
const _origTermWrite = term.write.bind(term);
term.write = (data, callback) => {
  try {
    rawCapture += typeof data === 'string' ? data : new TextDecoder('utf-8').decode(data);
  } catch (_) {}
  return _origTermWrite(data, callback);
};

// ── OPFS ──────────────────────────────────────────────────────────────────────
let opfsRoot = null;
let jobOutputDir = null;

if (navigator.storage && navigator.storage.getDirectory) {
  try {
    opfsRoot = await navigator.storage.getDirectory();
    opfsStatus.textContent = 'OPFS: available — outputs will persist across sessions.';
    opfsStatus.style.color = '#66bb6a';
  } catch (e) {
    opfsStatus.textContent = 'OPFS: unavailable (' + e.message + ')';
  }
} else {
  opfsStatus.textContent = 'OPFS: not supported (use Chrome/Edge 102+).';
}

// ── Start ─────────────────────────────────────────────────────────────────────
startBtn.addEventListener('click', async () => {
  let config;
  try {
    config = JSON.parse(configInput.value);
  } catch {
    setStatus('Invalid JSON in config field.', 'error');
    return;
  }

  startBtn.disabled = true;
  openOutputBtn.disabled = true;
  term.clear();
  rawCapture = '';  // reset for this run
  setStatus('Booting Linux kernel (first boot ~15–30 s)…', 'running');

  try {
    await runContainer(config);
  } catch (e) {
    console.error(e);
    setStatus('Error: ' + e.message, 'error');
    startBtn.disabled = false;
  }
});

async function runContainer(config) {
  // xterm-pty bridges the xterm.js terminal to Emscripten's TTY layer.
  const { master, slave } = openpty();
  term.loadAddon(master);

  Module.pty = slave;
  Module['mainScriptUrlOrBlob'] = location.origin + '/out.js';

  // Inject the user's config and set up the output directory before the
  // emulated process starts. Module['preRun'] callbacks run inside Emscripten
  // before main(), with access to the virtual FS via mod.FS.
  Module['preRun'] = Module['preRun'] || [];

  Module['preRun'].push((mod) => {
    // /pack/info is read by container2wasm's init. Beyond the timestamp ("t:"),
    // an "m: <path>" line tells init to bind-mount Module.FS's <path> into the
    // container at the same path. We use /data (not /app) so we don't shadow
    // the image's own /app directory (which contains entrypoint.py).
    try { mod.FS.mkdir('/pack'); } catch (_) {}
    const info = 't:' + Math.round(Date.now() / 1000) + '\n' + 'm: /data\n';
    mod.FS.writeFile('/pack/info', info);

    // Inject user input — visible inside the container at /data/input/config.json
    try { mod.FS.mkdir('/data'); } catch (_) {}
    try { mod.FS.mkdir('/data/input'); } catch (_) {}
    mod.FS.writeFile('/data/input/config.json', JSON.stringify(config, null, 2));

    // Create the output directory so the entrypoint can write there
    try { mod.FS.mkdir('/data/output'); } catch (_) {}

    // Pre-create the output file as empty. The 9p export of Module.FS uses
    // security_model=passthrough, which sets xattrs on file CREATION — and
    // MEMFS doesn't support xattrs, causing "ECHRNG: Channel number out of
    // range" if the container tries to create a brand-new file. Pre-creating
    // it here means the container only truncates+writes an existing inode.
    mod.FS.writeFile('/data/output/result.html', '');
  });

  // Patch the TTY poll so xterm-pty's readable events wake up Emscripten.
  const readableCallbacks = [];
  slave.onReadable(() => {
    readableCallbacks.forEach(cb => cb());
    readableCallbacks.length = 0;
  });
  Module['preRun'].push((mod) => {
    mod['TTY'].stream_ops.poll = (stream, timeout, notifyCallback) => {
      if (slave.readable) return 1;
      if (notifyCallback != null) {
        notifyCallback.registerCleanupFunc(() => {
          const i = readableCallbacks.indexOf(notifyCallback);
          if (i !== -1) readableCallbacks.splice(i, 1);
        });
        readableCallbacks.push(notifyCallback);
      }
      return 0;
    };
  });

  // After the container process exits, read output files from the virtual FS
  // and optionally save them to OPFS.
  Module['postRun'] = Module['postRun'] || [];
  Module['postRun'].push(async () => {
    setStatus('Container running — reading result…', 'running');
    try {
      // Strategy 1: read directly from Emscripten's virtual FS.
      // Newer container2wasm versions have more reliable 9p write-back.
      let html;
      try {
        const fsData = Module.FS.readFile('/data/output/result.html', { encoding: 'utf8' });
        if (fsData && fsData.length > 200) {
          html = fsData;
          console.log('FS read succeeded, length:', html.length);
        }
      } catch (fsErr) {
        console.log('FS read skipped:', fsErr.message);
      }

      // Strategy 2: sentinel scan — check rawCapture (raw PTY stream) AND
      // the xterm.js buffer. The docker-in-browser prototype used only the
      // xterm buffer, which works when output arrives in small PTY chunks.
      // When all output arrives in one burst after QEMU exits (no sleep() calls
      // in the entrypoint), rawCapture may be more reliable.
      if (!html) {
        function findSentinel() {
          // Try raw capture first
          const bi = rawCapture.indexOf('__RESULT_BEGIN__');
          if (bi !== -1) {
            const ei = rawCapture.indexOf('__RESULT_END__', bi);
            if (ei !== -1) return rawCapture.slice(bi + 16, ei).replace(/\s/g, '');
          }
          // Fall back to xterm.js buffer scan
          const lines = [];
          for (let i = 0; i < term.buffer.active.length; i++) {
            const ln = term.buffer.active.getLine(i);
            if (ln) lines.push(ln.translateToString(true));
          }
          const beginIdx = lines.findIndex(l => l === '__RESULT_BEGIN__');
          const endIdx   = lines.findIndex((l, i) => i > beginIdx && l === '__RESULT_END__');
          if (beginIdx !== -1 && endIdx !== -1) return lines.slice(beginIdx + 1, endIdx).join('');
          return null;
        }

        const b64 = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            disposable.dispose();
            console.log('rawCapture length:', rawCapture.length,
                        '| rawCapture tail:', rawCapture.slice(-200));
            reject(new Error('result sentinel not found in terminal output'));
          }, 120_000);

          function check() {
            const b = findSentinel();
            if (b) { clearTimeout(timer); disposable.dispose(); resolve(b); }
          }

          check();
          const disposable = term.onWriteParsed(() => check());
        });
        const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
        html = new TextDecoder('utf-8').decode(bytes);
      }
      console.log('Decoded result HTML length:', html.length);
      lastHtmlResult = html;
      await saveOutputToOpfs(html);
      setStatus('Done. Click "Open result.html" to view outputs.', 'done');
      openOutputBtn.disabled = false;
    } catch (e) {
      setStatus('Container exited (' + e.message + ')', 'error');
    }
    startBtn.disabled = false;
  });

  await initEmscriptenModule(Module);
}

// ── OPFS output save ──────────────────────────────────────────────────────────
async function saveOutputToOpfs(htmlContent) {
  if (!opfsRoot) return;
  const jobId = Date.now().toString();
  const outputsDir = await opfsRoot.getDirectoryHandle('outputs', { create: true });
  jobOutputDir = await outputsDir.getDirectoryHandle(jobId, { create: true });
  const fh = await jobOutputDir.getFileHandle('result.html', { create: true });
  const writable = await fh.createWritable();
  await writable.write(htmlContent);
  await writable.close();
}

// Keep the last result in memory so openOutputBtn can open it directly without
// an OPFS round-trip (which can lose the text/html MIME type on blob URLs).
let lastHtmlResult = null;

// ── Open output ───────────────────────────────────────────────────────────────
openOutputBtn.addEventListener('click', () => {
  if (!lastHtmlResult) {
    alert('No output saved yet.');
    return;
  }
  const blob = new Blob([lastHtmlResult], { type: 'text/html' });
  window.open(URL.createObjectURL(blob), '_blank');
});
