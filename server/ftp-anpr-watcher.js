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

  /**
   * Parse plate details from filename
   */
  parseFileName(fileName, modifiedAt = null) {
    if (!fileName || !/\.(jpg|jpeg|png)$/i.test(fileName)) return null;

    let plate = null;
    let parsedLocalDate = null;
    let parsedEpochMs = null;

    // Pattern 1: Dahua/Uniview camera format: Unkown_TN15MF2815(CH1_2026_11_19_141444).jpg
    const camMatch = fileName.match(/^(?:Unkown|[A-Za-z0-9]+)_([A-Z0-9]{4,15})\(CH(\d+)_(\d{4})_(\d{2})_(\d{2})_(\d{2})(\d{2})(\d{2})\)\.(?:jpg|jpeg|png)$/i);
    if (camMatch) {
      plate = camMatch[1].toUpperCase();
      const [, , , year, month, day, hour, min, sec] = camMatch;
      parsedLocalDate = new Date(Number(year), Number(month) - 1, Number(day), Number(hour), Number(min), Number(sec));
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
        parsedLocalDate = new Date(
          Number(dateMatch[1]),
          Number(dateMatch[2]) - 1,
          Number(dateMatch[3]),
          Number(dateMatch[4]),
          Number(dateMatch[5]),
          Number(dateMatch[6])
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
    const sortTime = parsedEpochMs || parsedLocalMs || modTimeMs || Date.now();

    const displayDate = new Date(sortTime);
    const pad = (n) => String(n).padStart(2, '0');
    const timestamp = `${displayDate.getFullYear()}-${pad(displayDate.getMonth() + 1)}-${pad(displayDate.getDate())} ${pad(displayDate.getHours())}:${pad(displayDate.getMinutes())}:${pad(displayDate.getSeconds())}`;

    const isPlatform1File = /(?:192\.168\.10\.202|192\.168\.0\.102|cam[-_ ]?scale[-_ ]?1|platform[-_ ]?1|scale[-_ ]?1|\(CH2_)/i.test(fileName);
    const cameraId = isPlatform1File ? 'cam_scale_1' : 'cam_gate_1';

    return {
      fileName,
      plate: cleanPlate,
      cameraId,
      timestamp,
      sortTime,
      isoDate: displayDate.toISOString()
    };
  }

  /**
   * Parse and sort FTP file entries newest-first using chronological sortTime
   */
  extractDetectedFiles(fileList, remoteDir = null, source = null) {
    const detectedFiles = [];
    for (const item of fileList) {
      if (!item.isDirectory) {
        const parsed = this.parseFileName(item.name, item.modifiedAt || item.rawModifiedAt);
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

    detectedFiles.sort((a, b) => (b.sortTime || 0) - (a.sortTime || 0) || b.timestamp.localeCompare(a.timestamp));
    return detectedFiles;
  }

  /**
   * Helper: Mirror/copy a file from camera account (sarath) to user demo account (/Dharani)
   */
  async mirrorToDharani(remoteSourcePath, fileName) {
    const srcClient = new ftp.Client();
    const destClient = new ftp.Client();
    srcClient.ftp.verbose = false;
    destClient.ftp.verbose = false;

    const tempFile = path.join(tempDir, `sync_${Date.now()}_${fileName}`);

    try {
      // Connect to source
      await srcClient.access({
        host: this.cameraConfig.host,
        port: this.cameraConfig.port,
        user: this.cameraConfig.user,
        password: this.cameraConfig.password,
        secure: this.cameraConfig.secure,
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
        try { fs.unlinkSync(tempFile); } catch (e) {}
      }
    }
  }

  /**
   * Poll both camera FTP (sarath) and demo FTP (/Dharani)
   */
  async poll(isBaseline = false) {
    if (this.isPolling) return;
    this.isPolling = true;

    try {
      this.lastPollTime = new Date().toISOString();
      this.lastError = null;

      // 1. Poll camera upload destination (user: sarath)
      await this.pollCameraSource(isBaseline);

      // 2. Poll user destination (user: demo, dir: /Dharani)
      await this.pollDemoDharani(isBaseline);

    } catch (err) {
      this.lastError = err.message;
    } finally {
      this.isPolling = false;
    }
  }

  /**
   * Poll camera FTP account (sarath) where physical camera 192.168.0.101 uploads
   */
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
      });

      // Check both root and Entry Gate
      for (const remoteDir of this.cameraConfig.remoteDirs) {
        let fileList = [];
        try {
          fileList = await client.list(remoteDir);
        } catch (e) {
          continue;
        }

        const detectedFiles = [];
        // Track overview images e.g. 192.168.10.201_01_20261201175421533_LICENSE_PLATE_DETECTION.jpg
        const overviewList = [];
        for (const item of fileList) {
          if (item.isDirectory) continue;

          if (item.name.includes('_LICENSE_PLATE_DETECTION')) {
            overviewList.push({
              name: item.name,
              remotePath: remoteDir === '/' ? item.name : `${remoteDir}/${item.name}`,
              sortTime: item.modifiedAt ? new Date(item.modifiedAt).getTime() : 0,
            });
          }

          const parsed = this.parseFileName(item.name, item.modifiedAt || item.rawModifiedAt);
          if (parsed) {
            detectedFiles.push({
              ...parsed,
              remotePath: remoteDir === '/' ? item.name : `${remoteDir}/${item.name}`,
              source: parsed.cameraId === 'cam_scale_1'
                ? 'Weighbridge Scale Overhead Cam'
                : 'Entry Gate Camera',
              size: item.size,
              rawModifiedAt: item.rawModifiedAt,
            });
          }
        }

        // Helper: find matching full overview image captured within ±10s of a plate crop (prefer matching camera IP when available)
        const findMatchingOverview = (plateFile) => {
          const plateIpMatch = plateFile.fileName?.match(/^(\d+\.\d+\.\d+\.\d+)_/);
          const expectedPrefix = plateIpMatch ? plateIpMatch[1] : (plateFile.cameraId === 'cam_scale_1' ? '192.168.10.202' : '192.168.10.201');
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

        // Sort newest first chronologically
        detectedFiles.sort((a, b) => (b.sortTime || 0) - (a.sortTime || 0) || b.timestamp.localeCompare(a.timestamp));

        if (isBaseline) {
          if (detectedFiles.length > 0) {
            const newest = detectedFiles[0];
            if (!this.latestDetection || (newest.sortTime || 0) > (this.latestDetection.sortTime || 0)) {
              const matchedOv = findMatchingOverview(newest);
              const snapTarget = matchedOv
                ? { fileName: matchedOv.name, remotePath: matchedOv.remotePath }
                : newest;
              const localUrl = await cacheSnapshotLocally(snapTarget);
              if (localUrl) newest.imageUrl = localUrl;
              console.log(`📸 [FTP ANPR] Baseline initialized from Camera FTP (${this.cameraConfig.user}) with plate: ${newest.plate} (${newest.fileName})`);
              await this.recordDetectionToDb(newest);
            }
          }
          for (const f of detectedFiles) {
            this.processedFiles.add(f.fileName);
          }
          for (const ov of overviewList) {
            this.processedFiles.add(ov.name);
          }
          continue;
        }

        // Find newly uploaded files and process oldest-to-newest so latestDetection ends on newest
        const newFiles = detectedFiles.filter(f => !this.processedFiles.has(f.fileName));

        for (const newFile of [...newFiles].reverse()) {
          this.processedFiles.add(newFile.fileName);
          console.log(`📸 [FTP ANPR] NEW VEHICLE CAPTURED BY CAMERA (${this.cameraConfig.user}): ${newFile.plate} (File: ${newFile.fileName})`);

          const matchedOv = findMatchingOverview(newFile);
          const snapTarget = matchedOv
            ? { fileName: matchedOv.name, remotePath: matchedOv.remotePath }
            : newFile;
          const localUrl = await cacheSnapshotLocally(snapTarget);
          if (localUrl) newFile.imageUrl = localUrl;

          // 1. Immediately mirror/copy image into demo's /Dharani folder so user sees it in FTP portal
          await this.mirrorToDharani(newFile.remotePath, newFile.fileName);

          // 2. Also mirror matching overview detection image if available
          if (matchedOv && !this.processedFiles.has(matchedOv.name)) {
            this.processedFiles.add(matchedOv.name);
            await this.mirrorToDharani(matchedOv.remotePath, matchedOv.name);
          }

          // 3. Save into MySQL anpr_events & set latestDetection for Gate Monitor / Weighbridge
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
            await this.recordDetectionToDb(newest);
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
        await this.recordDetectionToDb(newFile);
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
    const { plate, timestamp, fileName, sortTime, source, force, imageUrl, cameraId } = fileData;
    const cleanPlate = (plate || '').replace(/\s+/g, '').toUpperCase();
    const resolvedSortTime = sortTime || Date.now();
    const resolvedCameraId = cameraId || 'cam_gate_1';
    const event_id = `evt_FTP_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`;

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
    this.notifyListeners(detection);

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
      } catch (vehErr) {}

      return detection;
    } catch (err) {
      console.warn('[FTP ANPR] DB enrichment warning (cached plate preserved):', err.message);
      return detection;
    }
  }

  /**
   * Force sync latest existing file from FTP for testing/instant verification
   */
  async syncLatestExisting() {
    // 1. Check demo/Dharani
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
      const dharaniDetected = this.extractDetectedFiles(fileList, null, 'Weighbridge / Gate FTP (/Dharani)');
      client.close();

      const camLatest = await this.getLatestFromCameraSource().catch(() => null);
      const dharaniLatest = dharaniDetected[0] || null;

      if (dharaniLatest && camLatest) {
        if ((camLatest.sortTime || 0) > (dharaniLatest.sortTime || 0)) {
          console.log(`[FTP ANPR] Forcing sync of newer camera FTP file: ${camLatest.plate} (${camLatest.fileName})`);
          await this.mirrorToDharani(camLatest.remotePath, camLatest.fileName);
          return await this.recordDetectionToDb({ ...camLatest, force: true });
        }
        console.log(`[FTP ANPR] Forcing sync of latest file from /Dharani: ${dharaniLatest.plate} (${dharaniLatest.fileName})`);
        return await this.recordDetectionToDb({ ...dharaniLatest, force: true });
      }

      if (dharaniLatest) {
        console.log(`[FTP ANPR] Forcing sync of latest file from /Dharani: ${dharaniLatest.plate} (${dharaniLatest.fileName})`);
        return await this.recordDetectionToDb({ ...dharaniLatest, force: true });
      }

      if (camLatest) {
        console.log(`[FTP ANPR] Forcing sync of latest file from camera source: ${camLatest.plate} (${camLatest.fileName})`);
        await this.mirrorToDharani(camLatest.remotePath, camLatest.fileName);
        return await this.recordDetectionToDb({ ...camLatest, force: true });
      }

      return null;
    } catch (err) {
      console.error('[FTP ANPR] syncLatestExisting error:', err.message);
      throw err;
    } finally {
      client.close();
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
        } catch (e) {}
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
      const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
      if (!Number.isNaN(d.getTime())) return d.getTime();
    }
    if (modifiedAt) {
      const d = modifiedAt instanceof Date ? modifiedAt : new Date(modifiedAt);
      if (!Number.isNaN(d.getTime()) && d.getTime() > 1500000000000) return d.getTime();
    }
    return 0;
  }

  /**
   * Fallback lookup on FTP specifically for Weighbridge Platform 1 camera (192.168.10.202 / cam_scale_1)
   * comparing recent date and timestamp when live feed cannot capture the vehicle plate.
   */
  async syncLatestPlatform1Fallback({ minAllowedTime = 0, cameraIp = '192.168.10.202', maxAgeMs = 15 * 60 * 1000 } = {}) {
    const minTs = minAllowedTime > 0 ? minAllowedTime : (Date.now() - maxAgeMs);

    const inspectFtpSource = async (cfg, dir, label) => {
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
        const detected = this.extractDetectedFiles(fileList, dir === '.' ? '/' : dir, label);

        // 1. Prefer files belonging to Platform 1 IP (192.168.10.202) / cam_scale_1 within recent timestamp
        const p1Plates = detected.filter(f =>
          (f.cameraId === 'cam_scale_1' || (f.fileName || '').includes(cameraIp)) &&
          (f.sortTime || 0) >= minTs
        );
        const recentPlates = detected.filter(f => (f.sortTime || 0) >= minTs);
        const chosenPlate = p1Plates[0] || recentPlates[0] || null;

        // 2. Also check raw Platform 1 FTP images (192.168.10.202_*.jpg) in case filename lacks plate text
        const rawP1Images = fileList
          .filter(it => !it.isDirectory && /\.(jpg|jpeg|png)$/i.test(it.name) && it.name.includes(cameraIp))
          .map(it => ({
            fileName: it.name,
            remotePath: dir === '/' ? it.name : `${dir}/${it.name}`,
            sortTime: this.extractTimestampFromName(it.name, it.modifiedAt || it.rawModifiedAt),
          }))
          .filter(it => it.sortTime >= minTs)
          .sort((a, b) => b.sortTime - a.sortTime);

        const latestRawP1 = rawP1Images[0] || null;

        // If raw 192.168.10.202 image is newer than any filename-based plate, try OCR/download on it
        if (latestRawP1 && (!chosenPlate || latestRawP1.sortTime > (chosenPlate.sortTime || 0))) {
          const localSnap = path.join(snapshotsDir, latestRawP1.fileName);
          try {
            if (!fs.existsSync(localSnap)) {
              await client.downloadTo(localSnap, latestRawP1.remotePath);
            }
            const imgBuf = fs.readFileSync(localSnap);
            const ocrRes = await anprProcessor.detectPlate(imgBuf, 'cam_scale_1').catch(() => null);
            if (ocrRes?.success && ocrRes.plates?.length > 0) {
              const dt = new Date(latestRawP1.sortTime || Date.now());
              const pad = (n) => String(n).padStart(2, '0');
              const tsStr = `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;
              return {
                plate: ocrRes.plates[0].plate,
                fileName: latestRawP1.fileName,
                cameraId: 'cam_scale_1',
                source: `Weighbridge Platform 1 Camera (${cameraIp} FTP OCR)`,
                sortTime: latestRawP1.sortTime,
                timestamp: tsStr,
                imageUrl: `/snapshots/${latestRawP1.fileName}`,
                force: true,
              };
            }
          } catch {}
        }

        if (chosenPlate) {
          const localSnap = path.join(snapshotsDir, chosenPlate.fileName);
          try {
            if (!fs.existsSync(localSnap) && chosenPlate.remotePath) {
              await client.downloadTo(localSnap, chosenPlate.remotePath);
            }
            chosenPlate.imageUrl = `/snapshots/${chosenPlate.fileName}`;
          } catch {}
          return {
            ...chosenPlate,
            cameraId: 'cam_scale_1',
            source: `Weighbridge Platform 1 Camera (${cameraIp} FTP)`,
            force: true,
          };
        }

        return null;
      } catch {
        return null;
      } finally {
        client.close();
      }
    };

    const [camRes, demoRes] = await Promise.all([
      inspectFtpSource(this.cameraConfig, '/', `Weighbridge Platform 1 Camera (${cameraIp} FTP)`),
      inspectFtpSource(this.demoConfig, this.demoConfig.remoteDir || '/Dharani', `Weighbridge Platform 1 Camera (${cameraIp} /Dharani FTP)`),
    ]);

    const best = [camRes, demoRes]
      .filter(Boolean)
      .sort((a, b) => (b.sortTime || 0) - (a.sortTime || 0))[0] || null;

    if (best) {
      console.log(`📸 [FTP Platform 1 Fallback] Matched recent vehicle ${best.plate} (${best.fileName} @ ${best.timestamp})`);
      return await this.recordDetectionToDb(best);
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
