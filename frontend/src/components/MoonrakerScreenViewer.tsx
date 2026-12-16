import { useEffect, useRef, useState } from 'react';
import { getAuthToken } from '../api/client';

interface MoonrakerScreenViewerProps {
  printerId: number;
  printerName: string;
  active: boolean;
  className?: string;
  hideFpsBadge?: boolean;
}

export function MoonrakerScreenViewer({
  printerId,
  printerName,
  active,
  className,
  hideFpsBadge = false,
}: MoonrakerScreenViewerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const [imgSrc, setImgSrc] = useState<string>('');
  const [fps, setFps] = useState<number>(0);
  const [error, setError] = useState<string | null>(null);
  const [inViewport, setInViewport] = useState<boolean>(true);
  const [docVisible, setDocVisible] = useState<boolean>(() =>
    typeof document === 'undefined' ? true : document.visibilityState === 'visible'
  );

  const etagRef = useRef<string | null>(null);
  const inFlightRef = useRef<boolean>(false);
  const abortRef = useRef<AbortController | null>(null);
  const pollRef = useRef<(() => void) | null>(null);
  const blobUrlRef = useRef<string | null>(null);
  const pointerDownRef = useRef<boolean>(false);
  const frameTimesRef = useRef<number[]>([]);
  const [reconnectTick, setReconnectTick] = useState(0);

  const forceReconnect = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    inFlightRef.current = false;
    etagRef.current = null;
    setError(null);
    if (pollRef.current) {
      pollRef.current();
    } else {
      setReconnectTick((n) => n + 1);
    }
  };

  useEffect(() => {
    const onVis = () => {
      const visible = document.visibilityState === 'visible';
      setDocVisible(visible);
      if (visible) {
        abortRef.current?.abort();
        inFlightRef.current = false;
        etagRef.current = null;
        setReconnectTick((n) => n + 1);
      }
    };
    const onOnlineOrFocus = () => {
      abortRef.current?.abort();
      inFlightRef.current = false;
      etagRef.current = null;
      setReconnectTick((n) => n + 1);
    };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('online', onOnlineOrFocus);
    window.addEventListener('focus', onOnlineOrFocus);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('online', onOnlineOrFocus);
      window.removeEventListener('focus', onOnlineOrFocus);
    };
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const obs = new IntersectionObserver(
      (entries) => {
        setInViewport(entries.some((e) => e.isIntersecting));
      },
      { threshold: 0.05 }
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  useEffect(() => {
    return () => {
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!active || !inViewport || !docVisible) {
      abortRef.current?.abort();
      abortRef.current = null;
      inFlightRef.current = false;
      pollRef.current = null;
      setFps(0);
      return;
    }

    let cancelled = false;
    const poll = async () => {
      if (cancelled || inFlightRef.current) return;
      inFlightRef.current = true;
      const controller = new AbortController();
      abortRef.current = controller;
      const timeoutId = window.setTimeout(() => controller.abort(), 4000);
      try {
        const headers: Record<string, string> = {};
        const token = getAuthToken();
        if (token) headers['Authorization'] = `Bearer ${token}`;
        if (etagRef.current) headers['If-None-Match'] = etagRef.current;

        const resp = await fetch(`/api/v1/printers/${printerId}/screen/snapshot`, {
          headers,
          signal: controller.signal,
          cache: 'no-store',
        });
        if (cancelled) return;

        if (resp.status === 304) {
          setError(null);
        } else if (resp.ok) {
          const nextEtag = resp.headers.get('ETag');
          if (nextEtag) etagRef.current = nextEtag;
          const blob = await resp.blob();
          if (cancelled) return;
          const nextUrl = URL.createObjectURL(blob);
          const prevUrl = blobUrlRef.current;
          blobUrlRef.current = nextUrl;
          setImgSrc(nextUrl);
          if (prevUrl) URL.revokeObjectURL(prevUrl);
          setError(null);
        } else {
          etagRef.current = null;
          setFps(0);
          setError(`HTTP ${resp.status}`);
          return;
        }

        const now = performance.now();
        frameTimesRef.current.push(now);
        frameTimesRef.current = frameTimesRef.current.filter((t) => now - t <= 1000);
        setFps(frameTimesRef.current.length);
      } catch {
        if (!cancelled) {
          etagRef.current = null;
          setFps(0);
          setError('Mất kết nối — bấm để kết nối lại');
        }
      } finally {
        window.clearTimeout(timeoutId);
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        inFlightRef.current = false;
      }
    };

    pollRef.current = () => {
      void poll();
    };
    void poll();
    const timer = window.setInterval(poll, 140); // ~7 fps
    return () => {
      cancelled = true;
      pollRef.current = null;
      window.clearInterval(timer);
      abortRef.current?.abort();
      abortRef.current = null;
      inFlightRef.current = false;
    };
  }, [active, inViewport, docVisible, printerId, reconnectTick]);

  const sendTouch = (action: 'down' | 'move' | 'up', clientX: number, clientY: number) => {
    const img = imgRef.current;
    if (!img || !img.naturalWidth || !img.naturalHeight) return;
    const rect = img.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = Math.max(0, Math.min(img.naturalWidth - 1, Math.round(((clientX - rect.left) / rect.width) * img.naturalWidth)));
    const y = Math.max(0, Math.min(img.naturalHeight - 1, Math.round(((clientY - rect.top) / rect.height) * img.naturalHeight)));
    const headers: Record<string, string> = {};
    const token = getAuthToken();
    if (token) headers['Authorization'] = `Bearer ${token}`;
    fetch(`/api/v1/printers/${printerId}/screen/touch?a=${action}&x=${x}&y=${y}`, {
      method: 'POST',
      headers,
    }).catch(() => {});
  };

  return (
    <div
      ref={containerRef}
      onClick={() => {
        if (error !== null || fps === 0) {
          forceReconnect();
        }
      }}
      className={`relative overflow-hidden bg-black select-none ${className ?? 'rounded-lg border border-bambu-dark-tertiary w-full h-full min-h-[180px]'}`}
    >
      {imgSrc ? (
        <img
          ref={imgRef}
          src={imgSrc}
          alt={`${printerName} Remote Screen`}
          draggable={false}
          className="w-full h-full object-contain touch-none cursor-pointer"
          onPointerDown={(e) => {
            if (error !== null || fps === 0) {
              forceReconnect();
              return;
            }
            pointerDownRef.current = true;
            e.currentTarget.setPointerCapture(e.pointerId);
            sendTouch('down', e.clientX, e.clientY);
          }}
          onPointerMove={(e) => {
            if (!pointerDownRef.current) return;
            sendTouch('move', e.clientX, e.clientY);
          }}
          onPointerUp={(e) => {
            if (!pointerDownRef.current) return;
            pointerDownRef.current = false;
            sendTouch('up', e.clientX, e.clientY);
            window.setTimeout(() => pollRef.current?.(), 120);
          }}
          onPointerCancel={() => {
            pointerDownRef.current = false;
          }}
        />
      ) : (
        <div className="flex h-full items-center justify-center text-xs text-bambu-gray cursor-pointer">
          {error || 'Đang tải màn hình...'}
        </div>
      )}
      {error && imgSrc && (
        <div className="absolute inset-x-0 bottom-2 flex justify-center pointer-events-none">
          <span className="rounded bg-black/80 border border-amber-500/40 px-2.5 py-1 text-[11px] text-amber-300">
            {error}
          </span>
        </div>
      )}
      {!hideFpsBadge && (
        <div className="pointer-events-none absolute top-1.5 right-1.5 rounded bg-black/70 px-1.5 py-0.5 text-[10px] font-mono text-bambu-green">
          {fps} fps
        </div>
      )}
    </div>
  );
}
