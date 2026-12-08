import { getAuthToken } from './authStorage';

export interface SubstreamLoopOptions {
  cameraId: string;
  fps?: number;
  stream?: 'sub' | 'main';
  token?: string | null;
  onFrame: (objectUrl: string) => void;
  onError?: (err: unknown) => void;
}

/**
 * Polls live 3 FPS sub-stream frames over short-lived HTTP snapshot requests backed by the
 * server's shared FFmpeg hub. Because every request completes in milliseconds, Chromium's
 * 6-socket HTTP/1.1 pool is never exhausted when switching routes or logging out.
 */
export function startSubstreamFrameLoop(opts: SubstreamLoopOptions): () => void {
  const fps = Math.min(10, Math.max(1, Number(opts.fps) || 3));
  const intervalMs = Math.round(1000 / fps);
  const stream = opts.stream === 'main' ? 'main' : 'sub';

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let activeController: AbortController | null = null;
  const allocatedUrls: string[] = [];

  const revokeUrl = (url: string) => {
    try {
      URL.revokeObjectURL(url);
    } catch {}
  };

  const cleanup = () => {
    if (stopped) return;
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (activeController) {
      try {
        activeController.abort();
      } catch {}
      activeController = null;
    }
    while (allocatedUrls.length > 0) {
      const u = allocatedUrls.pop();
      if (u) revokeUrl(u);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('rmc_stop_all_streams', cleanup);
    }
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('rmc_stop_all_streams', cleanup);
  }

  let firstFrameFetched = false;

  const scheduleNext = (delayMs: number) => {
    if (stopped) return;
    timer = setTimeout(tick, delayMs);
  };

  const tick = async () => {
    if (stopped) return;
    const controller = new AbortController();
    activeController = controller;
    const timeoutHandle = setTimeout(() => controller.abort(), firstFrameFetched ? 6000 : 14000);
    const reqStart = Date.now();

    try {
      const tok = opts.token || getAuthToken();
      const url = `/api/cameras/${encodeURIComponent(opts.cameraId)}/snapshot?live=1&fps=${fps}&stream=${stream}&t=${reqStart}`;
      const res = await fetch(url, {
        signal: controller.signal,
        cache: 'no-store',
        headers: tok ? { Authorization: `Bearer ${tok}` } : undefined,
      });
      clearTimeout(timeoutHandle);
      activeController = null;

      if (stopped) return;
      if (!res.ok) {
        opts.onError?.(new Error(`HTTP ${res.status}`));
        scheduleNext(3000);
        return;
      }

      const blob = await res.blob();
      if (stopped || !blob || blob.size < 100) {
        if (!stopped) scheduleNext(1500);
        return;
      }

      const objUrl = URL.createObjectURL(blob);
      allocatedUrls.push(objUrl);
      firstFrameFetched = true;

      // Wait until the browser decodes the new blob before exposing/revoking previous frames
      await new Promise<void>((resolve) => {
        if (stopped) {
          resolve();
          return;
        }
        const preloader = new Image();
        preloader.onload = () => resolve();
        preloader.onerror = () => resolve();
        preloader.src = objUrl;
      });

      if (stopped) {
        revokeUrl(objUrl);
        return;
      }

      opts.onFrame(objUrl);

      // Keep the most recent 2 URLs briefly so the visible <img> never revokes mid-paint
      while (allocatedUrls.length > 2) {
        const old = allocatedUrls.shift();
        if (old) revokeUrl(old);
      }

      const elapsed = Date.now() - reqStart;
      scheduleNext(Math.max(40, intervalMs - elapsed));
    } catch (err: any) {
      clearTimeout(timeoutHandle);
      activeController = null;
      if (stopped) return;
      if (err?.name !== 'AbortError') {
        opts.onError?.(err);
      }
      scheduleNext(2500);
    }
  };

  tick();
  return cleanup;
}

