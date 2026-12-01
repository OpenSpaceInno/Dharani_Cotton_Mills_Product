import { spawn, execSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const appDataRoot = process.env.DHARANI_DATA_DIR || path.resolve(__dirname, '..');
const hlsBaseDir = path.resolve(appDataRoot, 'ffmpeg-hls');

function findFileRecursive(dir, targetName, maxDepth = 3, currentDepth = 0) {
  if (currentDepth > maxDepth || !dir || !fs.existsSync(dir)) return null;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isFile() && entry.name.toLowerCase() === targetName.toLowerCase()) {
        return fullPath;
      }
      if (entry.isDirectory()) {
        const found = findFileRecursive(fullPath, targetName, maxDepth, currentDepth + 1);
        if (found) return found;
      }
    }
  } catch {}
  return null;
}

/**
 * Safely encodes username and password inside an RTSP URL so special characters
 * such as `@`, `#`, `:`, or spaces do not break FFmpeg or MediaMTX URL parsers.
 */
export function encodeRtspCredentials(rawUrl, fallbackUser = 'admin', fallbackPass = '', fallbackIp = '', fallbackPort = 554, fallbackStream = '/live/ch1') {
  let url = (rawUrl || '').trim();
  if (!url && fallbackIp) {
    const cleanIp = String(fallbackIp).includes('@') ? String(fallbackIp).split('@').pop().trim() : String(fallbackIp).trim();
    const cleanStream = String(fallbackStream || '/live/ch1').startsWith('/') ? fallbackStream : `/${fallbackStream}`;
    const u = encodeURIComponent(fallbackUser || 'admin');
    const p = fallbackPass ? encodeURIComponent(fallbackPass) : '';
    const creds = p ? `${u}:${p}@` : (u ? `${u}@` : '');
    return `rtsp://${creds}${cleanIp}:${Number(fallbackPort) || 554}${cleanStream}`;
  }
  if (!url) return '';

  const match = url.match(/^(rtsp[s]?:\/\/)(.*)$/i);
  if (!match) return url;

  const scheme = match[1];
  const rest = match[2];
  const lastAt = rest.lastIndexOf('@');
  if (lastAt === -1) return url;

  const credsPart = rest.slice(0, lastAt);
  const hostAndPath = rest.slice(lastAt + 1);
  const colonIdx = credsPart.indexOf(':');
  let user = credsPart;
  let pass = '';
  if (colonIdx !== -1) {
    user = credsPart.slice(0, colonIdx);
    pass = credsPart.slice(colonIdx + 1);
  }

  const safeDecode = (val) => {
    try {
      return decodeURIComponent(val);
    } catch {
      return val;
    }
  };

  const encodedUser = encodeURIComponent(safeDecode(user));
  const encodedPass = pass ? encodeURIComponent(safeDecode(pass)) : '';
  const encodedCreds = encodedPass ? `${encodedUser}:${encodedPass}@` : (encodedUser ? `${encodedUser}@` : '');
  return `${scheme}${encodedCreds}${hostAndPath}`;
}

class FfmpegStreamService {
  constructor() {
    this.cachedBinPath = null;
    this.lastBinCheckAt = 0;
    this.hlsWorkers = new Map(); // slug -> { proc, rtspUrl, outDir, status, startedAt, lastError, logs }
    this.mjpegWorkers = new Map(); // slug -> { proc, rtspUrl, clients: Set<res>, idleTimer, lastFrame, logs }
  }

  getFfmpegPath(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && this.cachedBinPath && fs.existsSync(this.cachedBinPath)) {
      return this.cachedBinPath;
    }
    if (!forceRefresh && this.lastBinCheckAt && now - this.lastBinCheckAt < 15000 && !this.cachedBinPath) {
      return null;
    }
    this.lastBinCheckAt = now;

    const candidates = [
      process.env.FFMPEG_PATH,
      process.resourcesPath ? path.resolve(process.resourcesPath, 'ffmpeg.exe') : null,
      process.resourcesPath ? path.resolve(process.resourcesPath, 'bin', 'ffmpeg.exe') : null,
      path.resolve(__dirname, '..', 'ffmpeg.exe'),
      path.resolve(__dirname, 'ffmpeg.exe'),
      path.resolve(process.cwd(), 'ffmpeg.exe'),
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe') : null,
      'C:\\ffmpeg\\bin\\ffmpeg.exe',
      'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe',
      'C:\\Program Files (x86)\\ffmpeg\\bin\\ffmpeg.exe',
      'C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe',
    ].filter(Boolean);

    for (const c of candidates) {
      if (fs.existsSync(c)) {
        this.cachedBinPath = c;
        return c;
      }
    }

    // Check system PATH via where.exe / which
    try {
      const cmd = process.platform === 'win32' ? 'where.exe ffmpeg' : 'which ffmpeg';
      const out = execSync(cmd, { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
      const firstLine = out.split(/\r?\n/).map((s) => s.trim()).find((s) => s && fs.existsSync(s));
      if (firstLine) {
        this.cachedBinPath = firstLine;
        return firstLine;
      }
    } catch {}

    // Scan WinGet Packages folder in case PATH has not refreshed in current desktop session
    if (process.env.LOCALAPPDATA) {
      const wingetPkgDir = path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Packages');
      if (fs.existsSync(wingetPkgDir)) {
        try {
          const pkgFolders = fs.readdirSync(wingetPkgDir).filter((d) => d.toLowerCase().includes('ffmpeg'));
          for (const folder of pkgFolders) {
            const found = findFileRecursive(path.join(wingetPkgDir, folder), 'ffmpeg.exe', 3);
            if (found) {
              this.cachedBinPath = found;
              return found;
            }
          }
        } catch {}
      }
    }

    return null;
  }

  getHlsDir(slug) {
    return path.resolve(hlsBaseDir, String(slug || 'cam1').replace(/[^a-zA-Z0-9_-]/g, '_'));
  }

  /**
   * Starts or reuses an FFmpeg RTSP -> H.264 Baseline HLS transcoder for a camera slug.
   * Ensures any camera codec (H.265/HEVC, H.264, G.711 audio) plays cleanly in Chromium/Electron.
   */
  startHlsStream(slug, rawRtspUrl) {
    const ffmpegBin = this.getFfmpegPath();
    if (!ffmpegBin) {
      return { available: false, error: 'FFmpeg binary not found on this machine' };
    }

    const safeSlug = String(slug || 'cam1').replace(/[^a-zA-Z0-9_-]/g, '_');
    const rtspUrl = encodeRtspCredentials(rawRtspUrl);
    if (!rtspUrl) {
      return { available: true, started: false, error: 'Missing RTSP URL' };
    }

    const existing = this.hlsWorkers.get(safeSlug);
    if (existing && existing.proc && !existing.proc.killed && existing.proc.exitCode === null && existing.rtspUrl === rtspUrl) {
      return {
        available: true,
        started: true,
        reused: true,
        slug: safeSlug,
        hlsUrl: `/hls-ffmpeg/${safeSlug}/index.m3u8`,
      };
    }

    if (existing) {
      this.stopHlsStream(safeSlug);
    }

    const outDir = this.getHlsDir(safeSlug);
    try {
      fs.mkdirSync(outDir, { recursive: true });
      for (const file of fs.readdirSync(outDir)) {
        if (file.endsWith('.ts') || file.endsWith('.m3u8') || file.endsWith('.tmp')) {
          try { fs.unlinkSync(path.join(outDir, file)); } catch {}
        }
      }
    } catch {}

    const manifestPath = path.join(outDir, 'index.m3u8');
    const args = [
      '-hide_banner',
      '-loglevel', 'warning',
      '-rtsp_transport', 'tcp',
      '-fflags', 'nobuffer',
      '-flags', 'low_delay',
      '-analyzeduration', '2000000',
      '-probesize', '2000000',
      '-i', rtspUrl,
      '-an',
      '-c:v', 'libx264',
      '-profile:v', 'baseline',
      '-level', '3.1',
      '-pix_fmt', 'yuv420p',
      '-preset', 'ultrafast',
      '-tune', 'zerolatency',
      '-vf', "scale='min(1280,iw)':-2",
      '-g', '25',
      '-keyint_min', '25',
      '-sc_threshold', '0',
      '-f', 'hls',
      '-hls_time', '1',
      '-hls_list_size', '4',
      '-hls_flags', 'delete_segments+append_list+omit_endlist',
      manifestPath,
    ];

    const worker = {
      slug: safeSlug,
      rtspUrl,
      outDir,
      manifestPath,
      proc: null,
      status: 'starting',
      startedAt: Date.now(),
      lastError: null,
      logs: [],
    };

    try {
      const proc = spawn(ffmpegBin, args, {
        cwd: outDir,
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      worker.proc = proc;
      this.hlsWorkers.set(safeSlug, worker);

      proc.stderr.on('data', (chunk) => {
        const text = chunk.toString().trim();
        if (!text) return;
        const lines = text.split(/\r?\n/).filter(Boolean);
        worker.logs.push(...lines);
        if (worker.logs.length > 30) {
          worker.logs = worker.logs.slice(-30);
        }
        worker.lastError = lines[lines.length - 1];
      });

      proc.on('spawn', () => {
        worker.status = 'running';
        console.log(`🎬 [FFmpeg HLS] Transcoding ${safeSlug} -> H.264 Baseline HLS`);
      });

      proc.on('exit', (code, signal) => {
        worker.status = 'stopped';
        if (code !== 0 && code !== null) {
          console.warn(`⚠️ [FFmpeg HLS] ${safeSlug} exited (code=${code}, signal=${signal}): ${worker.lastError || ''}`);
        }
      });

      proc.on('error', (err) => {
        worker.status = 'error';
        worker.lastError = err.message;
      });

      return {
        available: true,
        started: true,
        reused: false,
        slug: safeSlug,
        hlsUrl: `/hls-ffmpeg/${safeSlug}/index.m3u8`,
      };
    } catch (err) {
      worker.status = 'error';
      worker.lastError = err.message;
      return { available: true, started: false, error: err.message };
    }
  }

  stopHlsStream(slug) {
    const safeSlug = String(slug || '').replace(/[^a-zA-Z0-9_-]/g, '_');
    const worker = this.hlsWorkers.get(safeSlug);
    if (worker) {
      try {
        if (worker.proc && worker.proc.exitCode === null) {
          worker.proc.kill('SIGTERM');
        }
      } catch {}
      this.hlsWorkers.delete(safeSlug);
    }
  }

  async waitForHlsManifest(slug, timeoutMs = 4500) {
    const safeSlug = String(slug || '').replace(/[^a-zA-Z0-9_-]/g, '_');
    const manifestPath = path.join(this.getHlsDir(safeSlug), 'index.m3u8');
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      if (fs.existsSync(manifestPath)) {
        try {
          const content = fs.readFileSync(manifestPath, 'utf8');
          if (content.includes('.ts')) {
            return manifestPath;
          }
        } catch {}
      }
      const w = this.hlsWorkers.get(safeSlug);
      if (w && (w.status === 'error' || w.status === 'stopped')) {
        return null;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    return fs.existsSync(manifestPath) ? manifestPath : null;
  }

  /**
   * Streams live MJPEG over HTTP multipart/x-mixed-replace using a single shared FFmpeg worker per camera.
   */
  subscribeMjpeg(slug, rawRtspUrl, req, res) {
    const ffmpegBin = this.getFfmpegPath();
    if (!ffmpegBin) {
      res.status(503).json({ error: 'FFmpeg binary not installed on system' });
      return;
    }

    const safeSlug = String(slug || 'cam1').replace(/[^a-zA-Z0-9_-]/g, '_');
    const rtspUrl = encodeRtspCredentials(rawRtspUrl);
    if (!rtspUrl) {
      res.status(400).json({ error: 'Camera RTSP URL is not configured' });
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'multipart/x-mixed-replace; boundary=ffmpeg',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'Pragma': 'no-cache',
      'Connection': 'close',
      'Access-Control-Allow-Origin': '*',
    });

    let worker = this.mjpegWorkers.get(safeSlug);
    if (worker && worker.rtspUrl !== rtspUrl) {
      this.stopMjpegWorker(safeSlug);
      worker = null;
    }

    if (!worker || !worker.proc || worker.proc.exitCode !== null) {
      worker = this.createMjpegWorker(safeSlug, rtspUrl, ffmpegBin);
    }

    if (worker.idleTimer) {
      clearTimeout(worker.idleTimer);
      worker.idleTimer = null;
    }

    worker.clients.add(res);

    // Send latest cached JPEG frame immediately so <img> renders without delay
    if (worker.lastFrame) {
      this.writeJpegToClient(res, worker.lastFrame);
    }

    const cleanup = () => {
      worker.clients.delete(res);
      if (worker.clients.size === 0 && !worker.idleTimer) {
        worker.idleTimer = setTimeout(() => {
          if (worker.clients.size === 0) {
            this.stopMjpegWorker(safeSlug);
          }
        }, 8000);
      }
    };

    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  writeJpegToClient(res, jpegBuffer) {
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write(`--ffmpeg\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpegBuffer.length}\r\n\r\n`);
      res.write(jpegBuffer);
      res.write('\r\n');
    } catch {}
  }

  createMjpegWorker(safeSlug, rtspUrl, ffmpegBin) {
    const args = [
      '-hide_banner',
      '-loglevel', 'warning',
      '-rtsp_transport', 'tcp',
      '-fflags', 'nobuffer',
      '-flags', 'low_delay',
      '-i', rtspUrl,
      '-an',
      '-c:v', 'mjpeg',
      '-q:v', '6',
      '-r', '10',
      '-vf', "scale='min(960,iw)':-2",
      '-f', 'image2pipe',
      '-vcodec', 'mjpeg',
      'pipe:1',
    ];

    const worker = {
      slug: safeSlug,
      rtspUrl,
      proc: null,
      clients: new Set(),
      idleTimer: null,
      lastFrame: null,
      lastError: null,
      logs: [],
    };

    const proc = spawn(ffmpegBin, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    worker.proc = proc;
    this.mjpegWorkers.set(safeSlug, worker);

    let buffer = Buffer.alloc(0);
    const SOI = Buffer.from([0xff, 0xd8]);
    const EOI = Buffer.from([0xff, 0xd9]);

    proc.stdout.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (true) {
        const start = buffer.indexOf(SOI);
        if (start === -1) {
          buffer = Buffer.alloc(0);
          break;
        }
        const end = buffer.indexOf(EOI, start + 2);
        if (end === -1) {
          if (start > 0) buffer = buffer.slice(start);
          if (buffer.length > 5 * 1024 * 1024) buffer = Buffer.alloc(0);
          break;
        }
        const frame = buffer.slice(start, end + 2);
        buffer = buffer.slice(end + 2);
        worker.lastFrame = frame;
        for (const client of worker.clients) {
          this.writeJpegToClient(client, frame);
        }
      }
    });

    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString().trim();
      if (!text) return;
      const lines = text.split(/\r?\n/).filter(Boolean);
      worker.logs.push(...lines);
      if (worker.logs.length > 20) worker.logs = worker.logs.slice(-20);
      worker.lastError = lines[lines.length - 1];
    });

    proc.on('exit', () => {
      for (const client of worker.clients) {
        try { if (!client.writableEnded) client.end(); } catch {}
      }
      worker.clients.clear();
      if (this.mjpegWorkers.get(safeSlug) === worker) {
        this.mjpegWorkers.delete(safeSlug);
      }
    });

    proc.on('error', (err) => {
      worker.lastError = err.message;
    });

    return worker;
  }

  stopMjpegWorker(slug) {
    const safeSlug = String(slug || '').replace(/[^a-zA-Z0-9_-]/g, '_');
    const worker = this.mjpegWorkers.get(safeSlug);
    if (worker) {
      if (worker.idleTimer) clearTimeout(worker.idleTimer);
      try {
        if (worker.proc && worker.proc.exitCode === null) {
          worker.proc.kill('SIGTERM');
        }
      } catch {}
      for (const client of worker.clients) {
        try { if (!client.writableEnded) client.end(); } catch {}
      }
      worker.clients.clear();
      this.mjpegWorkers.delete(safeSlug);
    }
  }

  async captureSnapshotJpeg(slug, rawRtspUrl, timeoutMs = 6000) {
    const safeSlug = String(slug || 'cam1').replace(/[^a-zA-Z0-9_-]/g, '_');
    const existingMjpeg = this.mjpegWorkers.get(safeSlug);
    if (existingMjpeg?.lastFrame) {
      return existingMjpeg.lastFrame;
    }

    const ffmpegBin = this.getFfmpegPath();
    if (!ffmpegBin) return null;

    const rtspUrl = encodeRtspCredentials(rawRtspUrl);
    if (!rtspUrl) return null;

    return new Promise((resolve) => {
      const chunks = [];
      let settled = false;
      const proc = spawn(ffmpegBin, [
        '-hide_banner',
        '-loglevel', 'error',
        '-rtsp_transport', 'tcp',
        '-i', rtspUrl,
        '-an',
        '-frames:v', '1',
        '-q:v', '5',
        '-f', 'image2pipe',
        '-vcodec', 'mjpeg',
        'pipe:1',
      ], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { proc.kill('SIGTERM'); } catch {}
          resolve(null);
        }
      }, timeoutMs);

      proc.stdout.on('data', (c) => chunks.push(c));
      proc.on('exit', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          const buf = Buffer.concat(chunks);
          resolve(buf.length > 100 ? buf : null);
        }
      });
      proc.on('error', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(null);
        }
      });
    });
  }

  getStatus() {
    const binPath = this.getFfmpegPath();
    const hls = [];
    for (const [slug, w] of this.hlsWorkers.entries()) {
      hls.push({
        slug,
        status: w.status,
        hasManifest: fs.existsSync(w.manifestPath),
        lastError: w.lastError,
        recentLogs: w.logs.slice(-8),
      });
    }
    const mjpeg = [];
    for (const [slug, w] of this.mjpegWorkers.entries()) {
      mjpeg.push({
        slug,
        clients: w.clients.size,
        hasFrame: Boolean(w.lastFrame),
        lastError: w.lastError,
      });
    }
    return {
      available: Boolean(binPath),
      binaryPath: binPath,
      hlsStreams: hls,
      mjpegStreams: mjpeg,
    };
  }

  stopAll() {
    for (const slug of Array.from(this.hlsWorkers.keys())) {
      this.stopHlsStream(slug);
    }
    for (const slug of Array.from(this.mjpegWorkers.keys())) {
      this.stopMjpegWorker(slug);
    }
  }
}

export const ffmpegStreamService = new FfmpegStreamService();
export default ffmpegStreamService;
