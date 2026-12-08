import React, { useEffect, useState, useCallback } from 'react';
import { api } from '@/lib/api';
import { getAuthToken } from '@/lib/authStorage';
import { useAuth } from '@/hooks/useAuth';
import { useMobileApp } from './MobileShell';
import {
  Camera,
  RefreshCw,
  ArrowDownLeft,
  ArrowUpRight,
  X,
  Image as ImageIcon,
} from 'lucide-react';

export default function MobileGateMonitor() {
  const { token } = useAuth();
  const { alertCounter } = useMobileApp();
  const [feed, setFeed] = useState<{ activeCameraId?: string; cameras: any[]; events: any[] }>({
    cameras: [],
    events: [],
  });
  const [selectedCamId, setSelectedCamId] = useState<string>('cam_gate_1');
  const [streamKey, setStreamKey] = useState<number>(() => Date.now());
  const [liveStreamOk, setLiveStreamOk] = useState<boolean>(false);
  const [streamFailed, setStreamFailed] = useState<boolean>(false);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [loadingCaptures, setLoadingCaptures] = useState<boolean>(false);
  const [previewItem, setPreviewItem] = useState<{ url: string; title: string; subtitle?: string } | null>(null);

  const loadGateFeed = useCallback(
    async (camId = selectedCamId, forceRefresh = false) => {
      try {
        setRefreshing(true);
        setLoadingCaptures(true);
        const res = await api.getMobileGateFeed(camId, forceRefresh);
        setFeed(res);
        if (res.cameras?.length > 0 && !res.cameras.some((c) => c.id === camId)) {
          const preferred = res.cameras.find((c) => c.id === 'cam_gate_1') || res.cameras[0];
          setSelectedCamId(preferred.id);
        }
      } catch {
        // keep existing
      } finally {
        setRefreshing(false);
        setLoadingCaptures(false);
      }
    },
    [selectedCamId]
  );

  useEffect(() => {
    loadGateFeed(selectedCamId, false);
    const intervalId = setInterval(() => {
      loadGateFeed(selectedCamId, true);
    }, 60000);
    return () => clearInterval(intervalId);
  }, [selectedCamId, loadGateFeed]);

  useEffect(() => {
    if (alertCounter > 0) {
      loadGateFeed(selectedCamId, true);
    }
  }, [alertCounter, selectedCamId, loadGateFeed]);

  const activeToken =
    token || getAuthToken() || '';
  const origin = api.getOrigin();

  const resolveMediaUrl = (u?: string) => {
    if (!u) return '';
    let full = u;
    if (!u.startsWith('http://') && !u.startsWith('https://') && !u.startsWith('data:')) {
      full = `${origin}${u.startsWith('/') ? u : `/${u}`}`;
    }
    if (full.includes('/api/') && activeToken && !full.includes('token=')) {
      full += `${full.includes('?') ? '&' : '?'}token=${encodeURIComponent(activeToken)}`;
    }
    return full;
  };

  const liveMjpegUrl = `${api.getBaseUrl()}/cameras/${encodeURIComponent(selectedCamId)}/stream.mjpeg?fps=3&stream=sub&t=${streamKey}${
    activeToken ? `&token=${encodeURIComponent(activeToken)}` : ''
  }`;

  const formatMobileCameraName = (cam?: { id?: string; name?: string }) => {
    const id = String(cam?.id || '').toLowerCase();
    const raw = String(cam?.name || '').trim();
    if (id === 'cam_gate_1' || /gate\s*1\s*inbound|entry\s*gate/i.test(raw)) {
      return 'Entry Gate Camera';
    }
    if (id === 'cam_scale_1' || /weighbridge\s*scale\s*overhead|platform\s*1/i.test(raw)) {
      return 'Weighbridge Platform 1';
    }
    return raw || 'Entry Gate Camera';
  };

  const selectedCameraObj = feed.cameras.find((c) => c.id === selectedCamId);
  const activeCameraName = formatMobileCameraName(selectedCameraObj || { id: selectedCamId });
  const latestCapture = feed.events.find((e) => e.imageUrl) || null;
  const latestVehicleEvent = feed.events[0] || null;
  const latestFallbackUrl = latestCapture?.imageUrl ? resolveMediaUrl(latestCapture.imageUrl) : '';

  const handleSelectCamera = (camId: string) => {
    setSelectedCamId(camId);
    setLiveStreamOk(false);
    setStreamFailed(false);
    setStreamKey(Date.now());
  };

  return (
    <div className="space-y-4">
      {/* Title + Refresh */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-base font-bold text-slate-100">Camera Feed</h1>
        </div>
        <button
          type="button"
          onClick={() => {
            setLiveStreamOk(false);
            setStreamFailed(false);
            setStreamKey(Date.now());
            loadGateFeed(selectedCamId, true);
          }}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-800 text-xs font-semibold text-slate-200"
        >
          <RefreshCw className={`h-3.5 w-3.5 text-emerald-400 ${refreshing ? 'animate-spin' : ''}`} />
          <span>Refresh</span>
        </button>
      </div>

      {/* Camera Selector Chips */}
      {feed.cameras.length > 0 && (
        <div className="flex gap-2 overflow-x-auto pb-1">
          {feed.cameras.map((cam) => (
            <button
              key={cam.id}
              type="button"
              onClick={() => handleSelectCamera(cam.id)}
              className={`px-3 py-1.5 rounded-xl text-xs font-semibold whitespace-nowrap border transition ${
                selectedCamId === cam.id
                  ? 'bg-amber-500 text-slate-950 border-amber-400'
                  : 'bg-slate-900 text-slate-300 border-slate-800'
              }`}
            >
              {formatMobileCameraName(cam)}
            </button>
          ))}
        </div>
      )}

      {/* Live Camera Viewport Card */}
      <div className="rounded-2xl overflow-hidden bg-slate-900 border border-slate-800">
        <div className="px-3.5 py-2.5 flex items-center justify-between border-b border-slate-800 text-xs">
          <div className="flex items-center gap-2 min-w-0">
            <Camera className="h-4 w-4 text-emerald-400 shrink-0" />
            <span className="font-semibold text-slate-200 truncate">{activeCameraName}</span>
          </div>
          <span
            className={`font-mono text-[11px] shrink-0 ${
              liveStreamOk ? 'text-emerald-400' : streamFailed ? 'text-slate-400' : 'text-amber-400'
            }`}
          >
            {liveStreamOk ? '● LIVE 3 FPS' : streamFailed ? '● CAMERA CAPTURE' : '● CONNECTING...'}
          </span>
        </div>

        <div className="relative aspect-video bg-black flex items-center justify-center">
          <img
            key={`${selectedCamId}-${streamKey}`}
            src={liveMjpegUrl}
            alt={activeCameraName}
            className={`w-full h-full object-contain ${liveStreamOk ? 'block' : 'hidden'}`}
            onLoad={() => {
              setLiveStreamOk(true);
              setStreamFailed(false);
            }}
            onError={() => {
              setLiveStreamOk(false);
              setStreamFailed(true);
            }}
            onClick={() =>
              setPreviewItem({
                url: liveMjpegUrl,
                title: activeCameraName,
                subtitle: 'Live Camera Stream',
              })
            }
          />

          {!liveStreamOk && latestFallbackUrl && (
            <img
              src={latestFallbackUrl}
              alt={latestCapture?.vehicleRegNo || activeCameraName}
              className="w-full h-full object-contain cursor-pointer"
              onClick={() =>
                setPreviewItem({
                  url: latestFallbackUrl,
                  title: latestCapture?.vehicleRegNo || activeCameraName,
                  subtitle: `${activeCameraName} • ${new Date(latestCapture.timestamp).toLocaleString()}`,
                })
              }
            />
          )}

          {!liveStreamOk && !latestFallbackUrl && (
            <div className="text-center p-4 space-y-1.5">
              <ImageIcon className="h-7 w-7 text-slate-600 mx-auto" />
              <div className="text-xs font-medium text-slate-400">
                {streamFailed ? 'Camera live stream offline' : 'Connecting to live camera stream...'}
              </div>
              <div className="text-[11px] text-slate-500">
                Tap any capture below to view saved FTP camera images.
              </div>
            </div>
          )}
        </div>

        {/* Active Vehicle Registration Bar */}
        <div className="px-3.5 py-3 bg-slate-950/70 border-t border-slate-800 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="text-[11px] text-slate-400 uppercase font-semibold">Latest Vehicle Number</div>
            <div className="text-base font-extrabold font-mono text-amber-400 truncate">
              {latestVehicleEvent?.vehicleRegNo || 'Waiting for vehicle'}
            </div>
          </div>
          {latestVehicleEvent?.direction && (
            <span
              className={`px-2 py-0.5 rounded-md text-[11px] font-bold inline-flex items-center shrink-0 ${
                latestVehicleEvent.direction === 'OUT'
                  ? 'bg-amber-500/15 text-amber-400'
                  : 'bg-emerald-500/15 text-emerald-400'
              }`}
            >
              {latestVehicleEvent.direction === 'OUT' ? (
                <ArrowUpRight className="h-3 w-3 mr-0.5" />
              ) : (
                <ArrowDownLeft className="h-3 w-3 mr-0.5" />
              )}
              {latestVehicleEvent.direction}
            </span>
          )}
        </div>
      </div>

      {/* Recent Gate & Platform Captures for Active Camera Tab */}
      <div className="p-3.5 rounded-2xl bg-slate-900 border border-slate-800 space-y-2.5">
        <div className="flex items-center justify-between">
          <div className="text-xs font-bold text-slate-200">Recent Gate &amp; Platform Captures</div>
          <span className="text-[11px] text-slate-400 truncate max-w-[140px]">{activeCameraName}</span>
        </div>

        {loadingCaptures && feed.events.length === 0 ? (
          <p className="text-xs text-slate-400 py-4 text-center">Loading FTP captures...</p>
        ) : feed.events.length === 0 ? (
          <p className="text-xs text-slate-400 py-4 text-center">No captures found for {activeCameraName}.</p>
        ) : (
          <div className="divide-y divide-slate-800">
            {feed.events.map((ev) => {
              const imgUrl = resolveMediaUrl(ev.imageUrl);
              return (
                <div
                  key={ev.id}
                  onClick={() =>
                    imgUrl &&
                    setPreviewItem({
                      url: imgUrl,
                      title: ev.vehicleRegNo,
                      subtitle: `${ev.source || activeCameraName} • ${new Date(ev.timestamp).toLocaleString()}`,
                    })
                  }
                  className={`py-2.5 flex items-center justify-between gap-2.5 ${imgUrl ? 'cursor-pointer active:opacity-80' : ''}`}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    {imgUrl ? (
                      <img
                        src={imgUrl}
                        alt={ev.vehicleRegNo}
                        className="w-14 h-10 rounded-lg object-cover border border-slate-700 shrink-0 bg-slate-950"
                      />
                    ) : (
                      <div className="w-14 h-10 rounded-lg bg-slate-800 flex items-center justify-center shrink-0">
                        <Camera className="h-4 w-4 text-slate-500" />
                      </div>
                    )}

                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs font-bold font-mono text-white truncate">{ev.vehicleRegNo}</span>
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10px] font-bold inline-flex items-center ${
                            ev.direction === 'IN'
                              ? 'bg-emerald-500/15 text-emerald-400'
                              : 'bg-amber-500/15 text-amber-400'
                          }`}
                        >
                          {ev.direction === 'IN' ? (
                            <ArrowDownLeft className="h-2.5 w-2.5 mr-0.5" />
                          ) : (
                            <ArrowUpRight className="h-2.5 w-2.5 mr-0.5" />
                          )}
                          {ev.direction}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-400 truncate">
                        {ev.source || activeCameraName}
                      </div>
                    </div>
                  </div>

                  <div className="text-right text-[11px] text-slate-400 font-mono shrink-0">
                    <div>{new Date(ev.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</div>
                    <div className="text-[10px] text-slate-500">{new Date(ev.timestamp).toLocaleDateString()}</div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Fullscreen FTP Capture Modal */}
      {previewItem && (
        <div
          className="fixed inset-0 z-50 bg-black/95 flex flex-col items-center justify-center p-4 gap-3"
          onClick={() => setPreviewItem(null)}
        >
          <button
            type="button"
            className="absolute top-4 right-4 p-2 rounded-full bg-slate-800 text-white"
            onClick={() => setPreviewItem(null)}
          >
            <X className="h-5 w-5" />
          </button>
          <img
            src={previewItem.url}
            alt={previewItem.title}
            className="max-w-full max-h-[78vh] rounded-xl object-contain border border-slate-800"
            onClick={(e) => e.stopPropagation()}
          />
          <div className="text-center space-y-0.5" onClick={(e) => e.stopPropagation()}>
            <div className="text-sm font-bold font-mono text-amber-400">{previewItem.title}</div>
            {previewItem.subtitle && <div className="text-xs text-slate-400">{previewItem.subtitle}</div>}
          </div>
        </div>
      )}
    </div>
  );
}
