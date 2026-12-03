import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawn, execFile } from 'child_process';
import ffmpegStatic from 'ffmpeg-static';
import { decryptSecret, isMaskedPlaceholder } from './security.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let cachedFfmpegPath = null;
let cachedVersion = null;

/**
 * Resolve bundled or installed FFmpeg binary across dev & packaged Electron environments.
 */
export function resolveFfmpegPath() {
  if (cachedFfmpegPath && fs.existsSync(cachedFfmpegPath)) {
    return cachedFfmpegPath;
  }

  const exeName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const candidates = [
    process.env.FFMPEG_PATH,
    typeof ffmpegStatic === 'string' ? ffmpegStatic : null,
    path.join(__dirname, 'node_modules', 'ffmpeg-static', exeName),
    path.resolve(__dirname, '..', exeName),
    process.resourcesPath ? path.join(process.resourcesPath, 'app', 'server', 'node_modules', 'ffmpeg-static', exeName) : null,
    process.resourcesPath ? path.join(process.resourcesPath, 'app.asar.unpacked', 'server', 'node_modules', 'ffmpeg-static', exeName) : null,
    process.resourcesPath ? path.join(process.resourcesPath, exeName) : null,
    process.resourcesPath ? path.join(process.resourcesPath, 'bin', exeName) : null,
    path.join(process.cwd(), exeName),
    process.platform === 'win32' ? 'C:\\ffmpeg\\bin\\ffmpeg.exe' : null,
    process.platform === 'win32' ? 'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe' : null,
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        cachedFfmpegPath = candidate;
        return cachedFfmpegPath;
      }
    } catch {
      // Ignore invalid candidate path
    }
  }

  return exeName;
}

/**
 * Inspect bundled FFmpeg availability and version string.
 */
export async function getFfmpegStatus() {
  const ffmpegPath = resolveFfmpegPath();
  if (cachedVersion && cachedFfmpegPath) {
    return { available: true, path: ffmpegPath, version: cachedVersion };
  }

  return new Promise((resolve) => {
    execFile(ffmpegPath, ['-version'], { windowsHide: true, timeout: 4000 }, (err, stdout) => {
      if (err) {
        resolve({ available: false, path: ffmpegPath, error: err.message });
        return;
      }
      const firstLine = String(stdout || '').split(/\r?\n/)[0] || 'ffmpeg available';
      cachedVersion = firstLine.trim();
      resolve({ available: true, path: ffmpegPath, version: cachedVersion });
    });
  });
}

/**
 * Extract clean RTSP URL for a camera row, safely handling passwords that contain '@'.
 */
export function buildCameraRtspUrl(cam = {}) {
  let rtsp = String(cam.direct_url || cam.rtsp_url || cam.url || '').trim();
  const ip = String(cam.ip_address || cam.ipAddress || '').trim();
  const decryptedPass = decryptSecret(cam.rtsp_password || cam.password || '');
  const effectivePass = (!decryptedPass || isMaskedPlaceholder(decryptedPass))
    ? decryptSecret(process.env.RTSP_DEFAULT_PASSWORD || '')
    : decryptedPass;

  // Replace masked or encrypted placeholders embedded inside RTSP URLs
  if (rtsp && (rtsp.includes('••••••••') || rtsp.includes('enc:v1:'))) {
    const user = cam.rtsp_username || cam.username || 'admin';
    const port = Number(cam.rtsp_port || cam.port) || 554;
    const stream = String(cam.stream_path || '/ch1/main/av_stream').trim();
    const cleanStream = stream.startsWith('/') ? stream : `/${stream}`;
    const lastAtIdx = rtsp.lastIndexOf('@');
    const targetIp = ip || (lastAtIdx !== -1 ? (rtsp.slice(lastAtIdx + 1).match(/^([^:/?]+)/)?.[1] || '') : '');
    if (targetIp) {
      return `rtsp://${user}:${effectivePass}@${targetIp}:${port}${cleanStream}`;
    }
  }

  if (ip) {
    let host = '';
    const lastAtIdx = rtsp.lastIndexOf('@');
    if (lastAtIdx !== -1) {
      const afterAt = rtsp.slice(lastAtIdx + 1);
      const hostMatch = afterAt.match(/^([^:/?]+)/);
      host = hostMatch ? hostMatch[1] : '';
    }

    if (!rtsp || (host && host !== ip)) {
      const user = cam.rtsp_username || cam.username || 'admin';
      const port = Number(cam.rtsp_port || cam.port) || 554;
      const stream = String(cam.stream_path || '/ch1/main/av_stream').trim();
      const cleanStream = stream.startsWith('/') ? stream : `/${stream}`;
      rtsp = `rtsp://${user}:${effectivePass}@${ip}:${port}${cleanStream}`;
    }
  }

  return rtsp;
}

const sharedCameraHubs = new Map();
const HUB_IDLE_GRACE_MS = 12000;
const SOI_MARKER = Buffer.from([0xff, 0xd8]);
const EOI_MARKER = Buffer.from([0xff, 0xd9]);

function destroyCameraHub(hub, reason = 'idle') {
  if (!hub || hub.closed) return;
  hub.closed = true;
  if (hub.idleTimer) {
    clearTimeout(hub.idleTimer);
    hub.idleTimer = null;
  }
  if (sharedCameraHubs.get(hub.rtspUrl) === hub) {
    sharedCameraHubs.delete(hub.rtspUrl);
  }
  while (hub.waiters.length > 0) {
    const w = hub.waiters.shift();
    clearTimeout(w.timer);
    w.reject(new Error(`Camera stream closed (${reason})`));
  }
  for (const client of hub.clients) {
    try {
      if (!client.writableEnded) client.end();
    } catch {}
  }
  hub.clients.clear();
  try {
    if (hub.child && !hub.child.killed) hub.child.kill('SIGKILL');
  } catch {}
}

function getOrStartCameraHub(rtspUrl, options = {}) {
  const existing = sharedCameraHubs.get(rtspUrl);
  if (existing && !existing.closed) {
    if (existing.idleTimer) {
      clearTimeout(existing.idleTimer);
      existing.idleTimer = null;
    }
    return existing;
  }

  const ffmpegPath = resolveFfmpegPath();
  const maskedUrl = String(rtspUrl).replace(/(rtsp:\/\/[^:]+:)[^@]+(@)/i, '$1***$2');
  console.log(`🎥 [FFmpeg Hub] Opening RTSP stream via ${ffmpegPath} -> ${maskedUrl}`);
  const fps = String(options.fps || 3);
  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    '-rtsp_transport', 'tcp',
    '-fflags', 'nobuffer',
    '-flags', 'low_delay',
    '-analyzeduration', '1500000',
    '-probesize', '1500000',
    '-i', rtspUrl,
    '-an',
    '-f', 'image2pipe',
    '-vcodec', 'mjpeg',
    '-q:v', '5',
    '-r', fps,
    '-vf', 'scale=960:-2',
    'pipe:1',
  ];

  const child = spawn(ffmpegPath, args, {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const hub = {
    rtspUrl,
    fps,
    child,
    clients: new Set(),
    waiters: [],
    latestFrame: null,
    lastFrameAt: 0,
    idleTimer: null,
    closed: false,
    stderrChunks: [],
  };
  sharedCameraHubs.set(rtspUrl, hub);

  let buffer = Buffer.alloc(0);

  child.stdout.on('data', (chunk) => {
    if (hub.closed) return;
    buffer = Buffer.concat([buffer, chunk]);

    while (true) {
      const start = buffer.indexOf(SOI_MARKER);
      if (start === -1) {
        buffer = Buffer.alloc(0);
        break;
      }
      const end = buffer.indexOf(EOI_MARKER, start + 2);
      if (end === -1) {
        if (start > 0) buffer = buffer.subarray(start);
        break;
      }

      const frame = buffer.subarray(start, end + 2);
      buffer = buffer.subarray(end + 2);

      hub.latestFrame = frame;
      hub.lastFrameAt = Date.now();

      while (hub.waiters.length > 0) {
        const w = hub.waiters.shift();
        clearTimeout(w.timer);
        w.resolve(frame);
      }

      const header = `--ffmpegframe\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.length}\r\n\r\n`;
      for (const client of Array.from(hub.clients)) {
        try {
          if (client.destroyed || client.writableEnded) {
            hub.clients.delete(client);
            continue;
          }
          client.write(header);
          client.write(frame);
          client.write('\r\n');
        } catch {
          hub.clients.delete(client);
        }
      }
    }
  });

  child.stderr.on('data', (chunk) => {
    if (hub.stderrChunks.length < 10) hub.stderrChunks.push(chunk);
  });

  child.on('error', (err) => {
    if (hub.stderrChunks.length < 10) hub.stderrChunks.push(Buffer.from(err.message));
    destroyCameraHub(hub, `ffmpeg error: ${err.message}`);
  });

  child.on('close', (code) => {
    const detail = Buffer.concat(hub.stderrChunks).toString('utf8').trim();
    if (detail) {
      console.warn(`⚠️ [FFmpeg Hub] Stream closed (${maskedUrl}): ${detail}`);
    }
    destroyCameraHub(hub, detail || `exit ${code}`);
  });

  return hub;
}

function waitForHubFrame(hub, timeoutMs = 8000) {
  if (hub.latestFrame && Date.now() - hub.lastFrameAt < 5000) {
    return Promise.resolve(hub.latestFrame);
  }
  return new Promise((resolve, reject) => {
    const waiter = {
      resolve,
      reject,
      timer: null,
    };
    waiter.timer = setTimeout(() => {
      const idx = hub.waiters.indexOf(waiter);
      if (idx !== -1) hub.waiters.splice(idx, 1);
      const detail = Buffer.concat(hub.stderrChunks).toString('utf8').trim();
      reject(new Error(detail || `Camera RTSP stream timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    hub.waiters.push(waiter);
  });
}

function scheduleHubIdleCleanup(hub) {
  if (hub.closed || hub.clients.size > 0 || hub.waiters.length > 0) return;
  if (hub.idleTimer) clearTimeout(hub.idleTimer);
  hub.idleTimer = setTimeout(() => {
    if (!hub.closed && hub.clients.size === 0 && hub.waiters.length === 0) {
      destroyCameraHub(hub, 'idle grace elapsed');
    }
  }, HUB_IDLE_GRACE_MS);
}

/**
 * Force-close active HTTP MJPEG response streams (used on user logout) while keeping warm FFmpeg hubs during grace period.
 */
export function disconnectAllMjpegClients() {
  for (const hub of sharedCameraHubs.values()) {
    for (const client of Array.from(hub.clients)) {
      try {
        if (!client.writableEnded) client.end();
      } catch {}
    }
    hub.clients.clear();
    scheduleHubIdleCleanup(hub);
  }
}

/**
 * Capture a single JPEG frame directly from an RTSP camera, reusing any active shared hub stream to prevent RTSP connection exhaustion.
 */
export async function captureRtspFrame(rtspUrl, options = {}) {
  const timeoutMs = Number(options.timeoutMs) || 8000;
  if (!rtspUrl || !String(rtspUrl).toLowerCase().startsWith('rtsp://')) {
    throw new Error('Valid rtsp:// URL is required for FFmpeg frame capture');
  }

  // Reuse an active hub (or start one if warmHub is requested, e.g. probe before MJPEG)
  const existingHub = sharedCameraHubs.get(rtspUrl);
  if (existingHub && !existingHub.closed) {
    if (existingHub.latestFrame && !options.forceFreshSpawn && Date.now() - existingHub.lastFrameAt < 3000) {
      return existingHub.latestFrame;
    }
    const frame = await waitForHubFrame(existingHub, timeoutMs);
    scheduleHubIdleCleanup(existingHub);
    return frame;
  }

  if (options.warmHub) {
    const hub = getOrStartCameraHub(rtspUrl, { fps: options.fps || 3 });
    try {
      const frame = await waitForHubFrame(hub, timeoutMs);
      scheduleHubIdleCleanup(hub);
      return frame;
    } catch (err) {
      if (hub.clients.size === 0 && hub.waiters.length === 0) {
        destroyCameraHub(hub, 'probe failed');
      }
      throw err;
    }
  }

  const ffmpegPath = resolveFfmpegPath();

  return new Promise((resolve, reject) => {
    const args = [
      '-hide_banner',
      '-loglevel', 'error',
      '-rtsp_transport', 'tcp',
      '-analyzeduration', '1500000',
      '-probesize', '1500000',
      '-i', rtspUrl,
      '-frames:v', '1',
      '-f', 'image2',
      '-vcodec', 'mjpeg',
      '-q:v', '3',
      'pipe:1',
    ];

    const child = spawn(ffmpegPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {}
      reject(new Error(`FFmpeg RTSP frame capture timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Failed to launch FFmpeg (${ffmpegPath}): ${err.message}`));
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      const frameBuffer = Buffer.concat(stdoutChunks);
      if (frameBuffer.length > 2 && frameBuffer[0] === 0xff && frameBuffer[1] === 0xd8) {
        resolve(frameBuffer);
        return;
      }

      const errMsg = Buffer.concat(stderrChunks).toString('utf8').trim() || `FFmpeg exited with code ${code}`;
      reject(new Error(errMsg));
    });
  });
}

/**
 * Stream live RTSP frames as multipart MJPEG over HTTP via a shared hub per camera so H.264 & H.265 cameras reconnect cleanly across sessions.
 */
export async function streamRtspAsMjpeg(rtspUrl, req, res, options = {}) {
  const fps = String(options.fps || 3);
  const startupTimeoutMs = Number(options.startupTimeoutMs) || 8500;

  if (!rtspUrl || !String(rtspUrl).toLowerCase().startsWith('rtsp://')) {
    if (!res.headersSent) {
      res.status(400).json({ error: 'Valid rtsp:// URL is required' });
    }
    return;
  }

  let clientClosed = false;
  const onAbortBeforeHeaders = () => {
    clientClosed = true;
  };
  res.once('close', onAbortBeforeHeaders);

  const hub = getOrStartCameraHub(rtspUrl, { fps });

  try {
    const firstFrame = await waitForHubFrame(hub, startupTimeoutMs);
    res.removeListener('close', onAbortBeforeHeaders);
    if (clientClosed || res.destroyed || res.writableEnded) {
      scheduleHubIdleCleanup(hub);
      return;
    }

    const boundary = 'ffmpegframe';
    res.writeHead(200, {
      'Content-Type': `multipart/x-mixed-replace; boundary=${boundary}`,
      'Cache-Control': 'no-store, no-cache, must-revalidate, pre-check=0, post-check=0, max-age=0',
      'Pragma': 'no-cache',
      'Connection': 'keep-alive',
    });

    res.write(`--${boundary}\r\nContent-Type: image/jpeg\r\nContent-Length: ${firstFrame.length}\r\n\r\n`);
    res.write(firstFrame);
    res.write('\r\n');

    hub.clients.add(res);

    const onClientDisconnect = () => {
      hub.clients.delete(res);
      scheduleHubIdleCleanup(hub);
    };

    res.once('close', onClientDisconnect);
    req.once('aborted', onClientDisconnect);
  } catch (err) {
    res.removeListener('close', onAbortBeforeHeaders);
    scheduleHubIdleCleanup(hub);
    if (!res.headersSent) {
      res.status(504).json({ error: 'Camera RTSP stream unreachable', detail: err.message });
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}

