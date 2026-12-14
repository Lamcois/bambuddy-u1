import { useState, useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Flame, Move, Fan, Play, Pause, Square, Terminal, AlertTriangle, Layers } from 'lucide-react';
import { api, type Printer, type PrinterStatus } from '../api/client';
import { useToast } from '../contexts/ToastContext';
import { ConfirmModal } from './ConfirmModal';
import { FloatingPanel } from './FloatingPanel';

type ControlTab = 'temps' | 'toolheads' | 'move' | 'fans' | 'printing' | 'macros';

interface MoonrakerControlModalProps {
  printer: Printer;
  status: PrinterStatus;
  onClose: () => void;
}

export function MoonrakerControlModal({ printer, status, onClose }: MoonrakerControlModalProps) {
  const { showToast } = useToast();
  const [tab, setTab] = useState<ControlTab>('temps');
  const [busy, setBusy] = useState(false);

  const mr = status.moonraker;
  const toolheads = mr?.toolheads || [0, 1, 2, 3].map((i) => ({
    index: i,
    label: `T${i + 1}`,
    active: (status.active_extruder ?? 0) === i,
    temp: 0,
    target: 0,
    pa: null,
    material: '',
    vendor: '',
    color: '#6b7280',
  }));
  const isBusyPrint = status.state === 'RUNNING' || status.state === 'PAUSE';

  // Temps state
  const [toolTargets, setToolTargets] = useState<number[]>([0, 0, 0, 0]);
  const [bedTarget, setBedTarget] = useState<number>(0);

  // Toolhead tab state
  const [selectedTool, setSelectedTool] = useState<number>(mr?.active_extruder ?? 0);
  const [extrudeLen, setExtrudeLen] = useState<number>(10);
  const [filColor, setFilColor] = useState<string>('#FFFFFF');
  const [filMaterial, setFilMaterial] = useState<string>('PLA');
  const [filVendor, setFilVendor] = useState<string>('Generic');
  const [paInput, setPaInput] = useState<string>('0.04');

  // Move tab state
  const [jogStep, setJogStep] = useState<number>(10);

  // Printing tab state
  const [speedInput, setSpeedInput] = useState<number>(mr?.speed_percent ?? 100);
  const [flowInput, setFlowInput] = useState<number>(mr?.flow_percent ?? 100);

  // Confirmations
  const [confirmAction, setConfirmAction] = useState<{
    title: string;
    message: string;
    onConfirm: () => Promise<void>;
  } | null>(null);

  useEffect(() => {
    const th = toolheads[selectedTool];
    if (th) {
      setFilColor(th.color || '#FFFFFF');
      setFilMaterial(th.material || 'PLA');
      setFilVendor(th.vendor || 'Generic');
      setPaInput(th.pa != null ? String(th.pa) : '0.04');
    }
  }, [selectedTool]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !confirmAction) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, confirmAction]);

  const { data: macrosData } = useQuery({
    queryKey: ['moonraker-macros', printer.id],
    queryFn: () => api.getMoonrakerMacros(printer.id),
    enabled: tab === 'macros',
  });

  const runCmd = async (payload: Record<string, unknown>, okMsg?: string) => {
    setBusy(true);
    try {
      await api.sendMoonrakerCommand(printer.id, payload);
      if (okMsg) showToast(okMsg, 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Lệnh Moonraker thất bại';
      showToast(msg, 'error');
    } finally {
      setBusy(false);
    }
  };

  const tabs: { id: ControlTab; label: string; icon: typeof Flame }[] = [
    { id: 'temps', label: 'Nhiệt độ', icon: Flame },
    { id: 'toolheads', label: 'Đầu in', icon: Layers },
    { id: 'move', label: 'Di chuyển', icon: Move },
    { id: 'fans', label: 'Quạt & đèn', icon: Fan },
    { id: 'printing', label: 'Đang in', icon: Play },
    { id: 'macros', label: 'Macro', icon: Terminal },
  ];

  const activeTh = toolheads[selectedTool] || toolheads[0];

  return (
    <>
      <FloatingPanel
        storageKey={`bambuddy-u1-control-${printer.id}`}
        title={`Điều khiển — ${printer.name}`}
        subtitle={`${status.state || 'IDLE'} • ${printer.ip_address}${isBusyPrint ? ' • Đang khóa di chuyển / đổi đầu khi đang in' : ''}`}
        defaultWidth={760}
        defaultHeight={560}
        minWidth={460}
        minHeight={360}
        defaultX={40}
        defaultY={70}
        onClose={onClose}
      >
        {/* Tabs */}
        <div className="flex flex-wrap gap-1 px-4 pt-2 border-b border-bambu-dark-tertiary bg-bambu-dark/40 shrink-0">
          {tabs.map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-t-lg border-b-2 transition-colors ${
                  active
                    ? 'border-bambu-green text-bambu-green bg-bambu-dark-secondary'
                    : 'border-transparent text-bambu-gray hover:text-white'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                {item.label}
              </button>
            );
          })}
        </div>

        {/* Content */}
        <div className="flex-1 min-h-0 overflow-y-auto p-5 space-y-4">
          {tab === 'temps' && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs text-bambu-gray">
                  Cavity hiện tại: <span className="text-white font-semibold">{mr?.cavity_temp != null ? `${Math.round(mr.cavity_temp)}°C` : '—'}</span>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => runCmd({ action: 'turn_off_heaters' }, 'Đã tắt nung tất cả')}
                  className="px-3 py-1.5 rounded-lg bg-red-500/15 text-red-400 hover:bg-red-500/25 text-xs font-medium"
                >
                  Tắt nung tất cả
                </button>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {toolheads.map((th, idx) => {
                  const heaterName = idx === 0 ? 'extruder' : `extruder${idx}`;
                  return (
                    <div key={idx} className="rounded-lg border border-bambu-dark-tertiary bg-bambu-dark p-3 space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-sm font-semibold text-white">{th.label} ({th.material || '—'})</span>
                        <span className="text-xs text-bambu-gray">{th.temp}°C / {th.target}°C</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <input
                          type="number"
                          min={0}
                          max={320}
                          value={toolTargets[idx]}
                          onChange={(e) => {
                            const next = [...toolTargets];
                            next[idx] = Number(e.target.value) || 0;
                            setToolTargets(next);
                          }}
                          className="w-24 px-2 py-1 rounded bg-bambu-dark-secondary border border-bambu-dark-tertiary text-white text-xs"
                        />
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => runCmd({ action: 'heater_temp', heater: heaterName, value: toolTargets[idx] })}
                          className="px-2.5 py-1 rounded bg-bambu-green text-black text-xs font-semibold"
                        >
                          Đặt
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => runCmd({ action: 'heater_temp', heater: heaterName, value: 210 })}
                          className="px-2 py-1 rounded bg-bambu-dark-tertiary text-white text-xs"
                        >
                          PLA 210°
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => runCmd({ action: 'heater_temp', heater: heaterName, value: 240 })}
                          className="px-2 py-1 rounded bg-bambu-dark-tertiary text-white text-xs"
                        >
                          PETG 240°
                        </button>
                      </div>
                    </div>
                  );
                })}
                <div className="rounded-lg border border-bambu-dark-tertiary bg-bambu-dark p-3 space-y-2 sm:col-span-2">
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-semibold text-white">Bàn in (heater_bed)</span>
                    <span className="text-xs text-bambu-gray">
                      {Math.round(status.temperatures?.bed ?? 0)}°C / {Math.round(status.temperatures?.bed_target ?? 0)}°C
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      min={0}
                      max={120}
                      value={bedTarget}
                      onChange={(e) => setBedTarget(Number(e.target.value) || 0)}
                      className="w-24 px-2 py-1 rounded bg-bambu-dark-secondary border border-bambu-dark-tertiary text-white text-xs"
                    />
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => runCmd({ action: 'heater_temp', heater: 'heater_bed', value: bedTarget })}
                      className="px-2.5 py-1 rounded bg-bambu-green text-black text-xs font-semibold"
                    >
                      Đặt
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => runCmd({ action: 'heater_temp', heater: 'heater_bed', value: 60 })}
                      className="px-2 py-1 rounded bg-bambu-dark-tertiary text-white text-xs"
                    >
                      PLA 60°
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => runCmd({ action: 'heater_temp', heater: 'heater_bed', value: 75 })}
                      className="px-2 py-1 rounded bg-bambu-dark-tertiary text-white text-xs"
                    >
                      PETG 75°
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => runCmd({ action: 'heater_temp', heater: 'heater_bed', value: 0 })}
                      className="px-2 py-1 rounded bg-bambu-dark-tertiary text-bambu-gray text-xs"
                    >
                      Tắt
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {tab === 'toolheads' && (
            <div className="space-y-4">
              <div className="flex flex-wrap gap-2">
                {toolheads.map((th, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => setSelectedTool(idx)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 border ${
                      selectedTool === idx ? 'border-sky-400 bg-sky-500/15 text-white' : 'border-bambu-dark-tertiary bg-bambu-dark text-bambu-gray'
                    }`}
                  >
                    <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: th.color || '#6b7280' }} />
                    {th.label} ({th.temp}°)
                    {th.active && <span className="w-1.5 h-1.5 rounded-full bg-bambu-green" />}
                  </button>
                ))}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="rounded-lg border border-bambu-dark-tertiary bg-bambu-dark p-3 space-y-2.5">
                  <div className="text-xs font-semibold text-white">Đổi đầu &amp; Đùn/Rút ({activeTh?.label})</div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={busy || isBusyPrint}
                      onClick={() => runCmd({ action: 'switch_tool', index: selectedTool }, `Đã chuyển sang ${activeTh?.label}`)}
                      className="px-3 py-1.5 rounded-lg bg-sky-500 text-white text-xs font-medium disabled:opacity-40"
                    >
                      Chọn đầu {activeTh?.label} (T{selectedTool} A0)
                    </button>
                    <button
                      type="button"
                      disabled={busy || isBusyPrint}
                      onClick={() => runCmd({ action: 'feed_lane', index: selectedTool }, `Đang nạp làn E${selectedTool}`)}
                      className="px-2.5 py-1.5 rounded-lg bg-bambu-dark-tertiary text-white text-xs disabled:opacity-40"
                    >
                      Nạp nhựa
                    </button>
                    <button
                      type="button"
                      disabled={busy || isBusyPrint}
                      onClick={() => runCmd({ action: 'unload_lane', index: selectedTool }, `Đang rút làn E${selectedTool}`)}
                      className="px-2.5 py-1.5 rounded-lg bg-bambu-dark-tertiary text-white text-xs disabled:opacity-40"
                    >
                      Rút khỏi đầu
                    </button>
                  </div>
                  <div className="flex items-center gap-2 pt-1">
                    {[5, 10, 50].map((mm) => (
                      <button
                        key={mm}
                        type="button"
                        onClick={() => setExtrudeLen(mm)}
                        className={`px-2 py-1 rounded text-xs ${extrudeLen === mm ? 'bg-sky-500 text-white' : 'bg-bambu-dark-tertiary text-bambu-gray'}`}
                      >
                        {mm}mm
                      </button>
                    ))}
                    <button
                      type="button"
                      disabled={busy || isBusyPrint}
                      onClick={() => runCmd({ action: 'extrude', delta: -extrudeLen })}
                      className="px-2.5 py-1 rounded bg-bambu-dark-tertiary text-white text-xs disabled:opacity-40"
                    >
                      Rút (-{extrudeLen})
                    </button>
                    <button
                      type="button"
                      disabled={busy || isBusyPrint}
                      onClick={() => runCmd({ action: 'extrude', delta: extrudeLen })}
                      className="px-2.5 py-1 rounded bg-bambu-dark-tertiary text-white text-xs disabled:opacity-40"
                    >
                      Đùn (+{extrudeLen})
                    </button>
                  </div>
                </div>

                <div className="rounded-lg border border-bambu-dark-tertiary bg-bambu-dark p-3 space-y-2.5">
                  <div className="text-xs font-semibold text-white">Nhựa &amp; Pressure Advance ({activeTh?.label})</div>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="color"
                      value={filColor}
                      onChange={(e) => setFilColor(e.target.value)}
                      className="w-8 h-7 rounded bg-transparent border border-bambu-dark-tertiary cursor-pointer"
                    />
                    <input
                      type="text"
                      value={filMaterial}
                      onChange={(e) => setFilMaterial(e.target.value)}
                      placeholder="PLA / PETG"
                      className="w-20 px-2 py-1 rounded bg-bambu-dark-secondary border border-bambu-dark-tertiary text-white text-xs"
                    />
                    <input
                      type="text"
                      value={filVendor}
                      onChange={(e) => setFilVendor(e.target.value)}
                      placeholder="Hãng"
                      className="w-24 px-2 py-1 rounded bg-bambu-dark-secondary border border-bambu-dark-tertiary text-white text-xs"
                    />
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => runCmd({ action: 'filament_meta', index: selectedTool, color: filColor, material: filMaterial, vendor: filVendor }, 'Đã lưu thông tin nhựa')}
                      className="px-2.5 py-1 rounded bg-bambu-green text-black text-xs font-semibold"
                    >
                      Lưu nhựa
                    </button>
                  </div>
                  <div className="flex items-center gap-2 pt-1">
                    <span className="text-xs text-bambu-gray">PA hiện tại: {activeTh?.pa ?? '—'}</span>
                    <input
                      type="number"
                      step="0.001"
                      value={paInput}
                      onChange={(e) => setPaInput(e.target.value)}
                      className="w-24 px-2 py-1 rounded bg-bambu-dark-secondary border border-bambu-dark-tertiary text-white text-xs"
                    />
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => runCmd({ action: 'set_pa', index: selectedTool, advance: parseFloat(paInput) || 0 }, 'Đã đặt PA')}
                      className="px-2.5 py-1 rounded bg-sky-500 text-white text-xs font-medium"
                    >
                      Đặt PA
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {tab === 'move' && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  {[0.1, 1, 10].map((s) => (
                    <button
                      key={s}
                      type="button"
                      onClick={() => setJogStep(s)}
                      className={`px-3 py-1 rounded-lg text-xs font-medium ${jogStep === s ? 'bg-sky-500 text-white' : 'bg-bambu-dark text-bambu-gray'}`}
                    >
                      {s} mm
                    </button>
                  ))}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button type="button" disabled={busy || isBusyPrint} onClick={() => runCmd({ action: 'home', axes: '' })} className="px-3 py-1 rounded-lg bg-bambu-dark text-white text-xs disabled:opacity-40">Home Tất cả</button>
                  <button type="button" disabled={busy || isBusyPrint} onClick={() => runCmd({ action: 'home', axes: 'X Y' })} className="px-3 py-1 rounded-lg bg-bambu-dark text-white text-xs disabled:opacity-40">Home XY</button>
                  <button type="button" disabled={busy || isBusyPrint} onClick={() => runCmd({ action: 'home', axes: 'Z' })} className="px-3 py-1 rounded-lg bg-bambu-dark text-white text-xs disabled:opacity-40">Home Z</button>
                  <button type="button" disabled={busy || isBusyPrint} onClick={() => runCmd({ action: 'motors_off' })} className="px-3 py-1 rounded-lg bg-red-500/15 text-red-400 text-xs disabled:opacity-40">Tắt motor (M84)</button>
                </div>
              </div>
              <div className="grid grid-cols-3 gap-2 max-w-sm">
                <div />
                <button type="button" disabled={busy || isBusyPrint} onClick={() => runCmd({ action: 'jog', axis: 'Y', delta: jogStep })} className="py-2 rounded-lg bg-bambu-dark text-white text-xs font-semibold disabled:opacity-40">Y+{jogStep}</button>
                <button type="button" disabled={busy || isBusyPrint} onClick={() => runCmd({ action: 'jog', axis: 'Z', delta: jogStep })} className="py-2 rounded-lg bg-bambu-dark text-white text-xs font-semibold disabled:opacity-40">Z+{jogStep}</button>
                <button type="button" disabled={busy || isBusyPrint} onClick={() => runCmd({ action: 'jog', axis: 'X', delta: -jogStep })} className="py-2 rounded-lg bg-bambu-dark text-white text-xs font-semibold disabled:opacity-40">X-{jogStep}</button>
                <div className="flex items-center justify-center text-[11px] text-bambu-gray font-mono">
                  {mr?.position ? `${mr.position[0]}, ${mr.position[1]}, ${mr.position[2]}` : '0, 0, 0'}
                </div>
                <button type="button" disabled={busy || isBusyPrint} onClick={() => runCmd({ action: 'jog', axis: 'X', delta: jogStep })} className="py-2 rounded-lg bg-bambu-dark text-white text-xs font-semibold disabled:opacity-40">X+{jogStep}</button>
                <div />
                <button type="button" disabled={busy || isBusyPrint} onClick={() => runCmd({ action: 'jog', axis: 'Y', delta: -jogStep })} className="py-2 rounded-lg bg-bambu-dark text-white text-xs font-semibold disabled:opacity-40">Y-{jogStep}</button>
                <button type="button" disabled={busy || isBusyPrint} onClick={() => runCmd({ action: 'jog', axis: 'Z', delta: -jogStep })} className="py-2 rounded-lg bg-bambu-dark text-white text-xs font-semibold disabled:opacity-40">Z-{jogStep}</button>
              </div>
            </div>
          )}

          {tab === 'fans' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {[
                { label: 'Quạt làm mát (M106)', val: mr?.fans?.part ?? mr?.fan_percent ?? 0, onSet: (v: number) => runCmd({ action: 'fan', value: v }) },
                { label: 'Cavity Fan', val: mr?.fans?.cavity ?? 0, onSet: (v: number) => runCmd({ action: 'generic_fan', fan: 'cavity_fan', value: v }) },
                { label: 'Exhaust Fan', val: mr?.fans?.exhaust ?? 0, onSet: (v: number) => runCmd({ action: 'generic_fan', fan: 'exhaust_fan', value: v }) },
                { label: 'Circulation Fan', val: mr?.fans?.circulation ?? 0, onSet: (v: number) => runCmd({ action: 'generic_fan', fan: 'circulation_fan', value: v }) },
              ].map((f) => (
                <div key={f.label} className="rounded-lg border border-bambu-dark-tertiary bg-bambu-dark p-3 flex items-center justify-between">
                  <div>
                    <div className="text-xs text-bambu-gray">{f.label}</div>
                    <div className="text-sm font-semibold text-white">{f.val}%</div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button type="button" disabled={busy} onClick={() => f.onSet(Math.max(0, f.val - 10))} className="px-2.5 py-1 rounded bg-bambu-dark-tertiary text-white text-xs">-10%</button>
                    <button type="button" disabled={busy} onClick={() => f.onSet(Math.min(100, f.val + 10))} className="px-2.5 py-1 rounded bg-bambu-dark-tertiary text-white text-xs">+10%</button>
                    <button type="button" disabled={busy} onClick={() => f.onSet(0)} className="px-2 py-1 rounded bg-bambu-dark-tertiary text-bambu-gray text-xs">0%</button>
                  </div>
                </div>
              ))}
              <div className="rounded-lg border border-bambu-dark-tertiary bg-bambu-dark p-3 flex items-center justify-between sm:col-span-2">
                <div>
                  <div className="text-xs text-bambu-gray">Đèn khoang in (cavity_led)</div>
                  <div className="text-sm font-semibold text-white">{mr?.led_on ? 'Đang BẬT' : 'Đang TẮT'}</div>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => runCmd({ action: 'led', on: !mr?.led_on })}
                  className={`px-4 py-1.5 rounded-lg text-xs font-semibold ${mr?.led_on ? 'bg-bambu-green text-black' : 'bg-bambu-dark-tertiary text-white'}`}
                >
                  {mr?.led_on ? 'Tắt đèn' : 'Bật đèn'}
                </button>
              </div>
            </div>
          )}

          {tab === 'printing' && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={async () => {
                    try {
                      await (status.state === 'PAUSE' ? api.resumePrint(printer.id) : api.pausePrint(printer.id));
                    } catch (e) {
                      showToast((e as Error).message, 'error');
                    }
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-bambu-dark text-white text-xs font-medium"
                >
                  {status.state === 'PAUSE' ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
                  {status.state === 'PAUSE' ? 'Tiếp tục' : 'Tạm dừng'}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    setConfirmAction({
                      title: 'Hủy bản in',
                      message: `Bạn có chắc chắn muốn hủy bản in hiện tại trên ${printer.name}?`,
                      onConfirm: async () => {
                        await api.stopPrint(printer.id);
                        showToast('Đã gửi lệnh hủy in', 'info');
                      },
                    })
                  }
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-red-500/15 text-red-400 text-xs font-medium"
                >
                  <Square className="w-3.5 h-3.5" />
                  Hủy in
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    setConfirmAction({
                      title: 'DỪNG KHẨN CẤP (M112)',
                      message: 'Lệnh M112 sẽ ngắt Klipper ngay lập tức và cần khởi động lại firmware. Tiếp tục?',
                      onConfirm: async () => runCmd({ action: 'emergency_stop' }, 'Đã gửi M112'),
                    })
                  }
                  className="ml-auto inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-red-600 text-white text-xs font-semibold"
                >
                  <AlertTriangle className="w-3.5 h-3.5" />
                  Dừng khẩn (M112)
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="rounded-lg border border-bambu-dark-tertiary bg-bambu-dark p-3 flex items-center justify-between">
                  <span className="text-xs text-bambu-gray">Tốc độ in (M220)</span>
                  <div className="flex items-center gap-2">
                    <input type="number" min={10} max={300} value={speedInput} onChange={(e) => setSpeedInput(Number(e.target.value) || 100)} className="w-20 px-2 py-1 rounded bg-bambu-dark-secondary border border-bambu-dark-tertiary text-white text-xs" />
                    <button type="button" disabled={busy} onClick={() => runCmd({ action: 'speed', value: speedInput })} className="px-2.5 py-1 rounded bg-bambu-green text-black text-xs font-semibold">Đặt %</button>
                  </div>
                </div>
                <div className="rounded-lg border border-bambu-dark-tertiary bg-bambu-dark p-3 flex items-center justify-between">
                  <span className="text-xs text-bambu-gray">Lưu lượng (M221)</span>
                  <div className="flex items-center gap-2">
                    <input type="number" min={10} max={200} value={flowInput} onChange={(e) => setFlowInput(Number(e.target.value) || 100)} className="w-20 px-2 py-1 rounded bg-bambu-dark-secondary border border-bambu-dark-tertiary text-white text-xs" />
                    <button type="button" disabled={busy} onClick={() => runCmd({ action: 'flow', value: flowInput })} className="px-2.5 py-1 rounded bg-bambu-green text-black text-xs font-semibold">Đặt %</button>
                  </div>
                </div>
              </div>

              <div className="rounded-lg border border-bambu-dark-tertiary bg-bambu-dark p-3 space-y-2">
                <div className="text-xs font-semibold text-white">Bỏ vật thể (EXCLUDE_OBJECT)</div>
                {(mr?.exclude_object?.objects?.length ?? 0) === 0 ? (
                  <p className="text-xs text-bambu-gray">Không có danh sách vật thể trong bản in hiện tại.</p>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {mr!.exclude_object!.objects.map((objName) => {
                      const excluded = mr!.exclude_object!.excluded_objects.includes(objName);
                      return (
                        <button
                          key={objName}
                          type="button"
                          disabled={busy || excluded}
                          onClick={() =>
                            setConfirmAction({
                              title: 'Bỏ vật thể',
                              message: `Bỏ in vật thể "${objName}"?`,
                              onConfirm: async () => runCmd({ action: 'exclude_object', name: objName }, `Đã bỏ ${objName}`),
                            })
                          }
                          className={`px-2.5 py-1 rounded text-xs ${excluded ? 'bg-red-500/20 text-red-400 line-through' : 'bg-bambu-dark-tertiary text-white hover:bg-red-500/20'}`}
                        >
                          {objName}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === 'macros' && (
            <div className="space-y-2">
              <div className="text-xs text-bambu-gray">Danh sách macro người dùng (đã ẩn macro bắt đầu bằng _ hoặc INNER_):</div>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {(macrosData?.macros || []).map((name) => (
                  <button
                    key={name}
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      setConfirmAction({
                        title: 'Chạy Macro',
                        message: `Thực thi macro "${name}" trên ${printer.name}?`,
                        onConfirm: async () => runCmd({ action: 'macro', name }, `Đã chạy ${name}`),
                      })
                    }
                    className="px-3 py-2 rounded-lg border border-bambu-dark-tertiary bg-bambu-dark hover:border-bambu-green text-left text-xs text-white truncate"
                  >
                    {name}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </FloatingPanel>

      {confirmAction && (
        <ConfirmModal
          title={confirmAction.title}
          message={confirmAction.message}
          confirmVariant="danger"
          onConfirm={async () => {
            await confirmAction.onConfirm();
            setConfirmAction(null);
          }}
          onCancel={() => setConfirmAction(null)}
        />
      )}
    </>
  );
}
