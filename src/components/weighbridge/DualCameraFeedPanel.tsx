import React, { useState, useEffect, useRef, useImperativeHandle, forwardRef, useCallback } from 'react';
import { Camera, RefreshCw, CheckCircle2, Eye, Scan, Maximize2, Play, Activity, Sparkles } from 'lucide-react';
import Hls from 'hls.js';
import { Evidence } from '@/types/weighbridge';
import { api } from '@/lib/api';
import { getAuthToken } from '@/lib/authStorage';
import { startSubstreamFrameLoop } from '@/lib/substreamPoller';
import { useAuth } from '@/contexts/AuthContext';
import { useWeighbridgeSimulatedFeeds } from './useWeighbridgeSimulatedFeeds';

export interface DualCameraFeedPanelHandle {
  captureAllSnapshots: (metadata?: { weight?: number; vehicleNo?: string; transactionNo?: number }) => Promise<Array<{
    camId: string;
    camName: string;
    angle: 'front' | 'side' | 'rear';
    dataUrl: string;
  }>>;
  captureSingleSnapshot: (screenIndex: number, metadata?: { weight?: number; vehicleNo?: string; transactionNo?: number }) => Promise<{
    camId: string;
    camName: string;
    angle: 'front' | 'side' | 'rear';
    dataUrl: string;
  } | null>;
  fetchDetectedPlate: () => string;
}

interface CameraConfig {
  id: string;
  name: string;
  angle: 'front' | 'side' | 'rear';
  ip: string;
  port: string;
  user: string;
  pass: string;
  hlsUrl: string;
  status: 'connected' | 'connecting' | 'standby';
  plateSample: string;
}

export interface DualCameraFeedPanelProps {
  evidenceList: Evidence[];
  onTakeSnapshot?: (angle: 'front' | 'side' | 'rear') => void;
  onPlateDetected?: (plate: string) => void;
  currentWeight?: number;
  vehicleRegNo?: string;
  transactionNo?: number;
  companyName?: string;
  weighbridgeLicense?: string;
  snapshotsOnly?: boolean;
}

export const DualCameraFeedPanel = forwardRef<DualCameraFeedPanelHandle, DualCameraFeedPanelProps>(({
  evidenceList,
  onTakeSnapshot,
  onPlateDetected,
  currentWeight = 0,
  vehicleRegNo = '',
  transactionNo = 0,
  companyName = 'DHARANI COTTON MILLS / APARNA RMC',
  weighbridgeLicense = 'WB/2026/RMC-449',
  snapshotsOnly = false,
}, ref) => {
  const { token: authToken } = useAuth();
  const [mjpegCacheBust, setMjpegCacheBust] = useState<number>(() => Date.now());
  const [cameras, setCameras] = useState<CameraConfig[]>([
    {
      id: 'cam_gate_1',
      name: 'Camera 1 (Front ANPR)',
      angle: 'front',
      ip: '192.168.0.101',
      port: '554',
      user: 'admin',
      pass: '••••••••',
      hlsUrl: '/hls/cam1/index.m3u8',
      status: 'connecting',
      plateSample: '',
    },
    {
      id: 'cam_scale_1',
      name: 'Camera 2 (Deck & Scale)',
      angle: 'side',
      ip: '192.168.0.102',
      port: '554',
      user: 'admin',
      pass: '••••••••',
      hlsUrl: '/hls/cam2/index.m3u8',
      status: 'connecting',
      plateSample: '',
    },
    {
      id: 'cam_gate_3',
      name: 'Camera 3 (Platform 2)',
      angle: 'rear',
      ip: '192.168.10.203',
      port: '554',
      user: 'admin',
      pass: '••••••••',
      hlsUrl: '/hls/cam3/index.m3u8',
      status: 'connecting',
      plateSample: '',
    },
  ]);

  const [availableCameras, setAvailableCameras] = useState<any[]>([]);

  // Helper to ensure standard HLS playlist path (converts to relative same-origin /hls/... to avoid CORS/port issues)
  const normalizeHlsStreamUrl = (url?: string, defaultSlug = 'cam1') => {
    let u = (url || '').trim();
    while (u.endsWith('/')) u = u.slice(0, -1);
    
    if (u.includes('localhost:8888/')) {
      const slug = u.split('localhost:8888/')[1].replace(/\/+$/, '').replace(/\/index\.m3u8$/, '');
      return `/hls/${slug}/index.m3u8`;
    }
    if (!u) {
      return `/hls/${defaultSlug}/index.m3u8`;
    }
    if (u.startsWith('cam')) {
      return `/hls/${u}/index.m3u8`;
    }
    if (!u.endsWith('.m3u8')) {
      return `${u}/index.m3u8`;
    }
    return u;
  };

  const getCameraSlug = (devId = '', name = '', defaultIndex = 0) => {
    const d = devId.toLowerCase();
    const n = name.toLowerCase();
    if (d.includes('3') || d.includes('gate_3') || n.includes('camera 3') || n.includes('platform 2') || d.includes('rear') || n.includes('rear')) return 'cam3';
    if (d.includes('scale') || d.includes('2') || d.includes('gate_2') || d.includes('gate_4') || n.includes('camera 2') || n.includes('overhead')) return 'cam2';
    if (d.includes('1') || d.includes('gate_1') || n.includes('camera 1') || n.includes('anpr') || n.includes('front')) return 'cam1';
    return `cam${defaultIndex + 1}`;
  };

  // Switch camera for a specific screen slot
  const handleSelectCamera = (screenIdx: number, selectedDevId: string) => {
    const targetCam = availableCameras.find(c => (c.device_id || c.id) === selectedDevId);
    if (!targetCam) return;

    setCameras(prev => {
      const next = [...prev];
      const slug = getCameraSlug(targetCam.device_id || targetCam.id || '', targetCam.name || '', screenIdx);
      
      next[screenIdx] = {
        ...next[screenIdx],
        id: targetCam.device_id || targetCam.id,
        name: targetCam.name || `Camera ${screenIdx + 1}`,
        ip: targetCam.ip_address || '',
        hlsUrl: normalizeHlsStreamUrl(targetCam.hls_proxy_url || slug, slug),
        status: 'connecting',
      };
      return next;
    });
  };

  // Load configured cameras from Database and stay in sync with Device Config
  useEffect(() => {
    let active = true;
    const loadDbCameras = async () => {
      try {
        const dbCams = await api.getCameras();
        if (!active || !Array.isArray(dbCams) || dbCams.length === 0) return;
        setAvailableCameras(dbCams);

        // Find primary ANPR / Front camera (Gate 1 Entry)
        const primaryCam = dbCams.find((c: any) => 
          c.device_id === 'cam_gate_1' || 
          c.name?.toLowerCase().includes('camera 1') || 
          c.name?.toLowerCase().includes('gate 1') || 
          c.name?.toLowerCase().includes('entry') ||
          c.name?.toLowerCase().includes('front')
        ) || dbCams[0];

        // Find secondary Overview / Scale camera
        const secondaryCam = dbCams.find((c: any) => 
          (c.device_id === 'cam_scale_1' || 
           c.name?.toLowerCase().includes('camera 2') || 
           c.name?.toLowerCase().includes('scale') || 
           c.name?.toLowerCase().includes('overhead') ||
           c.device_id === 'cam_gate_4' || 
           c.device_id === 'cam_gate_2') &&
          (c.device_id || c.id) !== (primaryCam?.device_id || primaryCam?.id)
        ) || dbCams.find((c: any) => (c.device_id || c.id) !== (primaryCam?.device_id || primaryCam?.id)) || dbCams[1] || primaryCam;

        // Find 3rd camera (Platform 2 / Rear)
        const tertiaryCam = dbCams.find((c: any) => 
          (c.device_id === 'cam_gate_3' || 
           c.name?.toLowerCase().includes('camera 3') || 
           c.name?.toLowerCase().includes('platform 2') ||
           c.name?.toLowerCase().includes('rear') ||
           c.name?.toLowerCase().includes('gate 3')) &&
          (c.device_id || c.id) !== (primaryCam?.device_id || primaryCam?.id) &&
          (c.device_id || c.id) !== (secondaryCam?.device_id || secondaryCam?.id)
        ) || dbCams.find((c: any) => (c.device_id || c.id) !== (primaryCam?.device_id || primaryCam?.id) && (c.device_id || c.id) !== (secondaryCam?.device_id || secondaryCam?.id)) || dbCams[2] || primaryCam;

        setCameras([
          {
            id: primaryCam?.device_id || primaryCam?.id || 'cam_gate_1',
            name: primaryCam?.name || 'Camera 1 (Front ANPR)',
            angle: 'front',
            ip: primaryCam?.ip_address || '192.168.10.201',
            port: String(primaryCam?.rtsp_port || 554),
            user: primaryCam?.rtsp_username || 'admin',
            pass: '••••••••',
            hlsUrl: normalizeHlsStreamUrl(primaryCam?.hls_proxy_url || 'cam1', 'cam1'),
            status: 'connecting',
            plateSample: '',
          },
          {
            id: secondaryCam?.device_id || secondaryCam?.id || 'cam_scale_1',
            name: secondaryCam?.name || 'Camera 2 (Deck & Scale)',
            angle: 'side',
            ip: secondaryCam?.ip_address || '192.168.10.202',
            port: String(secondaryCam?.rtsp_port || 554),
            user: secondaryCam?.rtsp_username || 'admin',
            pass: '••••••••',
            hlsUrl: normalizeHlsStreamUrl(secondaryCam?.hls_proxy_url || 'cam2', 'cam2'),
            status: 'connecting',
            plateSample: '',
          },
          {
            id: tertiaryCam?.device_id || tertiaryCam?.id || 'cam_gate_3',
            name: tertiaryCam?.name || 'Camera 3 (Platform 2)',
            angle: 'rear',
            ip: tertiaryCam?.ip_address || '192.168.10.203',
            port: String(tertiaryCam?.rtsp_port || 554),
            user: tertiaryCam?.rtsp_username || 'admin',
            pass: '••••••••',
            hlsUrl: normalizeHlsStreamUrl(tertiaryCam?.hls_proxy_url || 'cam3', 'cam3'),
            status: 'connecting',
            plateSample: '',
          },
        ]);
      } catch (err) {}
    };

    loadDbCameras();

    let channel: BroadcastChannel | null = null;
    try {
      channel = new BroadcastChannel('rmc_camera_sync');
      channel.onmessage = () => {
        if (active) loadDbCameras();
      };
    } catch (e) {}

    const handleWindowSync = () => {
      if (active) loadDbCameras();
    };
    window.addEventListener('rmc_camera_sync', handleWindowSync);

    return () => {
      active = false;
      if (channel) channel.close();
      window.removeEventListener('rmc_camera_sync', handleWindowSync);
    };
  }, []);

  const [streamStatuses, setStreamStatuses] = useState<Record<number, 'connected' | 'connecting' | 'standby'>>({
    0: 'connecting',
    1: 'connecting',
    2: 'connecting',
  });
  const [mjpegEnabled, setMjpegEnabled] = useState<Record<number, boolean>>({ 0: true, 1: true, 2: true });
  const [mjpegLoaded, setMjpegLoaded] = useState<Record<number, boolean>>({});
  const [frameUrls, setFrameUrls] = useState<Record<number, string>>({});

  const [activePreview, setActivePreview] = useState<string | null>(null);

  // Video & FFmpeg MJPEG image refs for all configured cameras (dedicated simVideoRefs prevents srcObject colliding with HLS MediaSource)
  const videoRefs = useRef<(HTMLVideoElement | null)[]>([]);
  const simVideoRefs = useRef<(HTMLVideoElement | null)[]>([]);
  const imgRefs = useRef<(HTMLImageElement | null)[]>([]);
  const hlsInstances = useRef<(Hls | null)[]>([]);
  const reconnectTimers = useRef<(any)[]>([]);
  const camerasRef = useRef(cameras);
  camerasRef.current = cameras;

  // Live Canvas-to-Video Streaming for all 3 Viewports
  const { startFeed, stopFeed } = useWeighbridgeSimulatedFeeds({
    videoRefs: simVideoRefs,
    vehicleRegNo,
    currentWeight,
    transactionNo,
    companyName,
  });

  // Connect HLS stream for a given camera index
  const initHls = useCallback((index: number, urlOverride?: string) => {
    const video = videoRefs.current[index];
    if (!video) return;

    if (reconnectTimers.current[index]) {
      clearTimeout(reconnectTimers.current[index]);
      reconnectTimers.current[index] = null;
    }

    if (hlsInstances.current[index]) {
      try {
        hlsInstances.current[index]?.destroy();
      } catch (e) {}
      hlsInstances.current[index] = null;
    }

    video.muted = true;
    video.defaultMuted = true;
    video.setAttribute('muted', '');
    video.setAttribute('playsinline', '');
    video.playsInline = true;
    video.autoplay = true;

    setStreamStatuses(prev => {
      if (prev[index] === 'connecting') return prev;
      return { ...prev, [index]: 'connecting' };
    });

    const defaultSlug = index === 0 ? 'cam1' : (index === 1 ? 'cam2' : 'cam3');
    const streamUrl = urlOverride || camerasRef.current[index]?.hlsUrl || `/hls/${defaultSlug}/index.m3u8`;
    const targetUrl = normalizeHlsStreamUrl(streamUrl, defaultSlug);

    const scheduleReconnect = (delayMs = 3000) => {
      if (reconnectTimers.current[index]) clearTimeout(reconnectTimers.current[index]);
      reconnectTimers.current[index] = setTimeout(() => {
        console.log(`[Weighbridge Cam ${index + 1}] 🔄 Auto-reconnecting live stream...`);
        initHls(index, streamUrl);
      }, delayMs);
    };

    if (Hls.isSupported()) {
      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: true,
        backBufferLength: 30,
        maxBufferLength: 30,
        maxMaxBufferLength: 60,
        manifestLoadingTimeOut: 3000,
        manifestLoadingMaxRetry: 1,
        manifestLoadingRetryDelay: 1000,
        levelLoadingTimeOut: 3000,
        fragLoadingTimeOut: 3000,
      });

      hlsInstances.current[index] = hls;
      hls.loadSource(targetUrl);
      hls.attachMedia(video);

      let decodeWatchdog: any = null;
      const markHlsFrameReady = () => {
        if (video.videoWidth > 0 && video.readyState >= 2) {
          if (decodeWatchdog) {
            clearTimeout(decodeWatchdog);
            decodeWatchdog = null;
          }
          stopFeed(index);
          setStreamStatuses(prev => prev[index] === 'connected' ? prev : ({ ...prev, [index]: 'connected' }));
        }
      };

      const switchToMjpegOrFallback = async () => {
        if (decodeWatchdog) {
          clearTimeout(decodeWatchdog);
          decodeWatchdog = null;
        }
        const camId = camerasRef.current[index]?.id || defaultSlug;
        try {
          const activeToken = authToken || getAuthToken();
          const probeRes = await fetch(`/api/cameras/${encodeURIComponent(camId)}/snapshot?probe=1`, {
            headers: activeToken ? { Authorization: `Bearer ${activeToken}` } : undefined,
          });
          if (probeRes.ok) {
            if (hlsInstances.current[index]) {
              try {
                hlsInstances.current[index]?.destroy();
              } catch {}
              hlsInstances.current[index] = null;
            }
            setMjpegLoaded(prev => ({ ...prev, [index]: false }));
            setMjpegCacheBust(Date.now());
            setMjpegEnabled(prev => ({ ...prev, [index]: true }));
            return;
          }
        } catch {
          // Fall back to simulated canvas stream if camera unreachable
        }
        startFeed(index);
        scheduleReconnect(8000);
      };

      video.onloadeddata = markHlsFrameReady;
      video.onplaying = markHlsFrameReady;

      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        video.muted = true;
        video.play().catch(e => console.warn('Autoplay error:', e));
        markHlsFrameReady();
        if (!decodeWatchdog) {
          decodeWatchdog = setTimeout(() => {
            if (hlsInstances.current[index] !== hls) return;
            if (video.videoWidth === 0) {
              switchToMjpegOrFallback();
            }
          }, 4500);
        }
      });

      hls.on(Hls.Events.FRAG_LOADED, () => {
        markHlsFrameReady();
      });

      hls.on(Hls.Events.ERROR, async (_event, data) => {
        if (data.fatal) {
          await switchToMjpegOrFallback();
        }
      });
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = targetUrl;
      video.addEventListener('loadedmetadata', () => {
        video.muted = true;
        video.play().catch(() => {});
        setStreamStatuses(prev => ({ ...prev, [index]: 'connected' }));
      });
      video.addEventListener('error', () => {
        scheduleReconnect(3000);
      });
    }
  }, [authToken]);

  const startFeedRef = useRef(startFeed);
  startFeedRef.current = startFeed;
  const stopFeedRef = useRef(stopFeed);
  stopFeedRef.current = stopFeed;

  // Mount & initialize all 3 camera sub-streams via 3 FPS hub-backed snapshot loop (zero stuck HTTP sockets)
  useEffect(() => {
    setMjpegEnabled({ 0: true, 1: true, 2: true });
    setMjpegLoaded({});
    setFrameUrls({});

    const stopPollers: Array<() => void> = [];
    cameras.forEach((cam, idx) => {
      startFeedRef.current(idx);
      const stop = startSubstreamFrameLoop({
        cameraId: cam.id,
        fps: 3,
        stream: 'sub',
        token: authToken,
        onFrame: (url) => {
          setFrameUrls((prev) => ({ ...prev, [idx]: url }));
          setMjpegLoaded((prev) => (prev[idx] ? prev : { ...prev, [idx]: true }));
          stopFeedRef.current(idx);
          setStreamStatuses((prev) => (prev[idx] === 'connected' ? prev : { ...prev, [idx]: 'connected' }));
        },
        onError: () => {
          setMjpegLoaded((prev) => (prev[idx] === false ? prev : { ...prev, [idx]: false }));
          setStreamStatuses((prev) => (prev[idx] === 'connecting' ? prev : { ...prev, [idx]: 'connecting' }));
          startFeedRef.current(idx);
        },
      });
      stopPollers.push(stop);
    });

    return () => {
      stopPollers.forEach((stop) => stop());
      cameras.forEach((_, idx) => {
        if (reconnectTimers.current[idx]) {
          clearTimeout(reconnectTimers.current[idx]);
          reconnectTimers.current[idx] = null;
        }
        if (hlsInstances.current[idx]) {
          try {
            hlsInstances.current[idx]?.destroy();
          } catch (e) {}
          hlsInstances.current[idx] = null;
        }
      });
      setFrameUrls({});
    };
  }, [cameras, authToken, mjpegCacheBust]);

  // Helper to fetch a live camera JPEG frame from backend FFmpeg RTSP capture
  const fetchLiveRtspSnapshotImage = useCallback(async (camId: string): Promise<HTMLImageElement | null> => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const activeTok = getAuthToken();
      const res = await fetch(`/api/cameras/${encodeURIComponent(camId)}/snapshot?fresh=1`, {
        signal: controller.signal,
        headers: activeTok ? { Authorization: `Bearer ${activeTok}` } : undefined,
      });
      clearTimeout(timer);
      if (!res.ok) return null;

      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      return await new Promise<HTMLImageElement | null>((resolve) => {
        const img = new Image();
        img.onload = () => {
          URL.revokeObjectURL(objectUrl);
          resolve(img);
        };
        img.onerror = () => {
          URL.revokeObjectURL(objectUrl);
          resolve(null);
        };
        img.src = objectUrl;
      });
    } catch {
      return null;
    }
  }, []);

  // Frame capture implementation with live FFmpeg RTSP fallback + industrial metrology watermark stamp
  const captureFrame = useCallback(async (
    screenIndex: number,
    metadata?: { weight?: number; vehicleNo?: string; transactionNo?: number }
  ): Promise<string | null> => {
    const cam = cameras[screenIndex] || cameras[0];
    const video = videoRefs.current[screenIndex];
    const simVideo = simVideoRefs.current[screenIndex];
    const mjpegImg = imgRefs.current[screenIndex];

    const targetW = 1280;
    const targetH = 720;
    const exportCanvas = document.createElement('canvas');
    exportCanvas.width = targetW;
    exportCanvas.height = targetH;
    const ctx = exportCanvas.getContext('2d');
    if (!ctx) return null;

    let drawn = false;

    if (mjpegEnabled[screenIndex] && mjpegImg && mjpegImg.complete && mjpegImg.naturalWidth > 0) {
      try {
        ctx.drawImage(mjpegImg, 0, 0, targetW, targetH);
        drawn = true;
      } catch {
        drawn = false;
      }
    }

    if (!drawn && streamStatuses[screenIndex] === 'connected' && video && video.readyState >= 2 && video.videoWidth > 0) {
      try {
        ctx.drawImage(video, 0, 0, targetW, targetH);
        drawn = true;
      } catch {
        drawn = false;
      }
    }

    if (!drawn && cam?.id) {
      const freshRtspImg = await fetchLiveRtspSnapshotImage(cam.id);
      if (freshRtspImg) {
        try {
          ctx.drawImage(freshRtspImg, 0, 0, targetW, targetH);
          drawn = true;
        } catch {
          drawn = false;
        }
      }
    }

    if (!drawn && simVideo && simVideo.readyState >= 2 && simVideo.videoWidth > 0) {
      try {
        ctx.drawImage(simVideo, 0, 0, targetW, targetH);
        drawn = true;
      } catch (e) {
        drawn = false;
      }
    }

    if (!drawn) {
      // Clean modern industrial background if camera stream frame not available
      const grad = ctx.createLinearGradient(0, 0, 0, targetH);
      grad.addColorStop(0, '#0f172a');
      grad.addColorStop(1, '#020617');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, targetW, targetH);

      // Grid watermark lines
      ctx.strokeStyle = '#1e293b';
      ctx.lineWidth = 1;
      for (let x = 0; x < targetW; x += 60) {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, targetH);
        ctx.stroke();
      }
      for (let y = 0; y < targetH; y += 40) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(targetW, y);
        ctx.stroke();
      }

      ctx.fillStyle = '#38bdf8';
      ctx.font = 'bold 24px monospace';
      ctx.textAlign = 'center';
      ctx.fillText(`${cam.name.toUpperCase()} - LIVE SURVEILLANCE FEED`, targetW / 2, targetH / 2 - 20);
      ctx.fillStyle = '#94a3b8';
      ctx.font = '16px monospace';
      ctx.fillText(`RTSP PROTOCOL: ${cam.ip}:554 | HLS 1080P REALTIME`, targetW / 2, targetH / 2 + 15);
    }

    // ====== INDUSTRIAL LEGAL METROLOGY WATERMARK STAMP ======
    const effectiveWeight = metadata?.weight !== undefined ? metadata.weight : currentWeight;
    const effectiveVehicle = metadata?.vehicleNo || vehicleRegNo || cam.plateSample;
    const effectiveTx = metadata?.transactionNo !== undefined ? metadata.transactionNo : transactionNo;
    const now = new Date();
    const timestampStr = now.toLocaleDateString('en-GB') + ' ' + now.toLocaleTimeString('en-GB', { hour12: false });

    // Top Header Banner
    ctx.fillStyle = 'rgba(15, 23, 42, 0.88)';
    ctx.fillRect(0, 0, targetW, 46);
    ctx.fillStyle = '#2563eb';
    ctx.fillRect(0, 44, targetW, 2);

    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 16px sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(companyName.toUpperCase(), 20, 23);

    ctx.fillStyle = '#94a3b8';
    ctx.font = '12px monospace';
    ctx.textAlign = 'right';
    ctx.fillText(`LEGAL METROLOGY SCALE LIC: ${weighbridgeLicense}`, targetW - 20, 23);

    // Bottom Detailed Metrics Banner
    ctx.fillStyle = 'rgba(15, 23, 42, 0.92)';
    ctx.fillRect(0, targetH - 58, targetW, 58);
    ctx.fillStyle = '#2563eb';
    ctx.fillRect(0, targetH - 58, targetW, 2);

    // Metric 1: Transaction & Timestamp
    ctx.fillStyle = '#38bdf8';
    ctx.font = 'bold 15px monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(`TX #${String(effectiveTx).padStart(5, '0')}  |  ${timestampStr}`, 20, targetH - 38);

    ctx.fillStyle = '#94a3b8';
    ctx.font = '11px sans-serif';
    ctx.fillText(`CAMERA: ${cam.name} (${cam.angle.toUpperCase()})  ·  IP: ${cam.ip}`, 20, targetH - 18);

    // Metric 2: Vehicle & Verified Scale Weight
    ctx.fillStyle = '#facc15';
    ctx.font = 'bold 16px monospace';
    ctx.textAlign = 'right';
    ctx.fillText(`VEH: ${effectiveVehicle}`, targetW - 20, targetH - 38);

    ctx.fillStyle = '#4ade80';
    ctx.font = 'bold 15px monospace';
    ctx.fillText(`LATCHED SCALE WT: ${effectiveWeight.toLocaleString()} KG`, targetW - 20, targetH - 18);

    return exportCanvas.toDataURL('image/jpeg', 0.90);
  }, [cameras, companyName, currentWeight, transactionNo, vehicleRegNo, weighbridgeLicense, mjpegEnabled, streamStatuses, fetchLiveRtspSnapshotImage]);

  // Imperative handle for parent to capture snapshots or get detected plate
  useImperativeHandle(ref, () => ({
    captureAllSnapshots: async (metadata) => {
      const results = await Promise.all(
        cameras.map(async (cam, i) => {
          const dataUrl = await captureFrame(i, metadata);
          if (!dataUrl) return null;
          return {
            camId: cam.id,
            camName: cam.name,
            angle: cam.angle,
            dataUrl,
          };
        })
      );
      return results.filter(Boolean) as Array<{
        camId: string;
        camName: string;
        angle: 'front' | 'side' | 'rear';
        dataUrl: string;
      }>;
    },
    captureSingleSnapshot: async (screenIndex: number, metadata) => {
      if (screenIndex < 0 || screenIndex >= cameras.length) return null;
      const dataUrl = await captureFrame(screenIndex, metadata);
      if (!dataUrl) return null;
      return {
        camId: cameras[screenIndex].id,
        camName: cameras[screenIndex].name,
        angle: cameras[screenIndex].angle,
        dataUrl,
      };
    },
    fetchDetectedPlate: () => {
      return cameras[0]?.plateSample || '';
    },
  }), [cameras, captureFrame]);

  // Extract per-camera evidence thumbnails strictly by angle (front=Cam 1, side=Cam 2, rear=Cam 3)
  const snap1 = evidenceList.find(e => e.angle === 'front')?.url;
  const snap2 = evidenceList.find(e => e.angle === 'side')?.url;
  const snap3 = evidenceList.find(e => e.angle === 'rear')?.url;

  const snapshotSlots = [
    { label: 'Camera 1 Snap', shortLabel: 'Camera 1', url: snap1, angle: 'front' as const, screenIdx: 0 },
    { label: 'Camera 2 Snap', shortLabel: 'Camera 2', url: snap2, angle: 'side' as const, screenIdx: 1 },
    { label: 'Camera 3 Snap', shortLabel: 'Camera 3', url: snap3, angle: 'rear' as const, screenIdx: 2 },
  ];

  return (
    <div className={snapshotsOnly ? 'flex flex-col gap-2' : 'flex gap-3 h-full'}>
      {/* Active Snapshot Strip / Stack */}
      <div className={snapshotsOnly ? 'bg-card border border-border rounded-xl p-2.5 shadow-xs space-y-2' : 'flex flex-col gap-2.5 w-28 shrink-0'}>
        <div className="text-[11px] font-bold text-muted-foreground uppercase tracking-wider flex items-center justify-between px-0.5">
          <span className="flex items-center gap-1.5">
            <Camera className="w-3.5 h-3.5 text-primary" />
            <span>Active Snapshots</span>
          </span>
          {snapshotsOnly && (
            <span className="text-[10px] font-mono text-emerald-600 dark:text-emerald-400">
              Click Camera 1–3 to capture
            </span>
          )}
        </div>
        <div className={snapshotsOnly ? 'grid grid-cols-3 gap-2' : 'flex flex-col gap-2.5 flex-1'}>
          {snapshotSlots.map((slot, idx) => (
            <div
              key={idx}
              className={`${snapshotsOnly ? 'aspect-[16/10]' : 'flex-1 min-h-[96px]'} border-2 border-dashed border-border rounded-lg bg-muted/20 hover:bg-muted/40 hover:border-primary/50 flex flex-col items-center justify-center relative overflow-hidden group cursor-pointer transition-all shadow-2xs`}
              onClick={() => {
                if (slot.url) {
                  setActivePreview(slot.url);
                } else if (onTakeSnapshot) {
                  onTakeSnapshot(slot.angle);
                }
              }}
              title={slot.url ? `Click to view ${slot.label}` : `Click to capture ${slot.label}`}
            >
              {slot.url ? (
                <>
                  <img
                    src={slot.url}
                    alt={slot.label}
                    className="w-full h-full object-cover transition-transform duration-200 group-hover:scale-105"
                  />
                  <span className="absolute bottom-0 inset-x-0 bg-background/90 backdrop-blur-xs text-[9px] text-foreground text-center py-0.5 font-mono flex items-center justify-center gap-1 border-t border-border">
                    <CheckCircle2 className="w-2.5 h-2.5 text-emerald-500" />
                    {slot.shortLabel}
                  </span>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (onTakeSnapshot) onTakeSnapshot(slot.angle);
                    }}
                    className="absolute top-1 right-1 p-1 bg-background/85 hover:bg-primary text-foreground hover:text-primary-foreground rounded-md opacity-0 group-hover:opacity-100 transition-all shadow-xs"
                    title={`Retake ${slot.shortLabel} snapshot`}
                  >
                    <RefreshCw className="w-3 h-3" />
                  </button>
                </>
              ) : (
                <div className="flex flex-col items-center p-1.5 text-muted-foreground group-hover:text-primary transition-colors text-center">
                  <Camera className="w-4 h-4 mb-1 opacity-60 group-hover:scale-110 transition-transform" />
                  <span className="text-[10px] font-semibold leading-tight">
                    {slot.shortLabel}
                  </span>
                  <span className="text-[8px] text-muted-foreground/80 mt-0.5 font-mono">
                    Click to Snap
                  </span>
                </div>
              )}
            </div>
          ))}
        </div>
      </div>

      {/* Live Video Feeds (Kept active offscreen when snapshotsOnly so Camera 1/2/3 & Get Weight F3 always capture live vehicle frames) */}
      <div className={snapshotsOnly ? 'fixed -left-[9999px] top-0 w-[640px] h-[360px] opacity-0 pointer-events-none overflow-hidden' : 'flex flex-col gap-3 flex-1 min-w-[300px] overflow-y-auto max-h-[calc(100vh-220px)] pr-1'}>
        {cameras.map((cam, idx) => (
          <div
            key={cam.id}
            className="border border-border rounded-xl bg-card overflow-hidden shadow-xs flex flex-col"
          >
            {/* Header: Camera Name + Live Status */}
            <div className="bg-muted/50 px-3 py-1.5 flex items-center justify-between text-xs font-semibold text-foreground border-b border-border">
              <div className="flex items-center gap-2">
                <Camera className="w-3.5 h-3.5 text-primary" />
                {availableCameras.length > 0 ? (
                  <select
                    value={cam.id}
                    onChange={(e) => handleSelectCamera(idx, e.target.value)}
                    className="bg-card text-foreground text-xs font-semibold rounded px-1.5 py-0.5 border border-border/80 hover:border-primary focus:outline-hidden cursor-pointer"
                    title="Select camera feed for this viewport"
                  >
                    {availableCameras.map(c => (
                      <option key={c.device_id || c.id} value={c.device_id || c.id} className="bg-card text-foreground">
                        {c.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className="font-semibold">{cam.name}</span>
                )}
              </div>
              <div className="flex items-center gap-1.5 text-[11px] font-mono">
                <span className="flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400 font-semibold">
                  <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                  <span>Sub · 3 FPS</span>
                </span>
              </div>
            </div>

            {/* Viewport Screen */}
            <div className="relative aspect-[16/10] bg-neutral-950 flex items-center justify-center overflow-hidden">
              {/* Simulated Fallback Stream (visible while connecting or offline; kept rendered without display:none) */}
              <video
                ref={el => { simVideoRefs.current[idx] = el; }}
                className={`absolute inset-0 w-full h-full object-cover transition-opacity duration-200 ${streamStatuses[idx] === 'connected' ? 'opacity-0 pointer-events-none z-0' : 'opacity-100 z-10'}`}
                playsInline
                muted
                autoPlay
              />

              {/* Live HLS Video */}
              {!mjpegEnabled[idx] && (
                <video
                  ref={el => { videoRefs.current[idx] = el; }}
                  className={`absolute inset-0 w-full h-full object-cover transition-opacity duration-200 ${streamStatuses[idx] === 'connected' ? 'opacity-100 z-10' : 'opacity-0 pointer-events-none z-0'}`}
                  playsInline
                  muted
                  autoPlay
                />
              )}

              {/* Live 3 FPS FFmpeg Sub-Stream Display */}
              {mjpegEnabled[idx] && frameUrls[idx] && (
                <img
                  ref={el => { imgRefs.current[idx] = el; }}
                  src={frameUrls[idx]}
                  alt={cam.name}
                  className={`absolute inset-0 w-full h-full object-cover transition-opacity duration-200 ${mjpegLoaded[idx] ? 'opacity-100 z-10' : 'opacity-0 pointer-events-none z-0'}`}
                />
              )}

              {/* Grid overlay for alignment */}
              <div className="absolute inset-0 bg-[linear-gradient(to_right,#ffffff08_1px,transparent_1px),linear-gradient(to_bottom,#ffffff08_1px,transparent_1px)] bg-[size:2rem_2rem] pointer-events-none z-10" />

              {/* Top HUD Badges */}
              <div className="absolute top-2 left-2 z-20 font-mono text-[10px] text-white/90 bg-neutral-900/80 backdrop-blur-xs px-2 py-0.5 rounded-md border border-white/10 flex items-center gap-1.5 shadow-xs">
                <span className="font-bold text-sky-400">CAM 0{idx + 1}</span>
                <span className="text-neutral-500">•</span>
                <span>3 FPS</span>
                <span className="text-neutral-500">•</span>
                <span>SUB</span>
              </div>



              {/* Camera 1 ANPR Interactive Tag & Auto-Fetch Button */}
              {idx === 0 && (
                <div className="absolute bottom-2 left-2 z-20 flex items-center gap-2">
                  {vehicleRegNo || cam.plateSample ? (
                    <button
                      type="button"
                      onClick={() => {
                        const detected = cam.plateSample || vehicleRegNo;
                        if (detected && onPlateDetected) onPlateDetected(detected);
                      }}
                      className="bg-emerald-600 hover:bg-emerald-500 text-white border border-emerald-400/50 px-2.5 py-1 rounded-md shadow-sm transition-all active:scale-95 flex items-center gap-1.5 text-xs font-mono font-bold"
                      title="Click to apply detected plate to Vehicle No"
                    >
                      <Scan className="w-3.5 h-3.5 text-white animate-pulse" />
                      <span>ANPR: {vehicleRegNo || cam.plateSample}</span>
                      <span className="text-[10px] bg-white/20 px-1 py-0.2 rounded uppercase">Apply</span>
                    </button>
                  ) : (
                    <div
                      className="bg-neutral-900/80 text-white/70 border border-white/10 px-2.5 py-1 rounded-md shadow-sm flex items-center gap-1.5 text-xs font-mono"
                      title="ANPR Camera Active - Waiting for vehicle"
                    >
                      <Scan className="w-3.5 h-3.5 text-white/50" />
                      <span>ANPR: Standby</span>
                    </div>
                  )}
                </div>
              )}

              {/* Manual Snap quick button on viewport */}
              <button
                type="button"
                onClick={() => {
                  if (onTakeSnapshot) onTakeSnapshot(cam.angle);
                }}
                className="absolute bottom-2 right-2 z-20 bg-neutral-900/80 hover:bg-primary text-white px-2.5 py-1 rounded-md text-[11px] font-mono flex items-center gap-1.5 border border-white/10 transition-colors shadow-xs"
                title={`Capture ${cam.name} Snapshot`}
              >
                <Camera className="w-3.5 h-3.5" />
                <span>Snap</span>
              </button>
            </div>
          </div>
        ))}
      </div>

      {/* Snapshot Fullscreen Preview Modal */}
      {activePreview && (
        <div
          className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4 backdrop-blur-sm"
          onClick={() => setActivePreview(null)}
        >
          <div className="relative max-w-4xl max-h-[90vh] bg-card border border-border rounded-xl overflow-hidden shadow-2xl">
            <div className="bg-muted px-4 py-2.5 flex items-center justify-between text-xs font-semibold text-foreground border-b border-border">
              <span className="font-bold flex items-center gap-2">
                <Camera className="w-4 h-4 text-primary" />
                <span>Captured Evidence Snapshot (Legal Metrology Format)</span>
              </span>
              <button
                type="button"
                onClick={() => setActivePreview(null)}
                className="text-muted-foreground hover:text-foreground px-2.5 py-1 rounded-md text-xs bg-muted/80 hover:bg-muted font-medium transition-colors"
              >
                Close (ESC)
              </button>
            </div>
            <div className="p-3 bg-neutral-950 flex items-center justify-center">
              <img
                src={activePreview}
                alt="Captured Snapshot Preview"
                className="max-h-[75vh] w-auto object-contain rounded-lg"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
});

DualCameraFeedPanel.displayName = 'DualCameraFeedPanel';

export default DualCameraFeedPanel;
