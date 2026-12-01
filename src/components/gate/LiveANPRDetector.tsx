import { useEffect, useRef, useState, useCallback } from "react";
import { api } from "@/lib/api";
import { toast } from "sonner";
import { Camera, Zap, AlertCircle } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";

interface LiveANPRDetectorProps {
  cameraId: string;
  videoElement: HTMLVideoElement | HTMLImageElement | null;
  onPlateDetected: (plate: string, confidence: number, imageUrl?: string) => void;
  enabled?: boolean;
  onRegisterCapture?: (captureFunc: () => void) => void;
  onProcessingChange?: (isProcessing: boolean) => void;
}

export function LiveANPRDetector({
  cameraId,
  videoElement,
  onPlateDetected,
  enabled = true,
  onRegisterCapture,
  onProcessingChange
}: LiveANPRDetectorProps) {
  const [isProcessing, setIsProcessing] = useState(false);
  const [lastDetection, setLastDetection] = useState<{
    plate: string;
    confidence: number;
    timestamp: number;
  } | null>(null);
  const [detectionCount, setDetectionCount] = useState(0);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const processingIntervalRef = useRef<NodeJS.Timeout | null>(null);

  // Notify parent of processing state changes
  useEffect(() => {
    if (onProcessingChange) {
      onProcessingChange(isProcessing);
    }
  }, [isProcessing, onProcessingChange]);

  // Register manual capture function with parent
  useEffect(() => {
    if (onRegisterCapture) {
      console.log(`[${cameraId}] Registering manual capture function`);
      onRegisterCapture(() => {
        console.log(`[${cameraId}] Manual capture called via ref`);
        processFrame();
      });
    }

    // Also keep window fallback
    (window as any).__manualCapture = () => {
      console.log(`[${cameraId}] Manual capture called via window`);
      processFrame();
    };
  }, [onRegisterCapture, cameraId]);

  // Capture frame from video element (returns null on cross-origin or unready elements)
  const captureFrame = useCallback((): string | null => {
    if (!videoElement || !canvasRef.current) return null;

    try {
      const canvas = canvasRef.current;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;

      const targetWidth = 640;
      const targetHeight = 480;
      canvas.width = targetWidth;
      canvas.height = targetHeight;
      ctx.drawImage(videoElement, 0, 0, targetWidth, targetHeight);
      return canvas.toDataURL('image/jpeg', 0.65);
    } catch {
      return null;
    }
  }, [videoElement]);

  // Process frame for ANPR (uses captured frame or server-side FFmpeg Gate 1 snapshot fallback)
  const processFrame = useCallback(async (isAutoTick = false) => {
    if (!enabled || isProcessing) return;

    const camKey = String(cameraId || '').toLowerCase();
    const isGate1Cam = camKey.includes('gate_1') || camKey === 'cam1' || camKey === 'cam_gate_1';

    let elementReady = false;
    if (videoElement instanceof HTMLVideoElement) {
      elementReady = !videoElement.paused && videoElement.readyState >= 2 && videoElement.videoWidth > 0;
    } else if (videoElement instanceof HTMLImageElement) {
      elementReady = videoElement.complete && videoElement.naturalWidth > 0;
    }

    try {
      setIsProcessing(true);
      const frameData = elementReady ? captureFrame() : null;

      if (frameData) {
        const response = await fetch(frameData);
        const blob = await response.blob();
        const formData = new FormData();
        formData.append('image', blob, 'frame.jpg');
        formData.append('camera_id', cameraId);

        const result = await api.detectPlate(formData);
        if (result.success && result.plates && result.plates.length > 0) {
          const detection = result.plates[0];
          const now = Date.now();
          if (lastDetection && lastDetection.plate === detection.plate && now - lastDetection.timestamp < 8000) {
            return;
          }

          setLastDetection({ plate: detection.plate, confidence: detection.confidence, timestamp: now });
          setDetectionCount(prev => prev + 1);
          onPlateDetected(detection.plate, detection.confidence, frameData || undefined);

          if (!isAutoTick) {
            toast.success("License Plate Detected!", {
              description: `${detection.plate} - ${(detection.confidence * 100).toFixed(1)}% confidence`,
            });
          }
          return;
        }
      } else if (isGate1Cam) {
        // Server-side FFmpeg snapshot ANPR fallback (works cleanly even on direct RTSP/MJPEG streams)
        const scanRes = await api.autoScanGateCamera(cameraId);
        if (scanRes.success && scanRes.detected && scanRes.vehicleRegNo) {
          const now = Date.now();
          if (lastDetection && lastDetection.plate === scanRes.vehicleRegNo && now - lastDetection.timestamp < 8000) {
            return;
          }
          setLastDetection({
            plate: scanRes.vehicleRegNo,
            confidence: scanRes.confidence || 0.96,
            timestamp: now,
          });
          setDetectionCount(prev => prev + 1);
          onPlateDetected(scanRes.vehicleRegNo, scanRes.confidence || 0.96, scanRes.imageUrl);
          return;
        }
      }
    } catch (error) {
      if (!isAutoTick) {
        console.error(`[${cameraId}] ANPR processing error:`, error);
      }
    } finally {
      setIsProcessing(false);
    }
  }, [enabled, isProcessing, videoElement, captureFrame, cameraId, lastDetection, onPlateDetected]);

  // Automatic Gate 1 scanning every 4.5s + manual trigger support
  useEffect(() => {
    if (!enabled) {
      if (processingIntervalRef.current) {
        clearInterval(processingIntervalRef.current);
        processingIntervalRef.current = null;
      }
      return;
    }

    const camKey = String(cameraId || '').toLowerCase();
    const isGate1Cam = camKey.includes('gate_1') || camKey === 'cam1' || camKey === 'cam_gate_1';
    if (!isGate1Cam) return;

    processingIntervalRef.current = setInterval(() => {
      processFrame(true);
    }, 4500);

    return () => {
      if (processingIntervalRef.current) {
        clearInterval(processingIntervalRef.current);
        processingIntervalRef.current = null;
      }
    };
  }, [enabled, cameraId, processFrame]);

  if (!enabled) return null;

  return (
    <>
      {/* Hidden canvas for background frame capture and automatic ANPR */}
      <canvas ref={canvasRef} style={{ display: 'none' }} />
    </>
  );
}
