import { useState, useEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";
import { LogIn, Loader2, CloudDownload, Trash2, Camera } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { LiveFeedViewer } from "@/components/gate/LiveFeedViewer";
import { SimplePlateDisplay } from "@/components/gate/SimplePlateDisplay";
import { useGateCameras } from "@/hooks/useGateCameras";
import { api } from "@/lib/api";
import { toast } from "sonner";
import { useAuth } from "@/contexts/AuthContext";

const GateMonitor = () => {
  const navigate = useNavigate();
  const { canAccessRoute, hasPermission, role, user } = useAuth();
  const isGateOperator = role?.id === "gate_operator" || user?.roleId === "gate_operator";
  const canConfigureDevices = canAccessRoute("/device-config") || hasPermission("config:manage");

  const { cameras, initialized } = useGateCameras();
  const [dbInitialized, setDbInitialized] = useState(false);
  const [checkingDb, setCheckingDb] = useState(true);
  const [initializingDb, setInitializingDb] = useState(false);
  const [detectedPlate, setDetectedPlate] = useState<string>("");
  const [detectedConfidence, setDetectedConfidence] = useState<number>(0);
  const [detectedTimestamp, setDetectedTimestamp] = useState<string>("");
  const [detectedSource, setDetectedSource] = useState<string>("");
  const [vehicleOnPlatform, setVehicleOnPlatform] = useState<boolean>(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const manualCaptureRef = useRef<(() => void) | null>(null);
  const lastPlateRef = useRef<string>("");

  useEffect(() => {
    checkDatabaseTables();
  }, []);

  const isPlatform1Camera = (camera: { id?: string; device_id?: string; name?: string; location?: string; ip_address?: string; direct_url?: string; rtsp_url?: string }) => {
    const id = (camera.device_id || camera.id || '').toLowerCase();
    const name = (camera.name || '').toLowerCase();
    const loc = (camera.location || '').toLowerCase();
    const ip = (camera.ip_address || '').toLowerCase();
    const rtsp = `${camera.direct_url || ''} ${camera.rtsp_url || ''}`.toLowerCase();
    return (
      ip.includes('192.168.10.202') ||
      rtsp.includes('192.168.10.202') ||
      id === 'cam_scale_1' ||
      loc.includes('platform 1') ||
      name.includes('platform 1') ||
      name.includes('scale')
    );
  };

  // Synchronize real ANPR events from Weighbridge Platform 1 Camera (192.168.10.202) & Backend occupancy
  useEffect(() => {
    let active = true;

    const clearActivePlate = () => {
      const hadPlate = Boolean(lastPlateRef.current);
      lastPlateRef.current = '';
      setDetectedPlate('');
      setDetectedConfidence(0);
      setDetectedTimestamp('');
      setDetectedSource('');
      setVehicleOnPlatform(false);
      if (hadPlate) {
        try {
          localStorage.removeItem('rmc_gate_latest_vehicle');
          const bc = new BroadcastChannel('rmc_gate_sync');
          bc.postMessage({ type: 'GATE_VEHICLE_CLEARED' });
          bc.close();
        } catch (e) {}
      }
    };

    const fetchLatestGate = async () => {
      try {
        const res = await api.getLatestGateVehicle('gate');
        if (!active) return;
        if (res && res.success && res.vehicleRegNo) {
          lastPlateRef.current = res.vehicleRegNo;
          setDetectedPlate(res.vehicleRegNo);
          setDetectedConfidence(res.confidence || 0.98);
          setDetectedTimestamp(res.timestamp || '');
          setDetectedSource(res.source || '');
          setVehicleOnPlatform(Boolean(res.vehicleOnPlatform));
        } else {
          clearActivePlate();
        }
      } catch (err) {
        // Silently catch
      }
    };

    fetchLatestGate();
    const interval = setInterval(fetchLatestGate, 2000);

    // Cross-tab broadcast listener
    let channel: BroadcastChannel | null = null;
    try {
      channel = new BroadcastChannel('rmc_gate_sync');
      channel.onmessage = (event) => {
        if (!active) return;
        if (event.data?.type === 'GATE_VEHICLE_DETECTED' && event.data.vehicleRegNo) {
          fetchLatestGate();
        } else if (event.data?.type === 'GATE_VEHICLE_CLEARED') {
          setDetectedPlate('');
          setDetectedConfidence(0);
          setDetectedTimestamp('');
        }
      };
    } catch (e) {}

    return () => {
      active = false;
      clearInterval(interval);
      if (channel) channel.close();
    };
  }, []);

  const checkDatabaseTables = async () => {
    try {
      const status = await api.checkDatabaseStatus();
      setDbInitialized(status.initialized);
    } catch (error) {
      console.log('Database tables not initialized yet', error);
      setDbInitialized(false);
    } finally {
      setCheckingDb(false);
    }
  };

  const initializeDatabase = async () => {
    try {
      setInitializingDb(true);
      await api.initDatabase();
      toast.success("Database tables initialized successfully.");
      await checkDatabaseTables();
    } catch (err: any) {
      toast.error("Database Initialization Failed", {
        description: err?.message || "Could not initialize database tables.",
      });
    } finally {
      setInitializingDb(false);
    }
  };

  // Sync latest existing detection from FTP Camera
  const handleSyncFtpNow = async () => {
    try {
      setIsProcessing(true);
      const res = await api.syncFtpNow(true);
      if (res && res.success && res.detection?.vehicleRegNo) {
        const plate = res.detection.vehicleRegNo;
        const imageUrl = res.detection.imageUrl || res.detection.evidenceImageUrl || (res.detection.fileName ? `/snapshots/${res.detection.fileName}` : '');
        setDetectedPlate(plate);
        setDetectedConfidence(res.detection.confidence || 0.98);
        setDetectedTimestamp(res.detection.timestamp || '');
        setDetectedSource(res.detection.source || 'FTP Camera Sync');
        await handlePlateDetected(plate, res.detection.confidence || 0.98, imageUrl, res.detection.cameraId || 'cam_scale_1');
        toast.success(`FTP Camera Synced: ${plate}`, {
          description: `Vehicle detected from FTP file ${res.detection.fileName || 'camera upload'}`,
        });
      } else {
        toast.info("FTP Polled", {
          description: "No vehicle detection files found on FTP server.",
        });
      }
    } catch (err: any) {
      toast.error("FTP Sync Failed", {
        description: err.message || "Could not connect to FTP server.",
      });
    } finally {
      setIsProcessing(false);
    }
  };

  // Clear current vehicle
  const handleClearVehicle = async () => {
    try {
      await api.clearGateVehicle();
      setDetectedPlate('');
      setDetectedConfidence(0);
      try {
        localStorage.removeItem('rmc_gate_latest_vehicle');
        const channel = new BroadcastChannel('rmc_gate_sync');
        channel.postMessage({ type: 'GATE_VEHICLE_CLEARED' });
        channel.close();
      } catch (e) {}
      toast.info("Vehicle cleared from Gate Monitor");
    } catch (err) {}
  };

  // Handle plate detection from Gate / Weighbridge Platform 1 camera
  const handlePlateDetected = async (plate: string, confidence: number, imageUrl?: string, cameraId?: string) => {
    const cleanPlate = plate.replace(/\s+/g, '').toUpperCase();
    const resolvedCamId = cameraId || 'cam_scale_1';
    const matchedCam = cameras.find(c => c.id === resolvedCamId || (c as any).device_id === resolvedCamId);
    const sourceLabel = isPlatform1Camera(matchedCam || { id: resolvedCamId })
      ? 'Weighbridge Platform 1 Camera (192.168.10.202)'
      : (matchedCam?.name || 'Entry Gate Camera');

    try {
      await api.postLatestGateVehicle({
        vehicleRegNo: cleanPlate,
        confidence,
        cameraId: resolvedCamId,
        source: sourceLabel,
        imageUrl: imageUrl || ''
      });

      const latest = await api.getLatestGateVehicle('gate').catch(() => null);
      if (latest && latest.success && latest.vehicleRegNo) {
        lastPlateRef.current = latest.vehicleRegNo;
        setDetectedPlate(latest.vehicleRegNo);
        setDetectedConfidence(latest.confidence || confidence);
        setDetectedTimestamp(latest.timestamp || '');
        setDetectedSource(latest.source || sourceLabel);
        setVehicleOnPlatform(Boolean(latest.vehicleOnPlatform));

        try {
          localStorage.setItem('rmc_gate_latest_vehicle', JSON.stringify({
            vehicleRegNo: latest.vehicleRegNo,
            confidence: latest.confidence || confidence,
            imageUrl: imageUrl || '',
            timestamp: new Date().toISOString()
          }));
          const channel = new BroadcastChannel('rmc_gate_sync');
          channel.postMessage({
            type: 'GATE_VEHICLE_DETECTED',
            vehicleRegNo: latest.vehicleRegNo,
            confidence: latest.confidence || confidence,
            imageUrl: imageUrl || '',
            timestamp: new Date().toISOString()
          });
          channel.close();
        } catch (e) {}

        window.dispatchEvent(new CustomEvent('rmc_gate_vehicle_detected', {
          detail: { vehicleRegNo: latest.vehicleRegNo, confidence: latest.confidence || confidence, imageUrl: imageUrl || '' }
        }));
      }
    } catch (err) {
      console.warn('Could not post gate vehicle to backend:', err);
    }
  };

  // Handle manual capture
  const handleManualCapture = () => {
    console.log('🔘 Manual capture button clicked');
    
    // Try ref first
    if (manualCaptureRef.current) {
      console.log('✅ Using ref-based capture');
      manualCaptureRef.current();
      return;
    }
    
    // Fallback to window object
    if ((window as any).__manualCapture) {
      console.log('✅ Using window-based capture');
      (window as any).__manualCapture();
      return;
    }
    
    console.error('❌ No capture function available');
  };

  // Callback to receive capture function from LiveANPRDetector
  const registerManualCapture = (captureFunc: () => void) => {
    console.log('📝 Registering manual capture function');
    manualCaptureRef.current = captureFunc;
  };

  if (checkingDb) {
    return (
      <div className="flex items-center justify-center h-screen">
        <div className="text-center space-y-4">
          <Loader2 className="h-12 w-12 mx-auto animate-spin text-primary" />
          <p className="text-muted-foreground">Checking system status...</p>
        </div>
      </div>
    );
  }

  if (!dbInitialized) {
    return (
      <div className="p-6 max-w-2xl mx-auto space-y-6">
        <div className="flex items-center gap-3">
          <LogIn className="h-8 w-8 text-primary" />
          <div>
            <h1 className="text-3xl font-bold text-foreground">Gate Monitor</h1>
          </div>
        </div>

        <Alert>
          <AlertDescription>
            <div className="space-y-4">
              <p className="font-medium">Database tables need to be initialized first.</p>
              <p className="text-sm text-muted-foreground">
                This is a one-time setup that will create the necessary tables for camera configuration and RTSP streaming.
              </p>
              <Button onClick={initializeDatabase} disabled={initializingDb}>
                {initializingDb ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : null}
                Initialize Database
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="p-2.5 rounded-lg bg-primary/10 border border-primary/20">
            <LogIn className="h-7 w-7 text-primary" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-3xl font-bold tracking-tight text-foreground">Gate Monitor</h1>
              <Badge variant="outline" className="border-emerald-500/40 text-emerald-500 text-xs gap-1 font-mono">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                {cameras.length === 1 ? '1 CONFIGURED CAMERA' : `${cameras.length} CONFIGURED CAMERAS`}
              </Badge>
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={handleSyncFtpNow}
            disabled={isProcessing}
            className="gap-1.5"
          >
            {isProcessing ? <Loader2 className="h-4 w-4 animate-spin" /> : <CloudDownload className="h-4 w-4" />}
            Sync FTP
          </Button>
          {detectedPlate && (
            <Button
              variant="outline"
              size="sm"
              onClick={handleClearVehicle}
              className="gap-1.5 text-muted-foreground hover:text-destructive"
            >
              <Trash2 className="h-4 w-4" />
              Clear
            </Button>
          )}
        </div>
      </div>

      {/* Camera Hardware Network Status Bar hidden for clean gate security monitoring view */}

      {/* Main Grid Layout */}
      <div className="grid grid-cols-1 gap-6">
        {/* Live Camera Feeds */}
        {!initialized ? (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            {[1, 2].map((n) => (
              <div key={n} className="aspect-video bg-muted rounded-lg flex items-center justify-center">
                <Loader2 className="h-8 w-8 animate-spin text-primary" />
              </div>
            ))}
          </div>
        ) : cameras.length === 0 ? (
          <div className="p-8 border border-dashed rounded-lg bg-card/40 text-center space-y-4">
            <div className="mx-auto w-12 h-12 rounded-full bg-muted flex items-center justify-center">
              <Camera className="h-6 w-6 text-muted-foreground" />
            </div>
            <div>
              <h3 className="text-base font-semibold text-foreground">No Cameras Configured</h3>
              <p className="text-sm text-muted-foreground max-w-md mx-auto mt-1">
                You have not registered any cameras in Device Config yet. Register your IP or ANPR cameras to view live CCTV streams and automated gate recognition.
              </p>
            </div>
            {canConfigureDevices ? (
              <Button onClick={() => navigate('/device-config')} className="gap-2">
                Configure Cameras Now
              </Button>
            ) : (
              <p className="text-xs text-muted-foreground">
                Please contact your Plant Administrator to configure cameras in Device Config.
              </p>
            )}
          </div>
        ) : (
          <div className={`grid grid-cols-1 ${cameras.length > 1 ? 'md:grid-cols-2' : ''} gap-6`}>
            {cameras.map((camera, idx) => (
              <LiveFeedViewer 
                key={camera.id} 
                camera={camera}
                enableANPR={isPlatform1Camera(camera) || (!cameras.some(isPlatform1Camera) && idx === 0)}
                onPlateDetected={handlePlateDetected}
                onRegisterCapture={registerManualCapture}
              />
            ))}
          </div>
        )}

        {/* Detected Plate Display */}
        <SimplePlateDisplay 
          plateNumber={detectedPlate}
          confidence={detectedConfidence}
          timestamp={detectedTimestamp}
          source={detectedSource}
          vehicleOnPlatform={vehicleOnPlatform}
          onManualCapture={handleManualCapture}
          isProcessing={isProcessing}
        />
      </div>
    </div>
  );
};

export default GateMonitor;
