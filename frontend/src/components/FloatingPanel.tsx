import { useEffect, useRef, useState, type ReactNode } from 'react';
import { GripVertical, Maximize2, Minimize2, Minus, X } from 'lucide-react';

interface FloatingPanelState {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface FloatingPanelProps {
  storageKey: string;
  title: string;
  subtitle?: string;
  headerExtra?: ReactNode;
  defaultWidth: number;
  defaultHeight: number;
  minWidth?: number;
  minHeight?: number;
  defaultX?: number;
  defaultY?: number;
  onClose: () => void;
  children: ReactNode;
}

let topZCounter = 42;

export function FloatingPanel({
  storageKey,
  title,
  subtitle,
  headerExtra,
  defaultWidth,
  defaultHeight,
  minWidth = 280,
  minHeight = 200,
  defaultX,
  defaultY,
  onClose,
  children,
}: FloatingPanelProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isResizing, setIsResizing] = useState(false);
  const [isMinimized, setIsMinimized] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [zIndex, setZIndex] = useState(() => ++topZCounter);
  const [dragOffset, setDragOffset] = useState({ x: 0, y: 0 });

  const [panelState, setPanelState] = useState<FloatingPanelState>(() => {
    const winW = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const winH = typeof window !== 'undefined' ? window.innerHeight : 800;
    const w = Math.min(defaultWidth, Math.max(minWidth, winW - 40));
    const h = Math.min(defaultHeight, Math.max(minHeight, winH - 40));
    const fallbackX = defaultX ?? Math.max(20, Math.round((winW - w) / 2));
    const fallbackY = defaultY ?? Math.max(20, Math.round((winH - h) / 2));

    try {
      const saved = localStorage.getItem(storageKey);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (typeof parsed.x === 'number' && typeof parsed.y === 'number') {
          const pw = Math.max(minWidth, Math.min(parsed.width ?? w, winW - 20));
          const ph = Math.max(minHeight, Math.min(parsed.height ?? h, winH - 20));
          return {
            x: Math.max(0, Math.min(parsed.x, winW - 80)),
            y: Math.max(0, Math.min(parsed.y, winH - 60)),
            width: pw,
            height: ph,
          };
        }
      }
    } catch {
      // Ignore invalid localStorage payload
    }

    return {
      x: Math.max(0, Math.min(fallbackX, winW - w)),
      y: Math.max(0, Math.min(fallbackY, winH - h)),
      width: w,
      height: h,
    };
  });

  useEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(panelState));
    } catch {
      // Ignore storage quota errors
    }
  }, [storageKey, panelState]);

  const bringToFront = () => {
    topZCounter = topZCounter >= 49 ? 42 : topZCounter + 1;
    setZIndex(topZCounter);
  };

  const handleMouseDown = (e: React.MouseEvent) => {
    if (isFullscreen || (e.target as HTMLElement).closest('.no-drag')) return;
    bringToFront();
    setIsDragging(true);
    setDragOffset({
      x: e.clientX - panelState.x,
      y: e.clientY - panelState.y,
    });
  };

  const handleTouchStart = (e: React.TouchEvent) => {
    if (isFullscreen || (e.target as HTMLElement).closest('.no-drag')) return;
    bringToFront();
    const touch = e.touches[0];
    setIsDragging(true);
    setDragOffset({
      x: touch.clientX - panelState.x,
      y: touch.clientY - panelState.y,
    });
  };

  const handleResizeMouseDown = (e: React.MouseEvent) => {
    e.stopPropagation();
    bringToFront();
    setIsResizing(true);
  };

  const handleResizeTouchStart = (e: React.TouchEvent) => {
    e.stopPropagation();
    bringToFront();
    setIsResizing(true);
  };

  useEffect(() => {
    if (!isDragging && !isResizing) return;

    const applyMove = (clientX: number, clientY: number) => {
      if (isDragging) {
        setPanelState((prev) => ({
          ...prev,
          x: Math.max(0, Math.min(clientX - dragOffset.x, window.innerWidth - Math.min(prev.width, 160))),
          y: Math.max(0, Math.min(clientY - dragOffset.y, window.innerHeight - 44)),
        }));
      } else if (isResizing && containerRef.current) {
        const rect = containerRef.current.getBoundingClientRect();
        setPanelState((prev) => ({
          ...prev,
          width: Math.max(minWidth, Math.min(clientX - rect.left, window.innerWidth - prev.x - 10)),
          height: Math.max(minHeight, Math.min(clientY - rect.top, window.innerHeight - prev.y - 10)),
        }));
      }
    };

    const onMouseMove = (e: MouseEvent) => applyMove(e.clientX, e.clientY);
    const onTouchMove = (e: TouchEvent) => {
      e.preventDefault();
      const touch = e.touches[0];
      applyMove(touch.clientX, touch.clientY);
    };
    const onEnd = () => {
      setIsDragging(false);
      setIsResizing(false);
    };

    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onEnd);
    document.addEventListener('touchmove', onTouchMove, { passive: false });
    document.addEventListener('touchend', onEnd);
    document.addEventListener('touchcancel', onEnd);
    return () => {
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onEnd);
      document.removeEventListener('touchmove', onTouchMove);
      document.removeEventListener('touchend', onEnd);
      document.removeEventListener('touchcancel', onEnd);
    };
  }, [isDragging, isResizing, dragOffset, minWidth, minHeight]);

  return (
    <div
      ref={containerRef}
      onMouseDown={bringToFront}
      className={`${
        isFullscreen
          ? 'fixed inset-0 z-[95]'
          : 'fixed rounded-xl border border-bambu-dark-tertiary shadow-2xl'
      } flex flex-col bg-bambu-dark-secondary overflow-hidden`}
      style={
        isFullscreen
          ? undefined
          : {
              left: panelState.x,
              top: panelState.y,
              width: isMinimized ? Math.max(260, Math.min(340, panelState.width)) : panelState.width,
              height: isMinimized ? 44 : panelState.height,
              zIndex,
            }
      }
    >
      {/* Header */}
      <div
        className={`flex items-center justify-between gap-2 px-3 py-2 bg-bambu-dark border-b border-bambu-dark-tertiary select-none ${
          isFullscreen ? '' : 'cursor-grab active:cursor-grabbing'
        }`}
        onMouseDown={handleMouseDown}
        onTouchStart={handleTouchStart}
      >
        <div className="flex items-center gap-2 min-w-0">
          <GripVertical className="w-4 h-4 text-bambu-gray shrink-0" />
          <div className="min-w-0">
            <div className="text-xs font-semibold text-white truncate">{title}</div>
            {subtitle && !isMinimized && (
              <div className="text-[10px] text-bambu-gray truncate">{subtitle}</div>
            )}
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0 no-drag">
          {headerExtra}
          {!isFullscreen && (
            <button
              type="button"
              onClick={() => setIsMinimized((v) => !v)}
              className="p-1 rounded hover:bg-bambu-dark-tertiary text-bambu-gray hover:text-white transition-colors"
              title={isMinimized ? 'Mở rộng' : 'Thu gọn'}
            >
              <Minus className="w-3.5 h-3.5" />
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setIsMinimized(false);
              setIsFullscreen((v) => !v);
            }}
            className="p-1 rounded hover:bg-bambu-dark-tertiary text-bambu-gray hover:text-white transition-colors"
            title={isFullscreen ? 'Thu nhỏ cửa sổ' : 'Phóng to toàn màn hình'}
          >
            {isFullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded hover:bg-bambu-dark-tertiary text-bambu-gray hover:text-white transition-colors"
            title="Đóng"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Body */}
      {!isMinimized && (
        <div className="relative flex-1 min-h-0 flex flex-col overflow-hidden">
          {children}
        </div>
      )}

      {/* Resize handle */}
      {!isMinimized && !isFullscreen && (
        <div
          onMouseDown={handleResizeMouseDown}
          onTouchStart={handleResizeTouchStart}
          title="Kéo để thay đổi kích thước"
          className="no-drag absolute bottom-0 right-0 w-4 h-4 cursor-nwse-resize z-20 flex items-end justify-end p-0.5 text-bambu-gray/60 hover:text-white"
        >
          <svg viewBox="0 0 12 12" className="w-3 h-3 fill-none stroke-current" strokeWidth="1.5">
            <path d="M4 11L11 4M8 11L11 8" />
          </svg>
        </div>
      )}
    </div>
  );
}
