import * as ftp from 'basic-ftp';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { pool } from './db.js';
import anprProcessor from './anpr-processor.js';
import { decryptSecret } from './security.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, '.env') });
dotenv.config();
const tempDir = process.env.USER_DATA_DIR
  ? path.join(process.env.USER_DATA_DIR, 'temp_sync')
  : path.join(__dirname, 'temp_sync');
const snapshotsDir = process.env.USER_DATA_DIR
  ? path.join(process.env.USER_DATA_DIR, 'snapshots')
  : path.resolve(__dirname, '..', 'public', 'snapshots');
if (!fs.existsSync(tempDir)) {
  fs.mkdirSync(tempDir, { recursive: true });
}
if (!fs.existsSync(snapshotsDir)) {
  fs.mkdirSync(snapshotsDir, { recursive: true });
}

class FtpAnprWatcher {
  constructor() {
    // Demo user (target folder /Dharani for user storage & web view)
    this.demoConfig = {
      host: process.env.FTP_HOST || 'ftp.activitsol.com',
      port: parseInt(process.env.FTP_PORT || '2121', 10),
      user: process.env.FTP_USER || 'demo',
      password: decryptSecret(process.env.FTP_PASSWORD || ''),
      secure: false,
      remoteDir: process.env.FTP_DIR || '/Dharani',
    };

    // Camera user (where physical camera 192.168.10.201 uploads)
    this.cameraConfig = {
      host: process.env.FTP_CAMERA_HOST || 'ftp.activitsol.com',
      port: parseInt(process.env.FTP_CAMERA_PORT || '2121', 10),
      user: process.env.FTP_CAMERA_USER || 'dharani1',
      password: decryptSecret(process.env.FTP_CAMERA_PASSWORD || process.env.FTP_PASSWORD || ''),
      secure: false,
      remoteDirs: ['/'],
    };

    this.pollIntervalMs = 5000;
    this.processedFiles = new Set();
    this.recordedFiles = new Set();
    this.latestDetection = null;
    this.latestScaleDetection = null;
    this.isPolling = false;
    this.pollTimer = null;
    this.listeners = [];
    this.lastPollTime = null;
    this.lastError = null;
    this.totalFilesSeen = 0;
  }

  /**
   * Register a callback for new vehicle detections
   */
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
   * Start the background FTP watcher
   */
  async start() {
    console.log(`[FTP ANPR] Starting Dual-Sync FTP Watcher:`);
    console.log(`  Source (Camera): ${this.cameraConfig.host}:${this.cameraConfig.port} (User: ${this.cameraConfig.user})`);
    console.log(`  Target (Dharani): ${this.demoConfig.host}:${this.demoConfig.port}${this.demoConfig.remoteDir} (User: ${this.demoConfig.user})`);

    // Initial baseline scan of existing files
    try {
      await this.poll(true);
    } catch (err) {
      console.warn('[FTP ANPR] Initial baseline scan error:', err.message);
    }

    // Start recurring poll
    this.pollTimer = setInterval(() => {
      this.poll(false).catch(err => {
        this.lastError = err.message;
      });
    }, this.pollIntervalMs);
  }

  /**
   * Stop the watcher
   */
  stop() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    console.log('[FTP ANPR] Watcher stopped.');
  }

  isStandardVehiclePlate(plate = '') {
    const clean = String(plate || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
    return (
      /^[A-Z]{2}[0-9]{1,2}[A-Z]{1,3}[0-9]{3,4}$/.test(clean) ||
      /^[0-9]{2}BH[0-9]{4}[A-Z]{1,2}$/.test(clean)
    );
  }

  isNearStandardPlate(plate = '') {
    const clean = String(plate || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
    return this.isStandardVehiclePlate(clean) || /^[A-Z]{2}[0-9]{1,2}[A-Z0-9]{2,8}$/.test(clean);
  }

  isAlertablePlate(plate = '') {
    const clean = String(plate || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
    if (this.isStandardVehiclePlate(clean)) return true;
    // Allow minor OCR drops (e.g. T07UH1192, AP230640, S25T1234, TS30953, KA563509) while rejecting pure numeric noise
    if (clean.length < 7 || clean.length > 12) return false;
    return /^[A-Z]{1,3}[0-9]{1,2}[A-Z0-9]{0,4}[0-9]{3,4}$/.test(clean) && /[A-Z]/.test(clean) && /[0-9]{3,}/.test(clean);
  }

  /**
   * Convert camera local IST wall-clock components into a UTC epoch Date regardless of server host timezone.
   */
  parseIstWallClockDate(year, month, day, hour, min, sec) {
    const utcMs = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(min), Number(sec)) - 5.5 * 3600 * 1000;
    return new Date(utcMs);
  }

  getPlateQualityScore(plate = '') {
    if (this.isStandardVehiclePlate(plate)) return 2;
    if (this.isNearStandardPlate(plate)) return 1;
    return 0;
  }

  /**
   * Parse plate details from filename (handles Unkown_/Unknown_ with (CH...) or date_timestamp)
   */
  parseFileName(fileName, modifiedAt = null, defaultCameraId = 'cam_gate_1') {
    if (!fileName || !/\.(jpg|jpeg|png)$/i.test(fileName)) return null;

    let plate = null;
    let parsedLocalDate = null;
    let parsedEpochMs = null;

    // Pattern 1: Hikvision/Dahua/Uniview camera format: Unkown_TG15T4448(CH1_2026_12_03_172758).jpg
    const camMatch = fileName.match(/^(?:Unkown|Unknown|[A-Za-z0-9]+)_([A-Z0-9]{4,15})\(CH(\d+)_(\d{4})_(\d{2})_(\d{2})_(\d{2})(\d{2})(\d{2})\)\.(?:jpg|jpeg|png)$/i);
    if (camMatch) {
      plate = camMatch[1].toUpperCase();
      const [, , , year, month, day, hour, min, sec] = camMatch;
      parsedLocalDate = this.parseIstWallClockDate(year, month, day, hour, min, sec);
    }

    // Pattern 1b: Unknown_vehicleno_date&timestamp or Unkown_vehicleno_date&timestamp
    if (!plate) {
      const unknownDateMatch = fileName.match(/^(?:Unkown|Unknown)_([A-Z0-9-]{4,18}?)[_-](\d{4}[-_]?\d{2}[-_]?\d{2}.*)\.(?:jpg|jpeg|png)$/i);
      if (unknownDateMatch) {
        plate = unknownDateMatch[1].toUpperCase();
      }
    }

    // Pattern 1c: Plain Unknown_vehicleno.jpg
    if (!plate) {
      const unknownPlainMatch = fileName.match(/^(?:Unkown|Unknown)_([A-Z0-9]{4,15})(?:[_.-].*)?\.(?:jpg|jpeg|png)$/i);
      if (unknownPlainMatch) {
        plate = unknownPlainMatch[1].toUpperCase();
      }
    }

    // Pattern 2: Explicit prefix: VEHICLE_TN15MF2815_...
    if (!plate) {
      const prefMatch = fileName.match(/^(?:VEHICLE|VEH|PLATE|CAR|TRUCK)_([A-Z0-9]{4,15})/i);
      if (prefMatch) {
        plate = prefMatch[1].toUpperCase();
      }
    }

    // Pattern 3: Standard Indian Plate in filename (e.g. TN15MF2815_tx1_... or AP28TB5296.jpg)
    if (!plate) {
      const indMatch = fileName.match(/(?:^|[_ -])([A-Z]{2}[0-9]{1,2}[A-Z]{1,3}[0-9]{4})(?:[_ -.]|$)/i);
      if (indMatch) {
        plate = indMatch[1].toUpperCase();
      }
    }

    // Pattern 4: BH Series plate: 22BH1234AA
    if (!plate) {
      const bhMatch = fileName.match(/\b([0-9]{2}BH[0-9]{4}[A-Z]{1,2})\b/i);
      if (bhMatch) {
        plate = bhMatch[1].toUpperCase();
      }
    }

    // Pattern 5: Plate with tx prefix: TN15MF2815_tx1_...
    if (!plate) {
      const txMatch = fileName.match(/^([A-Z0-9]{4,15})_tx\d+/i);
      if (txMatch) {
        plate = txMatch[1].toUpperCase();
      }
    }

    if (!plate) return null;

    const cleanPlate = plate.replace(/[^A-Z0-9]/gi, '').toUpperCase();
    const blacklist = ['CAMERA', 'CAM1', 'CAM2', 'FRONT', 'SNAPSHOT', 'DECK', 'CHUTE', 'WEIGHBRIDGE',
      'KA05AB1234', 'MH02CD5678', 'DL01EF9012', 'TN09GH3456', 'GJ06IJ7890'];
    if (blacklist.includes(cleanPlate) || cleanPlate.length < 5 || cleanPlate.length > 15 || !/\d/.test(cleanPlate)) {
      return null;
    }

    // Extract 13-digit epoch ms embedded by weighbridge snapshot uploader (e.g. ..._1796126758034_1.jpg)
    const epochMatch = fileName.match(/(?:^|[_-])(\d{13})(?:[_.-]|$)/);
    if (epochMatch) {
      const ms = Number(epochMatch[1]);
      if (Number.isFinite(ms) && ms > 1500000000000) {
        parsedEpochMs = ms;
      }
    }

    if (!parsedLocalDate && !parsedEpochMs) {
      const dateMatch = fileName.match(/(20\d{2})[-_]?(\d{2})[-_]?(\d{2})[-_]?(\d{2})[-_]?(\d{2})[-_]?(\d{2})/);
      if (dateMatch) {
        parsedLocalDate = this.parseIstWallClockDate(
          dateMatch[1],
          dateMatch[2],
          dateMatch[3],
          dateMatch[4],
          dateMatch[5],
          dateMatch[6]
        );
      }
    }

    let modTimeMs = null;
    if (modifiedAt) {
      const modDate = modifiedAt instanceof Date ? modifiedAt : new Date(modifiedAt);
      if (!Number.isNaN(modDate.getTime()) && modDate.getTime() > 1500000000000) {
        modTimeMs = modDate.getTime();
      }
    }

    const parsedLocalMs = parsedLocalDate && !Number.isNaN(parsedLocalDate.getTime()) ? parsedLocalDate.getTime() : null;
    const resolvedLocalMs =
      parsedLocalMs && modTimeMs && Math.abs(parsedLocalMs - modTimeMs) > 4 * 3600 * 1000
        ? modTimeMs
        : parsedLocalMs;
    const sortTime = parsedEpochMs || resolvedLocalMs || modTimeMs || Date.now();

    const displayDate = new Date(sortTime);
    const pad = (n) => String(n).padStart(2, '0');
    const timestamp = `${displayDate.getFullYear()}-${pad(displayDate.getMonth() + 1)}-${pad(displayDate.getDate())} ${pad(displayDate.getHours())}:${pad(displayDate.getMinutes())}:${pad(displayDate.getSeconds())}`;

    let cameraId = defaultCameraId || 'cam_gate_1';
    if (/(?:192\.168\.10\.202|192\.168\.0\.102|cam[-_ ]?scale[-_ ]?1|platform[-_ ]?1|scale[-_ ]?1|\(CH2_)/i.test(fileName)) {
      cameraId = 'cam_scale_1';
    } else if (/(?:192\.168\.10\.203|cam[-_ ]?gate[-_ ]?3|platform[-_ ]?2|\(CH3_)/i.test(fileName)) {
      cameraId = 'cam_gate_3';
    } else if (/(?:192\.168\.10\.201|192\.168\.0\.101|cam[-_ ]?gate[-_ ]?1)/i.test(fileName)) {
      cameraId = 'cam_gate_1';
    }

    return {
      fileName,
      plate: cleanPlate,
      isValidPlate: this.isStandardVehiclePlate(cleanPlate),
      isNearValidPlate: this.isNearStandardPlate(cleanPlate),
      plateQuality: this.getPlateQualityScore(cleanPlate),
      cameraId,
      timestamp,
      sortTime,
      isoDate: displayDate.toISOString()
    };
  }

  /**
   * Parse and sort FTP file entries newest-first (prioritizing valid Indian plates over noise within tight clusters)
   */
  extractDetectedFiles(fileList, remoteDir = null, source = null, defaultCameraId = 'cam_gate_1') {
    const detectedFiles = [];
    for (const item of fileList) {
      if (!item.isDirectory) {
        const parsed = this.parseFileName(item.name, item.modifiedAt || item.rawModifiedAt, defaultCameraId);
        if (parsed) {
          detectedFiles.push({
            ...parsed,
            ...(remoteDir !== null ? { remotePath: remoteDir === '/' ? item.name : `${remoteDir}/${item.name}` } : {}),
            ...(source ? { source } : {}),
            size: item.size,
            rawModifiedAt: item.rawModifiedAt,
          });
        }
      }
    }

    detectedFiles.sort((a, b) => {
      const timeDiff = (b.sortTime || 0) - (a.sortTime || 0);
      const aScore = a.plateQuality ?? (a.isValidPlate ? 2 : 0);
      const bScore = b.plateQuality ?? (b.isValidPlate ? 2 : 0);
      if (Math.abs(timeDiff) <= 900000 && aScore !== bScore) {
        return bScore - aScore;
      }
      return timeDiff || b.timestamp.localeCompare(a.timestamp);
    });
    return detectedFiles;
  }

  /**
   * Helper: Mirror/copy a file from camera account (sarath) to user demo account (/Dharani)
   */
  async mirrorToDharani(remoteSourcePath, fileName, sourceCfg = null) {
    const srcClient = new ftp.Client();
    const destClient = new ftp.Client();
    srcClient.ftp.verbose = false;
    destClient.ftp.verbose = false;

    const srcCfg = sourceCfg || this.cameraConfig;
    const tempFile = path.join(tempDir, `sync_${Date.now()}_${fileName}`);

    try {
      // Skip mirroring if source and target are literally the same FTP user and folder
      const sameAccount =
        String(srcCfg.host || '') === String(this.demoConfig.host || '') &&
        Number(srcCfg.port || 21) === Number(this.demoConfig.port || 21) &&
        String(srcCfg.user || '').toLowerCase() === String(this.demoConfig.user || '').toLowerCase();
      if (sameAccount && (!this.demoConfig.remoteDir || this.demoConfig.remoteDir === '/')) {
        return true;
      }

      // Connect to source
      await srcClient.access({
        host: srcCfg.host,
        port: srcCfg.port,
        user: srcCfg.user,
        password: srcCfg.password,
        secure: srcCfg.secure,
      });

      // Download file locally to temp
      await srcClient.downloadTo(tempFile, remoteSourcePath);

      // Connect to destination
      await destClient.access({
        host: this.demoConfig.host,
        port: this.demoConfig.port,
        user: this.demoConfig.user,
        password: this.demoConfig.password,
        secure: this.demoConfig.secure,
      });

      if (this.demoConfig.remoteDir && this.demoConfig.remoteDir !== '/' && this.demoConfig.remoteDir !== '.') {
        await destClient.ensureDir(this.demoConfig.remoteDir);
      }

      // Upload to Dharani folder
      await destClient.uploadFrom(tempFile, fileName);
      console.log(`✅ [FTP Mirror] Copied camera image to /Dharani/${fileName}`);
      return true;
    } catch (err) {
      console.warn(`[FTP Mirror] Failed to mirror ${fileName} to Dharani:`, err.message);
      return false;
    } finally {
      srcClient.close();
      destClient.close();
      if (fs.existsSync(tempFile)) {
        try { fs.unlinkSync(tempFile); } catch (e) { }
      }
    }
  }

  /**
   * Load all configured camera FTP accounts from MySQL (dharani2 Platform 1, dharani1 Gate 1, dharani3 Platform 2)
   * with deduplication and env fallback so every camera upload folder is actively monitored.
   */
  async loadCameraFtpSources() {
    const sources = [];
    const inferCameraId = (username = '', name = '') => {
      const u = String(username || '').toLowerCase();
      const n = String(name || '').toLowerCase();
      if (u === 'dharani2' || /camera\s*2|platform\s*1|scale|activitsol/.test(n)) return 'cam_scale_1';
      if (u === 'dharani3' || /camera\s*3|platform\s*2/.test(n)) return 'cam_gate_3';
      return 'cam_gate_1';
    };

    try {
      const [rows] = await pool.query(
        `SELECT name, host, port, username, password, remote_dir, secure, status, purpose
         FROM ftp_configs
         WHERE purpose = 'anpr_snapshots' OR username LIKE 'dharani%'`
      );
      for (const r of rows) {
        if (!r.host || !r.username) continue;
        const pass = decryptSecret(r.password || '') || this.cameraConfig.password;
        if (!pass) continue;
        sources.push({
          host: r.host,
          port: Number(r.port) || 2121,
          user: r.username,
          password: pass,
          secure: false,
          remoteDirs: [r.remote_dir || '/'],
          defaultCameraId: inferCameraId(r.username, r.name),
          label: r.name || r.username,
        });
      }
    } catch {
      // Fallback to env config when DB unavailable
    }

    if (this.cameraConfig.user) {
      sources.push({
        ...this.cameraConfig,
        defaultCameraId: inferCameraId(this.cameraConfig.user, ''),
        label: this.cameraConfig.user,
      });
    }

    // Always ensure Platform 1 (dharani2) FTP source is present even if ftp_configs lacks it
    const hasDharani2 = sources.some((s) => String(s.user || '').toLowerCase() === 'dharani2');
    const p1Pass = decryptSecret(process.env.FTP_PLATFORM1_PASSWORD || process.env.FTP_PASSWORD || '') || this.cameraConfig.password;
    if (!hasDharani2 && p1Pass) {
      sources.push({
        host: process.env.FTP_HOST || this.cameraConfig.host || 'ftp.activitsol.com',
        port: Number(process.env.FTP_PORT || this.cameraConfig.port || 2121),
        user: process.env.FTP_PLATFORM1_USER || 'dharani2',
        password: p1Pass,
        secure: false,
        remoteDirs: ['/'],
        defaultCameraId: 'cam_scale_1',
        label: 'Platform 1 (dharani2)',
      });
    }

    const dedup = new Map();
    for (const src of sources) {
      const key = `${src.host}:${src.port}:${src.user}:${(src.remoteDirs || ['/']).join(',')}`;
      if (!dedup.has(key)) {
        dedup.set(key, src);
      }
    }

    // Poll Platform 1 (cam_scale_1 / dharani2) first so weighbridge plate updates immediately
    const priorityOrder = { cam_scale_1: 0, cam_gate_1: 1, cam_gate_3: 2 };
    return Array.from(dedup.values()).sort(
      (a, b) => (priorityOrder[a.defaultCameraId] ?? 9) - (priorityOrder[b.defaultCameraId] ?? 9)
    );
  }

  /**
   * Poll all camera FTP sources (dharani2 Platform 1, dharani1 Gate 1, dharani3 Platform 2) and demo folder
   */
  async poll(isBaseline = false) {
    if (this.isPolling) return;
    this.isPolling = true;

    try {
      this.lastPollTime = new Date().toISOString();
      this.lastError = null;

      // 1. Poll all configured camera FTP upload accounts
      await this.pollCameraSource(isBaseline);

      // 2. Poll user destination if distinct from camera accounts
      const demoKey = `${this.demoConfig.host}:${this.demoConfig.port}:${this.demoConfig.user}:${this.demoConfig.remoteDir || '/'}`;
      const camSources = await this.loadCameraFtpSources();
      const alreadyPolledDemo = camSources.some(
        (s) => `${s.host}:${s.port}:${s.user}:${(s.remoteDirs || ['/']).join(',')}` === demoKey
      );
      if (!alreadyPolledDemo) {
        await this.pollDemoDharani(isBaseline);
      }

    } catch (err) {
      this.lastError = err.message;
    } finally {
      this.isPolling = false;
    }
  }

  /**
   * Poll all configured camera FTP accounts concurrently so large platform folders never delay Entry Gate alerts
   */
  async pollCameraSource(isBaseline) {
    const sources = await this.loadCameraFtpSources();
    await Promise.allSettled(
      sources.map((sourceCfg) => this.pollSingleFtpSource(sourceCfg, isBaseline))
    );
  }

  /**
   * Poll a single camera FTP account
   */
  async pollSingleFtpSource(sourceCfg, isBaseline) {
    const client = new ftp.Client();
    client.ftp.verbose = false;
    const defaultCameraId = sourceCfg.defaultCameraId || 'cam_gate_1';
    const processedKeyPrefix = `${sourceCfg.user}:`;

    try {
      await client.access({
        host: sourceCfg.host,
        port: sourceCfg.port,
        user: sourceCfg.user,
        password: sourceCfg.password,
        secure: sourceCfg.secure,
      });

      for (const remoteDir of (sourceCfg.remoteDirs || ['/'])) {
        let fileList = [];
        try {
          fileList = await client.list(remoteDir);
        } catch (e) {
          continue;
        }

        const detectedFiles = [];
        // Track overview images e.g. 192.168.10.202_01_20261203160129082_LICENSE_PLATE_DETECTION.jpg
        const overviewList = [];
        for (const item of fileList) {
          if (item.isDirectory) continue;

          if (item.name.includes('_LICENSE_PLATE_DETECTION')) {
            overviewList.push({
              name: item.name,
              remotePath: remoteDir === '/' ? item.name : `${remoteDir}/${item.name}`,
              sortTime: this.extractTimestampFromName(item.name, item.modifiedAt || item.rawModifiedAt),
            });
          }

          const parsed = this.parseFileName(item.name, item.modifiedAt || item.rawModifiedAt, defaultCameraId);
          if (parsed) {
            detectedFiles.push({
              ...parsed,
              remotePath: remoteDir === '/' ? item.name : `${remoteDir}/${item.name}`,
              source: parsed.cameraId === 'cam_scale_1'
                ? 'Weighbridge Platform 1 Camera (192.168.10.202)'
                : parsed.cameraId === 'cam_gate_3'
                  ? 'Weighbridge Platform 2 Camera (192.168.10.203)'
                  : 'Entry Gate Camera (192.168.10.201)',
              size: item.size,
              rawModifiedAt: item.rawModifiedAt,
            });
          }
        }

        // Helper: find matching full overview image captured within ±10s of a plate crop (prefer matching camera IP when available)
        const findMatchingOverview = (plateFile) => {
          const plateIpMatch = plateFile.fileName?.match(/^(\d+\.\d+\.\d+\.\d+)_/);
          const expectedPrefix = plateIpMatch
            ? plateIpMatch[1]
            : (plateFile.cameraId === 'cam_scale_1'
              ? '192.168.10.202'
              : plateFile.cameraId === 'cam_gate_3'
                ? '192.168.10.203'
                : '192.168.10.201');
          let best = null;
          let bestDiff = 10000;
          for (const ov of overviewList) {
            const diff = Math.abs((ov.sortTime || 0) - (plateFile.sortTime || 0));
            const sameCam = ov.name.startsWith(expectedPrefix);
            const score = sameCam ? diff : diff + 5000;
            if (diff <= 10000 && (!best || score < bestDiff)) {
              bestDiff = score;
              best = ov;
            }
          }
          return best;
        };

        // Helper: cache FTP image locally in public/snapshots for UI preview without breaking if absent
        const cacheSnapshotLocally = async (ftpFile) => {
          if (!ftpFile?.fileName || !ftpFile?.remotePath) return '';
          const localSnap = path.join(snapshotsDir, ftpFile.fileName);
          try {
            if (!fs.existsSync(localSnap)) {
              await client.downloadTo(localSnap, ftpFile.remotePath);
            }
            return `/snapshots/${ftpFile.fileName}`;
          } catch (dlErr) {
            console.warn(`[FTP ANPR] Local snapshot cache warning (${ftpFile.fileName}):`, dlErr.message);
            return '';
          }
        };

        // Sort newest first chronologically (preferring valid Indian plates within short arrival windows)
        detectedFiles.sort((a, b) => {
          const timeDiff = (b.sortTime || 0) - (a.sortTime || 0);
          if (Math.abs(timeDiff) <= 180000 && a.isValidPlate !== b.isValidPlate) {
            return a.isValidPlate ? -1 : 1;
          }
          return timeDiff || b.timestamp.localeCompare(a.timestamp);
        });

        if (isBaseline) {
          if (detectedFiles.length > 0) {
            const newest = detectedFiles.find((d) => d.isValidPlate) || detectedFiles[0];
            const shouldInitBaseline = defaultCameraId === 'cam_scale_1'
              ? (!this.latestScaleDetection || (newest.sortTime || 0) > (this.latestScaleDetection.sortTime || 0))
              : (!this.latestDetection || (newest.sortTime || 0) > (this.latestDetection.sortTime || 0));
            if (shouldInitBaseline) {
              const matchedOv = findMatchingOverview(newest);
              const snapTarget = matchedOv
                ? { fileName: matchedOv.name, remotePath: matchedOv.remotePath }
                : newest;
              const localUrl = await cacheSnapshotLocally(snapTarget);
              if (localUrl) newest.imageUrl = localUrl;
              console.log(`📸 [FTP ANPR] Baseline initialized from Camera FTP (${sourceCfg.user}, ${newest.cameraId}) with plate: ${newest.plate} (${newest.fileName})`);
              await this.recordDetectionToDb({ ...newest, emitAlert: false });
            }
          }
          for (const f of detectedFiles) {
            this.processedFiles.add(`${processedKeyPrefix}${f.fileName}`);
          }
          for (const ov of overviewList) {
            this.processedFiles.add(`${processedKeyPrefix}${ov.name}`);
          }
          continue;
        }

        // Find newly uploaded files (prefer valid Indian plate strings over malformed fragments)
        const newFiles = detectedFiles
          .filter(f => !this.processedFiles.has(`${processedKeyPrefix}${f.fileName}`))
          .sort((a, b) => {
            if (a.isValidPlate !== b.isValidPlate) return a.isValidPlate ? 1 : -1;
            return (a.sortTime || 0) - (b.sortTime || 0);
          });

        for (const newFile of newFiles) {
          this.processedFiles.add(`${processedKeyPrefix}${newFile.fileName}`);
          console.log(`📸 [FTP ANPR] NEW VEHICLE CAPTURED BY CAMERA (${sourceCfg.user}, ${newFile.cameraId}): ${newFile.plate} (File: ${newFile.fileName})`);

          const matchedOv = findMatchingOverview(newFile);
          const snapTarget = matchedOv
            ? { fileName: matchedOv.name, remotePath: matchedOv.remotePath }
            : newFile;
          const localUrl = await cacheSnapshotLocally(snapTarget);
          if (localUrl) newFile.imageUrl = localUrl;

          const isSharedDemoTarget = String(sourceCfg.user || '').toLowerCase() === String(this.demoConfig.user || '').toLowerCase();
          if (!isSharedDemoTarget && defaultCameraId === 'cam_gate_1' && String(this.demoConfig.user || '').toLowerCase() !== 'dharani1') {
            await this.mirrorToDharani(newFile.remotePath, newFile.fileName, sourceCfg);
            if (matchedOv && !this.processedFiles.has(`${processedKeyPrefix}${matchedOv.name}`)) {
              this.processedFiles.add(`${processedKeyPrefix}${matchedOv.name}`);
              await this.mirrorToDharani(matchedOv.remotePath, matchedOv.name, sourceCfg);
            }
          } else if (matchedOv) {
            this.processedFiles.add(`${processedKeyPrefix}${matchedOv.name}`);
          }

          await this.recordDetectionToDb({ ...newFile, emitAlert: this.isAlertablePlate(newFile.plate) });
        }

        // Run OCR fallback on Entry Gate (cam_gate_1) or Platform cameras when an overview arrives without a plate filename
        if (!detectedFiles.some(df => this.isAlertablePlate(df.plate) && Date.now() - (df.sortTime || 0) < 2 * 60 * 1000)) {
          const recentNewOverviews = overviewList
            .filter(ov => {
              if (this.processedFiles.has(`${processedKeyPrefix}${ov.name}`)) return false;
              if (Date.now() - (ov.sortTime || 0) >= 5 * 60 * 1000) return false;
              if (defaultCameraId === 'cam_gate_1' && (ov.name.includes('192.168.10.202') || ov.name.includes('192.168.10.203'))) return false;
              return true;
            })
            .sort((a, b) => (b.sortTime || 0) - (a.sortTime || 0));
          for (const ov of recentNewOverviews.slice(0, 1)) {
            this.processedFiles.add(`${processedKeyPrefix}${ov.name}`);
            const hasCompanionPlate = detectedFiles.some(df => Math.abs((df.sortTime || 0) - (ov.sortTime || 0)) <= 10000);
            if (hasCompanionPlate) continue;
            const localUrl = await cacheSnapshotLocally({ fileName: ov.name, remotePath: ov.remotePath });
            if (localUrl) {
              try {
                const imgBuf = fs.readFileSync(path.join(snapshotsDir, ov.name));
                const ocrRes = await anprProcessor.detectPlate(imgBuf, defaultCameraId).catch(() => null);
                const topOcrPlate = ocrRes?.plates?.[0]?.plate;
                if (ocrRes?.success && topOcrPlate && this.isAlertablePlate(topOcrPlate)) {
                  const dt = new Date(ov.sortTime || Date.now());
                  const pad = (n) => String(n).padStart(2, '0');
                  const tsStr = `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;
                  const ocrSource = defaultCameraId === 'cam_scale_1'
                    ? 'Weighbridge Platform 1 Camera (192.168.10.202 FTP OCR)'
                    : defaultCameraId === 'cam_gate_3'
                      ? 'Weighbridge Platform 2 Camera (192.168.10.203 FTP OCR)'
                      : 'Entry Gate Camera (192.168.10.201 FTP OCR)';
                  await this.recordDetectionToDb({
                    plate: ocrRes.plates[0].plate,
                    fileName: ov.name,
                    cameraId: defaultCameraId,
                    source: ocrSource,
                    sortTime: ov.sortTime || Date.now(),
                    timestamp: tsStr,
                    imageUrl: localUrl,
                    force: true,
                    emitAlert: true,
                  });
                }
              } catch { }
            }
          }
          for (const ov of overviewList) {
            this.processedFiles.add(`${processedKeyPrefix}${ov.name}`);
          }
        }
      }

    } catch (err) {
      this.lastError = err.message;
    } finally {
      client.close();
    }
  }

  /**
   * Poll user demo account /Dharani folder directly
   */
  async pollDemoDharani(isBaseline) {
    const client = new ftp.Client();
    client.ftp.verbose = false;

    try {
      await client.access({
        host: this.demoConfig.host,
        port: this.demoConfig.port,
        user: this.demoConfig.user,
        password: this.demoConfig.password,
        secure: this.demoConfig.secure,
      });

      if (this.demoConfig.remoteDir && this.demoConfig.remoteDir !== '/' && this.demoConfig.remoteDir !== '.') {
        await client.ensureDir(this.demoConfig.remoteDir);
      }

      const fileList = await client.list();
      this.totalFilesSeen = fileList.length;

      const detectedFiles = this.extractDetectedFiles(fileList, null, 'Weighbridge / Gate FTP (/Dharani)');

      if (isBaseline) {
        if (detectedFiles.length > 0) {
          const newest = detectedFiles[0];
          if (!this.latestDetection || (newest.sortTime || 0) > (this.latestDetection.sortTime || 0)) {
            console.log(`📸 [FTP ANPR] Baseline initialized from /Dharani with latest plate: ${newest.plate} (${newest.fileName})`);
            await this.recordDetectionToDb({ ...newest, emitAlert: false });
          }
        }
        for (const f of detectedFiles) {
          this.processedFiles.add(f.fileName);
        }
        return;
      }

      const newFiles = detectedFiles.filter(f => !this.processedFiles.has(f.fileName));
      for (const newFile of [...newFiles].reverse()) {
        this.processedFiles.add(newFile.fileName);
        console.log(`📸 [FTP ANPR] DETECTED VEHICLE DIRECTLY IN /Dharani: ${newFile.plate}`);
        await this.recordDetectionToDb({ ...newFile, emitAlert: this.isAlertablePlate(newFile.plate) });
      }

    } catch (err) {
      this.lastError = err.message;
    } finally {
      client.close();
    }
  }

  /**
   * Save detected event into MySQL anpr_events and lookup matched vehicle
   */
  async recordDetectionToDb(fileData) {
    const { plate, timestamp, fileName, sortTime, source, force, imageUrl, cameraId, emitAlert = true } = fileData;
    const cleanPlate = (plate || '').replace(/\s+/g, '').toUpperCase();
    const resolvedSortTime = sortTime || Date.now();
    const resolvedCameraId = cameraId || 'cam_gate_1';
    const event_id = `evt_FTP_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`;
    const recordKey = `${resolvedCameraId}:${fileName || cleanPlate}`;
    const alreadyRecorded = Boolean(fileName) && this.recordedFiles.has(recordKey);

    // Build detection object and store in memory immediately so it is 100% accessible
    const detection = {
      success: true,
      vehicleRegNo: cleanPlate,
      confidence: 0.98,
      source: source || (resolvedCameraId === 'cam_scale_1' ? 'Weighbridge Platform 1 Camera (FTP)' : 'Entry Gate ANPR Camera (FTP)'),
      timestamp: timestamp || new Date().toISOString().replace('T', ' ').substring(0, 19),
      sortTime: resolvedSortTime,
      cameraId: resolvedCameraId,
      fileName,
      emitAlert: Boolean(emitAlert) && !alreadyRecorded,
      ...(imageUrl ? { imageUrl, evidenceImageUrl: imageUrl } : {}),
      direction: 'entry',
      matchedVehicle: {
        make: '',
        model: '',
        driverName: '',
        driverPhone: '',
        partyName: '',
        product: '',
      }
    };

    const shouldUpdateLatest = force
      || !this.latestDetection
      || !this.latestDetection.sortTime
      || resolvedSortTime >= this.latestDetection.sortTime;

    if (shouldUpdateLatest) {
      this.latestDetection = detection;
    }
    if (resolvedCameraId === 'cam_scale_1' && (
      force || !this.latestScaleDetection || !this.latestScaleDetection.sortTime || resolvedSortTime >= this.latestScaleDetection.sortTime
    )) {
      this.latestScaleDetection = detection;
    }
    if (detection.emitAlert) {
      this.notifyListeners(detection);
    }

    if (alreadyRecorded) {
      return detection;
    }
    if (fileName) {
      this.recordedFiles.add(recordKey);
      if (this.recordedFiles.size > 1500) {
        const firstKey = this.recordedFiles.values().next().value;
        if (firstKey) this.recordedFiles.delete(firstKey);
      }
    }

    // Try to record into MySQL and enrich with vehicle master match
    try {
      try {
        await pool.query(
          `INSERT INTO anpr_events 
           (event_id, plant_id, camera_id, vehicle_reg_no, confidence, source, status, direction, timestamp)
           VALUES (?, 'plant_001', ?, ?, 0.98, ?, 'confirmed', 'entry', ?)`,
          [event_id, resolvedCameraId, cleanPlate, detection.source, timestamp || new Date()]
        );
      } catch (insertErr) {
        if (insertErr.code === 'ER_NO_SUCH_TABLE' || (insertErr.message && insertErr.message.includes("doesn't exist"))) {
          console.log('[FTP ANPR] anpr_events table missing, auto-creating table...');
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
             VALUES (?, 'plant_001', ?, ?, 0.98, ?, 'confirmed', 'entry', ?)`,
            [event_id, resolvedCameraId, cleanPlate, detection.source, timestamp || new Date()]
          );
        } else {
          console.warn('[FTP ANPR] DB insert warning:', insertErr.message);
        }
      }

      // Query vehicles and trips for auto-match if tables exist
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
          if (!this.latestDetection || this.latestDetection.fileName === detection.fileName) {
            this.latestDetection = detection;
          }
        }
      } catch (vehErr) { }

      return detection;
    } catch (err) {
      console.warn('[FTP ANPR] DB enrichment warning (cached plate preserved):', err.message);
      return detection;
    }
  }

  /**
   * Force sync latest existing file from all configured FTP camera & storage locations
   */
  async syncLatestExisting() {
    try {
      const detected = await this.syncLatestPlatform1Fallback({
        minAllowedTime: 0,
        maxAgeMs: 7 * 24 * 60 * 60 * 1000,
        includeAllGateSources: true,
        emitAlert: false,
      });
      if (detected) {
        return detected;
      }

      const camLatest = await this.getLatestFromCameraSource().catch(() => null);
      if (camLatest) {
        await this.mirrorToDharani(camLatest.remotePath, camLatest.fileName).catch(() => { });
        return await this.recordDetectionToDb({ ...camLatest, force: true, emitAlert: false });
      }
      return null;
    } catch (err) {
      console.error('[FTP ANPR] syncLatestExisting error:', err.message);
      throw err;
    }
  }

  async getLatestFromCameraSource() {
    const client = new ftp.Client();
    client.ftp.verbose = false;

    try {
      await client.access({
        host: this.cameraConfig.host,
        port: this.cameraConfig.port,
        user: this.cameraConfig.user,
        password: this.cameraConfig.password,
        secure: this.cameraConfig.secure,
      });

      const fileList = await client.list('/');
      const detectedFiles = this.extractDetectedFiles(fileList, '/', 'Entry Gate Camera');
      const latest = detectedFiles[0] || null;
      if (latest) {
        const localSnap = path.join(snapshotsDir, latest.fileName);
        try {
          if (!fs.existsSync(localSnap)) {
            await client.downloadTo(localSnap, latest.remotePath);
          }
          latest.imageUrl = `/snapshots/${latest.fileName}`;
        } catch (e) { }
      }
      return latest;
    } finally {
      client.close();
    }
  }

  async syncLatestFromCameraSource() {
    const latest = await this.getLatestFromCameraSource();
    if (latest) {
      console.log(`[FTP ANPR] Syncing latest from camera source: ${latest.plate} (${latest.fileName})`);
      await this.mirrorToDharani(latest.remotePath, latest.fileName);
      return await this.recordDetectionToDb({ ...latest, force: true });
    }
    return null;
  }

  /**
   * Parse timestamp from raw FTP camera image filenames (e.g. 192.168.10.202_01_20261202195510123_...)
   */
  extractTimestampFromName(fileName, modifiedAt = null) {
    const m = String(fileName || '').match(/(20\d{2})[-_]?(\d{2})[-_]?(\d{2})[-_]?(\d{2})[-_]?(\d{2})[-_]?(\d{2})/);
    if (m) {
      const d = this.parseIstWallClockDate(m[1], m[2], m[3], m[4], m[5], m[6]);
      if (!Number.isNaN(d.getTime())) return d.getTime();
    }
    if (modifiedAt) {
      const d = modifiedAt instanceof Date ? modifiedAt : new Date(modifiedAt);
      if (!Number.isNaN(d.getTime()) && d.getTime() > 1500000000000) return d.getTime();
    }
    return 0;
  }

  /**
   * Fallback lookup on FTP specifically for Weighbridge Platform 1 (or all gate FTP cameras when requested)
   */
  async syncLatestPlatform1Fallback({ minAllowedTime = 0, cameraIp = '192.168.10.202', maxAgeMs = 15 * 60 * 1000, includeAllGateSources = false, emitAlert = false } = {}) {
    const minTs = minAllowedTime > 0 ? minAllowedTime : (Date.now() - maxAgeMs);

    const inspectFtpSource = async (cfg, dir, label, defaultCameraId = 'cam_gate_1') => {
      const client = new ftp.Client();
      client.ftp.verbose = false;
      try {
        await client.access({
          host: cfg.host,
          port: cfg.port,
          user: cfg.user,
          password: cfg.password,
          secure: cfg.secure,
        });
        if (dir && dir !== '/' && dir !== '.') {
          await client.ensureDir(dir);
        }
        const fileList = await client.list();
        const detected = this.extractDetectedFiles(fileList, dir === '.' ? '/' : dir, label, defaultCameraId);

        // 1. Prefer explicit Unknown_<vehicleno> / Unkown_<vehicleno> captures (valid Indian plates prioritized)
        const p1Plates = detected.filter(f =>
          (f.cameraId === 'cam_scale_1' || (f.fileName || '').includes(cameraIp)) &&
          (f.sortTime || 0) >= minTs
        );
        const recentPlates = detected.filter(f => (f.sortTime || 0) >= minTs);
        const poolList = p1Plates.length > 0 ? p1Plates : (defaultCameraId === 'cam_scale_1' || includeAllGateSources ? recentPlates : []);
        const validPoolList = poolList.filter(f => f.isValidPlate);
        const nearValidPoolList = poolList.filter(f => f.isNearValidPlate);
        const chosenPlate = (validPoolList[0] || nearValidPoolList[0] || poolList[0]) || null;

        // 2. Also check raw Platform 1 FTP images (192.168.10.202_*.jpg) for overview photo or last-resort OCR
        const rawP1Images = fileList
          .filter(it => !it.isDirectory && /\.(jpg|jpeg|png)$/i.test(it.name) && (it.name.includes(cameraIp) || (defaultCameraId === 'cam_scale_1' && it.name.includes('_LICENSE_PLATE_DETECTION'))))
          .map(it => ({
            fileName: it.name,
            remotePath: dir === '/' ? it.name : `${dir}/${it.name}`,
            sortTime: this.extractTimestampFromName(it.name, it.modifiedAt || it.rawModifiedAt),
          }))
          .filter(it => it.sortTime >= minTs)
          .sort((a, b) => b.sortTime - a.sortTime);

        const latestRawP1 = rawP1Images[0] || null;

        if (chosenPlate) {
          const matchingOverview = latestRawP1 && Math.abs((latestRawP1.sortTime || 0) - (chosenPlate.sortTime || 0)) <= 15000
            ? latestRawP1
            : null;
          const snapTarget = matchingOverview || chosenPlate;
          const localSnap = path.join(snapshotsDir, snapTarget.fileName);
          try {
            if (!fs.existsSync(localSnap) && snapTarget.remotePath) {
              await client.downloadTo(localSnap, snapTarget.remotePath);
            }
            chosenPlate.imageUrl = `/snapshots/${snapTarget.fileName}`;
          } catch { }
          return {
            ...chosenPlate,
            cameraId: chosenPlate.cameraId || defaultCameraId || 'cam_scale_1',
            source: chosenPlate.cameraId === 'cam_gate_1'
              ? `Entry Gate FTP (${cfg.user || 'dharani1'})`
              : `Weighbridge Platform 1 FTP (${cfg.user || 'dharani2'})`,
            force: true,
          };
        }

        // Only try OCR on raw overview image when NO Unknown_<vehicleno> image matched
        if (latestRawP1) {
          const localSnap = path.join(snapshotsDir, latestRawP1.fileName);
          try {
            if (!fs.existsSync(localSnap)) {
              await client.downloadTo(localSnap, latestRawP1.remotePath);
            }
            const imgBuf = fs.readFileSync(localSnap);
            const ocrRes = await anprProcessor.detectPlate(imgBuf, 'cam_scale_1').catch(() => null);
            const topOcr = ocrRes?.plates?.[0]?.plate;
            if (ocrRes?.success && topOcr && this.isStandardVehiclePlate(topOcr)) {
              const dt = new Date(latestRawP1.sortTime || Date.now());
              const pad = (n) => String(n).padStart(2, '0');
              const tsStr = `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;
              return {
                plate: topOcr,
                isValidPlate: true,
                plateQuality: 2,
                fileName: latestRawP1.fileName,
                cameraId: 'cam_scale_1',
                source: `Weighbridge Platform 1 Camera (${cameraIp} FTP OCR)`,
                sortTime: latestRawP1.sortTime,
                timestamp: tsStr,
                imageUrl: `/snapshots/${latestRawP1.fileName}`,
                force: true,
              };
            }
          } catch { }
        }

        return null;
      } catch {
        return null;
      } finally {
        client.close();
      }
    };

    const ftpSources = await this.loadCameraFtpSources();
    const targetSources = includeAllGateSources
      ? ftpSources
      : ftpSources.filter((s) => s.defaultCameraId === 'cam_scale_1');
    const checks = [
      ...targetSources.map((src) =>
        inspectFtpSource(src, (src.remoteDirs && src.remoteDirs[0]) || '/', `${src.label || src.user}`, src.defaultCameraId || 'cam_scale_1')
      ),
      ...(this.cameraConfig.user && !targetSources.some((s) => s.user === this.cameraConfig.user)
        ? [inspectFtpSource(this.cameraConfig, '/', `Entry Gate Camera FTP (${this.cameraConfig.user})`, 'cam_gate_1')]
        : []),
      inspectFtpSource(this.demoConfig, this.demoConfig.remoteDir || '/Dharani', `Weighbridge / Gate FTP (${this.demoConfig.remoteDir || '/Dharani'})`, 'cam_gate_1'),
    ];

    const results = await Promise.all(checks);
    const best = results
      .filter(Boolean)
      .sort((a, b) => {
        const timeDiff = (b.sortTime || 0) - (a.sortTime || 0);
        const aScore = a.plateQuality ?? (a.isValidPlate ? 2 : 0);
        const bScore = b.plateQuality ?? (b.isValidPlate ? 2 : 0);
        if (Math.abs(timeDiff) <= 900000 && aScore !== bScore) {
          return bScore - aScore;
        }
        return timeDiff;
      })[0] || null;

    if (best) {
      const recordKey = `${best.cameraId || 'cam_scale_1'}:${best.fileName || best.plate}`;
      if (!this.recordedFiles.has(recordKey)) {
        console.log(`📸 [FTP ${includeAllGateSources ? 'Gate/Platform' : 'Platform 1'} Fallback] Matched vehicle ${best.plate} (${best.fileName} @ ${best.timestamp})`);
      }
      return await this.recordDetectionToDb({ ...best, emitAlert: Boolean(emitAlert) });
    }

    return null;
  }

  /**
   * Get current latest detection
   */
  getLatestDetection() {
    return this.latestDetection;
  }

  /**
   * Get current latest Weighbridge Platform 1 (cam_scale_1) detection
   */
  getLatestScaleDetection() {
    return this.latestScaleDetection;
  }

  /**
   * Clear current latest detection
   */
  clearLatestDetection() {
    this.latestDetection = null;
    this.latestScaleDetection = null;
  }

  /**
   * Get status summary
   */
  getStatus() {
    return {
      running: !!this.pollTimer,
      demoHost: this.demoConfig.host,
      demoPort: this.demoConfig.port,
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
