import { pool } from './db.js';
import cloudSyncService from './cloud-sync-service.js';

const sseClients = new Set();
const recentAlertMap = new Map();
const DEDUP_WINDOW_MS = 15000;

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

  if (!force && now - lastAt < DEDUP_WINDOW_MS) {
    return null;
  }
  recentAlertMap.set(dedupKey, now);

  // Bound dedup map memory
  if (recentAlertMap.size > 500) {
    for (const [k, ts] of recentAlertMap.entries()) {
      if (now - ts > 60000) recentAlertMap.delete(k);
    }
  }

  const plantId = process.env.PLANT_ID || 'PL01';
  const id = `MAL-${dir}-${now}-${Math.random().toString(36).slice(2, 7)}`;
  const createdAtSql = new Date(now).toISOString().slice(0, 19).replace('T', ' ');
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

