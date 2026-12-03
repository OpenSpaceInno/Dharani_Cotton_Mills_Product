import React, { useEffect, useState, useCallback } from 'react';
import { api } from '@/lib/api';
import { useMobileApp } from './MobileShell';
import { Bell, BellRing, ArrowDownLeft, ArrowUpRight, RefreshCw } from 'lucide-react';

export default function MobileAlerts() {
  const { alertCounter, clearUnread, notificationPermission, requestPushPermission } = useMobileApp();
  const [filter, setFilter] = useState<'ALL' | 'IN' | 'OUT'>('ALL');
  const [alerts, setAlerts] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);

  const loadAlerts = useCallback(async () => {
    try {
      setLoading(true);
      const res = await api.getMobileAlerts(filter);
      setAlerts(res.alerts || []);
      clearUnread();
    } catch {
      // keep previous alerts
    } finally {
      setLoading(false);
    }
  }, [filter, clearUnread]);

  useEffect(() => {
    loadAlerts();
  }, [loadAlerts]);

  useEffect(() => {
    if (alertCounter > 0) loadAlerts();
  }, [alertCounter, loadAlerts]);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-base font-bold text-slate-100">Real-Time Alerts</h1>
          <p className="text-xs text-slate-400">Live vehicle entry &amp; exit notifications</p>
        </div>
        <button
          type="button"
          onClick={loadAlerts}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-800 text-xs font-semibold text-slate-200"
        >
          <RefreshCw className={`h-3.5 w-3.5 text-amber-400 ${loading ? 'animate-spin' : ''}`} />
          <span>Refresh</span>
        </button>
      </div>

      {/* Push Notification Status Card */}
      <div className="p-3.5 rounded-2xl bg-slate-900 border border-slate-800 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          {notificationPermission === 'granted' ? (
            <BellRing className="h-5 w-5 text-emerald-400 shrink-0" />
          ) : (
            <Bell className="h-5 w-5 text-amber-400 shrink-0" />
          )}
          <div className="min-w-0">
            <div className="text-xs font-bold text-white">Device Push Alerts</div>
            <div className="text-[11px] text-slate-400 truncate">
              {notificationPermission === 'granted'
                ? 'Active — phone notifies on vehicle IN & OUT'
                : 'Enable to receive OS alerts when vehicles arrive/leave'}
            </div>
          </div>
        </div>
        {notificationPermission !== 'granted' && notificationPermission !== 'unsupported' && (
          <button
            type="button"
            onClick={requestPushPermission}
            className="px-3 py-1.5 rounded-xl bg-amber-500 text-slate-950 text-xs font-bold shrink-0"
          >
            Enable
          </button>
        )}
      </div>

      {/* Filter Pills */}
      <div className="flex flex-wrap items-center gap-1.5">
        {(['ALL', 'IN', 'OUT'] as const).map((dir) => (
          <button
            key={dir}
            type="button"
            onClick={() => setFilter(dir)}
            className={`px-3 py-1.5 rounded-full text-xs font-semibold border transition ${
              filter === dir
                ? 'bg-amber-500 text-slate-950 border-amber-400'
                : 'bg-slate-900 text-slate-300 border-slate-800'
            }`}
          >
            {dir === 'ALL' ? 'All Alerts' : `Vehicle ${dir}`}
          </button>
        ))}
      </div>

      {/* Alert Stream */}
      <div className="space-y-2.5">
        {alerts.length === 0 ? (
          <div className="p-6 rounded-2xl bg-slate-900 border border-slate-800 text-center text-xs text-slate-400">
            {loading ? 'Loading alerts...' : 'No vehicle IN/OUT alerts recorded yet.'}
          </div>
        ) : (
          alerts.map((a) => (
            <div
              key={a.id}
              className="p-3.5 rounded-2xl bg-slate-900 border border-slate-800 flex items-start justify-between gap-3"
            >
              <div className="space-y-1 min-w-0">
                <div className="flex items-center gap-2">
                  <span
                    className={`px-2 py-0.5 rounded-md text-[10px] font-bold inline-flex items-center gap-1 ${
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
                    VEHICLE {a.direction}
                  </span>
                  <span className="text-sm font-extrabold font-mono text-white truncate">{a.vehicleRegNo}</span>
                </div>
                <div className="text-xs text-slate-300">{a.details || a.source}</div>
                <div className="text-[11px] text-slate-400 flex flex-wrap gap-x-2">
                  {a.weightKg !== null && a.weightKg !== undefined && <span>Weight: {a.weightKg} kg</span>}
                  {a.slipNumber && <span>Slip: {a.slipNumber}</span>}
                </div>
              </div>

              <div className="text-[11px] font-mono text-slate-400 shrink-0 text-right">
                <div>{new Date(a.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</div>
                <div className="text-[10px] text-slate-500">{new Date(a.createdAt).toLocaleDateString()}</div>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

