import React, { useEffect, useState, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { api } from '@/lib/api';
import { useMobileApp } from './MobileShell';
import {
  Truck,
  Scale,
  CheckCircle2,
  Clock,
  RefreshCw,
} from 'lucide-react';

function toLocalDateIso(val: any): string {
  if (!val) return '';
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const DASHBOARD_CACHE_KEY = 'dharani_mobile_dashboard_cache_v1';

function readCachedDashboard(): any {
  try {
    const raw = sessionStorage.getItem(DASHBOARD_CACHE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export default function MobileDashboard() {
  const { alertCounter } = useMobileApp();
  const initialCached = readCachedDashboard();
  const [data, setData] = useState<any>(initialCached);
  const [loading, setLoading] = useState(!initialCached);
  const [refreshing, setRefreshing] = useState(false);

  const loadDashboard = useCallback(async (quiet = Boolean(readCachedDashboard())) => {
    try {
      if (!quiet) setLoading(true);
      setRefreshing(true);
      const res = await api.getMobileDashboard();

      // If connected to a server without merged session/today KPIs, also derive today's Completed Slips,
      // Inside Yard, and Total Net Weight (Qtl) from weighbridge sessions + today's slips.
      if (res && res.kpis && res.kpis.totalNetQtlToday === undefined) {
        try {
          const todayIso = toLocalDateIso(new Date());
          const [sessionsRes, reportsRes] = await Promise.all([
            api.getWeighbridgeSessions().catch(() => []),
            api.getMobileReports({ range: 'all', fromDate: todayIso, toDate: todayIso, limit: 200 }).catch(() => null),
          ]);

          const txMap = new Map<string, { isDone: boolean; netKg: number; isToday: boolean }>();
          const ingest = (row: any, table: 'sessions' | 'slips') => {
            const txKey = row.transactionNo || row.transaction_no
              ? `tx_${row.transactionNo || row.transaction_no}`
              : `${table}_${row.slipNumber || row.slip_number || row.session_id || row.id}`;
            const st = String(row.status || '').toLowerCase();
            if (st === 'cancelled') return;
            const w1 = Number(row.firstWeight ?? row.first_weight ?? row.tare_weight ?? 0);
            const w2 = Number(row.secondWeight ?? row.second_weight ?? row.gross_weight ?? 0);
            const netKg = Number(row.nettWeight ?? row.nett_weight ?? row.net_weight ?? (w1 > 0 && w2 > 0 ? Math.abs(w2 - w1) : 0));
            const isDone = st === 'completed' || st === 'closed' || (w1 > 0 && w2 > 0);
            const createdIso = toLocalDateIso(row.createdAt || row.created_at || row.firstWeightTime || row.first_weight_time);
            const doneIso = toLocalDateIso(row.secondWeightTime || row.second_weight_time || row.updatedAt || row.updated_at || row.createdAt || row.created_at);
            const isToday = createdIso === todayIso || doneIso === todayIso;
            const prev = txMap.get(txKey);
            if (!prev || (!prev.isDone && isDone) || (prev.isDone === isDone && table === 'slips')) {
              txMap.set(txKey, { isDone, netKg, isToday });
            }
          };

          if (Array.isArray(sessionsRes)) sessionsRes.forEach((s) => ingest(s, 'sessions'));
          if (Array.isArray(reportsRes?.slips)) reportsRes.slips.forEach((s) => ingest(s, 'slips'));

          let completedToday = 0;
          let insideYardToday = 0;
          let netKgToday = 0;
          const uniquePlates = new Set<string>();
          for (const item of txMap.values()) {
            if (!item.isToday) continue;
            if (item.isDone) {
              completedToday++;
              netKgToday += item.netKg;
            } else {
              insideYardToday++;
            }
          }

          // Deduplicate unique vehicles today so IN & OUT of the same truck = 1 vehicle
          if (Array.isArray(sessionsRes)) {
            sessionsRes.forEach((s: any) => {
              const p = String(s.vehicleRegNo || s.vehicle_reg_no || '').replace(/\s+/g, '').toUpperCase();
              const d = toLocalDateIso(s.secondWeightTime || s.second_weight_time || s.updatedAt || s.updated_at || s.createdAt || s.created_at);
              if (p && d === todayIso) uniquePlates.add(p);
            });
          }
          if (Array.isArray(reportsRes?.slips)) {
            reportsRes.slips.forEach((s: any) => {
              const p = String(s.vehicleRegNo || s.vehicle_reg_no || s.vehicle_no || '').replace(/\s+/g, '').toUpperCase();
              const d = toLocalDateIso(s.secondWeightTime || s.second_weight_time || s.createdAt || s.created_at);
              if (p && d === todayIso) uniquePlates.add(p);
            });
          }

          res.kpis = {
            ...res.kpis,
            vehiclesTotalToday: Math.max(Number(res.kpis.vehiclesTotalToday || 0), uniquePlates.size),
            completedSlipsToday: Math.max(Number(res.kpis.completedSlipsToday || 0), completedToday),
            insideYardCount: Math.max(Number(res.kpis.insideYardCount || 0), insideYardToday),
            pendingSlipsToday: Math.max(Number(res.kpis.pendingSlipsToday || 0), insideYardToday),
            totalNetKgToday: netKgToday > 0 ? netKgToday : Number(res.kpis.totalNetTonnesToday || 0) * 1000,
            totalNetQtlToday: Number(((netKgToday > 0 ? netKgToday : Number(res.kpis.totalNetTonnesToday || 0) * 1000) / 100).toFixed(2)),
          };
        } catch {}
      }

      setData(res);
      try {
        sessionStorage.setItem(DASHBOARD_CACHE_KEY, JSON.stringify(res));
      } catch {}
    } catch {
      // keep previous data on transient offline
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    loadDashboard();
  }, [loadDashboard]);

  // Instant refresh when real-time IN/OUT alert arrives via SSE
  useEffect(() => {
    if (alertCounter > 0) {
      loadDashboard(true);
    }
  }, [alertCounter, loadDashboard]);

  if (loading && !data) {
    return (
      <div className="space-y-3 animate-pulse">
        <div className="h-20 rounded-2xl bg-slate-900 border border-slate-800" />
        <div className="grid grid-cols-2 gap-3">
          <div className="h-24 rounded-2xl bg-slate-900 border border-slate-800" />
          <div className="h-24 rounded-2xl bg-slate-900 border border-slate-800" />
          <div className="h-24 rounded-2xl bg-slate-900 border border-slate-800" />
          <div className="h-24 rounded-2xl bg-slate-900 border border-slate-800" />
        </div>
      </div>
    );
  }

  const kpis = data?.kpis || {
    vehiclesTotalToday: 0,
    vehiclesInToday: 0,
    vehiclesOutToday: 0,
    completedSlipsToday: 0,
    pendingSlipsToday: 0,
    totalNetKgToday: 0,
    totalNetQtlToday: 0,
    totalNetTonnesToday: 0,
    insideYardCount: 0,
  };
  const displayNetQtl =
    kpis.totalNetQtlToday !== undefined
      ? Number(kpis.totalNetQtlToday).toFixed(2)
      : (Number(kpis.totalNetTonnesToday || 0) * 10).toFixed(2);
  const latestVeh = data?.latestVehicle;
  const hourly = Array.isArray(data?.hourlyTraffic) ? data.hourlyTraffic : [];
  const maxHr = Math.max(1, ...hourly.map((h: any) => (h.inCount || 0) + (h.outCount || 0)));

  return (
    <div className="space-y-4">
      {/* Header Row */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-base font-bold text-slate-100">Plant Overview</h1>
        </div>
        <button
          type="button"
          onClick={() => loadDashboard(true)}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-800 text-xs font-semibold text-slate-200"
        >
          <RefreshCw className={`h-3.5 w-3.5 text-amber-400 ${refreshing ? 'animate-spin' : ''}`} />
          <span>Refresh</span>
        </button>
      </div>

      {/* Live Gate / Platform 1 Banner */}
      <Link
        to="/mobile/gate"
        className="block p-3.5 rounded-2xl bg-gradient-to-br from-amber-500/20 via-amber-950/30 to-slate-900 border border-amber-500/40 shadow-md"
      >
        <div className="flex items-center justify-between">
          <div className="space-y-1 min-w-0">
            <span className="text-[11px] font-bold uppercase tracking-wider text-amber-400">
              Latest On-Site Activity
            </span>
            <div className="text-lg font-extrabold font-mono text-white truncate">
              {latestVeh?.vehicleRegNo || 'Waiting for vehicle'}
            </div>
            <div className="text-xs text-slate-300 truncate">
              {latestVeh
                ? `${latestVeh.source || 'Gate 1 Inbound Camera'} • ${new Date(latestVeh.timestamp).toLocaleTimeString()}`
                : 'No recent vehicle detected on-site'}
            </div>
          </div>
          <span className="px-2.5 py-1 rounded-lg bg-amber-500 text-slate-950 text-xs font-bold shrink-0">
            On-Site →
          </span>
        </div>
      </Link>

      {/* Colorful 2x2 KPI Grid */}
      <div className="grid grid-cols-2 gap-3">
        <div className="p-3.5 rounded-2xl bg-gradient-to-br from-emerald-500/20 via-emerald-950/40 to-slate-900 border border-emerald-500/40 space-y-1 shadow-sm">
          <div className="flex items-center justify-between text-xs font-semibold text-emerald-200">
            <span>Vehicles Today</span>
            <span className="p-1.5 rounded-lg bg-emerald-500/20">
              <Truck className="h-4 w-4 text-emerald-300" />
            </span>
          </div>
          <div className="text-2xl font-extrabold text-white">
            {kpis.vehiclesTotalToday ?? Math.max(kpis.vehiclesInToday || 0, kpis.vehiclesOutToday || 0)}
          </div>
          <div className="text-[11px] text-emerald-300/80">Total active today</div>
        </div>

        <div className="p-3.5 rounded-2xl bg-gradient-to-br from-amber-500/20 via-orange-950/40 to-slate-900 border border-amber-500/40 space-y-1 shadow-sm">
          <div className="flex items-center justify-between text-xs font-semibold text-amber-200">
            <span>Total Net Weight</span>
            <span className="p-1.5 rounded-lg bg-amber-500/20">
              <Scale className="h-4 w-4 text-amber-300" />
            </span>
          </div>
          <div className="text-2xl font-extrabold text-white">
            {displayNetQtl} <span className="text-xs font-semibold text-amber-300">Qtl</span>
          </div>
          <div className="text-[11px] text-amber-300/80">Today completed net</div>
        </div>

        <div className="p-3.5 rounded-2xl bg-gradient-to-br from-sky-500/20 via-blue-950/40 to-slate-900 border border-sky-500/40 space-y-1 shadow-sm">
          <div className="flex items-center justify-between text-xs font-semibold text-sky-200">
            <span>Completed Slips</span>
            <span className="p-1.5 rounded-lg bg-sky-500/20">
              <CheckCircle2 className="h-4 w-4 text-sky-300" />
            </span>
          </div>
          <div className="text-2xl font-extrabold text-white">{kpis.completedSlipsToday}</div>
          <div className="text-[11px] text-sky-300/80">2nd weight finalized</div>
        </div>

        <div className="p-3.5 rounded-2xl bg-gradient-to-br from-rose-500/20 via-purple-950/40 to-slate-900 border border-rose-500/40 space-y-1 shadow-sm">
          <div className="flex items-center justify-between text-xs font-semibold text-rose-200">
            <span>Inside Yard</span>
            <span className="p-1.5 rounded-lg bg-rose-500/20">
              <Clock className="h-4 w-4 text-rose-300" />
            </span>
          </div>
          <div className="text-2xl font-extrabold text-rose-300">{kpis.insideYardCount}</div>
          <div className="text-[11px] text-rose-200/80">Pending exit / tare</div>
        </div>
      </div>

      {/* Today Hourly Traffic Chart */}
      <div className="p-3.5 rounded-2xl bg-gradient-to-br from-indigo-500/10 via-slate-900 to-slate-900 border border-indigo-500/30 space-y-2.5">
        <div className="flex items-center justify-between text-xs font-bold text-slate-100">
          <span>Today Hourly Traffic</span>
          <span className="text-[11px] font-medium text-indigo-300">Vehicles / Hour</span>
        </div>
        {hourly.length > 0 ? (
          <div className="flex items-end gap-2 h-24 pt-2">
            {hourly.map((h: any) => {
              const total = (h.inCount || 0) + (h.outCount || 0);
              const pct = Math.max(14, Math.round((total / maxHr) * 100));
              return (
                <div key={h.hour} className="flex-1 flex flex-col items-center gap-1 min-w-0 h-full justify-end">
                  <span className="text-[10px] font-bold text-emerald-300">{total}</span>
                  <div
                    className="w-full max-w-[26px] rounded-t-md bg-gradient-to-t from-amber-500 via-sky-400 to-emerald-400 shadow-sm"
                    style={{ height: `${pct}%` }}
                    title={`${h.hour}: ${h.inCount} IN / ${h.outCount} OUT`}
                  />
                  <span className="text-[10px] text-slate-400 font-mono truncate">{h.hour.slice(0, 2)}h</span>
                </div>
              );
            })}
          </div>
        ) : (
          <p className="text-xs text-slate-400 py-4 text-center">No hourly traffic recorded yet today.</p>
        )}
      </div>
    </div>
  );
}

