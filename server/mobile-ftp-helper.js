import * as ftp from 'basic-ftp';
import fs from 'fs';
import path from 'path';
import { decryptSecret } from './security.js';
import ftpAnprWatcher from './ftp-anpr-watcher.js';

const ftpListCache = new Map();
const FTP_LIST_CACHE_TTL_MS = 10000;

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
export async function resolveFtpProfileForCamera(pool, cameraId = 'cam_gate_1') {
  const [cams] = await pool.query(
    'SELECT device_id, name, location, ip_address FROM camera_devices ORDER BY created_at ASC'
  );
  const [ftps] = await pool.query(
    'SELECT id, name, host, port, username, password, remote_dir, secure, is_active FROM ftp_configs ORDER BY is_active DESC, created_at ASC'
  );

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
 * List recent captured vehicle events directly from the active camera tab's FTP user directory.
 */
export async function listRecentFtpCapturesForCamera(pool, cameraId = 'cam_gate_1', { refresh = false, limit = 15 } = {}) {
  const profile = await resolveFtpProfileForCamera(pool, cameraId);
  if (!profile || !profile.password) {
    return { ftpUser: null, captures: [] };
  }

  const cacheKey = `${profile.cameraId}:${profile.user}:${profile.remoteDir}`;
  const cached = ftpListCache.get(cacheKey);
  if (!refresh && cached && Date.now() - cached.ts < FTP_LIST_CACHE_TTL_MS) {
    return { ftpUser: profile.user, captures: cached.captures.slice(0, limit) };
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
      }
    }

    cropEvents.sort((a, b) => (b.sortTime || 0) - (a.sortTime || 0));
    overviews.sort((a, b) => (b.sortTime || 0) - (a.sortTime || 0));

    const usedOverviews = new Set();
    const captures = [];

    for (const ev of cropEvents) {
      if (captures.length >= limit) break;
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

      const displayFile = bestOv ? bestOv.fileName : ev.rawFileName;
      if (bestOv) usedOverviews.add(bestOv.fileName);

      captures.push({
        id: `ftp_${profile.cameraId}_${ev.plate}_${ev.sortTime || Date.now()}`,
        vehicleRegNo: ev.plate,
        cameraId: profile.cameraId,
        source: cleanCameraSourceLabel(profile.cameraName, profile.cameraId),
        direction: 'IN',
        imageUrl: `/api/mobile/ftp-image?cameraId=${encodeURIComponent(profile.cameraId)}&file=${encodeURIComponent(displayFile)}`,
        ftpFile: displayFile,
        timestamp: ev.isoDate || new Date(ev.sortTime || Date.now()).toISOString(),
        sortTime: ev.sortTime || Date.now(),
      });
    }

    // Include remaining recent overview frames if a camera uploads only LICENSE_PLATE_DETECTION frames
    if (captures.length < limit) {
      for (const ov of overviews) {
        if (captures.length >= limit) break;
        if (usedOverviews.has(ov.fileName)) continue;
        captures.push({
          id: `ftp_${profile.cameraId}_ov_${ov.sortTime || Date.now()}_${ov.fileName}`,
          vehicleRegNo: profile.cameraName,
          cameraId: profile.cameraId,
          source: cleanCameraSourceLabel(profile.cameraName, profile.cameraId),
          direction: 'IN',
          imageUrl: `/api/mobile/ftp-image?cameraId=${encodeURIComponent(profile.cameraId)}&file=${encodeURIComponent(ov.fileName)}`,
          ftpFile: ov.fileName,
          timestamp: new Date(ov.sortTime || Date.now()).toISOString(),
          sortTime: ov.sortTime || Date.now(),
        });
      }
    }

    captures.sort((a, b) => (b.sortTime || 0) - (a.sortTime || 0));
    ftpListCache.set(cacheKey, { ts: Date.now(), captures });
    return { ftpUser: profile.user, captures: captures.slice(0, limit) };
  } catch (err) {
    console.warn(`[Mobile FTP] Listing error for ${profile.cameraId} (${profile.user}):`, err.message);
    return { ftpUser: profile.user, captures: [] };
  } finally {
    client.close();
  }
}

/**
 * Refresh and fetch FTP image listings across all configured camera FTP locations (dharani1, dharani2, dharani3).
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
  const results = await Promise.all(
    camIds.map(async (id) => ({
      cameraId: id,
      ...(await listRecentFtpCapturesForCamera(pool, id, { refresh, limit })),
    }))
  );
  return results;
}

/**
 * Download (with local disk cache) an image file from the resolved camera's FTP account.
 */
export async function fetchFtpImageBuffer(pool, cameraId, rawFileName, snapshotsDir) {
  const safeFile = path.basename(String(rawFileName || '').trim());
  if (!safeFile || !/\.(jpg|jpeg|png)$/i.test(safeFile)) {
    throw new Error('Invalid image file name');
  }

  const localPath = path.join(snapshotsDir, safeFile);
  if (fs.existsSync(localPath)) {
    return fs.readFileSync(localPath);
  }

  const profile = await resolveFtpProfileForCamera(pool, cameraId);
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
