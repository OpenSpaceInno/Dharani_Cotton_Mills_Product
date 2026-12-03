import { useEffect, useRef, useState, useCallback } from "react";
import { api } from "@/lib/api";
import { toast } from "sonner";

interface LiveANPRDetectorProps {
  cameraId: string;
  videoElement: HTMLVideoElement | null;
  imageElement?: HTMLImageElement | null;
  onPlateDetected: (plate: string, confidence: number, imageUrl?: string) => void;
  enabled?: boolean;
  onRegisterCapture?: (captureFunc: () => void) => void;
  onProcessingChange?: (isProcessing: boolean) => void;
}

export function LiveANPRDetector({
  cameraId,
  videoElement,
  imageElement,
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

  // Capture frame from video or MJPEG image element
  const captureFrame = useCallback((): string | null => {
    const source: HTMLVideoElement | HTMLImageElement | null =
      imageElement && imageElement.complete && imageElement.naturalWidth > 0
        ? imageElement
        : videoElement;
    if (!source || !canvasRef.current) return null;

    const canvas = canvasRef.current;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    // Set canvas size to match video (reduced for smaller payload)
    const targetWidth = 640; // Reduced from full resolution
    const targetHeight = 480;

    canvas.width = targetWidth;
    canvas.height = targetHeight;

    // Draw current video or live image frame to canvas
    ctx.drawImage(source, 0, 0, targetWidth, targetHeight);

    // Convert to base64 image with lower quality for smaller size
    return canvas.toDataURL('image/jpeg', 0.5); // 50% quality
  }, [videoElement, imageElement]);

  // Process frame for ANPR
  const processFrame = useCallback(async () => {
    const hasImage = Boolean(imageElement && imageElement.complete && imageElement.naturalWidth > 0);
    const hasVideo = Boolean(videoElement && !videoElement.paused && videoElement.readyState >= 2);
    if (!enabled || isProcessing || (!hasImage && !hasVideo)) {
      if (enabled && !hasImage && !hasVideo) {
        console.log(`[${cameraId}] Video/Stream not ready for capture`);
      }
      return;
    }

    try {
      setIsProcessing(true);

      console.log(`[${cameraId}] Capturing frame from live video...`);

      // Capture current frame
      const frameData = captureFrame();
      if (!frameData) {
        console.log(`[${cameraId}] Failed to capture frame`);
        return;
      }

      console.log(`[${cameraId}] Frame captured (${Math.round(frameData.length / 1024)}KB), sending to ANPR API...`);

      // Convert base64 to blob
      const response = await fetch(frameData);
      const blob = await response.blob();

      // Create FormData for API
      const formData = new FormData();
      formData.append('image', blob, 'frame.jpg');
      formData.append('camera_id', cameraId);

      // Send to ANPR API
      const result = await api.detectPlate(formData);

      console.log(`[${cameraId}] ANPR result:`, result);

      if (result.success && result.plates && result.plates.length > 0) {
        const detection = result.plates[0];
        const now = Date.now();

        console.log(`[${cameraId}] Plate detected: ${detection.plate} (${(detection.confidence * 100).toFixed(1)}%)`);

        // Avoid duplicate detections (within 5 seconds)
        if (lastDetection &&
          lastDetection.plate === detection.plate &&
          now - lastDetection.timestamp < 5000) {
          console.log(`[${cameraId}] Duplicate detection ignored`);
          return;
        }

        // Update state
        setLastDetection({
          plate: detection.plate,
          confidence: detection.confidence,
          timestamp: now,
        });

        // Notify parent component (this will update the textbox & snapshot evidence)
        onPlateDetected(detection.plate, detection.confidence, frameData || undefined);

        // Show toast notification
        toast.success("License Plate Detected!", {
          description: `${detection.plate} - ${(detection.confidence * 100).toFixed(1)}% confidence`,
        });

        console.log(`[${cameraId}] Plate sent to textbox: ${detection.plate}`);
      } else {
        console.log(`[${cameraId}] No plates detected in frame`);
      }
    } catch (error) {
      console.error(`[${cameraId}] ANPR processing error:`, error);
      // Don't show error toast to avoid spam
    } finally {
      setIsProcessing(false);
    }
  }, [enabled, isProcessing, videoElement, imageElement, captureFrame, cameraId, lastDetection, onPlateDetected]);

  // Start/stop processing based on enabled state
  useEffect(() => {
    if (!enabled || (!videoElement && !imageElement)) {
      if (processingIntervalRef.current) {
        clearInterval(processingIntervalRef.current);
        processingIntervalRef.current = null;
        console.log(`[${cameraId}] ANPR detection stopped`);
      }
      return;
    }

    console.log(`[${cameraId}] ANPR detection started - capturing frames every 2 seconds`);
    console.log(`[${cameraId}] Video element ready:`, {
      width: videoElement.videoWidth,
      height: videoElement.videoHeight,
      readyState: videoElement.readyState,
      paused: videoElement.paused,
    });

    // Frame capture is available on-demand via manual capture or slow monitoring
    // We do not spam the API every 2s since hardware camera performs onboard ANPR to FTP
    return () => {
      if (processingIntervalRef.current) {
        clearInterval(processingIntervalRef.current);
        console.log(`[${cameraId}] ANPR detection stopped`);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, videoElement, cameraId]);

  if (!enabled) return null;

  return <canvas ref={canvasRef} style={{ display: 'none' }} />;
}
