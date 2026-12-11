import { pool } from './db.js';
import cloudSyncService from './cloud-sync-service.js';

const sseClients = new Set();
const recentAlertMap = new Map();
const DEDUP_WINDOW_MS = 10 * 60 * 1000; // 10 minutes cooldown per direction+plate for automated camera detections

/**
 * Register a connected Admin mobile SSE client response stream.
 */
export function addMobileSseClient(res) {
  sseClients.add(res);
  res.once('close', () => {
    sseClients.delete(res);
  });
}

/**
 * Broadcast an event payload to all connected Admin mobile SSE clients.
 */
export function broadcastMobileSseEvent(eventName, data) {
  const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of Array.from(sseClients)) {
    try {
      if (client.destroyed || client.writableEnded) {
        sseClients.delete(client);
        continue;
      }
      client.write(payload);
    } catch {
      sseClients.delete(client);
    }
  }
}

export function getMobileSseClientCount() {
  return sseClients.size;
}

/**
 * Persist a vehicle IN / OUT alert, broadcast over SSE, and push immediately to Central Server.
 */
export async function recordAndEmitVehicleAlert({
  direction = 'IN',
  vehicleRegNo = '',
  cameraId = 'cam_gate_1',
  source = 'Gate ANPR',
  weightKg = null,
  slipNumber = null,
  material = '',
  partyName = '',
  confidence = 0.98,
  imageUrl = '',
  details = '',
  force = false,
  syncImmediately = true,
}) {
  const cleanPlate = String(vehicleRegNo || '').replace(/\s+/g, '').toUpperCase();
  if (!cleanPlate) return null;

    const dir = String(direction).toUpperCase() === 'OUT' ? 'OUT' : 'IN';
    const dedupKey = `${dir}:${cleanPlate}`;
    const lastAt = recentAlertMap.get(dedupKey) || 0;
    const now = Date.now();

    if (!force && lastAt > 0 && now - lastAt < DEDUP_WINDOW_MS) {
      return null;
    }

    // Check recent DB history on cold-start cache misses so backend restarts don't re-alert stationary trucks
    if (!force && lastAt === 0) {
      try {
        const [recentDbRows] = await pool.query(
          `SELECT direction, created_at FROM mobile_alerts
           WHERE REPLACE(UPPER(vehicle_reg_no), ' ', '') = ?
           ORDER BY created_at DESC LIMIT 1`,
          [cleanPlate]
        );
        if (recentDbRows && recentDbRows.length > 0 && recentDbRows[0].created_at) {
          const lastDir = String(recentDbRows[0].direction || '').toUpperCase();
          if (lastDir === dir) {
            const lastDbMs = new Date(recentDbRows[0].created_at).getTime();
            const elapsedMs = now - lastDbMs;
            if (Number.isFinite(elapsedMs) && elapsedMs >= 0 && elapsedMs < DEDUP_WINDOW_MS) {
              recentAlertMap.set(dedupKey, now - elapsedMs);
              return null;
            }
          }
        }
      } catch {}
    }

    recentAlertMap.set(dedupKey, now);

    // Clear opposite direction short cache when a genuine direction flip (IN <-> OUT) occurs
    const oppKey = `${dir === 'OUT' ? 'IN' : 'OUT'}:${cleanPlate}`;
    if (recentAlertMap.has(oppKey)) {
      recentAlertMap.delete(oppKey);
    }

  // Bound dedup map memory
  if (recentAlertMap.size > 500) {
    for (const [k, ts] of recentAlertMap.entries()) {
      if (now - ts > DEDUP_WINDOW_MS) recentAlertMap.delete(k);
    }
  }

  const plantId = process.env.PLANT_ID || 'PL01';
  const id = `MAL-${dir}-${now}-${Math.random().toString(36).slice(2, 7)}`;
  const localNow = new Date(now);
  const pad = (n) => String(n).padStart(2, '0');
  const createdAtSql = `${localNow.getFullYear()}-${pad(localNow.getMonth() + 1)}-${pad(localNow.getDate())} ${pad(localNow.getHours())}:${pad(localNow.getMinutes())}:${pad(localNow.getSeconds())}`;
  const alertRecord = {
    id,
    plant_id: plantId,
    direction: dir,
    vehicle_reg_no: cleanPlate,
    camera_id: cameraId || 'cam_gate_1',
    source: source || '',
    weight_kg: weightKg !== null && weightKg !== undefined ? Number(weightKg) : null,
    slip_number: slipNumber || null,
    material: material || '',
    party_name: partyName || '',
    confidence: Number(confidence) || 0.98,
    image_url: imageUrl || '',
    details: details || (dir === 'IN' ? `${cleanPlate} entered yard via ${source || 'Gate Camera'}` : `${cleanPlate} exited weighbridge`),
    created_at: createdAtSql,
  };

  try {
    await pool.query(
      `INSERT IGNORE INTO mobile_alerts
        (id, plant_id, direction, vehicle_reg_no, camera_id, source, weight_kg, slip_number, material, party_name, confidence, image_url, details, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        alertRecord.id,
        alertRecord.plant_id,
        alertRecord.direction,
        alertRecord.vehicle_reg_no,
        alertRecord.camera_id,
        alertRecord.source,
        alertRecord.weight_kg,
        alertRecord.slip_number,
        alertRecord.material,
        alertRecord.party_name,
        alertRecord.confidence,
        alertRecord.image_url,
        alertRecord.details,
        alertRecord.created_at,
      ]
    );
  } catch (err) {
    console.warn('[Mobile Alert] DB insert warning:', err.message);
  }

  const clientPayload = {
    id: alertRecord.id,
    plantId: alertRecord.plant_id,
    direction: alertRecord.direction,
    vehicleRegNo: alertRecord.vehicle_reg_no,
    cameraId: alertRecord.camera_id,
    source: alertRecord.source,
    weightKg: alertRecord.weight_kg,
    slipNumber: alertRecord.slip_number,
    material: alertRecord.material,
    partyName: alertRecord.party_name,
    confidence: alertRecord.confidence,
    imageUrl: alertRecord.image_url,
    details: alertRecord.details,
    createdAt: new Date(now).toISOString(),
  };

  broadcastMobileSseEvent('vehicle_alert', clientPayload);

  if (syncImmediately && typeof cloudSyncService?.pushRealtimeTables === 'function') {
    cloudSyncService.pushRealtimeTables({ mobile_alerts: [alertRecord] }).catch(() => {});
  }

  return clientPayload;
}

