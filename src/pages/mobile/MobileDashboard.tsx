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
  ArrowDownLeft,
  ArrowUpRight,
  ChevronRight,
} from 'lucide-react';

export default function MobileDashboard() {
  const { alertCounter } = useMobileApp();
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const loadDashboard = useCallback(async (quiet = false) => {
    try {
      if (!quiet) setLoading(true);
      setRefreshing(true);
      const res = await api.getMobileDashboard();
      setData(res);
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
    totalNetTonnesToday: 0,
    insideYardCount: 0,
  };
  const latestVeh = data?.latestVehicle;
  const hourly = Array.isArray(data?.hourlyTraffic) ? data.hourlyTraffic : [];
  const maxHr = Math.max(1, ...hourly.map((h: any) => (h.inCount || 0) + (h.outCount || 0)));

  return (
    <div className="space-y-4">
      {/* Header Row */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-base font-bold text-slate-100">Plant Overview</h1>
          <p className="text-xs text-slate-400">Real-time weighbridge &amp; gate summary</p>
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
        className="block p-3.5 rounded-2xl bg-gradient-to-br from-amber-500/15 to-slate-900 border border-amber-500/30"
      >
        <div className="flex items-center justify-between">
          <div className="space-y-1 min-w-0">
            <span className="text-[11px] font-bold uppercase tracking-wider text-amber-400">
              Latest Gate / Platform Activity
            </span>
            <div className="text-lg font-extrabold font-mono text-white truncate">
              {latestVeh?.vehicleRegNo || 'Waiting for vehicle'}
            </div>
            <div className="text-xs text-slate-300 truncate">
              {latestVeh
                ? `${latestVeh.source || 'Entry Gate Camera'} • ${new Date(latestVeh.timestamp).toLocaleTimeString()}`
                : 'No recent vehicle detected at gate'}
            </div>
          </div>
          <span className="px-2.5 py-1 rounded-lg bg-amber-500 text-slate-950 text-xs font-bold shrink-0">
            Gate →
          </span>
        </div>
      </Link>

      {/* 2x2 KPI Grid */}
      <div className="grid grid-cols-2 gap-3">
        <div className="p-3.5 rounded-2xl bg-slate-900 border border-slate-800 space-y-1">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Vehicles Today</span>
            <Truck className="h-4 w-4 text-emerald-400" />
          </div>
          <div className="text-xl font-extrabold text-white">
            {kpis.vehiclesTotalToday ?? (kpis.vehiclesInToday + kpis.vehiclesOutToday)}
          </div>
        </div>

        <div className="p-3.5 rounded-2xl bg-slate-900 border border-slate-800 space-y-1">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Total Net Weight</span>
            <Scale className="h-4 w-4 text-amber-400" />
          </div>
          <div className="text-xl font-extrabold text-white">
            {kpis.totalNetTonnesToday} <span className="text-xs font-semibold text-slate-400">MT</span>
          </div>
          <div className="text-[11px] text-slate-400">Today completed net</div>
        </div>

        <div className="p-3.5 rounded-2xl bg-slate-900 border border-slate-800 space-y-1">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Completed Slips</span>
            <CheckCircle2 className="h-4 w-4 text-sky-400" />
          </div>
          <div className="text-xl font-extrabold text-white">{kpis.completedSlipsToday}</div>
          <div className="text-[11px] text-slate-400">2nd weight finalized</div>
        </div>

        <div className="p-3.5 rounded-2xl bg-slate-900 border border-slate-800 space-y-1">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Inside Yard</span>
            <Clock className="h-4 w-4 text-rose-400" />
          </div>
          <div className="text-xl font-extrabold text-amber-400">{kpis.insideYardCount}</div>
          <div className="text-[11px] text-slate-400">Pending exit / tare</div>
        </div>
      </div>

      {/* Hourly Traffic Mini Chart */}
      {hourly.length > 0 && (
        <div className="p-3.5 rounded-2xl bg-slate-900 border border-slate-800 space-y-2.5">
          <div className="flex items-center justify-between text-xs font-bold">
            <span>Today Hourly Traffic</span>
            <span className="text-[11px] font-normal text-slate-400">IN + OUT</span>
          </div>
          <div className="flex items-end gap-2 h-20 pt-2">
            {hourly.map((h: any) => {
              const total = (h.inCount || 0) + (h.outCount || 0);
              const pct = Math.max(12, Math.round((total / maxHr) * 100));
              return (
                <div key={h.hour} className="flex-1 flex flex-col items-center gap-1 min-w-0">
                  <div
                    className="w-full max-w-[24px] rounded-t-md bg-gradient-to-t from-amber-500 to-emerald-400"
                    style={{ height: `${pct}%` }}
                    title={`${h.hour}: ${h.inCount} IN / ${h.outCount} OUT`}
                  />
                  <span className="text-[10px] text-slate-400 font-mono truncate">{h.hour.slice(0, 2)}h</span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Recent IN/OUT Movements */}
      <div className="p-3.5 rounded-2xl bg-slate-900 border border-slate-800 space-y-2.5">
        <div className="flex items-center justify-between">
          <span className="text-xs font-bold text-slate-200">Recent Vehicle Movements</span>
          <Link to="/mobile/alerts" className="text-xs font-semibold text-amber-400 inline-flex items-center">
            All Alerts <ChevronRight className="h-3.5 w-3.5" />
          </Link>
        </div>

        {Array.isArray(data?.recentAlerts) && data.recentAlerts.length > 0 ? (
          <div className="divide-y divide-slate-800">
            {data.recentAlerts.map((a: any) => (
              <div key={a.id} className="py-2.5 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2.5 min-w-0">
                  <span
                    className={`px-2 py-0.5 rounded-md text-[11px] font-bold inline-flex items-center gap-1 shrink-0 ${
                      a.direction === 'IN'
                        ? 'bg-emerald-500/15 text-emerald-400'
                        : 'bg-amber-500/15 text-amber-400'
                    }`}
                  >
                    {a.direction === 'IN' ? (
                      <ArrowDownLeft className="h-3 w-3" />
                    ) : (
                      <ArrowUpRight className="h-3 w-3" />
                    )}
                    {a.direction}
                  </span>
                  <div className="min-w-0">
                    <div className="text-xs font-bold font-mono text-white truncate">{a.vehicleRegNo}</div>
                    <div className="text-[11px] text-slate-400 truncate">{a.details || a.source}</div>
                  </div>
                </div>
                <span className="text-[11px] text-slate-400 font-mono shrink-0">
                  {new Date(a.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-xs text-slate-400 py-3 text-center">No IN/OUT movements recorded yet today.</p>
        )}
      </div>
    </div>
  );
}

