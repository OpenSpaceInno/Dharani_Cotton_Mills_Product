import React, { useEffect, useRef, useState } from 'react';
import { X, ZoomIn, ZoomOut, RotateCcw, AlertTriangle } from 'lucide-react';

export interface MobileZoomPreviewItem {
  url: string;
  title: string;
  subtitle?: string;
  warningText?: string;
}

interface MobileImageZoomModalProps {
  item: MobileZoomPreviewItem | null;
  onClose: () => void;
}

/**
 * Fullscreen mobile image viewer supporting button zoom (1x-4x), double-tap zoom,
 * two-finger pinch-to-zoom, and single-finger pan drag.
 */
export default function MobileImageZoomModal({ item, onClose }: MobileImageZoomModalProps) {
  const [scale, setScale] = useState<number>(1);
  const [offset, setOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });

  const lastTapRef = useRef<number>(0);
  const pinchStartDistRef = useRef<number | null>(null);
  const pinchStartScaleRef = useRef<number>(1);
  const panStartRef = useRef<{ x: number; y: number; origX: number; origY: number } | null>(null);

  useEffect(() => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
  }, [item?.url]);

  if (!item) return null;

  const clampScale = (next: number) => Math.min(4, Math.max(1, Number(next.toFixed(2))));

  const handleReset = (e?: React.MouseEvent) => {
    e?.stopPropagation();
    setScale(1);
    setOffset({ x: 0, y: 0 });
  };

  const handleZoomDelta = (delta: number, e?: React.MouseEvent) => {
    e?.stopPropagation();
    setScale((prev) => {
      const next = clampScale(prev + delta);
      if (next <= 1) setOffset({ x: 0, y: 0 });
      return next;
    });
  };

  const handleImageTap = (e: React.MouseEvent) => {
    e.stopPropagation();
    const now = Date.now();
    if (now - lastTapRef.current < 280) {
      if (scale > 1.1) {
        setScale(1);
        setOffset({ x: 0, y: 0 });
      } else {
        setScale(2.5);
      }
      lastTapRef.current = 0;
    } else {
      lastTapRef.current = now;
    }
  };

  const getTouchDistance = (touches: React.TouchList) => {
    const dx = touches[0].clientX - touches[1].clientX;
    const dy = touches[0].clientY - touches[1].clientY;
    return Math.hypot(dx, dy);
  };

  const handleTouchStart = (e: React.TouchEvent) => {
    e.stopPropagation();
    if (e.touches.length === 2) {
      pinchStartDistRef.current = getTouchDistance(e.touches);
      pinchStartScaleRef.current = scale;
      panStartRef.current = null;
    } else if (e.touches.length === 1 && scale > 1) {
      panStartRef.current = {
        x: e.touches[0].clientX,
        y: e.touches[0].clientY,
        origX: offset.x,
        origY: offset.y,
      };
    }
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    e.stopPropagation();
    if (e.touches.length === 2 && pinchStartDistRef.current) {
      const dist = getTouchDistance(e.touches);
      const next = clampScale(pinchStartScaleRef.current * (dist / pinchStartDistRef.current));
      setScale(next);
      if (next <= 1) setOffset({ x: 0, y: 0 });
    } else if (e.touches.length === 1 && panStartRef.current && scale > 1) {
      const dx = e.touches[0].clientX - panStartRef.current.x;
      const dy = e.touches[0].clientY - panStartRef.current.y;
      const maxPan = 220 * scale;
      setOffset({
        x: Math.max(-maxPan, Math.min(maxPan, panStartRef.current.origX + dx)),
        y: Math.max(-maxPan, Math.min(maxPan, panStartRef.current.origY + dy)),
      });
    }
  };

  const handleTouchEnd = () => {
    pinchStartDistRef.current = null;
    panStartRef.current = null;
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/95 flex flex-col justify-between p-4 select-none"
      onClick={onClose}
    >
      {/* Top Toolbar: Zoom Controls & Close */}
      <div className="flex items-center justify-between gap-2 z-10" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-1.5 bg-slate-900/90 border border-slate-700 rounded-full px-2 py-1">
          <button
            type="button"
            onClick={(e) => handleZoomDelta(-0.5, e)}
            disabled={scale <= 1}
            className="p-1.5 rounded-full text-slate-200 disabled:opacity-40 hover:bg-slate-800"
            aria-label="Zoom Out"
          >
            <ZoomOut className="h-4 w-4" />
          </button>
          <span className="text-xs font-mono font-bold text-amber-400 min-w-[42px] text-center">
            {scale.toFixed(1)}x
          </span>
          <button
            type="button"
            onClick={(e) => handleZoomDelta(0.5, e)}
            disabled={scale >= 4}
            className="p-1.5 rounded-full text-slate-200 disabled:opacity-40 hover:bg-slate-800"
            aria-label="Zoom In"
          >
            <ZoomIn className="h-4 w-4" />
          </button>
          {scale > 1 && (
            <button
              type="button"
              onClick={handleReset}
              className="p-1.5 rounded-full text-slate-200 hover:bg-slate-800"
              aria-label="Reset Zoom"
            >
              <RotateCcw className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        <button
          type="button"
          className="p-2 rounded-full bg-slate-800 text-white border border-slate-700"
          onClick={onClose}
          aria-label="Close Preview"
        >
          <X className="h-5 w-5" />
        </button>
      </div>

      {/* Zoomable Image Stage */}
      <div
        className="flex-1 flex items-center justify-center overflow-hidden touch-none my-2"
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onClick={handleImageTap}
      >
        <img
          src={item.url}
          alt={item.title}
          draggable={false}
          style={{
            transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})`,
            transition: panStartRef.current || pinchStartDistRef.current ? 'none' : 'transform 160ms ease-out',
          }}
          className="max-w-full max-h-[72vh] rounded-xl object-contain border border-slate-800"
        />
      </div>

      {/* Caption & Unclear Plate Hint */}
      <div className="text-center space-y-1 z-10 pb-2" onClick={(e) => e.stopPropagation()}>
        <div className="text-sm font-bold font-mono text-amber-400">{item.title}</div>
        {item.warningText && (
          <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-amber-500/15 border border-amber-500/30 text-[11px] text-amber-200">
            <AlertTriangle className="h-3.5 w-3.5 text-amber-400 shrink-0" />
            <span>{item.warningText}</span>
          </div>
        )}
        {item.subtitle && <div className="text-xs text-slate-400">{item.subtitle}</div>}
        <div className="text-[10px] text-slate-500">Pinch, double-tap, or use + / - to zoom plate details</div>
      </div>
    </div>
  );
}

