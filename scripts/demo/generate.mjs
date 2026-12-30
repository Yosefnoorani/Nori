#!/usr/bin/env node
// Render a deterministic Verlo demo. Requires Node >= 22, Chrome/Chromium and FFmpeg.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const args = process.argv.slice(2);
function option(name, fallback) {
  const i = args.indexOf(name);
  if (i < 0) return fallback;
  if (!args[i + 1]) throw new Error('Missing value for ' + name);
  return args[i + 1];
}
if (args.includes('--help')) {
  console.log('Usage: node scripts/demo/generate.mjs [--out-dir DIR] [--stills DIR] [--preview-only]\nEnvironment: CHROME_PATH, FFMPEG_PATH');
  process.exit(0);
}
const outDir = path.resolve(option('--out-dir', path.join(root, 'assets')));
const stills = option('--stills', null);
const previewOnly = args.includes('--preview-only');
const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
const FPS = 30;
const DURATION = 32;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verlo-demo-'));
let browser;

function run(command, argv, opts = {}) {
  const r = spawnSync(command, argv, { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024, ...opts });
  if (r.error) throw r.error;
  return r;
}
function checked(command, argv, opts = {}) {
  const r = run(command, argv, opts);
  if (r.status !== 0) throw new Error(command + ' failed (' + r.status + '):\n' + r.stdout + '\n' + r.stderr);
  return r;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const candidates = [
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium',
    '/usr/bin/chromium-browser', '/snap/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Google/Chrome/Application/chrome.exe'),
    process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'Google/Chrome/Application/chrome.exe')
  ].filter(Boolean);
  const found = candidates.find(p => fs.existsSync(p));
  if (!found) throw new Error('Chrome/Chromium not found. Set CHROME_PATH to its executable.');
  return found;
}

async function connectBrowser() {
  const profile = path.join(tmp, 'chrome');
  fs.mkdirSync(profile);
  const chromeArgs = [
    '--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + profile,
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-extensions', '--disable-gpu', '--hide-scrollbars',
    '--force-device-scale-factor=1', '--window-size=1280,720', '--allow-file-access-from-files',
    'about:blank'
  ];
  // Separate disposable profile; never connect to an existing desktop browser.
  if (process.platform === 'linux' && process.getuid?.() === 0) chromeArgs.unshift('--no-sandbox');
  if (process.env.VERLO_DEMO_CHROME_NO_SANDBOX === '1') chromeArgs.unshift('--no-sandbox');
  const proc = spawn(findChrome(), chromeArgs, { stdio: ['ignore', 'ignore', 'pipe'] });
  let log = '';
  proc.stderr.on('data', b => { log = (log + b.toString()).slice(-8000); });
  let launchError;
  proc.on('error', e => { launchError = e; });
  browser = { proc, sockets: [] };
  let port;
  for (let i = 0; i < 150; i++) {
    if (launchError) throw launchError;
    const active = path.join(profile, 'DevToolsActivePort');
    if (fs.existsSync(active)) { port = Number(fs.readFileSync(active, 'utf8').split('\n')[0]); break; }
    if (proc.exitCode !== null) throw new Error('Chrome exited:\n' + log);
    await sleep(100);
  }
  if (!port) throw new Error('Chrome did not start:\n' + log);

  async function page() {
    const target = await (await fetch('http://127.0.0.1:' + port + '/json/new?about:blank', { method: 'PUT' })).json();
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    browser.sockets.push(ws);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    let id = 0;
    const pending = new Map();
    const errors = [];
    ws.addEventListener('message', event => {
      const m = JSON.parse(event.data);
      if (m.id && pending.has(m.id)) {
        const p = pending.get(m.id);
        pending.delete(m.id);
        if (m.error) p.reject(new Error(JSON.stringify(m.error)));
        else p.resolve(m.result);
      } else if (m.method === 'Runtime.exceptionThrown') {
        errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
      }
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const n = ++id;
      pending.set(n, { resolve, reject });
      ws.send(JSON.stringify({ id: n, method, params }));
    });
    const evaluate = async expression => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      if (errors.length) throw new Error(errors.join('\n'));
      return r.result.value;
    };
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: pathToFileURL(path.join(here, 'scene.html')).href });
    for (let i = 0; ; i++) {
      if (await evaluate("document.readyState === 'complete' && typeof window.seek === 'function'")) break;
      if (i > 100) throw new Error('Demo scene did not load');
      await sleep(50);
    }
    await evaluate('window.init(' + JSON.stringify(data) + '); document.fonts.ready.then(() => true)');
    return {
      evaluate,
      async frame(t, format = 'png') {
        const html = await evaluate('window.seek(' + t + '); document.body.outerHTML');
        return {
          html,
          capture: async () => Buffer.from((await send('Page.captureScreenshot', {
            format, ...(format === 'png' ? { optimizeForSpeed: true } : { quality: 95 }),
            captureBeyondViewport: false
          })).data, 'base64')
        };
      }
    };
  }
  return { page };
}

let data;
try {
  const cli = path.join(root, 'packages/cli/dist/main.js');
  if (!fs.existsSync(cli)) throw new Error('Build the compiler first: npm run build:core && npm run build -w @verlo/cli');
  const bad = fs.readFileSync(path.join(here, 'invoices.verlo'), 'utf8');
  const work = path.join(tmp, 'work');
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, 'invoices.verlo'), bad);
  const invoke = argv => {
    const r = run(process.execPath, [cli, ...argv], {
      cwd: work, env: { ...process.env, NO_COLOR: '1' }
    });
    return { exitCode: r.status, output: r.stdout + r.stderr };
  };
  const before = invoke(['check', 'invoices.verlo']);
  const details = JSON.parse(invoke(['check', 'invoices.verlo', '--json']).output);
  assert.equal(before.exitCode, 1, 'The original snippet must fail compilation');
  assert.equal(details.diagnostics.filter(d => d.status === 'error').length, 1);
  assert.equal(details.diagnostics[0].code, 'E430_TENANT_ISOLATION');

  const fixed = invoke(['fix', 'invoices.verlo', '--write']);
  assert.equal(fixed.exitCode, 0, fixed.output);
  const good = fs.readFileSync(path.join(work, 'invoices.verlo'), 'utf8');
  const after = invoke(['check', 'invoices.verlo']);
  assert.equal(after.exitCode, 0, 'The fixed snippet must pass compilation: ' + after.output);

  let insertAt = 0;
  while (insertAt < bad.length && bad[insertAt] === good[insertAt]) insertAt++;
  const insertion = good.slice(insertAt, good.length - (bad.length - insertAt));
  assert.equal(bad.slice(0, insertAt) + insertion + bad.slice(insertAt), good, 'Expected a single insertion fix');

  // Skip leading indentation in animation timing, as an editor would auto-indent.
  const stops = [];
  for (let i = 0; i < bad.length; i++) {
    if (bad[i] === '\n') {
      while (bad[i + 1] === ' ') i++;
    }
    if (i < bad.replace(/\n$/, '').length) stops.push(i + 1);
  }
  data = {
    bad, good, before, after, insertAt, insertion, stops,
    errorLine: details.diagnostics[0].line,
    whereLine: good.split('\n').findIndex(l => l.trim().startsWith('where ')) + 1,
    command: 'verlo check invoices.verlo',
    duration: DURATION
  };
  console.log('Original snippet (exit ' + before.exitCode + '):\n' + before.output);
  console.log('Fixed snippet (exit ' + after.exitCode + '):\n' + after.output);

  const { page } = await connectBrowser();
  const first = await page();

  async function saveStills(p, directory) {
    fs.mkdirSync(directory, { recursive: true });
    const points = [
      ['01-writing', 5.5], ['02-rejected', 15], ['03-fixing', 21.6],
      ['04-passed', 26], ['05-closing', 31]
    ];
    for (const [name, t] of points) {
      const f = await p.frame(t);
      fs.writeFileSync(path.join(directory, 'frame-' + name + '.png'), await f.capture());
      const problems = await p.evaluate(`(() => {
        const issues = [];
        const editor = document.getElementById('viewport').getBoundingClientRect();
        for (const el of document.querySelectorAll('.line')) {
          const r = el.getBoundingClientRect();
          const txt = el.querySelector('.txt').getBoundingClientRect();
          if (el.style.visibility === 'hidden' || r.bottom <= editor.top + 1 || r.top >= editor.bottom - 1) continue;
          if (txt.right > editor.right - 8 || r.bottom > editor.bottom + 1 || r.top < editor.top - 1)
            issues.push('Editor overflow: ' + el.textContent + ' / ' + JSON.stringify({right:txt.right,top:r.top,bottom:r.bottom,editorTop:editor.top,editorRight:editor.right,editorBottom:editor.bottom}));
        }
        const cap = document.getElementById('caption');
        if (cap.scrollWidth > cap.clientWidth) issues.push('Caption overflow: ' + cap.textContent);
        const terminal = document.getElementById('terminal');
        if (getComputedStyle(terminal).display !== 'none') {
          const out = document.getElementById('output').getBoundingClientRect();
          const st = document.getElementById('status');
          const side = document.getElementById('side').getBoundingClientRect();
          if (out.bottom > side.bottom - 5 || out.right > side.right)
            issues.push('Terminal overflow: ' + out.bottom + ' > ' + side.bottom);
        }
        return issues;
      })()`);
      if (problems.length) throw new Error(name + ':\n' + problems.join('\n'));
    }
  }
  if (stills) await saveStills(first, path.resolve(stills));

  if (!previewOnly) {
    fs.mkdirSync(outDir, { recursive: true });
    const mp4 = path.join(tmp, 'verlo-demo.mp4');
    const gif = path.join(tmp, 'verlo-demo.gif');
    const encoder = spawn(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'image2pipe', '-framerate', String(FPS), '-vcodec', 'png', '-i', '-',
      '-an', '-c:v', 'libx264', '-preset', 'medium', '-crf', '20',
      '-pix_fmt', 'yuv420p', '-r', String(FPS), '-movflags', '+faststart', mp4
    ], { stdio: ['pipe', 'inherit', 'inherit'] });
    const encoded = new Promise((resolve, reject) => {
      encoder.on('error', reject);
      encoder.on('close', code => code === 0 ? resolve() : reject(new Error('FFmpeg exited with ' + code)));
    });
    encoder.stdin.on('error', () => {});

    // Render sequentially and encode in chronological order.
    const workers = [first];
    const total = FPS * DURATION;
    let previous = null;
    let screenshots = 0;
    for (let start = 0; start < total; start += workers.length) {
      const indices = Array.from({ length: Math.min(workers.length, total - start) }, (_, i) => start + i);
      const batch = await Promise.all(indices.map(async (i, w) => {
        const f = await workers[w].frame(i / FPS);
        return f;
      }));
      // Deduplicate static frames. Each worker must remain unchanged until capture.
      for (const f of batch) {
        if (!previous || previous.html !== f.html) {
          previous = { html: f.html, image: await f.capture() };
          screenshots++;
        }
        if (!encoder.stdin.write(previous.image)) await once(encoder.stdin, 'drain');
      }
      if (start % 120 === 0) console.log('Rendered ' + start + '/' + total + ' frames');
    }
    encoder.stdin.end();
    await encoded;
    console.log('Captured ' + screenshots + ' distinct frames; encoded ' + total + ' frames.');

    const palette = path.join(tmp, 'palette.png');
    const filters = 'fps=20,scale=960:540:flags=lanczos';
    checked(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', mp4,
      '-vf', filters + ',palettegen=max_colors=128:stats_mode=diff', '-frames:v', '1', palette]);
    checked(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', mp4, '-i', palette,
      '-lavfi', '[0:v]' + filters + '[v];[v][1:v]paletteuse=dither=none:diff_mode=rectangle',
      '-loop', '0', gif]);
    for (const [file, limit, name] of [[mp4, 8e6, 'verlo-demo.mp4'], [gif, 10e6, 'verlo-demo.gif']]) {
      const size = fs.statSync(file).size;
      if (size >= limit) throw new Error(name + ' is too large: ' + size + ' bytes');
      fs.copyFileSync(file, path.join(outDir, name));
      console.log(path.join(outDir, name) + ': ' + (size / 1e6).toFixed(2) + ' MB');
    }
  }
} finally {
  if (browser) {
    for (const ws of browser.sockets) { try { ws.close(); } catch {} }
    if (browser.proc.exitCode === null) {
      const exited = once(browser.proc, 'exit');
      browser.proc.kill('SIGTERM');
      await Promise.race([exited, sleep(2000)]);
      if (browser.proc.exitCode === null) browser.proc.kill('SIGKILL');
    }
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
