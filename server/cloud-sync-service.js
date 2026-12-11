import { pool } from './db.js';
import dotenv from 'dotenv';
import mysql from 'mysql2/promise';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');
const logsDir = process.env.USER_DATA_DIR
  ? path.join(process.env.USER_DATA_DIR, 'logs')
  : path.join(projectRoot, 'logs');
const logFile = path.join(logsDir, 'cloud-sync.log');

dotenv.config({ path: path.join(__dirname, '.env') });
dotenv.config();

// Helper to sanitize incoming date/JSON values for MySQL insertion
function sanitizeValueForMysql(val) {
  if (val === undefined || val === null) return null;
  if (typeof val === 'object') {
    if (val instanceof Date) {
      return val.toISOString().slice(0, 19).replace('T', ' ');
    }
    return JSON.stringify(val);
  }
  if (typeof val === 'string') {
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?$/i.test(val)) {
      return val.replace('T', ' ').replace(/\..*$/, '').replace(/Z$/, '');
    }
    return val;
  }
  if (typeof val === 'boolean') {
    return val ? 1 : 0;
  }
  return val;
}

/**
 * CloudSyncService
 * ============================================================================
 * Automatically synchronizes data from local plant MySQL to the server MySQL.
 * Runs on a 5-minute schedule (300,000ms).
 *
 * Supports two redundant synchronization channels:
 *  1. Direct Remote MySQL Pool (Primary):
 *     - Directly upserts into remote MySQL (213.210.37.249:3306, rmc_gate_system).
 *  2. HTTP Sync (Secondary / Fallback):
 *     - Posts delta changes to ${CLOUD_SERVER_URL}/api/sync/push authenticated with x-sync-secret.
 *
 * Features:
 *  - Topological parent-first table processing (foreign keys are respected).
 *  - Incremental watermarks (updated_at > last_synced_at).
 *  - Accurate counts of inserted vs updated records.
 *  - Bounded size-rotated log file in logs/cloud-sync.log (max 10MB).
 *  - Offline resilient: pauses when network drops, catches up backlog on reconnect.
 *  - Overlap lock: Prevents duplicate execution if a cycle takes > 5 minutes.
 * ============================================================================
 */
export class CloudSyncService {
  constructor() {
    this.remoteHost = process.env.REMOTE_DB_HOST || '213.210.37.249';
    this.remotePort = Number(process.env.REMOTE_DB_PORT) || 3306;
    this.remoteUser = process.env.REMOTE_DB_USER || 'rmc_user';
    this.remotePassword = process.env.REMOTE_DB_PASSWORD || '';
    this.remoteDatabase = process.env.REMOTE_DB_NAME || 'dharani_prod_server';

    this.cloudServerUrl = (process.env.CLOUD_SERVER_URL || 'https://s2s26mxiceiwaixpqp6mz9pk.213.210.37.249.sslip.io').trim().replace(/\/+$/, '');
    this.cloudSyncSecret = process.env.CLOUD_SYNC_SECRET || '';
    this.plantId = process.env.PLANT_ID || 'PL01';
    this.intervalMs = Math.max(5000, Number(process.env.CLOUD_SYNC_INTERVAL_MS) || 300000); // 5 minutes default
    this.retryIntervalMs = Math.max(10000, Number(process.env.CLOUD_SYNC_RETRY_MS) || 30000); // 30 seconds offline catch-up
    this.syncBatchSize = Number(process.env.CLOUD_SYNC_BATCH_SIZE) || 200;
    this.maxBatchesPerCycle = Math.max(1, Number(process.env.CLOUD_SYNC_MAX_BATCHES_PER_CYCLE) || 5);
    this.isEnabled = process.env.CLOUD_SYNC_ENABLED !== 'false';
    this.isPullEnabled = process.env.CLOUD_PULL_ENABLED === 'true';

    this.remoteDbPool = null;
    this.directMysqlCooldownUntil = 0;
    this.isRunning = false;
    this.timer = null;
    this.retryTimer = null;
    this.isSyncing = false;

    this.lastSyncReport = {
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastChannel: 'none',
      status: 'idle',
      totalInserted: 0,
      totalUpdated: 0,
      totalUnchanged: 0,
      totalPulled: 0,
      recentErrors: [],
    };

    // Business/auth/operational tables pulled from Server -> Local so Admin edits sync back
    this.pullTables = [
      'roles',
      'company_settings',
      'users',
      'weighbridge_sessions',
      'weigh_slips',
      'anpr_events',
      'anpr_evidence',
      'mobile_alerts',
      'audit_logs',
    ];

    // Topological order: Master and parent tables MUST be synchronized before child tables!
    this.targetTables = [
      // Stage 1: Core master settings, configuration & devices
      'roles',
      'company_settings',
      'device_ftp_config',
      'device_network_config',
      'device_rtsp_config',
      'ftp_configs',
      'camera_devices',
      'weighbridge_devices',
      'printer_devices',

      // Stage 2: Users & Profiles
      'users',

      // Stage 3: Operations & Sessions
      'weighbridge_sessions',
      'weigh_slips',

      // Stage 4: Telemetry, Logs & Evidence
      'anpr_events',
      'anpr_evidence',
      'mobile_alerts',
      'audit_logs'
    ];
  }

  // Bounded size-rotated file logger
  log(msg) {
    const timestamp = new Date().toISOString();
    const line = `[${timestamp}] ${msg}`;
    console.log(line);

    try {
      if (!fs.existsSync(logsDir)) {
        fs.mkdirSync(logsDir, { recursive: true });
      }

      // Rotate if log exceeds 10MB
      if (fs.existsSync(logFile)) {
        const stats = fs.statSync(logFile);
        if (stats.size > 10 * 1024 * 1024) {
          const oldFile = `${logFile}.1`;
          try { if (fs.existsSync(oldFile)) fs.unlinkSync(oldFile); } catch { }
          try { fs.renameSync(logFile, oldFile); } catch { }
        }
      }

      fs.appendFileSync(logFile, line + '\n', 'utf8');
    } catch { }
  }

  // Initialize tracking tables and background loop
  async initialize() {
    try {
      // Local tracking table
      await pool.query(`
        CREATE TABLE IF NOT EXISTS edge_sync_tracking (
          table_name VARCHAR(64) PRIMARY KEY,
          last_synced_at DATETIME NOT NULL DEFAULT '2000-01-01 00:00:00',
          total_synced INT NOT NULL DEFAULT 0,
          pending_count INT NOT NULL DEFAULT 0,
          last_pulled_cursor VARCHAR(32) NOT NULL DEFAULT '2000-01-01 00:00:00',
          total_pulled INT NOT NULL DEFAULT 0,
          status VARCHAR(20) NOT NULL DEFAULT 'idle',
          last_error TEXT,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
      // Upgrade older edge_sync_tracking tables idempotently
      try {
        const [pulledCol] = await pool.query("SHOW COLUMNS FROM edge_sync_tracking LIKE 'last_pulled_cursor'");
        if (pulledCol.length === 0) {
          await pool.query("ALTER TABLE edge_sync_tracking ADD COLUMN last_pulled_cursor VARCHAR(32) NOT NULL DEFAULT '2000-01-01 00:00:00' AFTER pending_count");
        }
        const [pulledCntCol] = await pool.query("SHOW COLUMNS FROM edge_sync_tracking LIKE 'total_pulled'");
        if (pulledCntCol.length === 0) {
          await pool.query("ALTER TABLE edge_sync_tracking ADD COLUMN total_pulled INT NOT NULL DEFAULT 0 AFTER last_pulled_cursor");
        }
      } catch {}

      // Initialize direct MySQL remote connection pool
      if (this.remoteHost && this.remoteHost !== 'localhost' && this.remoteHost !== '127.0.0.1') {
        try {
          this.remoteDbPool = mysql.createPool({
            host: this.remoteHost,
            port: this.remotePort,
            user: this.remoteUser,
            password: this.remotePassword,
            database: this.remoteDatabase,
            waitForConnections: true,
            connectionLimit: 4,
            queueLimit: 0,
            connectTimeout: 8000
          });
          this.log(`📡 Direct Remote MySQL pool initialized -> ${this.remoteHost}:${this.remotePort} (${this.remoteDatabase})`);
        } catch (poolErr) {
          this.log(`Direct remote DB pool init note: ${poolErr.message}`);
        }
      }

      if (!this.isEnabled) {
        this.log('ℹ️ CloudSync disabled. Set CLOUD_SYNC_ENABLED=true in server/.env to enable.');
        return;
      }

      this.log(`🔄 CloudSync engine initialized [Target DB: ${this.remoteDatabase} @ ${this.remoteHost}, Interval: ${Math.round(this.intervalMs / 1000)}s]`);
      this.startSyncLoop();
    } catch (err) {
      this.log(`❌ CloudSync initialization error: ${err.message}`);
    }
  }

  startSyncLoop() {
    if (this.isRunning) return;
    this.isRunning = true;

    // Run first synchronization cycle 3 seconds after startup
    setTimeout(() => {
      this.runSyncCycle().catch((e) => this.log(`Initial sync cycle note: ${e.message}`));
    }, 3000);

    // Schedule regular 5-minute recurring timer
    this.timer = setInterval(() => {
      this.runSyncCycle().catch((e) => this.log(`Interval sync cycle note: ${e.message}`));
    }, this.intervalMs);
  }

  stopSyncLoop() {
    this.isRunning = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.clearFastRetry();
  }

  scheduleFastRetry() {
    if (!this.isRunning || this.retryTimer) return;
    this.retryTimer = setInterval(() => {
      if (!this.isSyncing) {
        this.runSyncCycle().catch((e) => this.log(`Fast retry cycle note: ${e.message}`));
      }
    }, this.retryIntervalMs);
  }

  clearFastRetry() {
    if (this.retryTimer) {
      clearInterval(this.retryTimer);
      this.retryTimer = null;
    }
  }

  async close() {
    this.stopSyncLoop();
    if (this.remoteDbPool) {
      try {
        await this.remoteDbPool.end();
      } catch {}
      this.remoteDbPool = null;
    }
  }

  sanitizeSyncRowsForTable(table, rows = []) {
    if (!Array.isArray(rows) || rows.length === 0) return [];
    const tablesWithAutoIncId = new Set(['anpr_events', 'anpr_evidence', 'weigh_slips', 'weighbridge_sessions']);
    return rows.map((r) => {
      const copy = { ...r };
      if (tablesWithAutoIncId.has(table) && typeof copy.id === 'number') {
        delete copy.id;
      }
      if (table === 'company_settings' && typeof copy.logo_url === 'string' && copy.logo_url.length > 60000) {
        copy.logo_url = '/logo.png';
      }
      return copy;
    });
  }

  // Get active existing tables in local database
  async getExistingLocalTables() {
    const [rows] = await pool.query('SHOW TABLES');
    const existing = new Set(rows.map((r) => Object.values(r)[0].toLowerCase()));
    return this.targetTables.filter((t) => existing.has(t.toLowerCase()));
  }

  // Build one incremental delta batch across active tables in topological order
  async collectIncrementalBatch(activeTables, report) {
    const batchPayload = {};
    let hasFullBatch = false;

    for (const table of activeTables) {
      try {
        const [trackRows] = await pool.query(
          'SELECT last_synced_at FROM edge_sync_tracking WHERE table_name = ?',
          [table]
        );

        const lastSyncedAt = trackRows.length > 0 && trackRows[0].last_synced_at
          ? new Date(trackRows[0].last_synced_at)
          : new Date('2000-01-01 00:00:00');

        const [colRows] = await pool.query(
          `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS 
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
          [table]
        );
        const cols = new Set(colRows.map((c) => c.COLUMN_NAME.toLowerCase()));

        let query = '';
        let orderCol = '';

        if (cols.has('updated_at')) {
          orderCol = 'updated_at';
          query = `SELECT * FROM \`${table}\` WHERE updated_at > ? ORDER BY updated_at ASC LIMIT ?`;
        } else if (cols.has('created_at')) {
          orderCol = 'created_at';
          query = `SELECT * FROM \`${table}\` WHERE created_at > ? ORDER BY created_at ASC LIMIT ?`;
        } else if (cols.has('timestamp')) {
          orderCol = 'timestamp';
          query = `SELECT * FROM \`${table}\` WHERE timestamp > ? ORDER BY timestamp ASC LIMIT ?`;
        } else {
          // Static lookup tables without timestamps: sync if not yet tracked
          if (trackRows.length === 0 || lastSyncedAt.getFullYear() <= 2000) {
            query = `SELECT * FROM \`${table}\` LIMIT ?`;
          } else {
            continue;
          }
        }

        const params = orderCol ? [lastSyncedAt, this.syncBatchSize] : [this.syncBatchSize];
        const [rows] = await pool.query(query, params);

        if (rows && rows.length > 0) {
          if (orderCol && rows.length >= this.syncBatchSize) {
            hasFullBatch = true;
          }
          const processedRows = this.sanitizeSyncRowsForTable(table, rows);
          batchPayload[table] = {
            rows: processedRows,
            orderCol,
            maxTimestamp: orderCol
              ? rows.reduce((max, r) => (new Date(r[orderCol]) > new Date(max) ? r[orderCol] : max), rows[0][orderCol])
              : new Date(),
          };
        }
      } catch (tblErr) {
        report.errors.push(`Table ${table} read error: ${tblErr.message}`);
      }
    }

    return { batchPayload, hasFullBatch };
  }

  // Push table payload using Primary Direct MySQL (with cooldown on auth/network error) and HTTP API fallback
  async pushPayloadWithFallback(payloadData) {
    let lastError = 'No remote sync channel configured';
    const cleanedPayload = {};
    for (const [table, rows] of Object.entries(payloadData || {})) {
      cleanedPayload[table] = this.sanitizeSyncRowsForTable(table, rows);
    }

    if (this.remoteDbPool && Date.now() >= this.directMysqlCooldownUntil) {
      const directRes = await this.pushDirectDbSync(cleanedPayload);
      if (directRes && directRes.success) {
        return { ...directRes, channel: 'direct_mysql' };
      }
      if (directRes?.error) {
        lastError = `Direct MySQL: ${directRes.error}`;
        const isAuthOrConfigErr = /access denied|unknown database|getaddrinfo|enotfound/i.test(String(directRes.error));
        // Pause direct MySQL retries for 30 mins on persistent auth/config refusal so HTTPS fallback stays primary without log noise
        this.directMysqlCooldownUntil = Date.now() + (isAuthOrConfigErr ? 30 * 60 * 1000 : 60000);
      }
    }

    if (this.cloudServerUrl && this.cloudSyncSecret) {
      const httpRes = await this.pushHttpSync(cleanedPayload);
      if (httpRes && httpRes.success) {
        return { ...httpRes, channel: 'http_api' };
      }
      if (httpRes?.error) {
        lastError = `HTTP API: ${httpRes.error}`;
      }
    }

    return { success: false, channel: 'none', error: lastError };
  }

  // Run a complete synchronization cycle across all tables in topological order
  async runSyncCycle() {
    if (this.isSyncing) {
      this.log('⏳ Sync cycle already in progress. Skipping overlapping run.');
      return { skipped: true, reason: 'in_progress' };
    }

    this.isSyncing = true;
    const cycleStartTime = new Date();
    this.lastSyncReport.lastAttemptAt = cycleStartTime.toISOString();

    const report = {
      startTime: cycleStartTime.toISOString(),
      endTime: null,
      status: 'pending',
      channel: 'none',
      batchesExecuted: 0,
      tablesProcessed: 0,
      totalInserted: 0,
      totalUpdated: 0,
      totalUnchanged: 0,
      errors: [],
      tableDetails: {}
    };

    try {
      const activeTables = await this.getExistingLocalTables();
      const processedTablesSet = new Set();

      for (let round = 0; round < this.maxBatchesPerCycle; round++) {
        const { batchPayload, hasFullBatch } = await this.collectIncrementalBatch(activeTables, report);
        const tableNames = Object.keys(batchPayload);

        if (tableNames.length === 0) {
          if (round === 0) {
            report.status = 'clean_no_changes';
            this.lastSyncReport.status = 'idle';
            this.clearFastRetry();
            this.log('✅ Sync check complete: All tables clean. Local database is fully in sync with server.');
          }
          break;
        }

        const payloadData = {};
        for (const t of tableNames) {
          payloadData[t] = batchPayload[t].rows;
        }

        const pushResult = await this.pushPayloadWithFallback(payloadData);

        if (pushResult && pushResult.success) {
          report.channel = pushResult.channel;
          report.batchesExecuted += 1;
          let roundInserted = 0;
          let roundUpdated = 0;
          let roundUnchanged = 0;

          // Advance the local watermark for successfully pushed tables
          for (const table of tableNames) {
            const { rows, maxTimestamp } = batchPayload[table];
            const stats = pushResult.summary?.tableStats?.[table] || {
              inserted: rows.length,
              updated: 0,
              unchanged: 0
            };

            await pool.query(
              `INSERT INTO edge_sync_tracking (table_name, last_synced_at, total_synced, pending_count, status, last_error)
               VALUES (?, ?, ?, 0, 'synced', NULL)
               ON DUPLICATE KEY UPDATE
                 last_synced_at = VALUES(last_synced_at),
                 total_synced = total_synced + VALUES(total_synced),
                 pending_count = 0,
                 status = 'synced',
                 last_error = NULL,
                 updated_at = NOW()`,
              [table, maxTimestamp, rows.length]
            );

            processedTablesSet.add(table);
            const prev = report.tableDetails[table] || { inserted: 0, updated: 0, unchanged: 0 };
            report.tableDetails[table] = {
              inserted: prev.inserted + (stats.inserted || 0),
              updated: prev.updated + (stats.updated || 0),
              unchanged: prev.unchanged + (stats.unchanged || 0),
            };
            roundInserted += stats.inserted || 0;
            roundUpdated += stats.updated || 0;
            roundUnchanged += stats.unchanged || 0;
          }

          report.totalInserted += roundInserted;
          report.totalUpdated += roundUpdated;
          report.totalUnchanged += roundUnchanged;
          report.tablesProcessed = processedTablesSet.size;
          report.status = 'success';

          this.lastSyncReport.lastSuccessAt = new Date().toISOString();
          this.lastSyncReport.lastChannel = pushResult.channel;
          this.lastSyncReport.status = 'healthy';
          this.lastSyncReport.totalInserted += roundInserted;
          this.lastSyncReport.totalUpdated += roundUpdated;
          this.lastSyncReport.totalUnchanged += roundUnchanged;

          this.log(
            `✅ Sync Success [Channel: ${pushResult.channel} | Batch ${round + 1}]: ${tableNames.length} tables | ` +
            `Inserted: ${roundInserted} | Updated: ${roundUpdated} | Unchanged: ${roundUnchanged} ` +
            `(${tableNames.join(', ')})`
          );

          if (!hasFullBatch) {
            this.clearFastRetry();
            break;
          }
        } else {
          const errMsg = pushResult?.error || 'Remote server unreachable';
          report.status = 'offline_queued';
          report.errors.push(errMsg);
          this.lastSyncReport.status = 'offline_queued';
          this.lastSyncReport.recentErrors = [errMsg, ...this.lastSyncReport.recentErrors.slice(0, 4)];
          this.scheduleFastRetry();

          for (const table of tableNames) {
            await pool.query(
              `INSERT INTO edge_sync_tracking (table_name, pending_count, status, last_error)
               VALUES (?, ?, 'error', ?)
               ON DUPLICATE KEY UPDATE
                 pending_count = VALUES(pending_count),
                 status = 'error',
                 last_error = VALUES(last_error),
                 updated_at = NOW()`,
              [table, batchPayload[table].rows.length, errMsg.slice(0, 500)]
            ).catch(() => {});
          }

          this.log(`⚠️ Server unreachable (${errMsg}). ${tableNames.length} tables queued locally. Retrying every ${Math.round(this.retryIntervalMs / 1000)}s.`);
          break;
        }
      }

      // Phase B: Pull Server -> Local updates (disabled by default until CLOUD_PULL_ENABLED=true)
      if (this.isPullEnabled && report.status !== 'offline_queued') {
        const pullResult = await this.runPullSync(activeTables);
        report.pull = pullResult;
        if (pullResult && (pullResult.inserted > 0 || pullResult.updated > 0)) {
          this.lastSyncReport.totalPulled = (this.lastSyncReport.totalPulled || 0) + pullResult.inserted + pullResult.updated;
          if (report.status === 'clean_no_changes') {
            report.status = 'success';
          }
        }
      }
    } catch (cycleErr) {
      report.status = 'error';
      report.errors.push(cycleErr.message);
      this.lastSyncReport.status = 'error';
      this.lastSyncReport.recentErrors = [cycleErr.message, ...this.lastSyncReport.recentErrors.slice(0, 4)];
      this.scheduleFastRetry();
      this.log(`❌ Sync cycle error: ${cycleErr.message}`);
    } finally {
      report.endTime = new Date().toISOString();
      this.isSyncing = false;
    }

    return report;
  }

  // Push directly to remote MySQL pool using ON DUPLICATE KEY UPDATE with transactional safety
  async pushDirectDbSync(payloadData) {
    if (!this.remoteDbPool) return { success: false, error: 'Remote DB pool not configured' };

    let conn = null;
    const summary = {
      tableStats: {},
      insertedRecords: 0,
      updatedRecords: 0,
      unchangedRecords: 0
    };

    try {
      conn = await this.remoteDbPool.getConnection();
      await conn.beginTransaction();
      await conn.query('SET FOREIGN_KEY_CHECKS = 0');

      for (const [table, rows] of Object.entries(payloadData)) {
        if (!rows || rows.length === 0) continue;

        // Query remote table columns and primary keys to ensure compatibility
        const [colRows] = await conn.query(
          `SELECT COLUMN_NAME, COLUMN_KEY 
           FROM INFORMATION_SCHEMA.COLUMNS 
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
          [table]
        );
        const validCols = new Set(colRows.map((c) => c.COLUMN_NAME));
        const pkCols = new Set(colRows.filter((c) => c.COLUMN_KEY === 'PRI').map((c) => c.COLUMN_NAME));

        const sampleCols = Object.keys(rows[0]).filter((c) => validCols.has(c));
        if (sampleCols.length === 0) continue;

        const colList = sampleCols.map((c) => `\`${c}\``).join(', ');

        // Exclude primary key columns from UPDATE clause so existing keys are stable
        const nonPkCols = sampleCols.filter((c) => !pkCols.has(c));
        const updateCols = nonPkCols.length > 0 ? nonPkCols : sampleCols;
        const updateClause = updateCols
          .map((c) => `\`${c}\` = VALUES(\`${c}\`)`)
          .join(', ');

        let ins = 0;
        let upd = 0;
        let unc = 0;

        for (const row of rows) {
          if (table.toLowerCase() === 'weigh_slips' && validCols.has('id') && pkCols.has('id')) {
            let existingId = null;
            if (row.session_id) {
              const [m] = await conn.query('SELECT id FROM weigh_slips WHERE session_id = ? LIMIT 1', [row.session_id]);
              if (m.length > 0) existingId = m[0].id;
            }
            if (!existingId && row.slip_number) {
              const [m] = await conn.query('SELECT id FROM weigh_slips WHERE slip_number = ? LIMIT 1', [row.slip_number]);
              if (m.length > 0) existingId = m[0].id;
            }
            if (existingId) {
              const updatePairs = updateCols.map((c) => `\`${c}\` = ?`).join(', ');
              const updateVals = updateCols.map((c) => sanitizeValueForMysql(row[c]));
              const [updRes] = await conn.query(
                `UPDATE \`weigh_slips\` SET ${updatePairs} WHERE id = ?`,
                [...updateVals, existingId]
              );
              if (updRes.changedRows > 0) upd++;
              else unc++;
              continue;
            }
          }

          const values = sampleCols.map((c) => sanitizeValueForMysql(row[c]));
          const placeholders = sampleCols.map(() => '?').join(', ');
          const sql = `INSERT INTO \`${table}\` (${colList}) VALUES (${placeholders}) ON DUPLICATE KEY UPDATE ${updateClause}`;
          const [result] = await conn.query(sql, values);

          if (result.affectedRows === 1) ins++;
          else if (result.affectedRows === 2) upd++;
          else unc++;
        }

        summary.tableStats[table] = { inserted: ins, updated: upd, unchanged: unc };
        summary.insertedRecords += ins;
        summary.updatedRecords += upd;
        summary.unchangedRecords += unc;
      }

      await conn.query('SET FOREIGN_KEY_CHECKS = 1');
      await conn.commit();
      return { success: true, summary };
    } catch (err) {
      if (conn) {
        try {
          await conn.query('SET FOREIGN_KEY_CHECKS = 1');
          await conn.rollback();
        } catch { }
      }
      this.log(`Direct DB sync error: ${err.message}`);
      return { success: false, error: err.message };
    } finally {
      if (conn) conn.release();
    }
  }

  // Immediately push event tables (e.g. mobile_alerts, weigh_slips, weighbridge_sessions) without waiting for timer
  async pushRealtimeTables(tablesData) {
    if (!this.isEnabled || !tablesData || typeof tablesData !== 'object') return { skipped: true };
    try {
      const res = await this.pushPayloadWithFallback(tablesData);
      if (res.success) {
        this.lastSyncReport.lastSuccessAt = new Date().toISOString();
        this.lastSyncReport.lastChannel = res.channel;
        this.clearFastRetry();
        return { success: true, channel: res.channel };
      }
      this.scheduleFastRetry();
      return { success: false, error: res.error };
    } catch (err) {
      this.scheduleFastRetry();
      return { success: false, error: err.message };
    }
  }

  // Pull Server -> Local changes via Direct Remote MySQL or HTTP /api/sync/pull
  async runPullSync(activeTables) {
    if (!this.isPullEnabled) {
      return { status: 'disabled_one_way_only', channel: 'none', inserted: 0, updated: 0, unchanged: 0 };
    }
    const pullSummary = { status: 'clean', channel: 'none', inserted: 0, updated: 0, unchanged: 0 };
    try {
      const targetPullTables = (this.pullTables || []).filter((t) =>
        activeTables.some((a) => a.toLowerCase() === t.toLowerCase())
      );
      if (targetPullTables.length === 0) return pullSummary;

      const [trackRows] = await pool.query('SELECT table_name, last_pulled_cursor, last_synced_at FROM edge_sync_tracking').catch(() => [[]]);
      const cursors = {};
      const syncedAtMap = {};
      for (const r of trackRows) {
        if (r.last_pulled_cursor) cursors[r.table_name] = r.last_pulled_cursor;
        if (r.last_synced_at) syncedAtMap[r.table_name] = new Date(r.last_synced_at);
      }

      let remoteRes = null;
      if (this.remoteDbPool && Date.now() >= this.directMysqlCooldownUntil) {
        const directPull = await this.pullDirectDbSync(targetPullTables, cursors);
        if (directPull && directPull.success) {
          remoteRes = { ...directPull, channel: 'direct_mysql' };
        } else if (directPull?.error) {
          this.directMysqlCooldownUntil = Date.now() + 60000;
        }
      }

      if (!remoteRes && this.cloudServerUrl && this.cloudSyncSecret) {
        const httpPull = await this.pullHttpSync(cursors);
        if (httpPull && httpPull.success) {
          remoteRes = { ...httpPull, channel: 'http_api' };
        } else if (httpPull?.notSupported) {
          pullSummary.status = 'pull_endpoint_not_deployed';
          return pullSummary;
        }
      }

      if (!remoteRes || !remoteRes.tables) {
        return pullSummary;
      }

      pullSummary.channel = remoteRes.channel;
      const pulledTableNames = Object.keys(remoteRes.tables).filter(
        (t) => Array.isArray(remoteRes.tables[t]) && remoteRes.tables[t].length > 0
      );
      if (pulledTableNames.length === 0) {
        return pullSummary;
      }

      const localApply = await this.upsertPulledTablesLocally(remoteRes.tables, remoteRes.nextCursors || {}, syncedAtMap);
      pullSummary.inserted = localApply.inserted;
      pullSummary.updated = localApply.updated;
      pullSummary.unchanged = localApply.unchanged;
      pullSummary.status = 'pulled';

      if (pullSummary.inserted > 0 || pullSummary.updated > 0) {
        this.log(
          `⬇️ Pull Success [Channel: ${pullSummary.channel}]: Inserted=${pullSummary.inserted} | Updated=${pullSummary.updated} | Unchanged=${pullSummary.unchanged} (${pulledTableNames.join(', ')})`
        );
      }
      return pullSummary;
    } catch (err) {
      this.log(`Pull sync note: ${err.message}`);
      pullSummary.status = 'error';
      return pullSummary;
    }
  }

  async pullDirectDbSync(targetTables, cursors) {
    if (!this.remoteDbPool) return { success: false, error: 'Remote DB pool not configured' };
    let conn = null;
    try {
      conn = await this.remoteDbPool.getConnection();
      const [existingRows] = await conn.query('SHOW TABLES');
      const existingSet = new Set(existingRows.map((r) => Object.values(r)[0].toLowerCase()));
      const tables = {};
      const nextCursors = {};

      for (const tableName of targetTables) {
        if (!existingSet.has(tableName.toLowerCase())) continue;
        const [colRows] = await conn.query(
          `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
          [tableName]
        );
        const colSet = new Set(colRows.map((c) => c.COLUMN_NAME.toLowerCase()));
        let orderCol = null;
        if (colSet.has('updated_at')) orderCol = 'updated_at';
        else if (colSet.has('created_at')) orderCol = 'created_at';
        else if (colSet.has('timestamp')) orderCol = 'timestamp';

        const sinceCursor = cursors[tableName] || '2000-01-01 00:00:00';
        let rows = [];
        if (orderCol) {
          const [fetched] = await conn.query(
            `SELECT *, DATE_FORMAT(\`${orderCol}\`, '%Y-%m-%d %H:%i:%s') AS __sync_ts
             FROM \`${tableName}\` WHERE \`${orderCol}\` > ? ORDER BY \`${orderCol}\` ASC LIMIT ?`,
            [sinceCursor, this.syncBatchSize]
          );
          rows = fetched || [];
        } else if (!cursors[tableName]) {
          const [fetched] = await conn.query(`SELECT * FROM \`${tableName}\` LIMIT ?`, [this.syncBatchSize]);
          rows = fetched || [];
        }

        if (rows.length > 0) {
          let maxTs = sinceCursor;
          tables[tableName] = rows.map((row) => {
            const copy = { ...row };
            if (copy.__sync_ts && String(copy.__sync_ts) > maxTs) maxTs = String(copy.__sync_ts);
            delete copy.__sync_ts;
            return copy;
          });
          nextCursors[tableName] = orderCol ? maxTs : new Date().toISOString().slice(0, 19).replace('T', ' ');
        }
      }
      return { success: true, tables, nextCursors };
    } catch (err) {
      return { success: false, error: err.message };
    } finally {
      if (conn) conn.release();
    }
  }

  async pullHttpSync(cursors) {
    try {
      const qs = new URLSearchParams({
        cursors: JSON.stringify(cursors || {}),
        limit: String(this.syncBatchSize),
      });
      const endpoint = `${this.cloudServerUrl}/api/sync/pull?${qs.toString()}`;
      const res = await fetch(endpoint, {
        method: 'GET',
        headers: {
          'x-sync-secret': this.cloudSyncSecret,
          'x-plant-id': this.plantId,
        },
      });
      if (res.status === 404) {
        return { success: false, notSupported: true };
      }
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        if (res.status === 401 && text.includes('Please sign in')) {
          return { success: false, notSupported: true };
        }
        throw new Error(`HTTP ${res.status}: ${text || res.statusText}`);
      }
      return await res.json();
    } catch (err) {
      this.log(`HTTP Sync pull note (${err.message})`);
      return { success: false, error: err.message };
    }
  }

  async upsertPulledTablesLocally(tablesData, nextCursors, syncedAtMap) {
    const conn = await pool.getConnection();
    let inserted = 0;
    let updated = 0;
    let unchanged = 0;

    try {
      await conn.beginTransaction();
      await conn.query('SET FOREIGN_KEY_CHECKS = 0');

      const [existingTableRows] = await conn.query('SHOW TABLES');
      const existingTableSet = new Set(existingTableRows.map((r) => Object.values(r)[0].toLowerCase()));

      for (const [tableName, rawRows] of Object.entries(tablesData)) {
        if (!Array.isArray(rawRows) || rawRows.length === 0) continue;
        if (!existingTableSet.has(tableName.toLowerCase())) continue;

        const cleanedRows = this.sanitizeSyncRowsForTable(tableName, rawRows);
        const [colRows] = await conn.query(
          `SELECT COLUMN_NAME, COLUMN_KEY FROM INFORMATION_SCHEMA.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
          [tableName]
        );
        const validColSet = new Set(colRows.map((c) => c.COLUMN_NAME));
        const pkCols = new Set(colRows.filter((c) => c.COLUMN_KEY === 'PRI').map((c) => c.COLUMN_NAME));
        const lowerColSet = new Set(colRows.map((c) => c.COLUMN_NAME.toLowerCase()));

        let orderCol = null;
        if (lowerColSet.has('updated_at')) orderCol = 'updated_at';
        else if (lowerColSet.has('created_at')) orderCol = 'created_at';

        const validCols = Object.keys(cleanedRows[0]).filter((c) => validColSet.has(c));
        if (validCols.length === 0) continue;

        const colListSql = validCols.map((c) => `\`${c}\``).join(', ');
        const nonPkCols = validCols.filter((c) => !pkCols.has(c));
        const updateCols = nonPkCols.length > 0 ? nonPkCols : validCols;
        const updateListSql = updateCols.map((c) => `\`${c}\` = VALUES(\`${c}\`)`).join(', ');
        const localLastSynced = syncedAtMap[tableName] || null;

        let tIns = 0;
        let tUpd = 0;
        let tUnc = 0;

        for (const row of cleanedRows) {
          // Guard against overwriting an unpushed local change created mid-cycle
          if (orderCol && localLastSynced) {
            let localCheckSql = null;
            let localCheckParam = null;
            if (tableName === 'weighbridge_sessions' && row.session_id) {
              localCheckSql = `SELECT \`${orderCol}\` AS ts FROM weighbridge_sessions WHERE session_id = ? LIMIT 1`;
              localCheckParam = row.session_id;
            } else if (tableName === 'anpr_events' && row.event_id) {
              localCheckSql = `SELECT \`${orderCol}\` AS ts FROM anpr_events WHERE event_id = ? LIMIT 1`;
              localCheckParam = row.event_id;
            } else if (pkCols.has('id') && row.id !== undefined) {
              localCheckSql = `SELECT \`${orderCol}\` AS ts FROM \`${tableName}\` WHERE id = ? LIMIT 1`;
              localCheckParam = row.id;
            }
            if (localCheckSql && localCheckParam !== null) {
              const [locRows] = await conn.query(localCheckSql, [localCheckParam]);
              if (locRows.length > 0 && locRows[0].ts && new Date(locRows[0].ts) > localLastSynced) {
                tUnc++;
                continue;
              }
            }
          }

          if (tableName.toLowerCase() === 'weigh_slips' && validColSet.has('id') && pkCols.has('id')) {
            let existingId = null;
            if (row.session_id) {
              const [m] = await conn.query('SELECT id FROM weigh_slips WHERE session_id = ? LIMIT 1', [row.session_id]);
              if (m.length > 0) existingId = m[0].id;
            }
            if (!existingId && row.slip_number) {
              const [m] = await conn.query('SELECT id FROM weigh_slips WHERE slip_number = ? LIMIT 1', [row.slip_number]);
              if (m.length > 0) existingId = m[0].id;
            }
            if (existingId) {
              const updatePairs = updateCols.map((c) => `\`${c}\` = ?`).join(', ');
              const updateVals = updateCols.map((c) => sanitizeValueForMysql(row[c]));
              const [updRes] = await conn.query(
                `UPDATE \`weigh_slips\` SET ${updatePairs} WHERE id = ?`,
                [...updateVals, existingId]
              );
              if (updRes.changedRows > 0) tUpd++;
              else tUnc++;
              continue;
            }
          }

          const values = validCols.map((col) => sanitizeValueForMysql(row[col]));
          const placeholders = validCols.map(() => '?').join(', ');
          const sql = `INSERT INTO \`${tableName}\` (${colListSql}) VALUES (${placeholders}) ON DUPLICATE KEY UPDATE ${updateListSql}`;
          const [result] = await conn.query(sql, values);
          if (result.affectedRows === 1) tIns++;
          else if (result.affectedRows === 2) tUpd++;
          else tUnc++;
        }

        const nextCursor = nextCursors[tableName];
        if (nextCursor) {
          await conn.query(
            `INSERT INTO edge_sync_tracking (table_name, last_pulled_cursor, total_pulled, status)
             VALUES (?, ?, ?, 'synced')
             ON DUPLICATE KEY UPDATE
               last_pulled_cursor = VALUES(last_pulled_cursor),
               total_pulled = total_pulled + VALUES(total_pulled),
               updated_at = NOW()`,
            [tableName, nextCursor, tIns + tUpd]
          );
        }

        inserted += tIns;
        updated += tUpd;
        unchanged += tUnc;
      }

      await conn.query('SET FOREIGN_KEY_CHECKS = 1');
      await conn.commit();
      return { inserted, updated, unchanged };
    } catch (err) {
      try {
        await conn.query('SET FOREIGN_KEY_CHECKS = 1');
        await conn.rollback();
      } catch {}
      throw err;
    } finally {
      conn.release();
    }
  }

  // Push payload via HTTP REST API to central server endpoint: POST /api/sync/push
  async pushHttpSync(payloadData) {
    try {
      const endpoint = `${this.cloudServerUrl}/api/sync/push`;
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-sync-secret': this.cloudSyncSecret,
          'x-plant-id': this.plantId,
        },
        body: JSON.stringify({
          plantId: this.plantId,
          timestamp: new Date().toISOString(),
          tables: payloadData,
        }),
      });

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status}: ${text || res.statusText}`);
      }

      const json = await res.json().catch(() => ({ success: true }));
      return json;
    } catch (err) {
      this.log(`HTTP Sync push note (${err.message})`);
      return { success: false, error: err.message };
    }
  }

  // Diagnostic status report
  async getStatus() {
    const [tracking] = await pool.query('SELECT * FROM edge_sync_tracking ORDER BY table_name ASC').catch(() => [[]]);
    return {
      enabled: this.isEnabled,
      pullEnabled: this.isPullEnabled,
      mode: this.remoteDbPool ? 'direct_mysql' : (this.cloudServerUrl ? 'http_api' : 'none'),
      targetHost: this.remoteHost,
      targetDatabase: this.remoteDatabase,
      cloudServerUrl: this.cloudServerUrl,
      plantId: this.plantId,
      intervalMs: this.intervalMs,
      intervalMinutes: Math.round(this.intervalMs / 60000),
      isCurrentlySyncing: this.isSyncing,
      ...this.lastSyncReport,
      tables: tracking,
    };
  }
}

export const cloudSyncService = new CloudSyncService();
export default cloudSyncService;
