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

const DEFAULT_SUBSTREAM_PATHS = [
  '/ch1/sub/av_stream',
  '/Streaming/Channels/102',
  '/h264/ch1/sub/av_stream',
  '/cam/realmonitor?channel=1&subtype=1',
  '/live/ch01_1',
  '/h264Preview_01_sub',
  '/media/video2',
  '/stream2',
];

const resolvedWorkingRtspCache = new Map();
const WORKING_RTSP_CACHE_TTL_MS = 10 * 60 * 1000;

/**
 * Convert common vendor main-stream RTSP paths to their corresponding sub-stream path.
 */
export function toSubStreamPath(rawPath = '/ch1/main/av_stream', model = '') {
  let clean = String(rawPath || '').trim() || '/ch1/main/av_stream';
  if (!clean.startsWith('/')) clean = `/${clean}`;

  const modelLower = String(model || '').toLowerCase();
  if (/^\/ch(\d+)\/main\/av_stream/i.test(clean)) {
    if (modelLower.includes('hikvision') && !modelLower.includes('gvd')) {
      return '/Streaming/Channels/102';
    }
    return clean.replace(/^\/ch(\d+)\/main\/av_stream/i, '/ch$1/sub/av_stream');
  }
  if (/\/Streaming\/Channels\/(\d+)01\b/i.test(clean)) {
    return clean.replace(/(\/Streaming\/Channels\/\d+)01\b/i, '$102');
  }
  if (/subtype=0/i.test(clean)) {
    return clean.replace(/subtype=0/gi, 'subtype=1');
  }
  if (/\/live\/ch(\d+)_0\b/i.test(clean)) {
    return clean.replace(/(\/live\/ch\d+)_0\b/i, '$1_1');
  }
  if (/_main\b/i.test(clean)) {
    return clean.replace(/_main\b/gi, '_sub');
  }
  if (/\/video1\b/i.test(clean)) {
    return clean.replace(/\/video1\b/i, '/video2');
  }
  if (/\/stream1\b/i.test(clean)) {
    return clean.replace(/\/stream1\b/i, '/stream2');
  }
  return clean;
}

function parseRtspBaseAndPath(cam = {}) {
  const rtsp = String(cam.direct_url || cam.rtsp_url || cam.url || '').trim();
  const ip = String(cam.ip_address || cam.ipAddress || '').trim();
  const user = cam.rtsp_username || cam.username || 'admin';
  const port = Number(cam.rtsp_port || cam.port) || 554;
  const decryptedPass = decryptSecret(cam.rtsp_password || cam.password || '');
  const effectivePass = (!decryptedPass || isMaskedPlaceholder(decryptedPass))
    ? decryptSecret(process.env.RTSP_DEFAULT_PASSWORD || '')
    : decryptedPass;

  let targetIp = ip;
  let pathFromUrl = '';
  const lastAtIdx = rtsp.lastIndexOf('@');
  if (lastAtIdx !== -1) {
    const afterAt = rtsp.slice(lastAtIdx + 1);
    const hostMatch = afterAt.match(/^([^:/?]+)(?::\d+)?(\/.*)?$/);
    if (hostMatch) {
      if (!targetIp) targetIp = hostMatch[1];
      if (hostMatch[2]) pathFromUrl = hostMatch[2];
    }
  } else if (rtsp && /^rtsp:\/\/[^/]+(\/.*)?$/i.test(rtsp)) {
    const m = rtsp.match(/^rtsp:\/\/([^:/?]+)(?::\d+)?(\/.*)?$/i);
    if (m) {
      if (!targetIp) targetIp = m[1];
      if (m[2]) pathFromUrl = m[2];
    }
  }

  let configuredPath = String(cam.stream_path || pathFromUrl || '/ch1/main/av_stream').trim();
  if (!configuredPath.startsWith('/')) configuredPath = `/${configuredPath}`;

  const needsRebuiltUrl =
    !rtsp ||
    rtsp.includes('••••••••') ||
    rtsp.includes('enc:v1:') ||
    Boolean(ip);

  return {
    rtsp: needsRebuiltUrl ? '' : rtsp,
    targetIp,
    port,
    user,
    effectivePass,
    configuredPath,
  };
}

/**
 * Extract clean RTSP URL for a camera row, safely handling passwords that contain '@'.
 * Defaults to sub-stream for low-latency 3 FPS live viewing when preferSubStream is enabled.
 */
export function buildCameraRtspUrl(cam = {}, options = {}) {
  const preferSubStream = options.preferSubStream !== false && options.streamType !== 'main';
  const parsed = parseRtspBaseAndPath(cam);
  if (parsed.rtsp) {
    if (!preferSubStream) return parsed.rtsp;
    const subPath = toSubStreamPath(parsed.configuredPath, cam.model);
    return parsed.rtsp.replace(parsed.configuredPath, subPath);
  }
  if (!parsed.targetIp) return '';
  const targetPath = preferSubStream
    ? toSubStreamPath(parsed.configuredPath, cam.model)
    : parsed.configuredPath;
  const cleanStream = targetPath.startsWith('/') ? targetPath : `/${targetPath}`;
  return `rtsp://${parsed.user}:${parsed.effectivePass}@${parsed.targetIp}:${parsed.port}${cleanStream}`;
}

/**
 * Build an ordered list of RTSP candidate URLs (sub-streams prioritized, main stream as final fallback)
 * so cameras across Hikvision, GVD, GeoVision, and Dahua auto-negotiate reliably.
 */
export function buildCameraRtspCandidates(cam = {}, options = {}) {
  const preferSubStream = options.preferSubStream !== false && options.streamType !== 'main';
  const parsed = parseRtspBaseAndPath(cam);
  if (!parsed.targetIp) {
    const single = buildCameraRtspUrl(cam, options);
    return single ? [single] : [];
  }

  const base = `rtsp://${parsed.user}:${parsed.effectivePass}@${parsed.targetIp}:${parsed.port}`;
  const modelLower = String(cam.model || '').toLowerCase();
  const convertedSub = toSubStreamPath(parsed.configuredPath, cam.model);
  const rawMain = parsed.configuredPath.startsWith('/') ? parsed.configuredPath : `/${parsed.configuredPath}`;

  const vendorSubPaths = [];
  if (modelLower.includes('hikvision')) {
    vendorSubPaths.push('/Streaming/Channels/102', '/h264/ch1/sub/av_stream', '/ch1/sub/av_stream');
  } else if (modelLower.includes('geovision') || modelLower.includes('gvd')) {
    vendorSubPaths.push('/ch1/sub/av_stream', '/live/ch01_1', '/Streaming/Channels/102', '/media/video2', '/h264/ch1/sub/av_stream');
  } else if (modelLower.includes('dahua') || modelLower.includes('cp')) {
    vendorSubPaths.push('/cam/realmonitor?channel=1&subtype=1', '/ch1/sub/av_stream', '/Streaming/Channels/102');
  }

  const orderedPaths = preferSubStream
    ? [convertedSub, ...vendorSubPaths, ...DEFAULT_SUBSTREAM_PATHS, rawMain, '/Streaming/Channels/101']
    : [rawMain, '/Streaming/Channels/101', convertedSub, ...vendorSubPaths, ...DEFAULT_SUBSTREAM_PATHS];

  const seen = new Set();
  const candidates = [];
  const cacheKey = `${parsed.targetIp}:${parsed.port}:${preferSubStream ? 'sub' : 'main'}`;
  const cached = resolvedWorkingRtspCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < WORKING_RTSP_CACHE_TTL_MS) {
    seen.add(cached.url);
    candidates.push(cached.url);
  }

  for (const p of orderedPaths) {
    const clean = p.startsWith('/') ? p : `/${p}`;
    const full = `${base}${clean}`;
    if (!seen.has(full)) {
      seen.add(full);
      candidates.push(full);
    }
  }
  return candidates;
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
  const fps = String(Math.min(15, Math.max(1, Number(options.fps) || 3)));
  const scaleWidth = options.preferSubStream === false ? 960 : 640;
  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    '-rtsp_transport', 'tcp',
    '-timeout', '5000000',
    '-fflags', 'nobuffer',
    '-flags', 'low_delay',
    '-analyzeduration', '1200000',
    '-probesize', '1200000',
    '-i', rtspUrl,
    '-an',
    '-f', 'image2pipe',
    '-vcodec', 'mjpeg',
    '-q:v', '5',
    '-r', fps,
    '-vf', `scale=${scaleWidth}:-2`,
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
export function disconnectAllMjpegClients(forceDestroyHubs = false) {
  for (const hub of sharedCameraHubs.values()) {
    for (const client of Array.from(hub.clients)) {
      try {
        if (!client.writableEnded) client.end();
      } catch {}
    }
    hub.clients.clear();
    if (forceDestroyHubs) {
      destroyCameraHub(hub, 'app shutdown / forced disconnect');
    } else {
      scheduleHubIdleCleanup(hub);
    }
  }
}

function waitForNextHubFrame(hub, maxWaitMs = 380) {
  if (hub.latestFrame && Date.now() - hub.lastFrameAt < 250) {
    return Promise.resolve(hub.latestFrame);
  }
  return new Promise((resolve, reject) => {
    const waiter = {
      resolve: (frame) => {
        clearTimeout(timer);
        resolve(frame);
      },
      reject: (err) => {
        clearTimeout(timer);
        if (hub.latestFrame && Date.now() - hub.lastFrameAt < 4000) {
          resolve(hub.latestFrame);
        } else {
          reject(err);
        }
      },
      timer: null,
    };
    const timer = setTimeout(() => {
      const idx = hub.waiters.indexOf(waiter);
      if (idx !== -1) hub.waiters.splice(idx, 1);
      if (hub.latestFrame && Date.now() - hub.lastFrameAt < 4000) {
        resolve(hub.latestFrame);
      } else {
        reject(new Error('No live frame arrived within poll window'));
      }
    }, maxWaitMs);
    waiter.timer = timer;
    hub.waiters.push(waiter);
  });
}

function normalizeRtspCandidateInput(rtspInput) {
  if (typeof rtspInput === 'string') {
    const clean = rtspInput.trim();
    return {
      candidates: clean && clean.toLowerCase().startsWith('rtsp://') ? [clean] : [],
      cacheKey: '',
    };
  }
  if (Array.isArray(rtspInput)) {
    return {
      candidates: rtspInput.filter((u) => typeof u === 'string' && u.toLowerCase().startsWith('rtsp://')),
      cacheKey: '',
    };
  }
  if (rtspInput && typeof rtspInput === 'object') {
    const list = Array.isArray(rtspInput.candidates)
      ? rtspInput.candidates
      : (rtspInput.rtspUrl ? [rtspInput.rtspUrl] : []);
    return {
      candidates: list.filter((u) => typeof u === 'string' && u.toLowerCase().startsWith('rtsp://')),
      cacheKey: String(rtspInput.cacheKey || ''),
    };
  }
  return { candidates: [], cacheKey: '' };
}

/**
 * Open (or reuse) a healthy FFmpeg hub across one or more candidate sub-stream RTSP URLs,
 * caching the first working URL so subsequent loads connect instantly.
 */
async function acquireWorkingHub(rtspInput, options = {}) {
  const { candidates, cacheKey } = normalizeRtspCandidateInput(rtspInput);
  if (candidates.length === 0) {
    throw new Error('Valid rtsp:// URL is required');
  }

  for (const url of candidates) {
    const existingHub = sharedCameraHubs.get(url);
    if (existingHub && !existingHub.closed && existingHub.latestFrame && Date.now() - existingHub.lastFrameAt < 5000) {
      if (existingHub.idleTimer) {
        clearTimeout(existingHub.idleTimer);
        existingHub.idleTimer = null;
      }
      return { hub: existingHub, frame: existingHub.latestFrame };
    }
  }

  const fps = Math.min(15, Math.max(1, Number(options.fps) || 3));
  const preferSubStream = options.preferSubStream !== false;
  const perCandidateMs = candidates.length > 1
    ? (Number(options.perCandidateTimeoutMs) || 3800)
    : (Number(options.startupTimeoutMs) || Number(options.timeoutMs) || 8500);

  let lastError = null;
  for (const url of candidates) {
    if (options.isAborted?.()) {
      throw new Error('Client aborted stream request');
    }
    const hub = getOrStartCameraHub(url, { fps, preferSubStream });
    try {
      const frame = await waitForHubFrame(hub, perCandidateMs);
      if (cacheKey) {
        resolvedWorkingRtspCache.set(cacheKey, { url, ts: Date.now() });
      }
      return { hub, frame };
    } catch (err) {
      lastError = err;
      if (hub.clients.size === 0 && hub.waiters.length === 0) {
        destroyCameraHub(hub, 'candidate probe failed');
      }
      if (/401\s+Unauthorized/i.test(String(err?.message || ''))) {
        break;
      }
    }
  }

  throw lastError || new Error('Camera RTSP stream unreachable');
}

/**
 * Capture a single JPEG frame directly from an RTSP camera, reusing any active shared hub stream to prevent RTSP connection exhaustion.
 */
export async function captureRtspFrame(rtspInput, options = {}) {
  const { candidates } = normalizeRtspCandidateInput(rtspInput);
  if (candidates.length === 0) {
    throw new Error('Valid rtsp:// URL is required for FFmpeg frame capture');
  }

  if (options.live || options.warmHub || candidates.length > 1) {
    const { hub, frame } = await acquireWorkingHub(rtspInput, {
      fps: options.fps || 3,
      preferSubStream: options.preferSubStream !== false,
      startupTimeoutMs: Number(options.timeoutMs) || 8000,
      perCandidateTimeoutMs: Number(options.perCandidateTimeoutMs) || 3800,
      isAborted: options.isAborted,
    });
    if (options.live) {
      const freshFrame = await waitForNextHubFrame(hub, Number(options.liveWaitMs) || 360).catch(() => frame);
      scheduleHubIdleCleanup(hub);
      return freshFrame || frame;
    }
    scheduleHubIdleCleanup(hub);
    return frame;
  }

  const rtspUrl = candidates[0];
  const timeoutMs = Number(options.timeoutMs) || 8000;
  const existingHub = sharedCameraHubs.get(rtspUrl);
  if (existingHub && !existingHub.closed) {
    if (existingHub.latestFrame && !options.forceFreshSpawn && Date.now() - existingHub.lastFrameAt < 3000) {
      return existingHub.latestFrame;
    }
    const frame = await waitForHubFrame(existingHub, timeoutMs);
    scheduleHubIdleCleanup(existingHub);
    return frame;
  }

  const ffmpegPath = resolveFfmpegPath();

  return new Promise((resolve, reject) => {
    const args = [
      '-hide_banner',
      '-loglevel', 'error',
      '-rtsp_transport', 'tcp',
      '-timeout', '5000000',
      '-analyzeduration', '1200000',
      '-probesize', '1200000',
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
export async function streamRtspAsMjpeg(rtspInput, req, res, options = {}) {
  const fps = Math.min(15, Math.max(1, Number(options.fps) || 3));
  const { candidates } = normalizeRtspCandidateInput(rtspInput);

  if (candidates.length === 0) {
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

  let acquiredHub = null;
  try {
    const result = await acquireWorkingHub(rtspInput, {
      fps,
      preferSubStream: options.preferSubStream !== false,
      startupTimeoutMs: Number(options.startupTimeoutMs) || 8500,
      perCandidateTimeoutMs: Number(options.perCandidateTimeoutMs) || 3800,
      isAborted: () => clientClosed || res.destroyed || res.writableEnded,
    });
    acquiredHub = result.hub;
    const firstFrame = result.frame;
    res.removeListener('close', onAbortBeforeHeaders);
    if (clientClosed || res.destroyed || res.writableEnded) {
      scheduleHubIdleCleanup(acquiredHub);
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

    acquiredHub.clients.add(res);

    const onClientDisconnect = () => {
      acquiredHub.clients.delete(res);
      scheduleHubIdleCleanup(acquiredHub);
    };

    res.once('close', onClientDisconnect);
    req.once('aborted', onClientDisconnect);
  } catch (err) {
    res.removeListener('close', onAbortBeforeHeaders);
    if (acquiredHub) scheduleHubIdleCleanup(acquiredHub);
    if (!res.headersSent) {
      res.status(504).json({ error: 'Camera RTSP stream unreachable', detail: err.message });
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}

