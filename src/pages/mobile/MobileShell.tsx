import React, { useEffect, useState, useCallback, useRef, createContext, useContext } from 'react';
import { Outlet, NavLink, Navigate, useNavigate } from 'react-router-dom';
import { useAuth } from '@/hooks/useAuth';
import { useCompany } from '@/contexts/CompanyContext';
import { isAdminMobileEligible } from '@/types/auth';
import { api } from '@/lib/api';

declare global {
  interface Window {
    DharaniNativeNotifier?: {
      hasNotificationPermission: () => boolean;
      requestNotificationPermission: () => void;
      showVehicleNotification: (alertId: string, title: string, body: string, direction: string) => void;
    };
  }
}
import {
  LayoutDashboard,
  Camera,
  FileText,
  LogOut,
  Download,
  ShieldAlert,
  Bell,
  X,
  ArrowDownLeft,
  ArrowUpRight,
} from 'lucide-react';
import { toast } from 'sonner';

export interface MobileLiveAlert {
  id: string;
  plantId: string;
  direction: 'IN' | 'OUT';
  vehicleRegNo: string;
  cameraId: string;
  source: string;
  weightKg: number | null;
  slipNumber: string | null;
  material: string;
  partyName: string;
  confidence: number;
  imageUrl: string;
  details: string;
  createdAt: string;
}

interface MobileContextValue {
  liveConnected: boolean;
  unreadCount: number;
  clearUnread: () => void;
  latestAlert: MobileLiveAlert | null;
  alertCounter: number;
  notificationPermission: NotificationPermission | 'unsupported';
  requestPushPermission: () => Promise<void>;
}

const MobileContext = createContext<MobileContextValue>({
  liveConnected: false,
  unreadCount: 0,
  clearUnread: () => {},
  latestAlert: null,
  alertCounter: 0,
  notificationPermission: 'default',
  requestPushPermission: async () => {},
});

export function useMobileApp() {
  return useContext(MobileContext);
}

export default function MobileShell() {
  const { user, role, token, isAuthenticated, isLoading, logout } = useAuth();
  const { company } = useCompany();
  const navigate = useNavigate();

  const [liveConnected, setLiveConnected] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [latestAlert, setLatestAlert] = useState<MobileLiveAlert | null>(null);
  const [bannerAlert, setBannerAlert] = useState<MobileLiveAlert | null>(null);
  const [alertCounter, setAlertCounter] = useState(0);
  const [installPrompt, setInstallPrompt] = useState<any>(null);
  const [notifPerm, setNotifPerm] = useState<NotificationPermission | 'unsupported'>(() => {
    if (typeof window === 'undefined') return 'unsupported';
    if (window.DharaniNativeNotifier) {
      return window.DharaniNativeNotifier.hasNotificationPermission() ? 'granted' : 'default';
    }
    return 'Notification' in window ? Notification.permission : 'unsupported';
  });
  const SEEN_IDS_STORAGE_KEY = 'dharani_mobile_seen_alert_ids_v1';
  const PLATE_COOLDOWN_STORAGE_KEY = 'dharani_mobile_plate_cooldown_v1';
  const PLATE_NOTIFY_COOLDOWN_MS = 10 * 60 * 1000;

  const loadPersistedSeenIds = (): Set<string> => {
    try {
      const raw = localStorage.getItem(SEEN_IDS_STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      if (Array.isArray(parsed)) return new Set(parsed.slice(-300));
    } catch {}
    return new Set();
  };

  const loadPlateCooldownMap = (): Record<string, number> => {
    try {
      const raw = localStorage.getItem(PLATE_COOLDOWN_STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {}
    return {};
  };

  const seenAlertIdsRef = useRef<Set<string>>(loadPersistedSeenIds());
  const hadPersistedHistoryRef = useRef<boolean>(seenAlertIdsRef.current.size > 0);
  const plateCooldownRef = useRef<Record<string, number>>(loadPlateCooldownMap());
  const alertsSeededRef = useRef(false);

  // Capture Android/Chrome PWA install prompt
  useEffect(() => {
    const onPrompt = (e: Event) => {
      e.preventDefault();
      setInstallPrompt(e);
    };
    window.addEventListener('beforeinstallprompt', onPrompt);
    return () => window.removeEventListener('beforeinstallprompt', onPrompt);
  }, []);

  const handleInstallPwa = async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    await installPrompt.userChoice.catch(() => {});
    setInstallPrompt(null);
  };

  const requestPushPermission = useCallback(async () => {
    if (typeof window !== 'undefined' && window.DharaniNativeNotifier) {
      window.DharaniNativeNotifier.requestNotificationPermission();
      setTimeout(() => {
        const granted = window.DharaniNativeNotifier?.hasNotificationPermission() ?? false;
        setNotifPerm(granted ? 'granted' : 'default');
        if (granted) {
          toast.success('Native Android vehicle alerts enabled!');
        }
      }, 600);
      return;
    }

    if (typeof window === 'undefined' || !('Notification' in window)) {
      toast.error('Browser notifications are not supported on this device.');
      return;
    }
    const perm = await Notification.requestPermission();
    setNotifPerm(perm);
    if (perm === 'granted') {
      toast.success('Real-time IN/OUT device alerts enabled!');
    } else {
      toast.warning('Notification permission denied in browser settings.');
    }
  }, []);

  const persistSeenAlertId = useCallback((id: string) => {
    seenAlertIdsRef.current.add(id);
    if (seenAlertIdsRef.current.size > 300) {
      const oldest = seenAlertIdsRef.current.values().next().value;
      if (oldest) seenAlertIdsRef.current.delete(oldest);
    }
    try {
      localStorage.setItem(SEEN_IDS_STORAGE_KEY, JSON.stringify(Array.from(seenAlertIdsRef.current).slice(-300)));
    } catch {}
  }, []);

  const deliverIncomingAlert = useCallback((alert: MobileLiveAlert) => {
    if (!alert?.id) return;
    if (seenAlertIdsRef.current.has(alert.id)) return;
    persistSeenAlertId(alert.id);

    // Suppress duplicate native popups for the same direction+plate burst within 10 mins (unless explicit Test Trigger)
    const isManualTest = String(alert.source || '').toLowerCase().includes('test trigger');
    const plateKey = `${alert.direction}:${String(alert.vehicleRegNo || '').replace(/\s+/g, '').toUpperCase()}`;
    const now = Date.now();
    const lastPlateTs = plateCooldownRef.current[plateKey] || 0;
    if (!isManualTest && lastPlateTs > 0 && now - lastPlateTs < PLATE_NOTIFY_COOLDOWN_MS) {
      return;
    }
    plateCooldownRef.current[plateKey] = now;
    try {
      // Prune expired keys and save
      const pruned: Record<string, number> = {};
      for (const [k, ts] of Object.entries(plateCooldownRef.current)) {
        if (now - ts < PLATE_NOTIFY_COOLDOWN_MS * 3) pruned[k] = ts;
      }
      plateCooldownRef.current = pruned;
      localStorage.setItem(PLATE_COOLDOWN_STORAGE_KEY, JSON.stringify(pruned));
    } catch {}

    setLatestAlert(alert);
    setBannerAlert(alert);
    setUnreadCount((prev) => prev + 1);
    setAlertCounter((prev) => prev + 1);

    // Vibrate mobile phone cleanly if supported
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(alert.direction === 'IN' ? [160, 80, 160] : [250]);
    }

    const title = `${alert.direction === 'IN' ? '🚚 VEHICLE IN' : '✅ VEHICLE OUT'} • ${alert.vehicleRegNo}`;
    const bodyParts = [
      alert.details || `${alert.vehicleRegNo} (${alert.source || 'Gate Monitor'})`,
      alert.weightKg != null ? `${Number(alert.weightKg).toLocaleString('en-IN')} kg` : null,
      alert.partyName || null,
    ].filter(Boolean);
    const body = bodyParts.join(' • ');

    // Prefer native Android notification bridge when running inside Capacitor APK
    if (typeof window !== 'undefined' && window.DharaniNativeNotifier) {
      const granted = window.DharaniNativeNotifier.hasNotificationPermission();
      setNotifPerm(granted ? 'granted' : 'default');
      if (granted) {
        window.DharaniNativeNotifier.showVehicleNotification(alert.id, title, body, alert.direction);
      }
      return;
    }

    // Fallback to OS / Service Worker notification in desktop or mobile browser
    if (typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'granted') {
      if (navigator.serviceWorker?.controller) {
        navigator.serviceWorker.ready.then((reg) => {
          reg.showNotification(title, {
            body,
            icon: '/logo-d-transparent.png',
            badge: '/logo-d-transparent.png',
            tag: alert.id,
            data: { url: '/mobile/alerts' },
          }).catch(() => {});
        });
      } else {
        new Notification(title, { body, icon: '/logo-d-transparent.png', tag: alert.id });
      }
    }
  }, [persistSeenAlertId]);

  // Connect Server-Sent Events stream for instant vehicle IN/OUT alerts
  useEffect(() => {
    if (!isAuthenticated || !token || !isAdminMobileEligible(user, role)) {
      setLiveConnected(false);
      return;
    }

    const sseUrl = `${api.getBaseUrl()}/mobile/events/stream?token=${encodeURIComponent(token)}`;
    const es = new EventSource(sseUrl);

    es.addEventListener('connected', () => {
      setLiveConnected(true);
    });

    es.addEventListener('vehicle_alert', (evt) => {
      try {
        const alert: MobileLiveAlert = JSON.parse((evt as MessageEvent).data);
        deliverIncomingAlert(alert);
      } catch {}
    });

    es.onerror = () => {
      setLiveConnected(false);
    };

    return () => {
      es.close();
      setLiveConnected(false);
    };
  }, [isAuthenticated, token, user, role, deliverIncomingAlert]);

  // Seed existing alerts without replaying history, then catch missed IN/OUT alerts on resume or SSE drop
  useEffect(() => {
    if (!isAuthenticated || !token || !isAdminMobileEligible(user, role)) {
      alertsSeededRef.current = false;
      return;
    }

    let cancelled = false;
    const syncAlerts = async () => {
      try {
        const res = await api.getMobileAlerts('ALL');
        if (cancelled || !Array.isArray(res?.alerts)) return;

        if (!alertsSeededRef.current) {
          alertsSeededRef.current = true;
          // On returning devices, surface fresh (<15m) alerts missed while app was sleeping/closed
          if (hadPersistedHistoryRef.current) {
            const cutoffMs = Date.now() - 15 * 60 * 1000;
            const missedFresh = res.alerts.filter((a) => {
              if (!a?.id || seenAlertIdsRef.current.has(a.id)) return false;
              const ts = new Date(a.createdAt || 0).getTime();
              return Number.isFinite(ts) && ts >= cutoffMs;
            });
            if (missedFresh.length > 0) {
              missedFresh.slice(0, 3).reverse().forEach((a) => deliverIncomingAlert(a));
            }
          }
          res.alerts.forEach((a) => {
            if (a?.id) persistSeenAlertId(a.id);
          });
          return;
        }

        const unseen = res.alerts.filter((a) => a?.id && !seenAlertIdsRef.current.has(a.id));
        if (unseen.length > 0) {
          // Deliver up to 3 most recent unseen events in chronological order
          unseen
            .slice(0, 3)
            .reverse()
            .forEach((a) => deliverIncomingAlert(a));
          // Mark any older overflow alerts seen to avoid stale flood
          unseen.slice(3).forEach((a) => a?.id && persistSeenAlertId(a.id));
        }
      } catch {
        // Ignore transient network errors on background sync
      }
    };

    syncAlerts();
    const pollTimer = setInterval(syncAlerts, 12000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        if (typeof window !== 'undefined' && window.DharaniNativeNotifier) {
          setNotifPerm(window.DharaniNativeNotifier.hasNotificationPermission() ? 'granted' : 'default');
        }
        syncAlerts();
      }
    };
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      cancelled = true;
      clearInterval(pollTimer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [isAuthenticated, token, user, role, deliverIncomingAlert, persistSeenAlertId]);

  // Auto-hide slide-down banner after 6.5 seconds
  useEffect(() => {
    if (!bannerAlert) return;
    const t = setTimeout(() => setBannerAlert(null), 6500);
    return () => clearTimeout(t);
  }, [bannerAlert]);

  if (isLoading) {
    return (
      <div className="min-h-screen bg-slate-950 text-slate-200 flex items-center justify-center text-sm">
        Loading Admin Mobile Console...
      </div>
    );
  }

  if (!isAuthenticated) {
    return <Navigate to="/mobile/login" replace />;
  }

  if (!isAdminMobileEligible(user, role)) {
    return (
      <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col items-center justify-center p-6 text-center space-y-4">
        <div className="p-3 rounded-full bg-rose-500/15 border border-rose-500/30">
          <ShieldAlert className="h-8 w-8 text-rose-400" />
        </div>
        <h2 className="text-lg font-bold">Admin-Only Mobile Console</h2>
        <p className="text-xs text-slate-400 max-w-xs">
          Your role ({role?.name || user?.roleName || 'Operator'}) does not have access to the executive mobile app.
        </p>
        <div className="flex gap-2">
          <button
            onClick={() => navigate('/', { replace: true })}
            className="px-4 py-2 rounded-xl bg-slate-800 text-xs font-semibold"
          >
            Go to Desktop Terminal
          </button>
          <button
            onClick={() => logout().then(() => navigate('/mobile/login', { replace: true }))}
            className="px-4 py-2 rounded-xl bg-amber-500 text-slate-950 text-xs font-bold"
          >
            Sign In as Admin
          </button>
        </div>
      </div>
    );
  }

  return (
    <MobileContext.Provider
      value={{
        liveConnected,
        unreadCount,
        clearUnread: () => setUnreadCount(0),
        latestAlert,
        alertCounter,
        notificationPermission: notifPerm,
        requestPushPermission,
      }}
    >
      <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col max-w-lg mx-auto border-x border-slate-900">
        {/* Sticky Top Header */}
        <header className="sticky top-0 z-30 bg-slate-900/95 backdrop-blur-md border-b border-slate-800 px-3.5 py-2.5 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-slate-950 border border-amber-500/30 flex items-center justify-center shrink-0 overflow-hidden">
              <img
                src="/logo-d-transparent.png"
                alt="Dharani Cotton Mills"
                className="w-6 h-6 object-contain"
                onError={(e) => { (e.currentTarget as HTMLImageElement).src = '/logo-icon.png'; }}
              />
            </div>
            <div className="min-w-0">
              <div className="text-xs font-bold text-slate-100 truncate">
                {company?.companyName || 'Dharani Cotton Mills'}
              </div>
              <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
                <span className={`w-1.5 h-1.5 rounded-full ${liveConnected ? 'bg-emerald-400 animate-pulse' : 'bg-amber-400'}`} />
                <span>Welcome</span>
                <span>•</span>
                <span className="text-amber-400 font-medium truncate">{user?.name || 'Admin'}</span>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => navigate('/mobile/alerts')}
              className="relative p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300"
              title="Vehicle Alerts"
              aria-label="Vehicle Alerts"
            >
              <Bell className="h-4 w-4" />
              {unreadCount > 0 && (
                <span className="absolute -top-1 -right-1 min-w-[16px] h-4 px-1 rounded-full bg-amber-500 text-slate-950 text-[10px] font-extrabold flex items-center justify-center">
                  {unreadCount > 99 ? '99+' : unreadCount}
                </span>
              )}
            </button>
            {installPrompt && (
              <button
                type="button"
                onClick={handleInstallPwa}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-amber-500 text-slate-950 text-[11px] font-bold"
                title="Install Mobile App"
              >
                <Download className="h-3.5 w-3.5" />
                <span>Install</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => logout().then(() => navigate('/mobile/login', { replace: true }))}
              className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300"
              title="Logout"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </header>

        {/* Real-Time Slide-Down IN/OUT Alert Banner */}
        {bannerAlert && (
          <div
            onClick={() => {
              setBannerAlert(null);
              navigate('/mobile/gate');
            }}
            className={`mx-3 mt-2.5 p-3 rounded-xl border shadow-lg cursor-pointer transition-all ${
              bannerAlert.direction === 'IN'
                ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-100'
                : 'bg-amber-500/15 border-amber-500/40 text-amber-100'
            }`}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-start gap-2 min-w-0">
                {bannerAlert.direction === 'IN' ? (
                  <ArrowDownLeft className="h-4 w-4 text-emerald-400 shrink-0 mt-0.5" />
                ) : (
                  <ArrowUpRight className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" />
                )}
                <div className="min-w-0">
                  <div className="text-[11px] font-bold uppercase tracking-wide flex items-center gap-2">
                    <span>{bannerAlert.direction === 'IN' ? 'VEHICLE IN' : 'VEHICLE OUT'}</span>
                    <span className="font-mono text-xs">{bannerAlert.vehicleRegNo}</span>
                  </div>
                  <p className="text-xs text-slate-200 truncate mt-0.5">{bannerAlert.details}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setBannerAlert(null);
                }}
                className="text-slate-400 hover:text-white p-0.5"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* Active Mobile Tab Content */}
        <main className="flex-1 p-3.5 pb-24 overflow-y-auto">
          <Outlet />
        </main>

        {/* Fixed 3-Tab Bottom Navigation (Alerts hidden per request) */}
        <nav className="fixed bottom-0 left-0 right-0 max-w-lg mx-auto z-30 bg-slate-900/95 backdrop-blur-md border-t border-slate-800 grid grid-cols-3 px-2 py-1.5">
          <NavLink
            to="/mobile"
            end
            className={({ isActive }) =>
              `flex flex-col items-center justify-center py-1.5 rounded-xl text-[11px] font-medium transition ${
                isActive ? 'bg-amber-500/15 text-amber-400 font-bold' : 'text-slate-400'
              }`
            }
          >
            <LayoutDashboard className="h-5 w-5 mb-0.5" />
            <span>Dashboard</span>
          </NavLink>

          <NavLink
            to="/mobile/gate"
            className={({ isActive }) =>
              `flex flex-col items-center justify-center py-1.5 rounded-xl text-[11px] font-medium transition ${
                isActive ? 'bg-amber-500/15 text-amber-400 font-bold' : 'text-slate-400'
              }`
            }
          >
            <Camera className="h-5 w-5 mb-0.5" />
            <span>On-Site</span>
          </NavLink>

          <NavLink
            to="/mobile/reports"
            className={({ isActive }) =>
              `flex flex-col items-center justify-center py-1.5 rounded-xl text-[11px] font-medium transition ${
                isActive ? 'bg-amber-500/15 text-amber-400 font-bold' : 'text-slate-400'
              }`
            }
          >
            <FileText className="h-5 w-5 mb-0.5" />
            <span>Reports</span>
          </NavLink>
        </nav>
      </div>
    </MobileContext.Provider>
  );
}

