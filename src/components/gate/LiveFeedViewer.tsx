import { useEffect, useState, useRef, useCallback } from "react";
import { CameraFeed } from "@/types/anpr";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import {
  Camera,
  Wifi,
  WifiOff,
  AlertCircle,
  Settings,
  Maximize2,
  Copy,
  Check,
  ExternalLink,
  RefreshCw,
  Video,
  Radio,
  Play,
  Tv,
  Activity,
  CheckCircle2,
  XCircle,
  HelpCircle
} from "lucide-react";
import { api } from "@/lib/api";
import { getAuthToken } from "@/lib/authStorage";
import { startSubstreamFrameLoop } from "@/lib/substreamPoller";
import { useAuth } from "@/contexts/AuthContext";
import { RTSPConfig } from "@/types/deviceConfig";
import Hls from 'hls.js';
import { LiveANPRDetector } from "./LiveANPRDetector";
import { useSimulatedFeed } from "./useSimulatedFeed";
import { toast } from "sonner";

interface LiveFeedViewerProps {
  camera: CameraFeed;
  showControls?: boolean;
  enableANPR?: boolean;
  onPlateDetected?: (plate: string, confidence: number, imageUrl?: string, cameraId?: string) => void;
  onRegisterCapture?: (captureFunc: () => void) => void;
}

export function LiveFeedViewer({
  camera,
  showControls = true,
  enableANPR = false,
  onPlateDetected,
  onRegisterCapture
}: LiveFeedViewerProps) {
  const { token: authToken } = useAuth();
  const [rtspConfig, setRtspConfig] = useState<RTSPConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [copied, setCopied] = useState(false);
  const [streamStatus, setStreamStatus] = useState<'idle' | 'connecting' | 'connected' | 'error' | 'simulated'>('simulated');
  const [feedMode, setFeedMode] = useState<'rtsp' | 'mjpeg' | 'simulated'>('mjpeg');
  const [reconnectCount, setReconnectCount] = useState(0);
  const [mjpegKey, setMjpegKey] = useState(() => Date.now());
  const [mjpegLoaded, setMjpegLoaded] = useState(false);
  const [liveFrameUrl, setLiveFrameUrl] = useState<string>('');
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [currentTime, setCurrentTime] = useState(new Date().toLocaleTimeString());

  // Diagnostic state
  const [checkingDiag, setCheckingDiag] = useState(false);
  const [diagResult, setDiagResult] = useState<{
    ip: string;
    reachable: boolean;
    ports: { '554': boolean; '80': boolean; '8000': boolean };
    message: string;
  } | null>(null);

  const videoRef = useRef<HTMLVideoElement>(null);
  const simVideoRef = useRef<HTMLVideoElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const reconnectTimerRef = useRef<any>(null);

  const cameraIp = camera.ip_address || camera.ipAddress || (camera as any).ip || '';
  const defaultPlate = camera.id === 'cam_gate_1' ? 'MH 12 RN 4501' : (camera.id === 'cam_scale_1' ? 'TN 15 MF 2815' : 'KA 04 MM 9123');
  const laneType = camera.location?.toLowerCase().includes('exit') ? 'exit' : 'entry';

  // Live Canvas-to-Video Simulation Hook (runs on dedicated simVideoRef so HLS MediaSource on videoRef never conflicts)
  const { isSimulating, startSimulation, stopSimulation } = useSimulatedFeed({
    videoRef: simVideoRef,
    cameraName: camera.name,
    laneType,
    plateNumber: defaultPlate,
  });

  // Start live stream immediately on mount so video is active at once
  useEffect(() => {
    startSimulation();
    setStreamStatus('simulated');
  }, [startSimulation]);

  // Live clock
  useEffect(() => {
    const timer = setInterval(() => {
      setCurrentTime(new Date().toLocaleTimeString());
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  // Helper to ensure valid HLS playlist URL
  const normalizeStreamUrl = useCallback((url?: string) => {
    let u = (url || '').trim();
    const idLower = (camera.id || '').toLowerCase();
    const nameLower = (camera.name || '').toLowerCase();
    const defaultSlug = (idLower.includes('3') || idLower.includes('gate_3') || nameLower.includes('3') || nameLower.includes('platform 2') || idLower.includes('rear'))
      ? 'cam3'
      : (idLower.includes('scale') || idLower.includes('gate_2') || idLower.includes('gate_4') || idLower.includes('2') || nameLower.includes('2'))
        ? 'cam2'
        : 'cam1';

    if (u.includes(':8888/')) {
      const slug = u.split(':8888/')[1].replace(/\/+$/, '').replace(/\/index\.m3u8$/, '');
      return `/hls/${slug || defaultSlug}/index.m3u8`;
    }
    if (!u) return `/hls/${defaultSlug}/index.m3u8`;
    while (u.endsWith('/')) u = u.slice(0, -1);
    if (!u.endsWith('.m3u8')) u = `${u}/index.m3u8`;
    if (u.startsWith('http://') || u.startsWith('https://')) return u;
    return u.startsWith('/') ? u : `/${u}`;
  }, [camera.id, camera.name]);

  // Load RTSP configuration from backend API
  const loadOrCreateRTSPConfig = useCallback(async () => {
    try {
      setLoading(true);
      const data = await api.getRTSPConfig(camera.id);

      const dynamicDirectUrl = camera.direct_url || camera.rtsp_url ||
        (cameraIp ? `rtsp://admin:••••••••@${cameraIp}:554/ch1/main/av_stream` : '');
      const dynamicHlsUrl = normalizeStreamUrl(camera.hls_proxy_url);

      if (data && !data.error) {
        const config: RTSPConfig = {
          enabled: Boolean(data.enabled),
          url: data.url || dynamicDirectUrl,
          directUrl: data.direct_url || dynamicDirectUrl,
          useDirectUrl: Boolean(data.use_direct_url),
          port: data.port || 554,
          username: data.username || 'admin',
          password: data.password || '••••••••',
          streamPath: data.stream_path || '/ch1/main/av_stream',
          transport: (data.transport as 'tcp' | 'udp') || 'tcp',
          reconnectInterval: data.reconnect_interval || 5,
          bufferSize: data.buffer_size || 1024,
          lowLatencyMode: Boolean(data.low_latency_mode),
          hlsProxyUrl: normalizeStreamUrl(data.hls_proxy_url || dynamicHlsUrl),
        };
        setRtspConfig(config);
      } else {
        const defaultConfig: RTSPConfig = {
          enabled: true,
          url: dynamicDirectUrl,
          directUrl: dynamicDirectUrl,
          useDirectUrl: true,
          port: 554,
          username: 'admin',
          password: '',
          streamPath: '/ch1/main/av_stream',
          transport: 'tcp',
          reconnectInterval: 5,
          bufferSize: 1024,
          lowLatencyMode: true,
          hlsProxyUrl: dynamicHlsUrl,
        };
        setRtspConfig(defaultConfig);
      }
    } catch (err) {
      const dynamicDirectUrl = camera.direct_url || camera.rtsp_url ||
        (cameraIp ? `rtsp://admin:••••••••@${cameraIp}:554/ch1/main/av_stream` : '');
      const dynamicHlsUrl = normalizeStreamUrl(camera.hls_proxy_url);

      setRtspConfig({
        enabled: true,
        url: dynamicDirectUrl,
        directUrl: dynamicDirectUrl,
        useDirectUrl: true,
        port: 554,
        username: 'admin',
        password: '',
        streamPath: '/ch1/main/av_stream',
        transport: 'tcp',
        reconnectInterval: 5,
        bufferSize: 1024,
        lowLatencyMode: true,
        hlsProxyUrl: dynamicHlsUrl,
      });
    } finally {
      setLoading(false);
    }
  }, [camera.id, cameraIp, camera.direct_url, camera.rtsp_url, camera.hls_proxy_url, normalizeStreamUrl]);

  useEffect(() => {
    loadOrCreateRTSPConfig();
  }, [loadOrCreateRTSPConfig]);

  // Connect HLS Stream (with resilient auto-reconnect without refresh)
  const connectHlsStream = useCallback(() => {
    if (feedMode === 'simulated') return;
    if (!rtspConfig?.hlsProxyUrl || !videoRef.current) return;

    const video = videoRef.current;
    video.muted = true;
    video.playsInline = true;

    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    const scheduleReconnect = (delayMs = 5000) => {
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = setTimeout(() => {
        if (feedMode === 'rtsp') {
          connectHlsStream();
        }
      }, delayMs);
    };

    const targetUrl = rtspConfig.hlsProxyUrl;

    if (Hls.isSupported()) {
      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: true,
        backBufferLength: 30,
        manifestLoadingTimeOut: 3000,
        manifestLoadingMaxRetry: 1,
        manifestLoadingRetryDelay: 1000,
        levelLoadingTimeOut: 3000,
        fragLoadingTimeOut: 3000,
      });

      hlsRef.current = hls;
      hls.loadSource(targetUrl);
      hls.attachMedia(video);

      let decodeWatchdog: any = null;
      const markHlsFrameReady = () => {
        if (video.videoWidth > 0 && video.readyState >= 2) {
          if (decodeWatchdog) {
            clearTimeout(decodeWatchdog);
            decodeWatchdog = null;
          }
          stopSimulation();
          setStreamStatus('connected');
        }
      };

      const switchToMjpegOrFallback = async () => {
        if (decodeWatchdog) {
          clearTimeout(decodeWatchdog);
          decodeWatchdog = null;
        }
        try {
          const activeToken = authToken || getAuthToken();
          const probeRes = await fetch(`/api/cameras/${encodeURIComponent(camera.id)}/snapshot?probe=1`, {
            headers: activeToken ? { Authorization: `Bearer ${activeToken}` } : undefined,
          });
          if (probeRes.ok) {
            if (hlsRef.current) {
              hlsRef.current.destroy();
              hlsRef.current = null;
            }
            setMjpegLoaded(false);
            setMjpegKey(Date.now());
            setFeedMode('mjpeg');
            return;
          }
        } catch {
          // Fall through to simulated preview if camera is unreachable
        }
        startSimulation();
        setStreamStatus('simulated');
        scheduleReconnect(8000);
      };

      video.onloadeddata = markHlsFrameReady;
      video.onplaying = markHlsFrameReady;

      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        console.log(`[${camera.id}] ✅ HLS manifest parsed, awaiting decoded video frames...`);
        video.muted = true;
        video.play().catch(e => console.warn('Autoplay error:', e));
        markHlsFrameReady();
        if (!decodeWatchdog) {
          decodeWatchdog = setTimeout(() => {
            if (hlsRef.current !== hls) return;
            if (video.videoWidth === 0) {
              console.warn(`[${camera.id}] ⚠️ HLS produced no decodable video frames (possible H.265 stream); falling back to FFmpeg MJPEG`);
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
        stopSimulation();
        setStreamStatus('connected');
        video.play().catch(e => console.warn('Safari autoplay error:', e));
      });
      video.addEventListener('error', () => {
        scheduleReconnect(5000);
      });
    }
  }, [rtspConfig?.hlsProxyUrl, camera.id, feedMode, startSimulation, stopSimulation]);

  const startSimulationRef = useRef(startSimulation);
  startSimulationRef.current = startSimulation;
  const stopSimulationRef = useRef(stopSimulation);
  stopSimulationRef.current = stopSimulation;

  // Connect via 3 FPS sub-stream snapshot poller backed by shared FFmpeg hub (never exhausts HTTP sockets on tab switch)
  useEffect(() => {
    let stopPoller: (() => void) | null = null;
    if (feedMode === 'rtsp') {
      connectHlsStream();
    } else if (feedMode === 'mjpeg') {
      setMjpegLoaded(false);
      setLiveFrameUrl('');
      stopPoller = startSubstreamFrameLoop({
        cameraId: camera.id,
        fps: 3,
        stream: 'sub',
        token: authToken,
        onFrame: (url) => {
          setLiveFrameUrl(url);
          setMjpegLoaded(true);
          stopSimulationRef.current();
          setStreamStatus('connected');
        },
        onError: () => {
          setMjpegLoaded(false);
          setStreamStatus('simulated');
          startSimulationRef.current();
        },
      });
    }
    return () => {
      if (stopPoller) stopPoller();
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      setLiveFrameUrl('');
    };
  }, [rtspConfig?.hlsProxyUrl, reconnectCount, feedMode, connectHlsStream, authToken, camera.id, mjpegKey]);

  // Activate Simulated Live Preview Feed
  const handleStartSimulation = () => {
    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }
    setFeedMode('simulated');
    setStreamStatus('simulated');
    startSimulation();
    toast.success(`Started Live Gate Simulation on ${camera.name}`);
  };

  // Refresh and reload live camera feed (re-fetches config and retries HLS -> FFmpeg live stream)
  const handleRefreshFeed = async () => {
    setIsRefreshing(true);
    try {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (imgRef.current) {
        imgRef.current.src = '';
      }
      setMjpegLoaded(false);
      startSimulation();
      await loadOrCreateRTSPConfig();
      setFeedMode('mjpeg');
      setStreamStatus('simulated');
      setMjpegKey(Date.now());
      setReconnectCount(prev => prev + 1);
      toast.info(`Refreshing FFmpeg live feed for ${camera.name}...`);
    } finally {
      setTimeout(() => setIsRefreshing(false), 600);
    }
  };

  // Run hardware socket diagnostic
  const handleRunDiagnostic = async () => {
    setCheckingDiag(true);
    try {
      const res = await api.checkCameraDiagnostic(cameraIp);
      setDiagResult(res);
      if (res.reachable) {
        toast.success(`Camera at ${cameraIp} is responsive!`);
      } else {
        toast.error(`Camera at ${cameraIp} is unreachable on this subnet.`);
      }
    } catch (err: any) {
      toast.error('Diagnostic error: ' + (err.message || 'Failed'));
    } finally {
      setCheckingDiag(false);
    }
  };

  const getRtspUrl = () => {
    if (rtspConfig?.directUrl) return rtspConfig.directUrl;
    return `rtsp://admin:••••••••@${cameraIp}:554/Streaming/Channels/101`;
  };

  const copyRtspUrl = () => {
    navigator.clipboard.writeText(getRtspUrl());
    setCopied(true);
    toast.success('RTSP Stream URL copied to clipboard');
    setTimeout(() => setCopied(false), 2000);
  };

  const openInVLC = () => {
    window.open(`vlc://${getRtspUrl()}`, '_blank');
  };

  const openCameraWeb = () => {
    window.open(`http://${cameraIp}`, '_blank');
  };

  const toggleFullscreen = () => {
    if (!containerRef.current) return;
    if (!document.fullscreenElement) {
      containerRef.current.requestFullscreen?.();
    } else {
      document.exitFullscreen?.();
    }
  };

  // Test plate OCR trigger
  const handleSimulatePlate = () => {
    const testPlates = [
      { plate: "MH 12 RN 4501", conf: 0.98 },
      { plate: "KA 04 MM 9123", conf: 0.96 },
      { plate: "MH 14 EM 8821", conf: 0.95 },
      { plate: "MH 12 QX 9901", conf: 0.97 },
    ];
    const picked = testPlates[Math.floor(Math.random() * testPlates.length)];
    onPlateDetected?.(picked.plate, picked.conf, undefined, camera.id);
    toast.success(`ANPR Plate Captured: ${picked.plate} (${(picked.conf * 100).toFixed(0)}%)`);
  };

  const isVideoLive = true;

  return (
    <Card className="overflow-hidden border-border/80 shadow-md flex flex-col justify-between">
      <CardHeader className="pb-3 bg-card/60 border-b">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Radio className="h-4 w-4 text-emerald-500 animate-pulse" />
            <CardTitle className="text-base font-semibold">{camera.name}</CardTitle>
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={handleRefreshFeed}
              disabled={isRefreshing}
              className="h-7 px-2.5 text-xs font-medium gap-1.5 border-border hover:bg-muted cursor-pointer"
              title="Refresh and reload live camera feed"
            >
              <RefreshCw className={`h-3.5 w-3.5 text-emerald-500 ${isRefreshing ? 'animate-spin' : ''}`} />
              <span>{isRefreshing ? 'Refreshing...' : 'Refresh'}</span>
            </Button>
          </div>
        </div>

        {/* Technical IP, Demo Feed, Web UI, and Config controls hidden per operator view requirements */}
      </CardHeader>

      <CardContent className="p-0 flex-1 flex flex-col justify-between bg-black">
        <div ref={containerRef} className="aspect-video bg-neutral-950 relative group overflow-hidden flex items-center justify-center">
          {/* Simulated Fallback Video (stays active at z-0 until real HLS or MJPEG frame arrives; never uses display:none so hardware decode never stalls) */}
          <video
            ref={simVideoRef}
            className={`absolute inset-0 w-full h-full object-contain bg-black transition-opacity duration-200 ${streamStatus !== 'connected' ? 'opacity-100 z-10' : 'opacity-0 pointer-events-none z-0'}`}
            autoPlay
            muted
            playsInline
            controls={false}
          />

          {/* Live HLS Video Stream */}
          {feedMode === 'rtsp' && (
            <video
              ref={videoRef}
              className={`absolute inset-0 w-full h-full object-contain bg-black transition-opacity duration-200 ${streamStatus === 'connected' ? 'opacity-100 z-10' : 'opacity-0 pointer-events-none z-0'}`}
              autoPlay
              muted
              playsInline
              controls={false}
            />
          )}

          {/* Live 3 FPS FFmpeg Sub-Stream Display */}
          {feedMode === 'mjpeg' && liveFrameUrl && (
            <img
              ref={imgRef}
              src={liveFrameUrl}
              alt={camera.name}
              className={`absolute inset-0 w-full h-full object-contain bg-black transition-opacity duration-200 ${mjpegLoaded ? 'opacity-100 z-10' : 'opacity-0 pointer-events-none z-0'}`}
            />
          )}

          {/* Connected / Simulated Live HUD */}
          {isVideoLive && (
            <>
              {/* Top HUD */}
              <div className="absolute top-2 left-2 z-20 text-white/90 font-mono text-xs bg-black/70 backdrop-blur-sm px-2.5 py-1 rounded flex items-center gap-2 pointer-events-none">
                <span className={`h-2 w-2 rounded-full ${streamStatus === 'connected' ? 'bg-emerald-400' : 'bg-sky-400'} animate-pulse`} />
                <span>{camera.name}</span>
                <span>•</span>
                <span className="text-sky-300">3 FPS · SUB</span>
                <span>•</span>
                <span>{currentTime}</span>
              </div>

              {/* Live ANPR Detector Overlay on video */}
              {enableANPR && onPlateDetected && (
                <LiveANPRDetector
                  cameraId={camera.id}
                  videoElement={streamStatus === 'connected' && feedMode === 'rtsp' ? videoRef.current : simVideoRef.current}
                  imageElement={feedMode === 'mjpeg' && mjpegLoaded ? imgRef.current : null}
                  onPlateDetected={(plate, conf, imageUrl) => onPlateDetected(plate, conf, imageUrl, camera.id)}
                  enabled={isVideoLive}
                  onRegisterCapture={onRegisterCapture}
                />
              )}
            </>
          )}

          {/* Standby / Error / Connecting Overlay */}
          {!isVideoLive && (
            <div className="absolute inset-0 bg-gradient-to-br from-neutral-900 via-neutral-950 to-neutral-900 p-5 flex flex-col justify-between text-white">
              {/* Header Info */}
              <div className="flex items-center justify-between text-xs text-neutral-400">
                <div className="flex items-center gap-2">
                  <Camera className="h-4 w-4 text-primary" />
                  <span className="font-mono">{camera.name}</span>
                </div>
                <div className="flex items-center gap-1.5">
                  {streamStatus === 'connecting' ? (
                    <>
                      <RefreshCw className="h-3 w-3 animate-spin text-amber-400" />
                      <span className="font-mono text-amber-400">CONNECTING...</span>
                    </>
                  ) : (
                    <>
                      <AlertCircle className="h-3 w-3 text-rose-400" />
                      <span className="font-mono text-rose-400 uppercase">SIGNAL TIMED OUT</span>
                    </>
                  )}
                </div>
              </div>

              {/* Center Panel */}
              <div className="text-center space-y-3 my-auto max-w-md mx-auto">
                <div className="p-3 rounded-full bg-neutral-800/80 border border-neutral-700 w-fit mx-auto">
                  <Video className="h-7 w-7 text-primary animate-pulse" />
                </div>

                <div>
                  <h4 className="text-sm font-semibold tracking-wide text-neutral-100">
                    {streamStatus === 'connecting' ? 'Negotiating RTSP Connection...' : 'Physical Camera Signal Offline'}
                  </h4>
                  <p className="text-xs text-neutral-400 mt-1">
                    Waiting for camera video stream signal...
                  </p>
                </div>

                {/* Diagnostic feedback if checked */}
                {diagResult && (
                  <div className="p-2.5 rounded-lg bg-neutral-900 border border-neutral-800 text-xs text-left space-y-1 font-mono">
                    <p className="text-neutral-300 font-semibold flex items-center justify-between">
                      <span>Network Reachability ({diagResult.ip}):</span>
                      <span className={diagResult.reachable ? "text-emerald-400" : "text-rose-400"}>
                        {diagResult.reachable ? "ONLINE" : "UNREACHABLE"}
                      </span>
                    </p>
                    <div className="grid grid-cols-3 gap-1 text-[11px] pt-1">
                      <span className={diagResult.ports['554'] ? "text-emerald-400" : "text-neutral-500"}>
                        Port 554 (RTSP): {diagResult.ports['554'] ? 'OPEN' : 'CLOSED'}
                      </span>
                      <span className={diagResult.ports['80'] ? "text-emerald-400" : "text-neutral-500"}>
                        Port 80 (Web): {diagResult.ports['80'] ? 'OPEN' : 'CLOSED'}
                      </span>
                      <span className={diagResult.ports['8000'] ? "text-emerald-400" : "text-neutral-500"}>
                        Port 8000: {diagResult.ports['8000'] ? 'OPEN' : 'CLOSED'}
                      </span>
                    </div>
                    <p className="text-[10px] text-amber-400/90 pt-1">
                      💡 Tip: Verify camera PoE power & plug the Ethernet cable into your network switch/PC.
                    </p>
                  </div>
                )}

                {/* Primary Action Button: Start Simulation Preview */}
                <div className="pt-1">
                  <Button
                    size="sm"
                    className="w-full bg-gradient-to-r from-sky-600 to-primary hover:from-sky-500 hover:to-primary/90 text-white font-medium text-xs gap-2 py-2"
                    onClick={handleStartSimulation}
                  >
                    <Tv className="h-4 w-4" />
                    Preview Live Gate Camera (Demo Stream)
                  </Button>
                </div>
              </div>

              {/* Simplified Operator Quick Controls */}
              <div className="flex items-center justify-center gap-2 pt-2 border-t border-neutral-800">
                <Button
                  size="sm"
                  variant="default"
                  className="h-8 text-xs gap-1.5 px-4"
                  onClick={handleRefreshFeed}
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  Retry Connection
                </Button>
              </div>
            </div>
          )}

          {/* Fullscreen Button */}
          {showControls && (
            <div className="absolute bottom-2 right-2 opacity-0 group-hover:opacity-100 transition-opacity flex items-center gap-1 z-20">
              <Button
                size="icon"
                variant="secondary"
                className="h-7 w-7 bg-black/70 hover:bg-black text-white"
                onClick={toggleFullscreen}
                title="Fullscreen"
              >
                <Maximize2 className="h-3.5 w-3.5" />
              </Button>
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
