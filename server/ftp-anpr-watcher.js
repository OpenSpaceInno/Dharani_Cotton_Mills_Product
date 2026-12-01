import * as ftp from 'basic-ftp';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { pool } from './db.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const appDataRoot = process.env.DHARANI_DATA_DIR || path.resolve(__dirname, '..');
const tempDir = path.join(appDataRoot, 'temp_sync');
const snapshotsDir = path.resolve(appDataRoot, 'public', 'snapshots');

for (const dir of [tempDir, snapshotsDir]) {
  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  } catch (e) {
    console.warn(`Could not initialize directory ${dir}:`, e.message);
  }
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatLocalTimestamp(date = new Date()) {
  const d = date instanceof Date && !isNaN(date.getTime()) ? date : new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function formatCompactTimestamp(date = new Date()) {
  const d = date instanceof Date && !isNaN(date.getTime()) ? date : new Date();
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

function normalizeRemoteDir(dir) {
  if (!dir || typeof dir !== 'string') return '/';
  const trimmed = dir.trim();
  if (!trimmed) return '/';
  return trimmed;
}

/**
 * FTP ANPR Camera Auto-Poller & Uploader Service
 * - Dynamically reads the active FTP server profile from MySQL `ftp_configs` (Device Config).
 * - Supports both remote FTP servers (basic-ftp) and local/UNC directory paths.
 * - Reads files named `unnamed_<vehicleno>_<timestamp>.jpg` (plus legacy Unkown_/VEHICLE_/Indian plate names).
 * - Saves Gate 1 snapshots as `unnamed_<vehicleno>_<timestamp>.jpg` into the active FTP folder.
 * - Downloads the latest FTP snapshot locally to `public/snapshots` so Gate Monitor & Weighbridge render real thumbnails.
 */
class FtpAnprWatcher {
  constructor() {
    this.defaultConfig = {
      id: 'default',
      name: 'Default FTP',
      host: process.env.FTP_HOST || 'ftp.activitsol.com',
      port: parseInt(process.env.FTP_PORT || '2121', 10),
      user: process.env.FTP_USER || 'demo',
      password: process.env.FTP_PASSWORD || 'Password@123',
      secure: false,
      remoteDir: normalizeRemoteDir(process.env.FTP_DIR || '/Dharani'),
      purpose: 'anpr_snapshots',
      source: 'env_default',
    };

    // Active Device Config FTP profile (loaded from `ftp_configs` table)
    this.demoConfig = { ...this.defaultConfig };

    // Optional legacy camera FTP relay account (only polled when configured on same host or via env)
    this.cameraConfig = {
      host: process.env.FTP_CAMERA_HOST || 'ftp.activitsol.com',
      port: parseInt(process.env.FTP_CAMERA_PORT || '2121', 10),
      user: process.env.FTP_CAMERA_USER || 'sarath',
      password: process.env.FTP_CAMERA_PASSWORD || 'Password@123',
      secure: false,
      remoteDirs: ['/', '/Plant 01 - Shamshabad Central/Entry Gate'],
    };

    this.pollIntervalMs = 4000;
    this.pollTimer = null;
    this.isPolling = false;
    this.processedFiles = new Set();
    this.latestDetection = null;
    this.lastPollTime = null;
    this.lastError = null;
    this.totalFilesSeen = 0;
    this.listeners = [];
    this.lastConfigSyncAt = 0;
  }

  onDetection(cb) {
    if (typeof cb === 'function') {
      this.listeners.push(cb);
    }
  }

  notifyListeners(detection) {
    for (const listener of this.listeners) {
      try {
        listener(detection);
      } catch (err) {
        console.warn('[FTP ANPR] Listener notification error:', err.message);
      }
    }
  }

  markFileProcessed(fileName) {
    if (fileName) {
      this.processedFiles.add(fileName);
    }
  }

  /**
   * Determines whether the active FTP config points to a direct local/UNC directory
   */
  isLocalDirectoryConfig(cfg = this.demoConfig) {
    if (!cfg) return false;
    const host = (cfg.host || '').trim().toLowerCase();
    const dir = (cfg.remoteDir || '').trim();
    const looksLikeWindowsPath = /^[a-z]:[\\/]/i.test(dir) || /^\\\\/.test(dir);
    if (host === 'local' || host === 'filesystem' || host === 'disk') return true;
    if (!host && looksLikeWindowsPath) return true;
    if ((host === 'localhost' || host === '127.0.0.1') && looksLikeWindowsPath) return true;
    return false;
  }

  /**
   * Load the active FTP server profile from `ftp_configs` table configured in Device Config.
   */
  async reloadConfigFromDb(force = false) {
    const now = Date.now();
    if (!force && now - this.lastConfigSyncAt < 5000 && this.demoConfig.source === 'device_config') {
      return this.demoConfig;
    }

    try {
      const [rows] = await pool.query(
        `SELECT id, name, host, port, username, password, remote_dir, secure, passive, is_active, purpose
         FROM ftp_configs
         ORDER BY is_active DESC, updated_at DESC, created_at ASC
         LIMIT 5`
      );

      if (rows && rows.length > 0) {
        // Prefer active anpr_snapshots profile, then any active profile, then first row
        const selected =
          rows.find((r) => r.is_active && r.purpose === 'anpr_snapshots') ||
          rows.find((r) => r.is_active) ||
          rows[0];

        if (selected && (selected.host || selected.remote_dir)) {
          const prevKey = `${this.demoConfig.host}:${this.demoConfig.port}:${this.demoConfig.user}:${this.demoConfig.remoteDir}`;
          const nextConfig = {
            id: selected.id,
            name: selected.name || 'Device Config FTP',
            host: (selected.host || '').trim() || this.defaultConfig.host,
            port: parseInt(selected.port, 10) || 21,
            user: (selected.username || '').trim(),
            password: selected.password || '',
            secure: Boolean(selected.secure),
            passive: selected.passive !== 0,
            remoteDir: normalizeRemoteDir(selected.remote_dir || '/'),
            purpose: selected.purpose || 'anpr_snapshots',
            source: 'device_config',
          };

          const nextKey = `${nextConfig.host}:${nextConfig.port}:${nextConfig.user}:${nextConfig.remoteDir}`;
          this.demoConfig = nextConfig;
          this.lastConfigSyncAt = now;

          if (prevKey !== nextKey) {
            console.log(`🔧 [FTP ANPR] Loaded Device Config FTP profile "${nextConfig.name}": ${nextConfig.host}:${nextConfig.port}${nextConfig.remoteDir} (User: ${nextConfig.user || 'local'})`);
            // Reset processed baseline on profile change so files in the newly selected FTP folder load cleanly
            if (force) {
              this.processedFiles.clear();
            }
          }
          return this.demoConfig;
        }
      }
    } catch (err) {
      // Fall back quietly to defaults if table is not created yet
      if (!err.message?.includes("doesn't exist")) {
        console.warn('[FTP ANPR] Could not query ftp_configs:', err.message);
      }
    }

    this.lastConfigSyncAt = now;
    return this.demoConfig;
  }

  async start() {
    await this.reloadConfigFromDb(true);
    console.log(`[FTP ANPR] Starting FTP Watcher:`);
    console.log(`  Active Device FTP: ${this.demoConfig.host}:${this.demoConfig.port}${this.demoConfig.remoteDir} (User: ${this.demoConfig.user || 'local'})`);

    try {
      await this.poll(true);
    } catch (err) {
      console.warn('[FTP ANPR] Initial baseline scan error:', err.message);
    }

    this.pollTimer = setInterval(() => {
      this.poll(false).catch((err) => {
        this.lastError = err.message;
      });
    }, this.pollIntervalMs);
  }

  stop() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    console.log('[FTP ANPR] Watcher stopped.');
  }

  /**
   * Extract timestamp string and epoch ms from a filename or fallback date
   */
  extractTimestamp(text, fallbackDate = null) {
    if (text) {
      // Pattern A: CH1_2026_12_01_131500 or 2026-12-01_13-15-00 or 20261201131500 or 20261201_131500
      const dtMatch = text.match(/(20\d{2})[-_]?(\d{2})[-_]?(\d{2})(?:[T _-]?(\d{2})[-_:]?(\d{2})[-_:]?(\d{2}))?/);
      if (dtMatch) {
        const y = dtMatch[1];
        const mo = dtMatch[2];
        const da = dtMatch[3];
        const hh = dtMatch[4] || '00';
        const mm = dtMatch[5] || '00';
        const ss = dtMatch[6] || '00';
        const formatted = `${y}-${mo}-${da} ${hh}:${mm}:${ss}`;
        const parsed = new Date(Number(y), Number(mo) - 1, Number(da), Number(hh), Number(mm), Number(ss));
        return {
          timestamp: formatted,
          sortMs: isNaN(parsed.getTime()) ? Date.now() : parsed.getTime(),
          matchedText: dtMatch[0],
        };
      }

      // Pattern B: Unix epoch milliseconds (13 digits) or seconds (10 digits)
      const epochMatch = text.match(/(?:^|[_\-\s(])(1\d{12}|1\d{9})(?:[_\-\s).]|$)/);
      if (epochMatch) {
        const rawNum = Number(epochMatch[1]);
        const ms = epochMatch[1].length === 10 ? rawNum * 1000 : rawNum;
        const d = new Date(ms);
        if (!isNaN(d.getTime())) {
          return {
            timestamp: formatLocalTimestamp(d),
            sortMs: d.getTime(),
            matchedText: epochMatch[1],
          };
        }
      }
    }

    if (fallbackDate) {
      const d = fallbackDate instanceof Date ? fallbackDate : new Date(fallbackDate);
      if (!isNaN(d.getTime())) {
        return { timestamp: formatLocalTimestamp(d), sortMs: d.getTime(), matchedText: '' };
      }
    }

    const now = new Date();
    return { timestamp: formatLocalTimestamp(now), sortMs: now.getTime(), matchedText: '' };
  }

  /**
   * Parse vehicle number and timestamp from FTP filename.
   * Supports:
   *  - unnamed_<vehicleno>_<timestamp>.jpg (primary Gate 1 format)
   *  - unnamed_<vehicleno>(CH1_2026_12_01_131500).jpg
   *  - unknown_<vehicleno>_<timestamp>.jpg / Unkown_<vehicleno>(CH...).jpg
   *  - VEHICLE_<vehicleno>_...jpg
   *  - Standard Indian RTO plate anywhere in filename
   */
  parseFileName(fileName, fallbackDate = null) {
    if (!fileName || !/\.(jpg|jpeg|png)$/i.test(fileName)) return null;

    let plate = null;
    let tsInfo = null;

    // Strip extension
    const stem = fileName.replace(/\.(jpg|jpeg|png)$/i, '');

    // Pattern 0 (Primary): unnamed_<vehicleno>_<timestamp> / unknown_ / unkown_
    const unnamedPrefixMatch = stem.match(/^un(?:named|known|kown)[_\-\s]+(.+)$/i);
    if (unnamedPrefixMatch) {
      let remainder = unnamedPrefixMatch[1];

      // Check camera CH tag first: TN15MF2815(CH1_2026_12_01_131500)
      const chIdx = remainder.search(/\(CH\d+_/i);
      if (chIdx > 0) {
        plate = remainder.slice(0, chIdx);
        tsInfo = this.extractTimestamp(remainder.slice(chIdx), fallbackDate);
      } else {
        // Locate timestamp suffix in remainder (e.g., _20261201131500, _2026-12-01_13-15-00, _1796112345678)
        const tsCandidate = this.extractTimestamp(remainder, fallbackDate);
        if (tsCandidate.matchedText) {
          const tsPos = remainder.indexOf(tsCandidate.matchedText);
          if (tsPos > 0) {
            plate = remainder.slice(0, tsPos);
          } else {
            plate = remainder;
          }
          tsInfo = tsCandidate;
        } else {
          // Handle unnamed_<vehicleno> without timestamp digits
          plate = remainder.split(/[_(]/)[0];
          tsInfo = tsCandidate;
        }
      }
    }

    // Pattern 1: Generic Dahua/Uniview camera format: Prefix_TN15MF2815(CH1_2026_11_19_141444).jpg
    if (!plate) {
      const camMatch = fileName.match(/^[A-Za-z0-9]+_([A-Z0-9\-\s]{4,16}?)\(CH(\d+)_(\d{4})_(\d{2})_(\d{2})_(\d{2})(\d{2})(\d{2})\)\.(?:jpg|jpeg|png)$/i);
      if (camMatch) {
        plate = camMatch[1];
        const ts = `${camMatch[3]}-${camMatch[4]}-${camMatch[5]} ${camMatch[6]}:${camMatch[7]}:${camMatch[8]}`;
        const d = new Date(Number(camMatch[3]), Number(camMatch[4]) - 1, Number(camMatch[5]), Number(camMatch[6]), Number(camMatch[7]), Number(camMatch[8]));
        tsInfo = { timestamp: ts, sortMs: isNaN(d.getTime()) ? Date.now() : d.getTime() };
      }
    }

    // Pattern 2: Explicit prefix: VEHICLE_TN15MF2815_...
    if (!plate) {
      const prefMatch = stem.match(/^(?:VEHICLE|VEH|PLATE|CAR|TRUCK)[_\-\s]+([A-Z0-9][A-Z0-9\-\s]{2,15}?)(?:[_\-\s(]|$)/i);
      if (prefMatch) {
        plate = prefMatch[1];
      }
    }

    // Pattern 3: Standard Indian registration plate anywhere in filename (e.g., TN15MF2815, MH12AB1234)
    if (!plate) {
      const indMatch = fileName.match(/(?:^|[_ -])([A-Z]{2}[0-9]{1,2}[A-Z]{1,3}[0-9]{4})(?:[_ -.]|$)/i);
      if (indMatch) {
        plate = indMatch[1];
      }
    }

    // Pattern 4: BH Series plate: 22BH1234AA
    if (!plate) {
      const bhMatch = fileName.match(/\b([0-9]{2}BH[0-9]{4}[A-Z]{1,2})\b/i);
      if (bhMatch) {
        plate = bhMatch[1];
      }
    }

    // Pattern 5: Plate with tx prefix: TN15MF2815_tx1_...
    if (!plate) {
      const txMatch = fileName.match(/^([A-Z0-9]{4,15})_tx\d+/i);
      if (txMatch) {
        plate = txMatch[1];
      }
    }

    if (!plate) return null;

    const cleanPlate = plate.replace(/[^A-Z0-9]/gi, '').toUpperCase();
    const blacklist = [
      'CAMERA', 'CAM1', 'CAM2', 'CAM3', 'FRONT', 'REAR', 'SIDE', 'SNAPSHOT', 'DECK',
      'CHUTE', 'WEIGHBRIDGE', 'UNNAMED', 'UNKNOWN', 'UNKOWN', 'PLATE', 'VEHICLE',
      'KA05AB1234', 'MH02CD5678', 'DL01EF9012', 'TN09GH3456', 'GJ06IJ7890'
    ];
    if (blacklist.includes(cleanPlate) || cleanPlate.length < 4 || cleanPlate.length > 15) {
      return null;
    }

    if (!tsInfo) {
      tsInfo = this.extractTimestamp(fileName, fallbackDate);
    }

    return {
      fileName,
      plate: cleanPlate,
      timestamp: tsInfo.timestamp,
      sortMs: tsInfo.sortMs,
      isoDate: new Date(tsInfo.sortMs).toISOString(),
    };
  }

  /**
   * Ensure a local copy exists in public/snapshots so /snapshots/<fileName> loads in UI.
   */
  async ensureLocalSnapshotFromFtp(client, remoteFileName, remoteDir = this.demoConfig.remoteDir) {
    try {
      const localPath = path.join(snapshotsDir, remoteFileName);
      if (fs.existsSync(localPath) && fs.statSync(localPath).size > 0) {
        return `/snapshots/${remoteFileName}`;
      }
      if (!client) return '';

      if (this.isLocalDirectoryConfig()) {
        const srcPath = path.join(remoteDir, remoteFileName);
        if (fs.existsSync(srcPath)) {
          fs.copyFileSync(srcPath, localPath);
          return `/snapshots/${remoteFileName}`;
        }
        return '';
      }

      await client.downloadTo(localPath, remoteFileName);
      return `/snapshots/${remoteFileName}`;
    } catch (err) {
      // Non-fatal: still keep plate number even if preview download fails
      return '';
    }
  }

  /**
   * Mirror a file from legacy camera account (sarath) into active Device Config FTP folder
   */
  async mirrorToDharani(remoteSourcePath, fileName) {
    const srcClient = new ftp.Client();
    const destClient = new ftp.Client();
    srcClient.ftp.verbose = false;
    destClient.ftp.verbose = false;

    const tempFile = path.join(tempDir, `sync_${Date.now()}_${fileName}`);

    try {
      await srcClient.access({
        host: this.cameraConfig.host,
        port: this.cameraConfig.port,
        user: this.cameraConfig.user,
        password: this.cameraConfig.password,
        secure: this.cameraConfig.secure,
        timeout: 6000,
      });

      await srcClient.downloadTo(tempFile, remoteSourcePath);

      // Copy into local snapshots cache
      const localSnap = path.join(snapshotsDir, fileName);
      if (!fs.existsSync(localSnap)) {
        try { fs.copyFileSync(tempFile, localSnap); } catch (e) {}
      }

      if (this.isLocalDirectoryConfig()) {
        fs.mkdirSync(this.demoConfig.remoteDir, { recursive: true });
        fs.copyFileSync(tempFile, path.join(this.demoConfig.remoteDir, fileName));
        console.log(`✅ [FTP Mirror] Copied camera image to local folder ${this.demoConfig.remoteDir}/${fileName}`);
        return true;
      }

      await destClient.access({
        host: this.demoConfig.host,
        port: this.demoConfig.port,
        user: this.demoConfig.user,
        password: this.demoConfig.password,
        secure: this.demoConfig.secure,
        timeout: 6000,
      });

      if (this.demoConfig.remoteDir && this.demoConfig.remoteDir !== '/' && this.demoConfig.remoteDir !== '.') {
        await destClient.ensureDir(this.demoConfig.remoteDir);
      }

      await destClient.uploadFrom(tempFile, fileName);
      console.log(`✅ [FTP Mirror] Copied camera image to ${this.demoConfig.remoteDir}/${fileName}`);
      return true;
    } catch (err) {
      console.warn(`[FTP Mirror] Failed to mirror ${fileName}:`, err.message);
      return false;
    } finally {
      srcClient.close();
      destClient.close();
      if (fs.existsSync(tempFile)) {
        try { fs.unlinkSync(tempFile); } catch (e) {}
      }
    }
  }

  /**
   * Save a Gate 1 detection image to the active Device Config FTP folder named `unnamed_<vehicleno>_<timestamp>.jpg`.
   */
  async saveGateDetectionToFtp({
    vehicleRegNo,
    imageBuffer = null,
    base64Data = '',
    localFilePath = '',
    confidence = 0.96,
    source = 'Gate 1 ANPR Camera',
    cameraId = 'cam_gate_1',
    skipDbInsert = false,
  }) {
    await this.reloadConfigFromDb(false);
    const cleanPlate = (vehicleRegNo || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
    if (!cleanPlate) {
      throw new Error('vehicleRegNo is required to save Gate 1 FTP snapshot');
    }

    const now = new Date();
    const tsCompact = formatCompactTimestamp(now);
    const tsFormatted = formatLocalTimestamp(now);
    const fileName = `unnamed_${cleanPlate}_${tsCompact}.jpg`;
    const localSnapshotPath = path.join(snapshotsDir, fileName);

    let buffer = Buffer.isBuffer(imageBuffer) ? imageBuffer : null;
    if (!buffer && typeof base64Data === 'string' && base64Data.length > 20) {
      const stripped = base64Data.replace(/^data:image\/\w+;base64,/, '');
      if (stripped.length > 16) {
        buffer = Buffer.from(stripped, 'base64');
      }
    }
    if (!buffer && localFilePath && fs.existsSync(localFilePath)) {
      buffer = fs.readFileSync(localFilePath);
    }

    // Write image locally if we have bytes so both Gate Monitor & Weighbridge can preview it
    let imageUrl = '';
    if (buffer && buffer.length > 0) {
      fs.writeFileSync(localSnapshotPath, buffer);
      imageUrl = `/snapshots/${fileName}`;
    }

    // Mark file processed before uploading so next poll doesn't duplicate DB event
    this.markFileProcessed(fileName);

    let ftpSaved = false;
    let ftpError = null;
    const targetDir = this.demoConfig.remoteDir || '/Dharani';

    if (buffer && buffer.length > 0) {
      if (this.isLocalDirectoryConfig()) {
        try {
          fs.mkdirSync(targetDir, { recursive: true });
          fs.writeFileSync(path.join(targetDir, fileName), buffer);
          ftpSaved = true;
          console.log(`✅ [Gate 1 FTP] Saved ${fileName} to local FTP folder ${targetDir}`);
        } catch (err) {
          ftpError = err.message;
          console.warn(`[Gate 1 FTP] Local folder write failed (${targetDir}):`, err.message);
        }
      } else if (this.demoConfig.host) {
        const client = new ftp.Client();
        client.ftp.verbose = false;
        try {
          await client.access({
            host: this.demoConfig.host,
            port: this.demoConfig.port,
            user: this.demoConfig.user,
            password: this.demoConfig.password,
            secure: this.demoConfig.secure,
            timeout: 8000,
          });
          if (targetDir && targetDir !== '/' && targetDir !== '.') {
            await client.ensureDir(targetDir);
          }
          await client.uploadFrom(localSnapshotPath, fileName);
          ftpSaved = true;
          console.log(`✅ [Gate 1 FTP] Uploaded ${fileName} to ${this.demoConfig.host}:${this.demoConfig.port}${targetDir}`);
        } catch (err) {
          ftpError = err.message;
          console.warn(`[Gate 1 FTP] Upload failed to ${this.demoConfig.host}${targetDir}:`, err.message);
        } finally {
          client.close();
        }
      }
    }

    const detection = await this.recordDetectionToDb(
      {
        plate: cleanPlate,
        timestamp: tsFormatted,
        sortMs: now.getTime(),
        fileName,
        imageUrl,
        source,
        cameraId,
        confidence,
        ftpSaved,
      },
      { skipDbInsert }
    );

    return {
      ...detection,
      fileName,
      ftpSaved,
      ftpError,
      ftpHost: this.demoConfig.host,
      ftpDir: targetDir,
    };
  }

  /**
   * Poll configured FTP folder (and optional legacy camera relay)
   */
  async poll(isBaseline = false) {
    if (this.isPolling) return;
    this.isPolling = true;

    try {
      await this.reloadConfigFromDb(false);
      this.lastPollTime = new Date().toISOString();
      this.lastError = null;

      // Only poll legacy sarath relay if configured on same host or explicitly via env
      const shouldPollLegacyRelay =
        Boolean(process.env.FTP_CAMERA_HOST) ||
        (this.demoConfig.host || '').includes('activitsol.com');

      if (shouldPollLegacyRelay) {
        await this.pollCameraSource(isBaseline);
      }

      // Poll active Device Config FTP destination
      await this.pollDemoDharani(isBaseline);
    } catch (err) {
      this.lastError = err.message;
    } finally {
      this.isPolling = false;
    }
  }

  async pollCameraSource(isBaseline) {
    const client = new ftp.Client();
    client.ftp.verbose = false;

    try {
      await client.access({
        host: this.cameraConfig.host,
        port: this.cameraConfig.port,
        user: this.cameraConfig.user,
        password: this.cameraConfig.password,
        secure: this.cameraConfig.secure,
        timeout: 6000,
      });

      for (const remoteDir of this.cameraConfig.remoteDirs) {
        let fileList = [];
        try {
          fileList = await client.list(remoteDir);
        } catch (e) {
          continue;
        }

        const detectedFiles = [];
        const overviewFiles = new Map();

        for (const item of fileList) {
          if (item.isDirectory) continue;

          if (item.name.includes('_LICENSE_PLATE_DETECTION')) {
            const timeKey = item.name.substring(0, 29);
            overviewFiles.set(timeKey, item.name);
          }

          const parsed = this.parseFileName(item.name, item.modifiedAt || item.rawModifiedAt);
          if (parsed) {
            detectedFiles.push({
              ...parsed,
              remotePath: remoteDir === '/' ? item.name : `${remoteDir}/${item.name}`,
              size: item.size,
              rawModifiedAt: item.rawModifiedAt,
            });
          }
        }

        detectedFiles.sort((a, b) => (b.sortMs || 0) - (a.sortMs || 0) || b.timestamp.localeCompare(a.timestamp));

        if (isBaseline) {
          if (detectedFiles.length > 0 && !this.latestDetection) {
            const newest = detectedFiles[0];
            console.log(`📸 [FTP ANPR] Baseline initialized from Camera FTP with plate: ${newest.plate} (${newest.fileName})`);
            await this.recordDetectionToDb(newest);
          }
          for (const f of detectedFiles) {
            this.processedFiles.add(f.fileName);
          }
          continue;
        }

        const newFiles = detectedFiles.filter((f) => !this.processedFiles.has(f.fileName));
        for (const newFile of newFiles) {
          this.processedFiles.add(newFile.fileName);
          console.log(`📸 [FTP ANPR] NEW VEHICLE CAPTURED BY CAMERA: ${newFile.plate} (File: ${newFile.fileName})`);
          await this.mirrorToDharani(newFile.remotePath, newFile.fileName);

          for (const [, ovName] of overviewFiles.entries()) {
            if (!this.processedFiles.has(ovName)) {
              this.processedFiles.add(ovName);
              const ovRemotePath = remoteDir === '/' ? ovName : `${remoteDir}/${ovName}`;
              await this.mirrorToDharani(ovRemotePath, ovName);
              break;
            }
          }

          newFile.imageUrl = `/snapshots/${newFile.fileName}`;
          await this.recordDetectionToDb(newFile);
        }
      }
    } catch (err) {
      this.lastError = err.message;
    } finally {
      client.close();
    }
  }

  /**
   * Poll configured FTP folder (remote FTP or local disk folder)
   */
  async pollDemoDharani(isBaseline) {
    // Local filesystem folder support
    if (this.isLocalDirectoryConfig()) {
      try {
        const dirPath = this.demoConfig.remoteDir;
        if (!fs.existsSync(dirPath)) return;
        const entries = fs.readdirSync(dirPath, { withFileTypes: true });
        const detectedFiles = [];

        for (const entry of entries) {
          if (!entry.isFile()) continue;
          const fullPath = path.join(dirPath, entry.name);
          let mtime = null;
          try { mtime = fs.statSync(fullPath).mtime; } catch (e) {}
          const parsed = this.parseFileName(entry.name, mtime);
          if (parsed) {
            detectedFiles.push({ ...parsed, localSourcePath: fullPath });
          }
        }

        this.totalFilesSeen = detectedFiles.length;
        detectedFiles.sort((a, b) => (b.sortMs || 0) - (a.sortMs || 0) || b.timestamp.localeCompare(a.timestamp));

        if (isBaseline) {
          if (detectedFiles.length > 0 && !this.latestDetection) {
            const newest = detectedFiles[0];
            const imgUrl = await this.ensureLocalSnapshotFromFtp(null, newest.fileName, dirPath);
            newest.imageUrl = imgUrl;
            await this.recordDetectionToDb(newest);
          }
          for (const f of detectedFiles) this.processedFiles.add(f.fileName);
          return;
        }

        const newFiles = detectedFiles.filter((f) => !this.processedFiles.has(f.fileName));
        for (const newFile of newFiles) {
          this.processedFiles.add(newFile.fileName);
          newFile.imageUrl = await this.ensureLocalSnapshotFromFtp(null, newFile.fileName, dirPath);
          console.log(`📸 [FTP ANPR] NEW VEHICLE IN LOCAL FTP FOLDER: ${newFile.plate} (${newFile.fileName})`);
          await this.recordDetectionToDb(newFile);
        }
      } catch (err) {
        this.lastError = err.message;
      }
      return;
    }

    // Remote FTP server polling
    const client = new ftp.Client();
    client.ftp.verbose = false;

    try {
      await client.access({
        host: this.demoConfig.host,
        port: this.demoConfig.port,
        user: this.demoConfig.user,
        password: this.demoConfig.password,
        secure: this.demoConfig.secure,
        timeout: 6000,
      });

      const targetDir = this.demoConfig.remoteDir;
      if (targetDir && targetDir !== '/' && targetDir !== '.') {
        await client.ensureDir(targetDir);
      }

      const fileList = await client.list();
      const detectedFiles = [];

      for (const item of fileList) {
        if (item.isDirectory) continue;
        const parsed = this.parseFileName(item.name, item.modifiedAt || item.rawModifiedAt);
        if (parsed) {
          detectedFiles.push({
            ...parsed,
            size: item.size,
            rawModifiedAt: item.rawModifiedAt,
          });
        }
      }

      this.totalFilesSeen = detectedFiles.length;
      detectedFiles.sort((a, b) => (b.sortMs || 0) - (a.sortMs || 0) || b.timestamp.localeCompare(a.timestamp));

      if (isBaseline) {
        if (detectedFiles.length > 0) {
          const newest = detectedFiles[0];
          console.log(`📸 [FTP ANPR] Baseline initialized from ${targetDir} with latest plate: ${newest.plate} (${newest.fileName})`);
          newest.imageUrl = await this.ensureLocalSnapshotFromFtp(client, newest.fileName, targetDir);
          await this.recordDetectionToDb(newest);
        }
        for (const f of detectedFiles) {
          this.processedFiles.add(f.fileName);
        }
        return;
      }

      const newFiles = detectedFiles.filter((f) => !this.processedFiles.has(f.fileName));
      for (const newFile of newFiles) {
        this.processedFiles.add(newFile.fileName);
        newFile.imageUrl = await this.ensureLocalSnapshotFromFtp(client, newFile.fileName, targetDir);
        console.log(`📸 [FTP ANPR] NEW VEHICLE IN ${targetDir}: ${newFile.plate} (${newFile.fileName})`);
        await this.recordDetectionToDb(newFile);
      }
    } catch (err) {
      this.lastError = err.message;
    } finally {
      client.close();
    }
  }

  /**
   * Save detected event into MySQL anpr_events and enrich with vehicle master / latest weighbridge session
   */
  async recordDetectionToDb(fileData, options = {}) {
    const {
      plate,
      timestamp,
      fileName,
      imageUrl = '',
      source = `Entry Gate ANPR Camera (FTP ${this.demoConfig.remoteDir || '/Dharani'})`,
      cameraId = 'cam_gate_1',
      confidence = 0.98,
      ftpSaved = true,
    } = fileData;

    const cleanPlate = (plate || '').replace(/\s+/g, '').toUpperCase();
    const event_id = `evt_FTP_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`;
    const resolvedImageUrl = imageUrl || (fileName ? `/snapshots/${fileName}` : '');

    const detection = {
      success: true,
      vehicleRegNo: cleanPlate,
      confidence,
      source,
      timestamp: timestamp || formatLocalTimestamp(),
      cameraId,
      fileName,
      ftpDir: this.demoConfig.remoteDir,
      ftpHost: this.demoConfig.host,
      ftpSaved,
      imageUrl: resolvedImageUrl,
      evidenceImageUrl: resolvedImageUrl,
      direction: 'entry',
      matchedVehicle: {
        make: '',
        model: '',
        driverName: '',
        driverPhone: '',
        partyName: '',
        product: '',
      },
    };

    this.latestDetection = detection;
    this.notifyListeners(detection);

    try {
      if (!options.skipDbInsert) {
        const eventSource = `ANPR Camera (FTP ${this.demoConfig.remoteDir || '/Dharani'})`.slice(0, 95);
        try {
          await pool.query(
            `INSERT INTO anpr_events 
             (event_id, plant_id, camera_id, vehicle_reg_no, confidence, source, status, direction, timestamp)
             VALUES (?, 'plant_001', ?, ?, ?, ?, 'confirmed', 'entry', ?)`,
            [event_id, cameraId, cleanPlate, confidence, eventSource, detection.timestamp]
          );
        } catch (insertErr) {
          if (insertErr.code === 'ER_NO_SUCH_TABLE' || (insertErr.message && insertErr.message.includes("doesn't exist"))) {
            await pool.query(`
              CREATE TABLE IF NOT EXISTS anpr_events (
                id INT AUTO_INCREMENT PRIMARY KEY,
                event_id VARCHAR(100) NOT NULL UNIQUE,
                event_type VARCHAR(50) DEFAULT 'ANPR_READ',
                timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
                plant_id VARCHAR(50) DEFAULT 'plant_001',
                camera_id VARCHAR(50) DEFAULT 'cam_gate_1',
                vehicle_reg_no VARCHAR(50) NOT NULL,
                confidence DECIMAL(5,4) DEFAULT 0.9800,
                source VARCHAR(100) DEFAULT 'ANPR Camera (FTP /Dharani)',
                status VARCHAR(50) DEFAULT 'confirmed',
                operator_note TEXT NULL,
                vehicle_type VARCHAR(50) NULL,
                direction VARCHAR(20) DEFAULT 'entry',
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                INDEX idx_anpr_time (timestamp),
                INDEX idx_anpr_plate (vehicle_reg_no),
                INDEX idx_anpr_plant (plant_id)
              ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            `);
            await pool.query(
              `INSERT INTO anpr_events 
               (event_id, plant_id, camera_id, vehicle_reg_no, confidence, source, status, direction, timestamp)
               VALUES (?, 'plant_001', ?, ?, ?, ?, 'confirmed', 'entry', ?)`,
              [event_id, cameraId, cleanPlate, confidence, eventSource, detection.timestamp]
            );
          } else {
            console.warn('[FTP ANPR] DB insert warning:', insertErr.message);
          }
        }
      }

      try {
        const [vehRows] = await pool.query(
          `SELECT v.make, v.model, v.current_driver, v.current_driver_phone, t.customer_name, t.material 
           FROM vehicles v
           LEFT JOIN trips t ON (REPLACE(UPPER(t.vehicle_reg_no), ' ', '') = REPLACE(UPPER(v.registration_no), ' ', ''))
           WHERE REPLACE(UPPER(v.registration_no), ' ', '') = ?
           LIMIT 1`,
          [cleanPlate]
        );

        if (vehRows && vehRows.length > 0) {
          const matched = vehRows[0];
          detection.matchedVehicle = {
            make: matched?.make || '',
            model: matched?.model || '',
            driverName: matched?.current_driver || '',
            driverPhone: matched?.current_driver_phone || '',
            partyName: matched?.customer_name || '',
            product: matched?.material || '',
          };
          this.latestDetection = detection;
        }
      } catch (vehErr) {}

      return detection;
    } catch (err) {
      console.warn('[FTP ANPR] DB enrichment warning (cached plate preserved):', err.message);
      return detection;
    }
  }

  /**
   * Force sync latest existing file from configured FTP location
   */
  async syncLatestExisting() {
    await this.reloadConfigFromDb(false);
    const targetDir = this.demoConfig.remoteDir;

    if (this.isLocalDirectoryConfig()) {
      if (!fs.existsSync(targetDir)) return null;
      const entries = fs.readdirSync(targetDir, { withFileTypes: true });
      const detectedFiles = [];
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        let mtime = null;
        try { mtime = fs.statSync(path.join(targetDir, entry.name)).mtime; } catch (e) {}
        const parsed = this.parseFileName(entry.name, mtime);
        if (parsed) detectedFiles.push(parsed);
      }
      detectedFiles.sort((a, b) => (b.sortMs || 0) - (a.sortMs || 0) || b.timestamp.localeCompare(a.timestamp));
      if (detectedFiles.length > 0) {
        const latest = detectedFiles[0];
        latest.imageUrl = await this.ensureLocalSnapshotFromFtp(null, latest.fileName, targetDir);
        console.log(`[FTP ANPR] Syncing latest file from local FTP ${targetDir}: ${latest.plate} (${latest.fileName})`);
        return await this.recordDetectionToDb(latest);
      }
      return null;
    }

    const client = new ftp.Client();
    client.ftp.verbose = false;

    try {
      await client.access({
        host: this.demoConfig.host,
        port: this.demoConfig.port,
        user: this.demoConfig.user,
        password: this.demoConfig.password,
        secure: this.demoConfig.secure,
        timeout: 8000,
      });

      if (targetDir && targetDir !== '/' && targetDir !== '.') {
        await client.ensureDir(targetDir);
      }

      const fileList = await client.list();
      const detectedFiles = [];
      for (const item of fileList) {
        if (!item.isDirectory) {
          const parsed = this.parseFileName(item.name, item.modifiedAt || item.rawModifiedAt);
          if (parsed) {
            detectedFiles.push({
              ...parsed,
              size: item.size,
            });
          }
        }
      }

      detectedFiles.sort((a, b) => (b.sortMs || 0) - (a.sortMs || 0) || b.timestamp.localeCompare(a.timestamp));

      if (detectedFiles.length > 0) {
        const latest = detectedFiles[0];
        latest.imageUrl = await this.ensureLocalSnapshotFromFtp(client, latest.fileName, targetDir);
        console.log(`[FTP ANPR] Forcing sync of latest file from ${targetDir}: ${latest.plate} (${latest.fileName})`);
        return await this.recordDetectionToDb(latest);
      }

      if ((this.demoConfig.host || '').includes('activitsol.com') || process.env.FTP_CAMERA_HOST) {
        client.close();
        return await this.syncLatestFromCameraSource();
      }
      return null;
    } catch (err) {
      console.error('[FTP ANPR] syncLatestExisting error:', err.message);
      throw err;
    } finally {
      client.close();
    }
  }

  async syncLatestFromCameraSource() {
    const client = new ftp.Client();
    client.ftp.verbose = false;

    try {
      await client.access({
        host: this.cameraConfig.host,
        port: this.cameraConfig.port,
        user: this.cameraConfig.user,
        password: this.cameraConfig.password,
        secure: this.cameraConfig.secure,
        timeout: 6000,
      });

      const fileList = await client.list('/');
      const detectedFiles = [];
      for (const item of fileList) {
        if (!item.isDirectory) {
          const parsed = this.parseFileName(item.name, item.modifiedAt || item.rawModifiedAt);
          if (parsed) {
            detectedFiles.push({
              ...parsed,
              remotePath: item.name,
              size: item.size,
            });
          }
        }
      }

      detectedFiles.sort((a, b) => (b.sortMs || 0) - (a.sortMs || 0) || b.timestamp.localeCompare(a.timestamp));

      if (detectedFiles.length > 0) {
        const latest = detectedFiles[0];
        console.log(`[FTP ANPR] Syncing latest from camera source: ${latest.plate} (${latest.fileName})`);
        await this.mirrorToDharani(latest.remotePath, latest.fileName);
        latest.imageUrl = `/snapshots/${latest.fileName}`;
        return await this.recordDetectionToDb(latest);
      }

      return null;
    } finally {
      client.close();
    }
  }

  getLatestDetection() {
    return this.latestDetection;
  }

  clearLatestDetection() {
    this.latestDetection = null;
  }

  getStatus() {
    return {
      running: !!this.pollTimer,
      profileName: this.demoConfig.name,
      configSource: this.demoConfig.source,
      host: this.demoConfig.host,
      demoHost: this.demoConfig.host,
      port: this.demoConfig.port,
      demoPort: this.demoConfig.port,
      remoteDir: this.demoConfig.remoteDir,
      demoFolder: this.demoConfig.remoteDir,
      cameraUser: this.cameraConfig.user,
      totalFilesSeen: this.totalFilesSeen,
      processedCount: this.processedFiles.size,
      lastPollTime: this.lastPollTime,
      lastError: this.lastError,
      latestDetection: this.latestDetection,
    };
  }
}

const ftpAnprWatcher = new FtpAnprWatcher();
export default ftpAnprWatcher;
