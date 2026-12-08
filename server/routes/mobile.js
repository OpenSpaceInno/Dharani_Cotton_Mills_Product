import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { pool } from '../db.js';
import {
  addMobileSseClient,
  recordAndEmitVehicleAlert,
} from '../mobile-events.js';
import {
  cleanCameraSourceLabel,
  listRecentFtpCapturesForCamera,
  refreshAllFtpCameraLocations,
  fetchFtpImageBuffer,
} from '../mobile-ftp-helper.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const snapshotsDir = process.env.USER_DATA_DIR
  ? path.join(process.env.USER_DATA_DIR, 'snapshots')
  : path.resolve(__dirname, '..', '..', 'public', 'snapshots');

const router = express.Router();

/**
 * Strictly restrict Mobile App access to Admin and Super Admin roles only.
 */
async function requireMobileAdmin(req, res, next) {
  try {
    if (!req.authUser?.userId) {
      return res.status(401).json({ error: 'Authentication required for Mobile Admin App.' });
    }
    const [users] = await pool.query('SELECT * FROM users WHERE id = ? LIMIT 1', [req.authUser.userId]);
    if (!users || users.length === 0 || users[0].status !== 'active') {
      return res.status(401).json({ error: 'Account inactive or not found.' });
    }
    const u = users[0];
    const [roles] = await pool.query('SELECT * FROM roles WHERE id = ? LIMIT 1', [u.role_id]);
    const r = roles[0] || { id: u.role_id, name: u.role_name, permissions: '[]' };
    let perms = [];
    try {
      perms = Array.isArray(r.permissions) ? r.permissions : JSON.parse(r.permissions || '[]');
    } catch {
      perms = [];
    }

    const roleIdLower = String(r.id || u.role_id || '').toLowerCase();
    const roleNameLower = String(r.name || u.role_name || '').toLowerCase();
    const usernameLower = String(u.username || '').toLowerCase();

    const isAdmin =
      roleIdLower === 'super_admin' ||
      roleIdLower === 'superadmin' ||
      roleIdLower === 'admin' ||
      usernameLower === 'superadmin' ||
      usernameLower === 'admin' ||
      roleNameLower.includes('admin') ||
      perms.includes('all:manage');

    if (!isAdmin) {
      return res.status(403).json({
        error: 'Access Denied: The Mobile App is restricted strictly to Plant Admin and Super Admin accounts.',
      });
    }

    req.mobileAdmin = {
      id: u.id,
      username: u.username,
      name: u.name,
      roleId: r.id || u.role_id,
      roleName: r.name || u.role_name,
    };
    return next();
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}

router.use(requireMobileAdmin);

function parseJsonSafe(val, fallback = null) {
  if (!val) return fallback;
  if (typeof val === 'object') return val;
  try {
    return JSON.parse(val);
  } catch {
    return fallback;
  }
}

function normalizePlateKey(plate) {
  return String(plate || '').replace(/\s+/g, '').toUpperCase();
}

async function loadVehicleWeighmentStatusMap() {
  const statusMap = new Map();
  const markRecord = (plate, completed, tsVal) => {
    const key = normalizePlateKey(plate);
    if (!key) return;
    const ts = tsVal ? new Date(tsVal).getTime() || 0 : 0;
    const cur = statusMap.get(key) || { completedAt: -1, pendingAt: -1 };
    if (completed) {
      if (ts >= cur.completedAt) cur.completedAt = ts;
    } else if (ts >= cur.pendingAt) {
      cur.pendingAt = ts;
    }
    statusMap.set(key, cur);
  };

  try {
    const [slips] = await pool.query(`
      SELECT vehicle_no, status, second_weight, second_weight_time, created_at, updated_at
      FROM weigh_slips
      ORDER BY created_at DESC
      LIMIT 300
    `);
    for (const s of slips) {
      const st = String(s.status || '').toLowerCase();
      const hasSecond = Number(s.second_weight || 0) > 0 && Boolean(s.second_weight_time);
      const isDone = st === 'completed' || st === 'closed' || hasSecond;
      markRecord(s.vehicle_no, isDone, s.second_weight_time || s.updated_at || s.created_at);
    }
  } catch {}

  try {
    const [sessions] = await pool.query(`
      SELECT vehicle_reg_no, status, second_weight, second_weight_time, created_at, updated_at
      FROM weighbridge_sessions
      ORDER BY created_at DESC
      LIMIT 300
    `);
    for (const s of sessions) {
      const st = String(s.status || '').toLowerCase();
      const hasSecond = Number(s.second_weight || 0) > 0 && Boolean(s.second_weight_time);
      const isDone = st === 'completed' || st === 'closed' || hasSecond;
      markRecord(s.vehicle_reg_no, isDone, s.second_weight_time || s.updated_at || s.created_at);
    }
  } catch {}

  return statusMap;
}

function resolveDirectionForVehicle(statusMap, vehicleRegNo, fallbackDirection = 'IN') {
  const key = normalizePlateKey(vehicleRegNo);
  const info = key ? statusMap?.get(key) : null;
  if (info && info.completedAt >= 0 && info.completedAt >= info.pendingAt) {
    return 'OUT';
  }
  return String(fallbackDirection || 'IN').toUpperCase() === 'OUT' ? 'OUT' : 'IN';
}

function formatMobileAlert(row, statusMap = null) {
  const cleanSource = cleanCameraSourceLabel(row.source || '', row.camera_id || 'cam_gate_1');
  const direction = resolveDirectionForVehicle(statusMap, row.vehicle_reg_no, row.direction || 'IN');
  const rawDetails = String(row.details || '');
  const cleanDetails = rawDetails
    ? rawDetails
        .replace(/Entry Gate ANPR Camera\s*\([^)]*\)/gi, 'Entry Gate Camera')
        .replace(/\s*\(FTP[^)]*\)/gi, '')
    : (direction === 'OUT'
        ? `${row.vehicle_reg_no} — 2nd weight completed`
        : `${row.vehicle_reg_no} • ${cleanSource}`);

  return {
    id: row.id,
    plantId: row.plant_id || 'PL01',
    direction,
    vehicleRegNo: row.vehicle_reg_no,
    cameraId: row.camera_id || 'cam_gate_1',
    source: cleanSource,
    weightKg: row.weight_kg !== null && row.weight_kg !== undefined ? Number(row.weight_kg) : null,
    slipNumber: row.slip_number || null,
    material: row.material || '',
    partyName: row.party_name || '',
    imageUrl: row.image_url || '',
    details: cleanDetails,
    createdAt: row.created_at,
  };
}

function formatMobileSlip(row) {
  const nettKg = Number(row.nett_weight ?? row.net_weight ?? 0);
  return {
    id: row.id,
    slipNumber: row.slip_number || `WS-${row.transaction_no || row.id}`,
    transactionNo: row.transaction_no,
    vehicleRegNo: row.vehicle_reg_no || row.vehicle_no || '',
    partyName: row.party_name || row.cultivator_name || '',
    material: row.material || row.product || '',
    firstWeight: Number(row.first_weight ?? row.tare_weight ?? 0),
    secondWeight: Number(row.second_weight ?? row.gross_weight ?? 0),
    nettWeight: nettKg,
    totalAmount: Number(row.total_amount ?? 0),
    status: row.status || 'completed',
    operatorName: row.operator_name || '',
    evidence: parseJsonSafe(row.evidence, []),
    createdAt: row.created_at,
    firstWeightTime: row.first_weight_time,
    secondWeightTime: row.second_weight_time,
  };
}

function toIstDateStr(val) {
  if (!val) return '';
  const d = val instanceof Date ? val : new Date(val);
  if (Number.isNaN(d.getTime())) return '';
  return new Date(d.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}

// GET /api/mobile/dashboard
router.get('/dashboard', async (req, res) => {
  try {
    const todayIst = toIstDateStr(new Date());

    const [[recentSlips], [recentSessions], [alertStats], [hourlyRows], [recentAlerts], [latestAnpr], [uniqueVehicleRows]] =
      await Promise.all([
        pool.query('SELECT * FROM weigh_slips ORDER BY created_at DESC LIMIT 300'),
        pool.query('SELECT * FROM weighbridge_sessions ORDER BY created_at DESC LIMIT 300'),
        pool.query(`
          SELECT
            SUM(CASE WHEN direction = 'IN' THEN 1 ELSE 0 END) AS vehiclesInToday,
            SUM(CASE WHEN direction = 'OUT' THEN 1 ELSE 0 END) AS vehiclesOutToday
          FROM mobile_alerts
          WHERE DATE(created_at) = CURDATE()
             OR DATE(DATE_ADD(UTC_TIMESTAMP(), INTERVAL 330 MINUTE)) = DATE(DATE_ADD(created_at, INTERVAL 330 MINUTE))
        `),
        pool.query(`
          SELECT
            HOUR(created_at) AS hr,
            SUM(CASE WHEN direction = 'IN' THEN 1 ELSE 0 END) AS inCount,
            SUM(CASE WHEN direction = 'OUT' THEN 1 ELSE 0 END) AS outCount
          FROM mobile_alerts
          WHERE DATE(created_at) = CURDATE()
          GROUP BY HOUR(created_at)
          ORDER BY hr ASC
        `),
        pool.query('SELECT * FROM mobile_alerts ORDER BY created_at DESC LIMIT 6'),
        pool.query(`
          SELECT e.*, ev.file_url
          FROM anpr_events e
          LEFT JOIN anpr_evidence ev ON e.event_id = ev.event_id
          ORDER BY e.id DESC
          LIMIT 1
        `),
        pool.query(`
          SELECT COUNT(DISTINCT plate) AS vehiclesTotalToday FROM (
            SELECT REPLACE(UPPER(vehicle_reg_no), ' ', '') AS plate FROM mobile_alerts WHERE DATE(created_at) = CURDATE()
            UNION
            SELECT REPLACE(UPPER(vehicle_reg_no), ' ', '') AS plate FROM anpr_events WHERE DATE(COALESCE(timestamp, created_at)) = CURDATE()
            UNION
            SELECT REPLACE(UPPER(COALESCE(vehicle_no, vehicle_reg_no, '')), ' ', '') AS plate FROM weigh_slips WHERE DATE(COALESCE(second_weight_time, created_at)) = CURDATE()
            UNION
            SELECT REPLACE(UPPER(COALESCE(vehicle_reg_no, '')), ' ', '') AS plate FROM weighbridge_sessions WHERE DATE(COALESCE(second_weight_time, updated_at, created_at)) = CURDATE()
          ) t WHERE plate IS NOT NULL AND plate != ''
        `),
      ]);

    // Merge weigh_slips + weighbridge_sessions deduplicated by transaction_no (or unique row key)
    const txMap = new Map();
    const ingestRow = (r, sourceTable) => {
      const txKey = r.transaction_no ? `tx_${r.transaction_no}` : `${sourceTable}_${r.slip_number || r.session_id || r.id}`;
      const existing = txMap.get(txKey);
      const st = String(r.status || '').toLowerCase();
      const w1 = Number(r.first_weight ?? r.tare_weight ?? 0);
      const w2 = Number(r.second_weight ?? r.gross_weight ?? 0);
      const net = Number(r.nett_weight ?? r.net_weight ?? (w1 > 0 && w2 > 0 ? Math.abs(w2 - w1) : 0));
      const isDone = st === 'completed' || st === 'closed' || (w1 > 0 && w2 > 0);
      const createdIst = toIstDateStr(r.created_at || r.first_weight_time);
      const completedIst = toIstDateStr(r.second_weight_time || r.updated_at || r.created_at);
      const plate = normalizePlateKey(r.vehicle_reg_no || r.vehicle_no);

      // Prefer completed record or weigh_slips record when both exist
      if (!existing || (!existing.isDone && isDone) || (existing.isDone === isDone && sourceTable === 'weigh_slips')) {
        txMap.set(txKey, { isDone, net, createdIst, completedIst, plate, cancelled: st === 'cancelled' });
      }
    };

    for (const s of recentSessions) ingestRow(s, 'weighbridge_sessions');
    for (const s of recentSlips) ingestRow(s, 'weigh_slips');

    let completedSlipsToday = 0;
    let insideYardCount = 0;
    let totalNetKgToday = 0;
    const todayTxPlates = new Set();

    for (const item of txMap.values()) {
      if (item.cancelled) continue;
      if (item.isDone && (item.completedIst === todayIst || item.createdIst === todayIst)) {
        completedSlipsToday++;
        totalNetKgToday += item.net;
        if (item.plate) todayTxPlates.add(item.plate);
      } else if (!item.isDone && (item.createdIst === todayIst || item.completedIst === todayIst)) {
        insideYardCount++;
        if (item.plate) todayTxPlates.add(item.plate);
      }
    }

    const statusMap = await loadVehicleWeighmentStatusMap();
    const moves = alertStats[0] || {};
    const inCount = Number(moves.vehiclesInToday || 0);
    const outCount = Number(moves.vehiclesOutToday || 0);
    const vehiclesTotalToday = Math.max(Number(uniqueVehicleRows[0]?.vehiclesTotalToday || 0), todayTxPlates.size);

    res.json({
      admin: req.mobileAdmin,
      plantId: process.env.PLANT_ID || 'PL01',
      serverTime: new Date().toISOString(),
      kpis: {
        vehiclesTotalToday,
        vehiclesInToday: inCount,
        vehiclesOutToday: outCount,
        completedSlipsToday,
        pendingSlipsToday: insideYardCount,
        totalNetKgToday,
        totalNetQtlToday: Number((totalNetKgToday / 100).toFixed(2)),
        totalNetTonnesToday: Number((totalNetKgToday / 1000).toFixed(2)),
        insideYardCount,
      },
      latestVehicle: latestAnpr[0]
        ? {
            vehicleRegNo: latestAnpr[0].vehicle_reg_no,
            cameraId: latestAnpr[0].camera_id,
            source: cleanCameraSourceLabel(latestAnpr[0].source, latestAnpr[0].camera_id),
            direction: resolveDirectionForVehicle(statusMap, latestAnpr[0].vehicle_reg_no, latestAnpr[0].direction),
            imageUrl: latestAnpr[0].file_url || '',
            timestamp: latestAnpr[0].timestamp || latestAnpr[0].created_at,
          }
        : null,
      hourlyTraffic: hourlyRows.map((h) => ({
        hour: `${String(h.hr).padStart(2, '0')}:00`,
        inCount: Number(h.inCount || 0),
        outCount: Number(h.outCount || 0),
      })),
      recentAlerts: recentAlerts.map((r) => formatMobileAlert(r, statusMap)),
      recentSlips: recentSlips.slice(0, 5).map(formatMobileSlip),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/mobile/gate-feed?cameraId=...
router.get('/gate-feed', async (req, res) => {
  try {
    const [cameras] = await pool.query(`
      SELECT device_id, name, location, ip_address, status
      FROM camera_devices
      ORDER BY created_at ASC
    `);

    const requestedCamId = String(req.query.cameraId || '').trim();
    const activeCamId =
      cameras.find((c) => c.device_id === requestedCamId)?.device_id ||
      cameras.find((c) => c.device_id === 'cam_gate_1')?.device_id ||
      cameras[0]?.device_id ||
      'cam_gate_1';
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';

    let statusMap;
    let ftpResult;
    if (forceRefresh) {
      const [sMap, allResults] = await Promise.all([
        loadVehicleWeighmentStatusMap(),
        refreshAllFtpCameraLocations(pool, { refresh: true, limit: 15 }),
      ]);
      statusMap = sMap;
      ftpResult = allResults.find((r) => r.cameraId === activeCamId) || { ftpUser: null, captures: [] };
    } else {
      const [sMap, camRes] = await Promise.all([
        loadVehicleWeighmentStatusMap(),
        listRecentFtpCapturesForCamera(pool, activeCamId, { refresh: false, limit: 15 }),
      ]);
      statusMap = sMap;
      ftpResult = camRes;
    }

    let events = (ftpResult.captures || []).map((ev) => ({
      ...ev,
      direction: resolveDirectionForVehicle(statusMap, ev.vehicleRegNo, ev.direction),
    }));

    // Fallback to DB anpr_events for this camera if FTP listing returned nothing
    if (events.length === 0) {
      const [dbEvents] = await pool.query(
        `SELECT e.*, ev.file_url
         FROM anpr_events e
         LEFT JOIN anpr_evidence ev ON e.event_id = ev.event_id
         WHERE e.camera_id = ?
         ORDER BY e.id DESC
         LIMIT 15`,
        [activeCamId]
      );
      events = dbEvents.map((e) => ({
        id: e.event_id || String(e.id),
        vehicleRegNo: e.vehicle_reg_no,
        cameraId: e.camera_id,
        direction: resolveDirectionForVehicle(
          statusMap,
          e.vehicle_reg_no,
          String(e.direction || 'entry').toLowerCase().includes('exit') ? 'OUT' : 'IN'
        ),
        source: cleanCameraSourceLabel(e.source, e.camera_id),
        imageUrl: e.file_url || '',
        timestamp: e.timestamp || e.created_at,
      }));
    }

    res.json({
      activeCameraId: activeCamId,
      ftpUser: ftpResult.ftpUser || null,
      cameras: cameras.map((c) => ({
        id: c.device_id,
        name: c.name,
        location: c.location,
        ipAddress: c.ip_address,
        status: c.status || 'online',
      })),
      events,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/mobile/ftp-image?cameraId=...&file=...
router.get('/ftp-image', async (req, res) => {
  try {
    const cameraId = String(req.query.cameraId || 'cam_gate_1').trim();
    const file = String(req.query.file || '').trim();
    if (!file) {
      return res.status(400).json({ error: 'Image filename is required' });
    }
    const buf = await fetchFtpImageBuffer(pool, cameraId, file, snapshotsDir);
    const ext = path.extname(file).toLowerCase();
    res.setHeader('Content-Type', ext === '.png' ? 'image/png' : 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(buf);
  } catch (err) {
    res.status(404).json({ error: err.message || 'Captured FTP image not found' });
  }
});

function normalizeFilterDate(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const dmy = s.match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/);
  if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
  return '';
}

// GET /api/mobile/reports
router.get('/reports', async (req, res) => {
  try {
    const range = String(req.query.range || '').toLowerCase();
    const fromDate = normalizeFilterDate(req.query.fromDate);
    const toDate = normalizeFilterDate(req.query.toDate);
    const party = String(req.query.party || '').trim();
    const commodity = String(req.query.commodity || '').trim();
    const statusFilter = String(req.query.status || '').trim().toLowerCase();
    const vehicleRegNo = String(req.query.vehicleRegNo || '').trim().replace(/\s+/g, '');
    const q = String(req.query.q || '').trim();
    const limit = Math.min(200, Math.max(10, Number(req.query.limit) || 100));

    const whereClauses = [];
    const params = [];

    if (fromDate || toDate) {
      if (fromDate) {
        whereClauses.push('DATE(created_at) >= ?');
        params.push(fromDate);
      }
      if (toDate) {
        whereClauses.push('DATE(created_at) <= ?');
        params.push(toDate);
      }
    } else if (range === 'today' || !range) {
      whereClauses.push('DATE(created_at) = CURDATE()');
    } else if (range === 'yesterday') {
      whereClauses.push('DATE(created_at) = DATE_SUB(CURDATE(), INTERVAL 1 DAY)');
    } else if (range === '7d') {
      whereClauses.push('created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)');
    }

    if (party && party.toLowerCase() !== 'all') {
      whereClauses.push('(TRIM(COALESCE(party_name, \'\')) = ? OR TRIM(COALESCE(cultivator_name, \'\')) = ?)');
      params.push(party, party);
    }

    if (commodity && commodity.toLowerCase() !== 'all') {
      whereClauses.push('(TRIM(COALESCE(material, \'\')) = ? OR TRIM(COALESCE(product, \'\')) = ?)');
      params.push(commodity, commodity);
    }

    if (statusFilter && statusFilter !== 'all') {
      if (statusFilter === 'completed') {
        whereClauses.push("LOWER(COALESCE(status, '')) IN ('completed', 'closed')");
      } else if (statusFilter === 'pending') {
        whereClauses.push("LOWER(COALESCE(status, '')) NOT IN ('completed', 'closed')");
      } else {
        whereClauses.push("LOWER(COALESCE(status, '')) = ?");
        params.push(statusFilter);
      }
    }

    if (vehicleRegNo) {
      const plateLike = `%${vehicleRegNo}%`;
      whereClauses.push("(REPLACE(UPPER(COALESCE(vehicle_reg_no, '')), ' ', '') LIKE ? OR REPLACE(UPPER(COALESCE(vehicle_no, '')), ' ', '') LIKE ?)");
      params.push(plateLike.toUpperCase(), plateLike.toUpperCase());
    }

    if (q) {
      const like = `%${q}%`;
      whereClauses.push('(vehicle_reg_no LIKE ? OR vehicle_no LIKE ? OR slip_number LIKE ? OR party_name LIKE ? OR material LIKE ?)');
      params.push(like, like, like, like, like);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const [[rows], [totals], [partyRows], [commodityRows]] = await Promise.all([
      pool.query(`SELECT * FROM weigh_slips ${whereSql} ORDER BY created_at DESC LIMIT ?`, [...params, limit]),
      pool.query(
        `SELECT
          COUNT(*) AS count,
          COALESCE(SUM(COALESCE(gross_weight, second_weight, 0)), 0) AS totalGrossKg,
          COALESCE(SUM(COALESCE(tare_weight, first_weight, 0)), 0) AS totalTareKg,
          COALESCE(SUM(COALESCE(nett_weight, net_weight, 0)), 0) AS totalNetKg
         FROM weigh_slips ${whereSql}`,
        params
      ),
      pool.query(`
        SELECT DISTINCT p AS val FROM (
          SELECT TRIM(party_name) AS p FROM weigh_slips WHERE party_name IS NOT NULL AND TRIM(party_name) != ''
          UNION
          SELECT TRIM(cultivator_name) AS p FROM weigh_slips WHERE cultivator_name IS NOT NULL AND TRIM(cultivator_name) != ''
          UNION
          SELECT TRIM(party_name) AS p FROM weighbridge_sessions WHERE party_name IS NOT NULL AND TRIM(party_name) != ''
        ) t ORDER BY val ASC LIMIT 200
      `),
      pool.query(`
        SELECT DISTINCT m AS val FROM (
          SELECT TRIM(material) AS m FROM weigh_slips WHERE material IS NOT NULL AND TRIM(material) != ''
          UNION
          SELECT TRIM(product) AS m FROM weigh_slips WHERE product IS NOT NULL AND TRIM(product) != ''
          UNION
          SELECT TRIM(material) AS m FROM weighbridge_sessions WHERE material IS NOT NULL AND TRIM(material) != ''
        ) t ORDER BY val ASC LIMIT 200
      `),
    ]);

    const t = totals[0] || {};
    res.json({
      range: range || (fromDate || toDate ? 'custom' : 'today'),
      fromDate,
      toDate,
      filters: {
        parties: partyRows.map((r) => r.val).filter(Boolean),
        commodities: commodityRows.map((r) => r.val).filter(Boolean),
      },
      summary: {
        count: Number(t.count || 0),
        totalGrossKg: Number(t.totalGrossKg || 0),
        totalTareKg: Number(t.totalTareKg || 0),
        totalNetKg: Number(t.totalNetKg || 0),
        totalNetMt: Number((Number(t.totalNetKg || 0) / 1000).toFixed(2)),
      },
      slips: rows.map(formatMobileSlip),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/mobile/alerts
router.get('/alerts', async (req, res) => {
  try {
    const dir = String(req.query.direction || 'ALL').toUpperCase();
    const limit = Math.min(100, Math.max(10, Number(req.query.limit) || 50));
    const fetchLimit = dir === 'IN' || dir === 'OUT' ? Math.min(250, limit * 3) : limit;
    const [rows] = await pool.query(
      `SELECT * FROM mobile_alerts ORDER BY created_at DESC LIMIT ?`,
      [fetchLimit]
    );

    const statusMap = await loadVehicleWeighmentStatusMap();
    const formatted = rows.map((r) => formatMobileAlert(r, statusMap));
    const filtered = dir === 'IN' || dir === 'OUT'
      ? formatted.filter((a) => a.direction === dir).slice(0, limit)
      : formatted;

    res.json({
      alerts: filtered,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/mobile/alerts/test (Verify live IN/OUT notifications cleanly)
router.post('/alerts/test', async (req, res) => {
  try {
    const { direction = 'IN', vehicleRegNo = 'TN15MF2815', weightKg = 31420 } = req.body || {};
    const alert = await recordAndEmitVehicleAlert({
      direction: String(direction).toUpperCase() === 'OUT' ? 'OUT' : 'IN',
      vehicleRegNo,
      cameraId: String(direction).toUpperCase() === 'OUT' ? 'cam_scale_1' : 'cam_gate_1',
      source: 'Admin Mobile Test Trigger',
      weightKg,
      material: 'Raw Cotton',
      confidence: 0.99,
      details: `${String(vehicleRegNo).toUpperCase()} simulated ${String(direction).toUpperCase() === 'OUT' ? 'exit' : 'entry'} alert`,
      force: true,
    });
    res.json({ success: true, alert });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/mobile/events/stream (Real-time SSE stream for open Admin mobile clients)
router.get('/events/stream', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    Connection: 'keep-alive',
  });
  res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, admin: req.mobileAdmin.username, ts: Date.now() })}\n\n`);
  addMobileSseClient(res);

  const heartbeat = setInterval(() => {
    try {
      if (!res.writableEnded) {
        res.write(`: heartbeat ${Date.now()}\n\n`);
      }
    } catch {}
  }, 25000);

  res.once('close', () => {
    clearInterval(heartbeat);
  });
});

// POST /api/mobile/push/subscribe
router.post('/push/subscribe', async (req, res) => {
  try {
    const { platform = 'web_push', subscription = null, fcmToken = null, deviceLabel = '' } = req.body || {};
    const endpoint = subscription?.endpoint || fcmToken || '';
    if (!endpoint) {
      return res.status(400).json({ error: 'Push subscription endpoint or fcmToken is required.' });
    }
    const id = `PSUB-${Buffer.from(endpoint).toString('base64url').slice(0, 48)}`;
    await pool.query(
      `INSERT INTO mobile_push_subscriptions (id, user_id, platform, endpoint, subscription_json, fcm_token, device_label, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, TRUE)
       ON DUPLICATE KEY UPDATE
         user_id = VALUES(user_id),
         platform = VALUES(platform),
         subscription_json = VALUES(subscription_json),
         fcm_token = VALUES(fcm_token),
         device_label = VALUES(device_label),
         is_active = TRUE,
         updated_at = NOW()`,
      [id, req.mobileAdmin.id, platform, endpoint, subscription ? JSON.stringify(subscription) : null, fcmToken, deviceLabel]
    );
    res.json({ success: true, id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/mobile/push/subscribe
router.delete('/push/subscribe', async (req, res) => {
  try {
    await pool.query('UPDATE mobile_push_subscriptions SET is_active = FALSE WHERE user_id = ?', [req.mobileAdmin.id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;

