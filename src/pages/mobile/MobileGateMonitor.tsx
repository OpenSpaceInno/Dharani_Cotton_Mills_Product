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
  Image as ImageIcon,
  AlertTriangle,
  ZoomIn,
} from 'lucide-react';
import MobileImageZoomModal, { MobileZoomPreviewItem } from '@/components/mobile/MobileImageZoomModal';

export default function MobileGateMonitor() {
  const { token } = useAuth();
  const { alertCounter } = useMobileApp();
  const [feed, setFeed] = useState<{
    activeCameraId?: string;
    cameras: any[];
    events: any[];
    allEvents?: any[];
    latestValidVehicle?: any;
  }>({
    cameras: [],
    events: [],
    allEvents: [],
    latestValidVehicle: null,
  });
  const [selectedCamId, setSelectedCamId] = useState<string>('cam_gate_1');
  const [captureScope, setCaptureScope] = useState<'all' | 'camera'>('all');
  const [plateFilter, setPlateFilter] = useState<'all' | 'valid'>('all');
  const [streamKey, setStreamKey] = useState<number>(() => Date.now());
  const [liveStreamOk, setLiveStreamOk] = useState<boolean>(false);
  const [streamFailed, setStreamFailed] = useState<boolean>(false);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [loadingCaptures, setLoadingCaptures] = useState<boolean>(false);
  const [previewItem, setPreviewItem] = useState<MobileZoomPreviewItem | null>(null);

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
  const baseCaptures = captureScope === 'all' && Array.isArray(feed.allEvents) && feed.allEvents.length > 0
    ? feed.allEvents
    : feed.events;
  const visibleCaptures = plateFilter === 'valid'
    ? baseCaptures.filter((e) => e.plateCaptured !== false)
    : baseCaptures;
  const latestCapture = visibleCaptures.find((e) => e.imageUrl) || baseCaptures.find((e) => e.imageUrl) || null;
  const latestVehicleEvent =
    feed.latestValidVehicle ||
    baseCaptures.find((e) => e.plateCaptured !== false) ||
    baseCaptures[0] ||
    null;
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
            <div className="text-[11px] text-slate-400 uppercase font-semibold">Latest Vehicle Number (All FTPs)</div>
            <div className={`text-base font-extrabold font-mono truncate ${latestVehicleEvent?.plateCaptured === false ? 'text-amber-300' : 'text-amber-400'}`}>
              {latestVehicleEvent?.vehicleRegNo || 'Waiting for vehicle'}
            </div>
            {latestVehicleEvent?.source && (
              <div className="text-[11px] text-slate-400 truncate mt-0.5">
                {latestVehicleEvent.source} • {new Date(latestVehicleEvent.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
              </div>
            )}
          </div>
          {latestVehicleEvent?.direction && latestVehicleEvent?.plateCaptured !== false && (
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

      {/* Recent Gate & Platform Captures Across All FTPs */}
      <div className="p-3.5 rounded-2xl bg-slate-900 border border-slate-800 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="text-xs font-bold text-slate-200">Recent Gate &amp; Platform Captures</div>
          <span className="text-[11px] text-slate-400 truncate max-w-[140px]">
            {captureScope === 'all' ? 'All FTP Cameras' : activeCameraName}
          </span>
        </div>

        {/* Scope & Plate Clarity Filters */}
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setCaptureScope('all')}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border ${
                captureScope === 'all'
                  ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                  : 'bg-slate-950 text-slate-400 border-slate-800'
              }`}
            >
              All FTPs
            </button>
            <button
              type="button"
              onClick={() => setCaptureScope('camera')}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border ${
                captureScope === 'camera'
                  ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                  : 'bg-slate-950 text-slate-400 border-slate-800'
              }`}
            >
              Selected Camera
            </button>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setPlateFilter('all')}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border ${
                plateFilter === 'all'
                  ? 'bg-amber-500 text-slate-950 border-amber-400'
                  : 'bg-slate-950 text-slate-400 border-slate-800'
              }`}
            >
              All Images
            </button>
            <button
              type="button"
              onClick={() => setPlateFilter('valid')}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border ${
                plateFilter === 'valid'
                  ? 'bg-amber-500 text-slate-950 border-amber-400'
                  : 'bg-slate-950 text-slate-400 border-slate-800'
              }`}
            >
              Valid Plates Only
            </button>
          </div>
        </div>

        {loadingCaptures && visibleCaptures.length === 0 ? (
          <p className="text-xs text-slate-400 py-4 text-center">Loading FTP captures...</p>
        ) : visibleCaptures.length === 0 ? (
          <p className="text-xs text-slate-400 py-4 text-center">
            {plateFilter === 'valid'
              ? 'No captures with clearly recognized vehicle numbers yet.'
              : `No captures found for ${captureScope === 'all' ? 'FTP cameras' : activeCameraName}.`}
          </p>
        ) : (
          <div className="divide-y divide-slate-800">
            {visibleCaptures.map((ev) => {
              const imgUrl = resolveMediaUrl(ev.imageUrl);
              const isUnclear = ev.plateCaptured === false;
              const zoomWarning = isUnclear
                ? ev.plateStatusMessage || 'Vehicle number is not clearly visible in this capture'
                : undefined;
              return (
                <div
                  key={ev.id}
                  onClick={() =>
                    imgUrl &&
                    setPreviewItem({
                      url: imgUrl,
                      title: ev.vehicleRegNo,
                      warningText: zoomWarning,
                      subtitle: `${ev.source || activeCameraName} • ${new Date(ev.timestamp).toLocaleString()}`,
                    })
                  }
                  className={`py-2.5 flex items-center justify-between gap-2.5 ${imgUrl ? 'cursor-pointer active:opacity-80' : ''}`}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    {imgUrl ? (
                      <div className="relative w-16 h-11 rounded-lg overflow-hidden border border-slate-700 shrink-0 bg-slate-950">
                        <img
                          src={imgUrl}
                          alt={ev.vehicleRegNo}
                          className="w-full h-full object-cover"
                        />
                        <span className="absolute bottom-0.5 right-0.5 p-0.5 rounded bg-black/70 text-amber-300">
                          <ZoomIn className="h-2.5 w-2.5" />
                        </span>
                      </div>
                    ) : (
                      <div className="w-16 h-11 rounded-lg bg-slate-800 flex items-center justify-center shrink-0">
                        <Camera className="h-4 w-4 text-slate-500" />
                      </div>
                    )}

                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {isUnclear ? (
                          <span className="inline-flex items-center gap-1 text-[11px] font-bold text-amber-300">
                            <AlertTriangle className="h-3 w-3 shrink-0" />
                            <span>Number Not Clearly Visible</span>
                          </span>
                        ) : (
                          <>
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
                          </>
                        )}
                      </div>
                      <div className="text-[11px] text-slate-400 truncate">
                        {ev.source || activeCameraName}
                      </div>
                      {isUnclear && (
                        <div className="text-[10px] text-amber-200/80 truncate">
                          Number not properly captured — tap image to zoom
                        </div>
                      )}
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

      {/* Fullscreen Pinch/Button Zoom Capture Modal */}
      <MobileImageZoomModal item={previewItem} onClose={() => setPreviewItem(null)} />
    </div>
  );
}
