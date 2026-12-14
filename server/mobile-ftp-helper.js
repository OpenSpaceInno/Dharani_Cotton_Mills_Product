import * as ftp from 'basic-ftp';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { decryptSecret } from './security.js';
import ftpAnprWatcher from './ftp-anpr-watcher.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const defaultSnapshotsDir = process.env.USER_DATA_DIR
  ? path.join(process.env.USER_DATA_DIR, 'snapshots')
  : path.resolve(__dirname, '..', 'public', 'snapshots');

const ftpListCache = new Map();
const FTP_LIST_CACHE_TTL_MS = 30000;
const FTP_STALE_MAX_MS = 180000;
const MOCK_PLATES = new Set(['KA05AB1234', 'MH02CD5678', 'DL01EF9012', 'TN09GH3456', 'GJ06IJ7890', 'MH12AB1234']);

/**
 * Return latest cached valid plate capture instantaneously (0ms, no network I/O)
 * for latency-sensitive endpoints like Mobile Dashboard.
 */
export function getCachedLatestValidFtpCapture() {
  let best = null;
  for (const entry of ftpListCache.values()) {
    for (const cap of entry?.captures || []) {
      if (cap?.plateCaptured && (!best || (cap.sortTime || 0) > (best.sortTime || 0))) {
        best = cap;
      }
    }
  }
  const watcherLatest = [ftpAnprWatcher?.getLatestDetection?.(), ftpAnprWatcher?.getLatestScaleDetection?.()]
    .filter((d) => d && d.vehicleRegNo && isValidStandardPlate(d.vehicleRegNo))
    .sort((a, b) => (b.sortTime || 0) - (a.sortTime || 0))[0] || null;
  if (watcherLatest && (!best || (watcherLatest.sortTime || 0) >= (best.sortTime || 0))) {
    return {
      vehicleRegNo: watcherLatest.vehicleRegNo,
      cameraId: watcherLatest.cameraId || 'cam_gate_1',
      source: cleanCameraSourceLabel(watcherLatest.source, watcherLatest.cameraId),
      direction: 'IN',
      imageUrl: watcherLatest.imageUrl || watcherLatest.evidenceImageUrl || '',
      timestamp: watcherLatest.timestamp,
      sortTime: watcherLatest.sortTime || Date.now(),
      plateCaptured: true,
    };
  }
  return best;
}

export function isValidStandardPlate(plate = '') {
  const clean = String(plate || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
  if (!clean || MOCK_PLATES.has(clean)) return false;
  return Boolean(ftpAnprWatcher?.isAlertablePlate?.(clean) || ftpAnprWatcher?.isStandardVehiclePlate?.(clean));
}

/**
 * Clean internal FTP tags from camera/event source labels for executive mobile views.
 */
export function cleanCameraSourceLabel(source = '', cameraId = '') {
  const s = String(source || '').trim();
  const c = String(cameraId || '').trim().toLowerCase();

  if (
    c === 'cam_gate_1' ||
    /entry\s*gate|gate\s*1|dharani1|192\.168\.10\.201/i.test(s)
  ) {
    return 'Entry Gate Camera';
  }
  if (
    c === 'cam_scale_1' ||
    /platform\s*1|scale\s*overhead|dharani2|192\.168\.10\.202/i.test(s)
  ) {
    return 'Weighbridge Platform 1';
  }
  if (
    c === 'cam_gate_3' ||
    /platform\s*2|dharani3|192\.168\.10\.203/i.test(s)
  ) {
    return 'Weighbridge Platform 2';
  }

  return s.replace(/\s*\([^)]*ftp[^)]*\)/gi, '').trim() || 'Entry Gate Camera';
}

/**
 * Resolve the matching FTP account profile (`dharani1`, `dharani2`, `dharani3`, etc.) for a given camera tab.
 */
export async function resolveFtpProfileForCamera(pool, cameraId = 'cam_gate_1', ftpUserHint = '', remoteDirHint = '') {
  const [cams] = await pool.query(
    'SELECT device_id, name, location, ip_address FROM camera_devices ORDER BY created_at ASC'
  );
  const [ftps] = await pool.query(
    'SELECT id, name, host, port, username, password, remote_dir, secure, is_active FROM ftp_configs ORDER BY is_active DESC, created_at ASC'
  );

  const hintUserLower = String(ftpUserHint || '').trim().toLowerCase();
  if (hintUserLower) {
    const hinted =
      ftps.find((f) => String(f.username || '').toLowerCase() === hintUserLower && (!remoteDirHint || String(f.remote_dir || '/') === remoteDirHint) && Number(f.secure) === 0) ||
      ftps.find((f) => String(f.username || '').toLowerCase() === hintUserLower);
    if (hinted) {
      const password = decryptSecret(hinted.password || '') || decryptSecret(process.env.FTP_PASSWORD || '');
      const port = Number(hinted.port) || 2121;
      return {
        id: hinted.id,
        host: hinted.host || process.env.FTP_HOST || 'ftp.activitsol.com',
        port,
        user: hinted.username,
        password,
        remoteDir: remoteDirHint || hinted.remote_dir || '/',
        secure: port === 2121 ? false : Boolean(hinted.secure),
        cameraId,
        cameraName: cleanCameraSourceLabel(hinted.name || '', cameraId),
        ipPrefix: hintUserLower === 'dharani2' ? '192.168.10.202' : hintUserLower === 'dharani3' ? '192.168.10.203' : '192.168.10.201',
      };
    }
    const envDemoPass = decryptSecret(process.env.FTP_PASSWORD || '');
    if (envDemoPass) {
      return {
        id: `hint_${hintUserLower}`,
        host: process.env.FTP_HOST || 'ftp.activitsol.com',
        port: Number(process.env.FTP_PORT) || 2121,
        user: ftpUserHint.trim(),
        password: envDemoPass,
        remoteDir: remoteDirHint || '/',
        secure: false,
        cameraId,
        cameraName: cleanCameraSourceLabel('', cameraId),
        ipPrefix: hintUserLower === 'dharani2' ? '192.168.10.202' : hintUserLower === 'dharani3' ? '192.168.10.203' : '192.168.10.201',
      };
    }
  }

  const cam = cams.find((c) => c.device_id === cameraId) || cams[0] || {
    device_id: cameraId,
    name: cleanCameraSourceLabel('', cameraId),
    ip_address: '',
  };

  const camIdLower = String(cam.device_id || cameraId || '').toLowerCase();
  const camNameLower = String(cam.name || '').toLowerCase();
  const camLocLower = String(cam.location || '').toLowerCase();
  const camIp = String(cam.ip_address || '').trim();

  // Map each active camera tab to its dedicated FTP camera user
  let wantedUser = 'dharani1';
  let wantedNameToken = 'camera 1';
  let preferredIpPrefix = '192.168.10.201';

  if (
    camIdLower === 'cam_scale_1' ||
    camIp.endsWith('.202') ||
    camLocLower.includes('platform 1') ||
    camNameLower.includes('overhead') ||
    camNameLower.includes('scale')
  ) {
    wantedUser = 'dharani2';
    wantedNameToken = 'camera 2';
    preferredIpPrefix = camIp || '192.168.10.202';
  } else if (
    camIdLower === 'cam_gate_3' ||
    camIp.endsWith('.203') ||
    camLocLower.includes('platform 2') ||
    camNameLower.includes('platform 2')
  ) {
    wantedUser = 'dharani3';
    wantedNameToken = 'camera 3';
    preferredIpPrefix = camIp || '192.168.10.203';
  } else {
    preferredIpPrefix = camIp || '192.168.10.201';
  }

  const matched =
    ftps.find((f) => String(f.name || '').toLowerCase().includes(wantedNameToken)) ||
    ftps.find((f) => String(f.username || '').toLowerCase() === wantedUser && Number(f.secure) === 0) ||
    ftps.find((f) => String(f.username || '').toLowerCase() === wantedUser) ||
    null;

  if (!matched) {
    const fallbackPass = decryptSecret(process.env.FTP_PASSWORD || '');
    if (!fallbackPass) return null;
    const port = Number(process.env.FTP_PORT) || 2121;
    return {
      id: `fallback_${wantedUser}`,
      host: process.env.FTP_HOST || 'ftp.activitsol.com',
      port,
      user: wantedUser,
      password: fallbackPass,
      remoteDir: '/',
      secure: false,
      cameraId: cam.device_id || cameraId,
      cameraName: cam.name || cleanCameraSourceLabel('', cameraId),
      ipPrefix: preferredIpPrefix,
    };
  }

  const password = decryptSecret(matched.password || '') || decryptSecret(process.env.FTP_PASSWORD || '');
  const port = Number(matched.port) || 2121;
  return {
    id: matched.id,
    host: matched.host || process.env.FTP_HOST || 'ftp.activitsol.com',
    port,
    user: matched.username || wantedUser,
    password,
    remoteDir: matched.remote_dir || '/',
    secure: port === 2121 ? false : Boolean(matched.secure),
    cameraId: cam.device_id || cameraId,
    cameraName: cam.name || cleanCameraSourceLabel('', cameraId),
    ipPrefix: preferredIpPrefix,
  };
}

/**
 * List recent captured vehicle events directly from a specific FTP profile.
 * Separates verified valid number plates from overview/unclear captures cleanly.
 */
async function listRecentFtpCapturesForProfile(profile, { refresh = false, limit = 15 } = {}) {
  if (!profile || !profile.password) {
    return { ftpUser: null, captures: [] };
  }

  const cacheKey = `${profile.cameraId}:${profile.user}:${profile.remoteDir}`;
  const cached = ftpListCache.get(cacheKey);
  if (!refresh && cached) {
    const ageMs = Date.now() - cached.ts;
    if (ageMs < FTP_LIST_CACHE_TTL_MS) {
      return { ftpUser: profile.user, captures: cached.captures.slice(0, limit) };
    }
    if (ageMs < FTP_STALE_MAX_MS && !cached.refreshing) {
      // Stale-while-revalidate: serve immediately and refresh in background
      cached.refreshing = true;
      listRecentFtpCapturesForProfile(profile, { refresh: true, limit: Math.max(limit, 30) })
        .catch(() => {})
        .finally(() => {
          const cur = ftpListCache.get(cacheKey);
          if (cur) cur.refreshing = false;
        });
      return { ftpUser: profile.user, captures: cached.captures.slice(0, limit) };
    }
  }

  const client = new ftp.Client(15000);
  client.ftp.verbose = false;

  try {
    await client.access({
      host: profile.host,
      port: profile.port,
      user: profile.user,
      password: profile.password,
      secure: profile.secure,
    });

    const dir = profile.remoteDir || '/';
    const fileList = await client.list(dir);
    const images = fileList.filter((item) => !item.isDirectory && /\.(jpg|jpeg|png)$/i.test(item.name));

    const overviews = [];
    const cropEvents = [];

    for (const item of images) {
      // Exclude mirrored Platform 1/2 overview frames from polluting Entry Gate (dharani1) tab listings
      if (profile.cameraId === 'cam_gate_1' && (item.name.includes('192.168.10.202') || item.name.includes('192.168.10.203'))) {
        continue;
      }
      const sortTime = ftpAnprWatcher.extractTimestampFromName(item.name, item.modifiedAt || item.rawModifiedAt);
      if (item.name.includes('_LICENSE_PLATE_DETECTION')) {
        overviews.push({
          fileName: item.name,
          sortTime,
        });
        continue;
      }

      const parsed = ftpAnprWatcher.parseFileName(item.name, item.modifiedAt || item.rawModifiedAt, profile.cameraId);
      if (parsed) {
        cropEvents.push({
          ...parsed,
          rawFileName: item.name,
        });
      } else if (!/^\d+\.(jpg|jpeg|png)$/i.test(item.name)) {
        // Track unrecognized snapshot filenames as unclear captures rather than hiding them completely if recent
        const inferredCam = /(?:192\.168\.10\.202|\(CH2_)/i.test(item.name)
          ? 'cam_scale_1'
          : /(?:192\.168\.10\.203|\(CH3_)/i.test(item.name)
            ? 'cam_gate_3'
            : profile.cameraId;
        overviews.push({
          fileName: item.name,
          sortTime,
          cameraIdOverride: inferredCam,
        });
      }
    }

    cropEvents.sort((a, b) => (b.sortTime || 0) - (a.sortTime || 0));
    overviews.sort((a, b) => (b.sortTime || 0) - (a.sortTime || 0));

    const usedOverviews = new Set();
    const buildImageUrl = (fileName, camId) =>
      `/api/mobile/ftp-image?cameraId=${encodeURIComponent(camId)}&file=${encodeURIComponent(fileName)}&ftpUser=${encodeURIComponent(profile.user || '')}&dir=${encodeURIComponent(dir)}`;

    const findCachedGateOverview = (plate) => {
      if (profile.cameraId !== 'cam_gate_1' || !fs.existsSync(defaultSnapshotsDir)) return '';
      try {
        const clean = String(plate || '').replace(/\s+/g, '').toUpperCase();
        const files = fs.readdirSync(defaultSnapshotsDir);
        const match = files.find((f) => f.startsWith('gate_ov_') && f.toUpperCase().includes(`_${clean}.`));
        if (match) return `/snapshots/${match}`;
      } catch {}
      return '';
    };

    const validCropEvents = cropEvents.filter((ev) => isValidStandardPlate(ev.plate));
    const noisyCropEvents = cropEvents.filter((ev) => !isValidStandardPlate(ev.plate));
    const candidatePoolLimit = Math.max(limit * 3, 60);

    const validCaptures = [];
    const unclearCaptures = [];

    // 1. Collect recent valid plates + pair each with its full-vehicle overview when present
    for (const ev of validCropEvents.slice(0, candidatePoolLimit)) {
      const evCamId = ev.cameraId || profile.cameraId;
      let bestOv = null;
      let bestDiff = 20000;
      for (const ov of overviews) {
        const diff = Math.abs((ov.sortTime || 0) - (ev.sortTime || 0));
        const sameIp = !profile.ipPrefix || ov.fileName.startsWith(profile.ipPrefix);
        const score = sameIp ? diff : diff + 5000;
        if (diff <= 20000 && (!bestOv || score < bestDiff)) {
          bestDiff = score;
          bestOv = ov;
        }
      }

      if (bestOv) usedOverviews.add(bestOv.fileName);
      const localOverviewUrl = !bestOv ? findCachedGateOverview(ev.plate) : '';
      const overviewUrl = bestOv ? buildImageUrl(bestOv.fileName, evCamId) : localOverviewUrl;
      const cropUrl = buildImageUrl(ev.rawFileName, evCamId);
      const displayFile = bestOv ? bestOv.fileName : ev.rawFileName;

      validCaptures.push({
        id: `ftp_${evCamId}_${profile.user}_${ev.plate}_${ev.sortTime || Date.now()}`,
        vehicleRegNo: ev.plate,
        plateCaptured: true,
        plateStatusMessage: '',
        cameraId: evCamId,
        source: cleanCameraSourceLabel(profile.cameraName, evCamId),
        ftpUser: profile.user,
        ftpDir: dir,
        direction: 'IN',
        imageUrl: overviewUrl || cropUrl,
        overviewImageUrl: overviewUrl || '',
        plateCropUrl: cropUrl,
        ftpFile: displayFile,
        timestamp: ev.isoDate || new Date(ev.sortTime || Date.now()).toISOString(),
        sortTime: ev.sortTime || Date.now(),
      });
    }

    // 2. Collect partial/unclear plate filenames (skipping siblings already matched cleanly within ±20s)
    for (const ev of noisyCropEvents.slice(0, candidatePoolLimit)) {
      const hasValidSibling = validCropEvents.some(
        (v) => Math.abs((v.sortTime || 0) - (ev.sortTime || 0)) <= 20000
      );
      if (hasValidSibling) continue;

      const evCamId = ev.cameraId || profile.cameraId;
      let bestOv = null;
      for (const ov of overviews) {
        if (Math.abs((ov.sortTime || 0) - (ev.sortTime || 0)) <= 15000) {
          bestOv = ov;
          usedOverviews.add(ov.fileName);
          break;
        }
      }
      const displayFile = bestOv ? bestOv.fileName : ev.rawFileName;
      const cropUrl = buildImageUrl(ev.rawFileName, evCamId);
      const overviewUrl = bestOv ? buildImageUrl(bestOv.fileName, evCamId) : '';

      unclearCaptures.push({
        id: `ftp_${evCamId}_${profile.user}_unclear_${ev.sortTime || Date.now()}_${ev.rawFileName}`,
        vehicleRegNo: 'Number Not Clearly Visible',
        rawPlateText: ev.plate || '',
        plateCaptured: false,
        plateStatusMessage: 'Vehicle number is not clearly visible in this capture — tap photo to zoom & verify',
        cameraId: evCamId,
        source: cleanCameraSourceLabel(profile.cameraName, evCamId),
        ftpUser: profile.user,
        ftpDir: dir,
        direction: 'IN',
        imageUrl: overviewUrl || cropUrl,
        overviewImageUrl: overviewUrl || '',
        plateCropUrl: cropUrl,
        ftpFile: displayFile,
        timestamp: ev.isoDate || new Date(ev.sortTime || Date.now()).toISOString(),
        sortTime: ev.sortTime || Date.now(),
      });
    }

    // 3. Always include unlinked whole-vehicle overview captures (_LICENSE_PLATE_DETECTION) for visual evidence
    for (const ov of overviews.slice(0, candidatePoolLimit)) {
      if (usedOverviews.has(ov.fileName)) continue;
      const ovCamId = ov.cameraIdOverride || profile.cameraId;
      unclearCaptures.push({
        id: `ftp_${ovCamId}_${profile.user}_ov_${ov.sortTime || Date.now()}_${ov.fileName}`,
        vehicleRegNo: 'Number Not Clearly Visible',
        plateCaptured: false,
        plateStatusMessage: 'Vehicle number is not clearly visible in this capture — tap photo to zoom & verify',
        cameraId: ovCamId,
        source: cleanCameraSourceLabel(profile.cameraName, ovCamId),
        ftpUser: profile.user,
        ftpDir: dir,
        direction: 'IN',
        imageUrl: buildImageUrl(ov.fileName, ovCamId),
        overviewImageUrl: buildImageUrl(ov.fileName, ovCamId),
        plateCropUrl: '',
        ftpFile: ov.fileName,
        timestamp: new Date(ov.sortTime || Date.now()).toISOString(),
        sortTime: ov.sortTime || Date.now(),
      });
    }

    const sortByNewest = (a, b) => {
      const tDiff = (b.sortTime || 0) - (a.sortTime || 0);
      if (Math.abs(tDiff) <= 5000 && Boolean(a.plateCaptured) !== Boolean(b.plateCaptured)) {
        return a.plateCaptured ? -1 : 1;
      }
      return tDiff;
    };

    // Keep top chronological mix of ALL images (whole-vehicle + unclear + valid) AND reserve recent valid captures
    const merged = [...validCaptures.slice(0, limit), ...unclearCaptures.slice(0, limit)].sort(sortByNewest);
    const seenIds = new Set();
    const captures = [];
    for (const c of merged) {
      if (!seenIds.has(c.id)) {
        seenIds.add(c.id);
        captures.push(c);
      }
    }

    ftpListCache.set(cacheKey, { ts: Date.now(), captures });
    return { ftpUser: profile.user, captures: captures.slice(0, Math.max(limit, 30)) };
  } catch (err) {
    console.warn(`[Mobile FTP] Listing error for ${profile.cameraId} (${profile.user}):`, err.message);
    return { ftpUser: profile.user, captures: [] };
  } finally {
    client.close();
  }
}

export async function listRecentFtpCapturesForCamera(pool, cameraId = 'cam_gate_1', { refresh = false, limit = 15 } = {}) {
  const profile = await resolveFtpProfileForCamera(pool, cameraId);
  return listRecentFtpCapturesForProfile(profile, { refresh, limit });
}

/**
 * Refresh and fetch combined FTP image listings across ALL configured FTP accounts (dharani1, dharani2, dharani3, /Dharani).
 */
export async function refreshAllFtpCameraLocations(pool, { refresh = true, limit = 15 } = {}) {
  const [cams] = await pool.query(
    'SELECT device_id FROM camera_devices ORDER BY created_at ASC'
  );
  const camIds = Array.from(
    new Set([
      ...cams.map((c) => c.device_id).filter(Boolean),
      'cam_gate_1',
      'cam_scale_1',
      'cam_gate_3',
    ])
  );

  const profileMap = new Map();
  for (const id of camIds) {
    const p = await resolveFtpProfileForCamera(pool, id);
    if (p && p.password) {
      const key = `${p.host}:${p.port}:${String(p.user || '').toLowerCase()}:${p.remoteDir || '/'}`;
      if (!profileMap.has(key)) profileMap.set(key, p);
    }
  }

  // Also include demo /Dharani mirror folder if distinct from camera accounts
  const demoCfg = ftpAnprWatcher?.demoConfig;
  if (demoCfg && demoCfg.user && demoCfg.password) {
    const demoDir = demoCfg.remoteDir || '/Dharani';
    const demoKey = `${demoCfg.host}:${demoCfg.port}:${String(demoCfg.user).toLowerCase()}:${demoDir}`;
    if (!profileMap.has(demoKey)) {
      profileMap.set(demoKey, {
        id: 'ftp_demo_dharani',
        host: demoCfg.host,
        port: demoCfg.port,
        user: demoCfg.user,
        password: demoCfg.password,
        remoteDir: demoDir,
        secure: Boolean(demoCfg.secure),
        cameraId: 'cam_gate_1',
        cameraName: 'Entry Gate Camera',
        ipPrefix: '192.168.10.201',
      });
    }
  }

  const results = await Promise.all(
    Array.from(profileMap.values()).map(async (profile) => ({
      cameraId: profile.cameraId,
      ...(await listRecentFtpCapturesForProfile(profile, { refresh, limit })),
    }))
  );
  return results;
}

/**
 * Flatten, deduplicate, and sort recent captures across ALL FTP locations (newest first).
 */
export async function listCombinedAllFtpCaptures(pool, { refresh = false, limit = 30 } = {}) {
  const allResults = await refreshAllFtpCameraLocations(pool, { refresh, limit: Math.max(15, limit) });
  const combined = [];
  const seenKey = new Set();

  for (const group of allResults) {
    for (const item of group.captures || []) {
      const fileKey = String(item.ftpFile || '').trim().toLowerCase();
      const bucket = Math.floor((item.sortTime || 0) / 10000);
      const dedupKey = item.plateCaptured
        ? `${item.vehicleRegNo}:${bucket}`
        : `file:${fileKey}`;
      if (!seenKey.has(dedupKey)) {
        seenKey.add(dedupKey);
        combined.push(item);
      }
    }
  }

  combined.sort((a, b) => {
    const tDiff = (b.sortTime || 0) - (a.sortTime || 0);
    if (Math.abs(tDiff) <= 5000 && Boolean(a.plateCaptured) !== Boolean(b.plateCaptured)) {
      return a.plateCaptured ? -1 : 1;
    }
    return tDiff;
  });

  return {
    perCamera: allResults,
    captures: combined.slice(0, limit),
  };
}

/**
 * Download (with local disk cache) an image file from the resolved camera/FTP account.
 */
export async function fetchFtpImageBuffer(pool, cameraId, rawFileName, snapshotsDir, ftpUserHint = '', remoteDirHint = '') {
  const safeFile = path.basename(String(rawFileName || '').trim());
  if (!safeFile || !/\.(jpg|jpeg|png)$/i.test(safeFile)) {
    throw new Error('Invalid image file name');
  }

  const localPath = path.join(snapshotsDir, safeFile);
  if (fs.existsSync(localPath)) {
    return fs.readFileSync(localPath);
  }

  const profile = await resolveFtpProfileForCamera(pool, cameraId, ftpUserHint, remoteDirHint);
  if (!profile || !profile.password) {
    throw new Error('FTP configuration not available for this camera');
  }

  const client = new ftp.Client(10000);
  client.ftp.verbose = false;

  try {
    await client.access({
      host: profile.host,
      port: profile.port,
      user: profile.user,
      password: profile.password,
      secure: profile.secure,
    });

    const remoteDir = profile.remoteDir && profile.remoteDir !== '/' ? profile.remoteDir.replace(/\/+$/, '') : '';
    const remotePath = remoteDir ? `${remoteDir}/${safeFile}` : safeFile;

    await client.downloadTo(localPath, remotePath);
    return fs.readFileSync(localPath);
  } finally {
    client.close();
  }
}
