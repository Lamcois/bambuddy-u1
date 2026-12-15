import { useState, useMemo, useCallback } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import {
  Upload,
  Loader2,
  Search,
  Trash2,
  Pencil,
  Copy,
  Plus,
  X,
  Save,
  Code2,
  SlidersHorizontal,
  ChevronDown,
  ChevronUp,
  HardDrive,
  Droplet,
  Settings2,
  Layers,
  AlertCircle,
  CheckSquare,
  Square,
} from 'lucide-react';
import { api } from '../api/client';
import type { LocalPreset, LocalPresetsResponse } from '../api/client';
import { Card, CardContent } from './Card';
import { Button } from './Button';
import { useToast } from '../contexts/ToastContext';
import { useAuth } from '../contexts/AuthContext';

// Known material types for name-parsing fallback
const MATERIAL_TYPES = ['PLA', 'PETG', 'PCTG', 'ABS', 'ASA', 'TPU', 'PC', 'PA', 'PVA', 'HIPS', 'PP', 'PET', 'NYLON'];

const FILAMENT_TYPE_COLORS: Record<string, string> = {
  PLA: 'E8E8E8', PETG: '4A90D9', ABS: 'E67E22', ASA: 'D35400',
  TPU: '9B59B6', PC: 'BDC3C7', PA: '2ECC71', NYLON: '2ECC71',
  PVA: 'F1C40F', HIPS: '95A5A6', PP: 'ECF0F1', PET: '3498DB',
};

// Extract material type from preset name as fallback
function parseMaterialFromName(name: string): string | null {
  const upper = name.toUpperCase();
  for (const mat of MATERIAL_TYPES) {
    if (new RegExp(`\\b${mat}\\b`).test(upper)) return mat;
  }
  return null;
}

// Extract vendor from preset name (text before the material type)
function parseVendorFromName(name: string): string | null {
  // Strip printer/nozzle suffix first (e.g. "@BBL X1C")
  const clean = name.replace(/@.+$/, '').trim();
  const upper = clean.toUpperCase();
  for (const mat of MATERIAL_TYPES) {
    const idx = upper.indexOf(mat);
    if (idx > 0) {
      const vendor = clean.slice(0, idx).trim();
      // Skip if vendor looks like a generic prefix (e.g., "Generic", "Bambu")
      if (vendor && vendor.length > 1) return vendor;
    }
  }
  return null;
}

type MachineFilter = 'all' | 'a1' | 'u1';
type PresetType = 'filament' | 'process' | 'printer';

function detectPresetMachine(preset: LocalPreset): 'u1' | 'a1' | 'other' {
  const haystack = [preset.name, preset.compatible_printers ?? '', preset.inherits ?? ''].join(' ');
  if (/snapmaker|\bu1\b/i.test(haystack)) return 'u1';
  if (/\ba1\b|bambu lab a1|bbl a1/i.test(haystack)) return 'a1';
  return 'other';
}

function getSettingScalar(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  if (v === undefined || v === null) return '';
  if (Array.isArray(v)) return v[0] !== undefined && v[0] !== null ? String(v[0]) : '';
  return String(v);
}

function setSettingValue(
  obj: Record<string, unknown>,
  key: string,
  value: string,
  asArray: boolean,
): Record<string, unknown> {
  const next = { ...obj };
  if (value === '') {
    delete next[key];
    return next;
  }
  const existing = obj[key];
  if (Array.isArray(existing) || asArray) {
    next[key] = [value];
  } else {
    next[key] = value;
  }
  return next;
}

function getCompatiblePrintersText(obj: Record<string, unknown>): string {
  const v = obj.compatible_printers;
  if (Array.isArray(v)) return v.map(String).join(', ');
  if (typeof v === 'string') return v;
  return '';
}

function setCompatiblePrintersText(obj: Record<string, unknown>, text: string): Record<string, unknown> {
  const next = { ...obj };
  const items = text
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (items.length === 0) {
    delete next.compatible_printers;
  } else {
    next.compatible_printers = items;
  }
  return next;
}

function normalizeHexColor(raw: string): string {
  const clean = raw.trim().replace(/^#/, '').slice(0, 6);
  return /^[0-9a-fA-F]{6}$/.test(clean) ? `#${clean}` : '#00ae42';
}

function makeDefaultSetting(presetType: PresetType, name: string): Record<string, unknown> {
  if (presetType === 'filament') {
    return {
      name,
      type: 'filament',
      filament_type: ['PLA'],
      filament_vendor: ['Generic'],
      default_filament_colour: ['#00AE42'],
      nozzle_temperature: ['220'],
      nozzle_temperature_initial_layer: ['220'],
      textured_plate_temp: ['60'],
      textured_plate_temp_initial_layer: ['60'],
      filament_flow_ratio: ['0.98'],
    };
  }
  if (presetType === 'process') {
    return {
      name,
      type: 'process',
      layer_height: '0.2',
      initial_layer_print_height: '0.2',
      wall_loops: '2',
      sparse_infill_density: '15%',
      sparse_infill_pattern: 'gyroid',
      outer_wall_speed: '200',
      enable_support: '0',
    };
  }
  return {
    name,
    type: 'machine',
    nozzle_diameter: ['0.4'],
    printable_height: '256',
  };
}

function FieldInput({
  label,
  value,
  onChange,
  placeholder,
  type = 'text',
}: {
  label: string;
  value: string;
  onChange: (val: string) => void;
  placeholder?: string;
  type?: string;
}) {
  return (
    <label className="block">
      <span className="block text-xs text-bambu-gray mb-1">{label}</span>
      <input
        type={type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="w-full px-2.5 py-1.5 bg-bambu-dark border border-bambu-dark-tertiary rounded text-sm text-white placeholder-bambu-gray/50 focus:outline-none focus:border-bambu-green"
      />
    </label>
  );
}

interface EditorModalState {
  mode: 'edit' | 'create';
  presetId?: number;
  presetType: PresetType;
  initialName: string;
  initialSetting?: Record<string, unknown>;
}

function LocalPresetEditorModal({
  state,
  onClose,
  onSaved,
}: {
  state: EditorModalState;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { showToast } = useToast();
  const [presetType, setPresetType] = useState<PresetType>(state.presetType);
  const [name, setName] = useState(state.initialName);
  const [setting, setSetting] = useState<Record<string, unknown>>(
    () => state.initialSetting ?? makeDefaultSetting(state.presetType, state.initialName),
  );
  const [rawJson, setRawJson] = useState(() =>
    JSON.stringify(state.initialSetting ?? makeDefaultSetting(state.presetType, state.initialName), null, 2),
  );
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [editorTab, setEditorTab] = useState<'fields' | 'json'>('fields');
  const [loadedFromApi, setLoadedFromApi] = useState(state.presetId == null);

  const detailQuery = useQuery({
    queryKey: ['localPresetDetail', state.presetId],
    queryFn: () => api.getLocalPresetDetail(state.presetId!),
    enabled: state.presetId != null,
  });

  if (detailQuery.data && !loadedFromApi) {
    const loadedSetting = detailQuery.data.setting ?? {};
    setSetting(loadedSetting);
    setRawJson(JSON.stringify(loadedSetting, null, 2));
    setLoadedFromApi(true);
  }

  const updateSetting = (next: Record<string, unknown>) => {
    setSetting(next);
    setRawJson(JSON.stringify(next, null, 2));
    setJsonError(null);
  };

  const handleRawJsonChange = (text: string) => {
    setRawJson(text);
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        setSetting(parsed as Record<string, unknown>);
        setJsonError(null);
      } else {
        setJsonError('JSON phải là một object { ... }');
      }
    } catch (e) {
      setJsonError(e instanceof Error ? e.message : 'JSON không hợp lệ');
    }
  };

  const saveMutation = useMutation({
    mutationFn: async () => {
      const trimmedName = name.trim();
      if (!trimmedName) throw new Error('Tên profile không được để trống');
      if (jsonError) throw new Error(jsonError);
      const finalSetting = { ...setting, name: trimmedName };
      if (state.mode === 'edit' && state.presetId != null) {
        return api.updateLocalPreset(state.presetId, { name: trimmedName, setting: finalSetting });
      }
      return api.createLocalPreset({ name: trimmedName, preset_type: presetType, setting: finalSetting });
    },
    onSuccess: () => {
      showToast(state.mode === 'edit' ? 'Đã cập nhật profile' : 'Đã tạo profile mới');
      onSaved();
    },
    onError: (err: Error) => {
      showToast(err.message, 'error');
    },
  });

  const handlePresetTypeChange = (nextType: PresetType) => {
    setPresetType(nextType);
    if (state.mode === 'create' && state.presetId == null) {
      updateSetting(makeDefaultSetting(nextType, name));
    }
  };

  const colourRaw = getSettingScalar(setting, 'default_filament_colour');
  const colourPickerVal = normalizeHexColor(colourRaw);

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
      <div className="bg-bambu-dark-secondary border border-bambu-dark-tertiary rounded-lg w-full max-w-2xl max-h-[90vh] flex flex-col shadow-xl">
        <div className="flex items-center justify-between px-4 py-3 border-b border-bambu-dark-tertiary">
          <h3 className="text-base font-semibold text-white">
            {state.mode === 'edit' ? 'Sửa Local Profile' : state.presetId ? 'Nhân bản Local Profile' : 'Tạo Local Profile mới'}
          </h3>
          <button onClick={onClose} className="p-1 text-bambu-gray hover:text-white">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 overflow-y-auto space-y-4 flex-1">
          {!loadedFromApi && detailQuery.isLoading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="w-6 h-6 text-bambu-green animate-spin" />
            </div>
          ) : (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="sm:col-span-2">
                  <FieldInput label="Tên profile" value={name} onChange={setName} placeholder="VD: Snapmaker PLA Matte @U1" />
                </div>
                <div>
                  <span className="block text-xs text-bambu-gray mb-1">Loại profile</span>
                  <select
                    value={presetType}
                    disabled={state.mode === 'edit' || state.presetId != null}
                    onChange={(e) => handlePresetTypeChange(e.target.value as PresetType)}
                    className="w-full px-2.5 py-1.5 bg-bambu-dark border border-bambu-dark-tertiary rounded text-sm text-white disabled:opacity-60 focus:outline-none focus:border-bambu-green"
                  >
                    <option value="filament">Filament (Nhựa)</option>
                    <option value="process">Process (Setting in)</option>
                    <option value="printer">Printer (Máy U1 / A1)</option>
                  </select>
                </div>
              </div>

              <div className="flex items-center gap-2 border-b border-bambu-dark-tertiary pb-2">
                <button
                  type="button"
                  onClick={() => setEditorTab('fields')}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium transition-colors ${
                    editorTab === 'fields'
                      ? 'bg-bambu-green/20 text-bambu-green'
                      : 'text-bambu-gray hover:text-white'
                  }`}
                >
                  <SlidersHorizontal className="w-3.5 h-3.5" />
                  Thông số nhanh
                </button>
                <button
                  type="button"
                  onClick={() => setEditorTab('json')}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium transition-colors ${
                    editorTab === 'json'
                      ? 'bg-bambu-green/20 text-bambu-green'
                      : 'text-bambu-gray hover:text-white'
                  }`}
                >
                  <Code2 className="w-3.5 h-3.5" />
                  JSON đầy đủ
                </button>
              </div>

              {editorTab === 'fields' ? (
                <div className="space-y-3">
                  {presetType === 'filament' && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <FieldInput
                        label="Loại nhựa (filament_type)"
                        value={getSettingScalar(setting, 'filament_type')}
                        onChange={(v) => updateSetting(setSettingValue(setting, 'filament_type', v, true))}
                        placeholder="PLA / PETG / ABS..."
                      />
                      <FieldInput
                        label="Hãng (filament_vendor)"
                        value={getSettingScalar(setting, 'filament_vendor')}
                        onChange={(v) => updateSetting(setSettingValue(setting, 'filament_vendor', v, true))}
                        placeholder="Bambu / Generic / eSUN..."
                      />
                      <label className="block">
                        <span className="block text-xs text-bambu-gray mb-1">Màu mặc định (default_filament_colour)</span>
                        <div className="flex items-center gap-2">
                          <input
                            type="color"
                            value={colourPickerVal}
                            onChange={(e) => updateSetting(setSettingValue(setting, 'default_filament_colour', e.target.value.toUpperCase(), true))}
                            className="w-9 h-9 rounded bg-bambu-dark border border-bambu-dark-tertiary cursor-pointer p-0.5"
                          />
                          <input
                            type="text"
                            value={colourRaw}
                            onChange={(e) => updateSetting(setSettingValue(setting, 'default_filament_colour', e.target.value, true))}
                            placeholder="#00AE42"
                            className="flex-1 px-2.5 py-1.5 bg-bambu-dark border border-bambu-dark-tertiary rounded text-sm text-white focus:outline-none focus:border-bambu-green"
                          />
                        </div>
                      </label>
                      <FieldInput
                        label="Nhiệt đầu phun (°C)"
                        value={getSettingScalar(setting, 'nozzle_temperature')}
                        onChange={(v) => updateSetting(setSettingValue(setting, 'nozzle_temperature', v, true))}
                        placeholder="220"
                      />
                      <FieldInput
                        label="Nhiệt lớp đầu (°C)"
                        value={getSettingScalar(setting, 'nozzle_temperature_initial_layer')}
                        onChange={(v) => updateSetting(setSettingValue(setting, 'nozzle_temperature_initial_layer', v, true))}
                        placeholder="220"
                      />
                      <FieldInput
                        label="Nhiệt bàn PEI (°C)"
                        value={getSettingScalar(setting, 'textured_plate_temp') || getSettingScalar(setting, 'hot_plate_temp')}
                        onChange={(v) => updateSetting(setSettingValue(setting, 'textured_plate_temp', v, true))}
                        placeholder="60"
                      />
                      <FieldInput
                        label="Lưu lượng (filament_flow_ratio)"
                        value={getSettingScalar(setting, 'filament_flow_ratio')}
                        onChange={(v) => updateSetting(setSettingValue(setting, 'filament_flow_ratio', v, true))}
                        placeholder="0.98"
                      />
                      <FieldInput
                        label="Pressure Advance"
                        value={getSettingScalar(setting, 'pressure_advance')}
                        onChange={(v) => updateSetting(setSettingValue(setting, 'pressure_advance', v, true))}
                        placeholder="0.02"
                      />
                      <FieldInput
                        label="Giá (filament_cost)"
                        value={getSettingScalar(setting, 'filament_cost')}
                        onChange={(v) => updateSetting(setSettingValue(setting, 'filament_cost', v, true))}
                        placeholder="20"
                      />
                      <FieldInput
                        label="Tỷ trọng (g/cm³)"
                        value={getSettingScalar(setting, 'filament_density')}
                        onChange={(v) => updateSetting(setSettingValue(setting, 'filament_density', v, true))}
                        placeholder="1.24"
                      />
                      <div className="sm:col-span-2">
                        <FieldInput
                          label="Máy tương thích (compatible_printers, cách nhau bằng dấu phẩy)"
                          value={getCompatiblePrintersText(setting)}
                          onChange={(v) => updateSetting(setCompatiblePrintersText(setting, v))}
                          placeholder="Bambu Lab A1 0.4 nozzle, Snapmaker U1 0.4 nozzle"
                        />
                      </div>
                    </div>
                  )}

                  {presetType === 'process' && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <FieldInput
                        label="Chiều cao lớp (layer_height, mm)"
                        value={getSettingScalar(setting, 'layer_height')}
                        onChange={(v) => updateSetting(setSettingValue(setting, 'layer_height', v, false))}
                        placeholder="0.2"
                      />
                      <FieldInput
                        label="Lớp đầu tiên (initial_layer_print_height, mm)"
                        value={getSettingScalar(setting, 'initial_layer_print_height')}
                        onChange={(v) => updateSetting(setSettingValue(setting, 'initial_layer_print_height', v, false))}
                        placeholder="0.2"
                      />
                      <FieldInput
                        label="Số vòng tường (wall_loops)"
                        value={getSettingScalar(setting, 'wall_loops')}
                        onChange={(v) => updateSetting(setSettingValue(setting, 'wall_loops', v, false))}
                        placeholder="2"
                      />
                      <FieldInput
                        label="Mật độ Infill (sparse_infill_density)"
                        value={getSettingScalar(setting, 'sparse_infill_density')}
                        onChange={(v) => updateSetting(setSettingValue(setting, 'sparse_infill_density', v, false))}
                        placeholder="15%"
                      />
                      <FieldInput
                        label="Kiểu Infill (sparse_infill_pattern)"
                        value={getSettingScalar(setting, 'sparse_infill_pattern')}
                        onChange={(v) => updateSetting(setSettingValue(setting, 'sparse_infill_pattern', v, false))}
                        placeholder="gyroid / grid"
                      />
                      <FieldInput
                        label="Tốc độ tường ngoài (outer_wall_speed, mm/s)"
                        value={getSettingScalar(setting, 'outer_wall_speed')}
                        onChange={(v) => updateSetting(setSettingValue(setting, 'outer_wall_speed', v, false))}
                        placeholder="200"
                      />
                      <label className="flex items-center gap-2 pt-2 cursor-pointer sm:col-span-2">
                        <input
                          type="checkbox"
                          checked={getSettingScalar(setting, 'enable_support') === '1' || getSettingScalar(setting, 'enable_support') === 'true'}
                          onChange={(e) => updateSetting(setSettingValue(setting, 'enable_support', e.target.checked ? '1' : '0', false))}
                          className="rounded border-bambu-dark-tertiary bg-bambu-dark text-bambu-green"
                        />
                        <span className="text-sm text-white">Bật Support mặc định (enable_support)</span>
                      </label>
                      <div className="sm:col-span-2">
                        <FieldInput
                          label="Máy tương thích (compatible_printers, cách nhau bằng dấu phẩy)"
                          value={getCompatiblePrintersText(setting)}
                          onChange={(v) => updateSetting(setCompatiblePrintersText(setting, v))}
                          placeholder="Bambu Lab A1 0.4 nozzle, Snapmaker U1 0.4 nozzle"
                        />
                      </div>
                    </div>
                  )}

                  {presetType === 'printer' && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <FieldInput
                        label="Đường kính đầu phun (nozzle_diameter, mm)"
                        value={getSettingScalar(setting, 'nozzle_diameter')}
                        onChange={(v) => updateSetting(setSettingValue(setting, 'nozzle_diameter', v, true))}
                        placeholder="0.4"
                      />
                      <FieldInput
                        label="Chiều cao in tối đa (printable_height, mm)"
                        value={getSettingScalar(setting, 'printable_height')}
                        onChange={(v) => updateSetting(setSettingValue(setting, 'printable_height', v, false))}
                        placeholder="256 / 270"
                      />
                      <div className="sm:col-span-2">
                        <FieldInput
                          label="Kế thừa từ preset (inherits)"
                          value={getSettingScalar(setting, 'inherits')}
                          onChange={(v) => updateSetting(setSettingValue(setting, 'inherits', v, false))}
                          placeholder="Snapmaker U1 (0.4 nozzle)"
                        />
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div className="space-y-2">
                  <textarea
                    value={rawJson}
                    onChange={(e) => handleRawJsonChange(e.target.value)}
                    rows={14}
                    spellCheck={false}
                    className="w-full p-3 bg-bambu-dark border border-bambu-dark-tertiary rounded font-mono text-xs text-white focus:outline-none focus:border-bambu-green"
                  />
                  {jsonError && (
                    <p className="text-xs text-red-400">{jsonError}</p>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-bambu-dark-tertiary">
          <Button variant="secondary" size="sm" onClick={onClose}>
            Hủy
          </Button>
          <Button
            size="sm"
            onClick={() => saveMutation.mutate()}
            disabled={saveMutation.isPending || !loadedFromApi || !!jsonError}
          >
            {saveMutation.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
            Lưu
          </Button>
        </div>
      </div>
    </div>
  );
}

function PresetCard({
  preset,
  onEdit,
  onDuplicate,
  onDelete,
  onExpand,
  isExpanded,
  selectMode,
  isSelected,
  onToggleSelect,
}: {
  preset: LocalPreset;
  onEdit: (preset: LocalPreset) => void;
  onDuplicate: (preset: LocalPreset) => void;
  onDelete: (id: number) => void;
  onExpand: (id: number | null) => void;
  isExpanded: boolean;
  selectMode?: boolean;
  isSelected?: boolean;
  onToggleSelect?: (id: number) => void;
}) {
  const machine = detectPresetMachine(preset);
  const { t } = useTranslation();
  const { hasPermission } = useAuth();

  // Resolve material type: DB field → parse from name
  const material = preset.filament_type || parseMaterialFromName(preset.name);

  // Resolve vendor: DB field → parse from name
  const vendor = preset.filament_vendor || parseVendorFromName(preset.name);

  // Parse colour for swatch — try explicit colour, then fall back to material type
  let colourHex: string | null = null;
  let hasExplicitColour = false;
  if (preset.default_filament_colour) {
    try {
      const parsed = JSON.parse(preset.default_filament_colour);
      const raw = Array.isArray(parsed) ? parsed[0] : parsed;
      if (typeof raw === 'string' && /^#?[0-9a-fA-F]{6,8}$/.test(raw.replace('#', ''))) {
        colourHex = raw.replace('#', '').slice(0, 6);
        hasExplicitColour = true;
      }
    } catch {
      const raw = preset.default_filament_colour;
      if (/^#?[0-9a-fA-F]{6,8}$/.test(raw.replace('#', ''))) {
        colourHex = raw.replace('#', '').slice(0, 6);
        hasExplicitColour = true;
      }
    }
  }
  if (!colourHex && material) {
    colourHex = FILAMENT_TYPE_COLORS[material.toUpperCase()] || null;
  }

  return (
    <Card
      onClick={selectMode && onToggleSelect ? () => onToggleSelect(preset.id) : undefined}
      className={`bg-bambu-dark transition-colors ${
        selectMode ? 'cursor-pointer ' : ''
      }${
        selectMode && isSelected
          ? 'border-bambu-green bg-bambu-green/5'
          : 'border-bambu-dark-tertiary hover:border-bambu-dark-tertiary/80'
      }`}
    >
      <CardContent className="p-3">
        <div className="flex items-start justify-between gap-2">
          {selectMode && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onToggleSelect?.(preset.id);
              }}
              className={`mt-0.5 flex-shrink-0 transition-colors ${
                isSelected ? 'text-bambu-green' : 'text-bambu-gray hover:text-white'
              }`}
              title={isSelected ? 'Bỏ chọn' : 'Chọn'}
            >
              {isSelected ? <CheckSquare className="w-4 h-4" /> : <Square className="w-4 h-4" />}
            </button>
          )}
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 mb-1">
              {/* 1) Color dot — always shown for filament presets, dimmed if no explicit colour */}
              {preset.preset_type === 'filament' && (
                <div
                  className={`w-4 h-4 rounded-full border border-black/20 flex-shrink-0 ${
                    !hasExplicitColour && !colourHex ? 'opacity-25' : !hasExplicitColour ? 'opacity-50' : ''
                  }`}
                  style={{ backgroundColor: colourHex ? `#${colourHex}` : '#666' }}
                />
              )}
              <span className="text-sm font-medium text-white truncate">{preset.name}</span>
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              {/* 2) Material tag — fallback to name parsing */}
              {material && (
                <span className="text-xs px-1.5 py-0.5 rounded bg-bambu-green/20 text-bambu-green">
                  {material}
                </span>
              )}
              {/* 3) Vendor — fallback to name parsing */}
              {vendor && (
                <span className="text-xs text-bambu-gray">{vendor}</span>
              )}
              {machine === 'u1' && (
                <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-400">
                  U1
                </span>
              )}
              {machine === 'a1' && (
                <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-400">
                  A1
                </span>
              )}
              <span className="text-xs px-1.5 py-0.5 rounded bg-blue-100 dark:bg-blue-500/20 text-blue-700 dark:text-blue-400">
                {t('profiles.localProfiles.badge')}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-1 flex-shrink-0">
            {hasPermission('settings:update') && (
              <>
                <button
                  onClick={() => onEdit(preset)}
                  className="p-1 text-bambu-gray hover:text-bambu-green transition-colors"
                  title="Sửa profile"
                >
                  <Pencil className="w-3.5 h-3.5" />
                </button>
                <button
                  onClick={() => onDuplicate(preset)}
                  className="p-1 text-bambu-gray hover:text-blue-400 transition-colors"
                  title="Nhân bản profile"
                >
                  <Copy className="w-3.5 h-3.5" />
                </button>
                <button
                  onClick={() => onDelete(preset.id)}
                  className="p-1 text-bambu-gray hover:text-red-600 dark:hover:text-red-400 transition-colors"
                  title={t('profiles.localProfiles.delete')}
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </>
            )}
            <button
              onClick={() => onExpand(isExpanded ? null : preset.id)}
              className="p-1 text-bambu-gray hover:text-white transition-colors"
            >
              {isExpanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>
          </div>
        </div>

        {/* 5) Expanded detail — show meaningful fields, hide self-inherits */}
        {isExpanded && (
          <div className="mt-3 pt-3 border-t border-bambu-dark-tertiary text-xs space-y-1.5">
            {material && (
              <div className="flex justify-between">
                <span className="text-bambu-gray">{t('profiles.localProfiles.filamentType')}</span>
                <span className="text-white">{material}</span>
              </div>
            )}
            {vendor && (
              <div className="flex justify-between">
                <span className="text-bambu-gray">{t('profiles.localProfiles.vendor')}</span>
                <span className="text-white">{vendor}</span>
              </div>
            )}
            {preset.nozzle_temp_min != null && preset.nozzle_temp_max != null && (
              <div className="flex justify-between">
                <span className="text-bambu-gray">{t('profiles.localProfiles.nozzleTemp')}</span>
                <span className="text-white">{preset.nozzle_temp_min}–{preset.nozzle_temp_max}°C</span>
              </div>
            )}
            {preset.filament_cost && (
              <div className="flex justify-between">
                <span className="text-bambu-gray">{t('profiles.localProfiles.cost')}</span>
                <span className="text-white">{preset.filament_cost}</span>
              </div>
            )}
            {preset.filament_density && (
              <div className="flex justify-between">
                <span className="text-bambu-gray">{t('profiles.localProfiles.density')}</span>
                <span className="text-white">{preset.filament_density} g/cm³</span>
              </div>
            )}
            {preset.pressure_advance && (
              <div className="flex justify-between">
                <span className="text-bambu-gray">{t('profiles.localProfiles.pressureAdvance')}</span>
                <span className="text-white">{preset.pressure_advance}</span>
              </div>
            )}
            {preset.compatible_printers && (
              <div className="flex justify-between">
                <span className="text-bambu-gray">{t('profiles.localProfiles.compatiblePrinters')}</span>
                <span className="text-white truncate ml-2">
                  {(() => { try { return JSON.parse(preset.compatible_printers).join(', '); } catch { return preset.compatible_printers; } })()}
                </span>
              </div>
            )}
            {/* Only show inherits if different from own name */}
            {preset.inherits && preset.inherits !== preset.name && (
              <div className="flex justify-between">
                <span className="text-bambu-gray">{t('profiles.localProfiles.inheritsFrom')}</span>
                <span className="text-white truncate ml-2">{preset.inherits}</span>
              </div>
            )}
            <div className="flex justify-between">
              <span className="text-bambu-gray">{t('profiles.localProfiles.source')}</span>
              <span className="text-white capitalize">{preset.source}</span>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export function LocalProfilesView() {
  const { t } = useTranslation();
  const { hasPermission } = useAuth();
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const [searchQuery, setSearchQuery] = useState('');
  const [machineFilter, setMachineFilter] = useState<MachineFilter>('all');
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState<number | null>(null);
  const [editorState, setEditorState] = useState<EditorModalState | null>(null);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [bulkDeleteConfirm, setBulkDeleteConfirm] = useState(false);

  const { data: presets, isLoading } = useQuery({
    queryKey: ['localPresets'],
    queryFn: () => api.getLocalPresets(),
  });

  const importMutation = useMutation({
    mutationFn: async (files: FileList) => {
      const results = [];
      for (const file of Array.from(files)) {
        const formData = new FormData();
        formData.append('file', file);
        results.push(await api.importLocalPresets(formData));
      }
      return results;
    },
    onSuccess: (results) => {
      queryClient.invalidateQueries({ queryKey: ['localPresets'] });
      // The SliceModal reads from a separate `slicerPresets` query that lists
      // cloud + local + standard in one shot. Without this second invalidation
      // freshly-imported profiles wouldn't appear in the SliceModal dropdown
      // until that query's staleTime elapsed plus a refocus / remount (#1581).
      queryClient.invalidateQueries({ queryKey: ['slicerPresets'] });
      let totalImported = 0;
      let totalSkipped = 0;
      let totalErrors = 0;
      for (const r of results) {
        totalImported += r.imported;
        totalSkipped += r.skipped;
        totalErrors += r.errors.length;
      }

      if (totalImported > 0) {
        showToast(t('profiles.localProfiles.toast.importSuccess', { count: totalImported }));
      }
      if (totalSkipped > 0) {
        showToast(t('profiles.localProfiles.toast.importSkipped', { count: totalSkipped }), 'warning');
      }
      if (totalErrors > 0) {
        showToast(t('profiles.localProfiles.toast.importError', { count: totalErrors }), 'error');
      }
    },
    onError: (err: Error) => {
      showToast(err.message, 'error');
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: number) => api.deleteLocalPreset(id),
    onSuccess: (_, id) => {
      // Optimistically drop the row from the cached list so the rendered table
      // updates the instant the DELETE returns. Without this the row stays
      // visible until invalidateQueries' background refetch completes, and a
      // quick re-click on the same row opens a second delete-confirm modal
      // that resolves to a 404 (server already deleted it). The cache holds a
      // grouped response (filament / printer / process), not a flat list.
      queryClient.setQueryData<LocalPresetsResponse>(['localPresets'], (old) => {
        if (!old) return old;
        return {
          filament: old.filament.filter((p) => p.id !== id),
          printer: old.printer.filter((p) => p.id !== id),
          process: old.process.filter((p) => p.id !== id),
        };
      });
      queryClient.invalidateQueries({ queryKey: ['localPresets'] });
      // Match the import path: the SliceModal's `slicerPresets` query needs
      // to be invalidated too, otherwise the deleted preset keeps appearing
      // in the slice dropdown until its 60s staleTime expires plus a
      // refocus / remount (#1581).
      queryClient.invalidateQueries({ queryKey: ['slicerPresets'] });
      setDeleteConfirm(null);
      showToast(t('profiles.localProfiles.toast.deleted'));
    },
  });

  const bulkDeleteMutation = useMutation({
    mutationFn: async (ids: number[]) => {
      const results = await Promise.allSettled(ids.map((id) => api.deleteLocalPreset(id)));
      const deletedIds = ids.filter((_, idx) => results[idx].status === 'fulfilled');
      const failedCount = results.length - deletedIds.length;
      return { deletedIds, failedCount };
    },
    onSuccess: ({ deletedIds, failedCount }) => {
      if (deletedIds.length > 0) {
        const deletedSet = new Set(deletedIds);
        queryClient.setQueryData<LocalPresetsResponse>(['localPresets'], (old) => {
          if (!old) return old;
          return {
            filament: old.filament.filter((p) => !deletedSet.has(p.id)),
            printer: old.printer.filter((p) => !deletedSet.has(p.id)),
            process: old.process.filter((p) => !deletedSet.has(p.id)),
          };
        });
      }
      queryClient.invalidateQueries({ queryKey: ['localPresets'] });
      queryClient.invalidateQueries({ queryKey: ['slicerPresets'] });
      setSelectedIds(new Set());
      setSelectMode(false);
      setBulkDeleteConfirm(false);
      if (failedCount > 0) {
        showToast(`Đã xóa ${deletedIds.length} profile, lỗi ${failedCount} profile`, 'warning');
      } else {
        showToast(`Đã xóa ${deletedIds.length} profile`);
      }
    },
    onError: (err: Error) => {
      showToast(err.message, 'error');
    },
  });

  const toggleSelect = useCallback((id: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const toggleGroupSelect = useCallback((items: LocalPreset[]) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      const allSelected = items.length > 0 && items.every((p) => next.has(p.id));
      for (const p of items) {
        if (allSelected) next.delete(p.id);
        else next.add(p.id);
      }
      return next;
    });
  }, []);

  const selectAllVisible = useCallback((items: LocalPreset[]) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      const allSelected = items.length > 0 && items.every((p) => next.has(p.id));
      for (const p of items) {
        if (allSelected) next.delete(p.id);
        else next.add(p.id);
      }
      return next;
    });
  }, []);

  const clearSelection = useCallback(() => {
    setSelectedIds(new Set());
    setSelectMode(false);
    setBulkDeleteConfirm(false);
  }, []);

  const handleFiles = useCallback((files: FileList | null) => {
    if (!files || files.length === 0) return;
    importMutation.mutate(files);
  }, [importMutation]);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    handleFiles(e.dataTransfer.files);
  }, [handleFiles]);

  const filterPresets = useCallback((list: LocalPreset[]) => {
    return list.filter((p) => {
      if (machineFilter !== 'all' && detectPresetMachine(p) !== machineFilter) {
        return false;
      }
      if (!searchQuery) return true;
      const q = searchQuery.toLowerCase();
      return (
        p.name.toLowerCase().includes(q) ||
        (p.filament_type?.toLowerCase().includes(q) ?? false) ||
        (p.filament_vendor?.toLowerCase().includes(q) ?? false) ||
        (p.compatible_printers?.toLowerCase().includes(q) ?? false) ||
        (p.inherits?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [searchQuery, machineFilter]);

  const openEditModal = useCallback((preset: LocalPreset) => {
    setEditorState({
      mode: 'edit',
      presetId: preset.id,
      presetType: (preset.preset_type as PresetType) || 'filament',
      initialName: preset.name,
    });
  }, []);

  const openDuplicateModal = useCallback((preset: LocalPreset) => {
    setEditorState({
      mode: 'create',
      presetId: preset.id,
      presetType: (preset.preset_type as PresetType) || 'filament',
      initialName: `${preset.name} (Copy)`,
    });
  }, []);

  const openCreateModal = useCallback(() => {
    setEditorState({
      mode: 'create',
      presetType: 'filament',
      initialName: '',
    });
  }, []);

  const filaments = useMemo(() => filterPresets(presets?.filament || []), [presets?.filament, filterPresets]);
  const printers = useMemo(() => filterPresets(presets?.printer || []), [presets?.printer, filterPresets]);
  const processes = useMemo(() => filterPresets(presets?.process || []), [presets?.process, filterPresets]);
  const totalCount = filaments.length + printers.length + processes.length;
  // Count of imported presets BEFORE the search filter — drives whether the
  // search bar shows at all. Gating the search bar on totalCount (post-filter)
  // made it vanish the moment a query matched nothing, leaving the user unable
  // to clear or edit their search without a page refresh (#1470).
  const hasAnyPresets =
    (presets?.filament?.length ?? 0) +
      (presets?.printer?.length ?? 0) +
      (presets?.process?.length ?? 0) >
    0;

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-16">
        <Loader2 className="w-8 h-8 text-bambu-green animate-spin" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Import Zone */}
      {hasPermission('settings:update') && (
        <div
          onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={handleDrop}
          className={`relative border-2 border-dashed rounded-lg p-6 text-center transition-colors ${
            isDragging
              ? 'border-bambu-green bg-bambu-green/10'
              : 'border-bambu-dark-tertiary hover:border-bambu-gray'
          }`}
        >
          <input
            type="file"
            accept=".json,.zip,.orca_filament,.bbscfg,.bbsflmt"
            multiple
            className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
            onChange={(e) => handleFiles(e.target.files)}
          />
          {importMutation.isPending ? (
            <div className="flex items-center justify-center gap-2">
              <Loader2 className="w-5 h-5 text-bambu-green animate-spin" />
              <span className="text-bambu-gray">{t('profiles.localProfiles.importing')}</span>
            </div>
          ) : (
            <>
              <Upload className="w-8 h-8 text-bambu-gray mx-auto mb-2" />
              <p className="text-sm text-white font-medium">{t('profiles.localProfiles.import')}</p>
              <p className="text-xs text-bambu-gray mt-1">{t('profiles.localProfiles.importDesc')}</p>
            </>
          )}
        </div>
      )}

      {/* Search Bar & Machine Filter & Create */}
      {(hasAnyPresets || hasPermission('settings:update')) && (
        <div className="flex flex-col sm:flex-row gap-3 items-stretch sm:items-center">
          {hasAnyPresets && (
            <div className="relative flex-1">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-bambu-gray" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t('profiles.localProfiles.search')}
                className="w-full pl-9 pr-4 py-2 bg-bambu-dark border border-bambu-dark-tertiary rounded-lg text-sm text-white placeholder-bambu-gray focus:outline-none focus:border-bambu-green"
              />
            </div>
          )}
          {hasAnyPresets && (
            <div className="flex items-center gap-1 bg-bambu-dark border border-bambu-dark-tertiary rounded-lg p-1">
              {([
                { id: 'all', label: 'Tất cả' },
                { id: 'a1', label: 'Bambu A1' },
                { id: 'u1', label: 'Snapmaker U1' },
              ] as const).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setMachineFilter(item.id)}
                  className={`px-2.5 py-1 rounded text-xs font-medium transition-colors ${
                    machineFilter === item.id
                      ? item.id === 'u1'
                        ? 'bg-amber-500/20 text-amber-400'
                        : 'bg-bambu-green/20 text-bambu-green'
                      : 'text-bambu-gray hover:text-white'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>
          )}
          {hasPermission('settings:update') && hasAnyPresets && (
            <Button
              variant={selectMode ? 'primary' : 'secondary'}
              size="sm"
              onClick={() => {
                if (selectMode) clearSelection();
                else setSelectMode(true);
              }}
              className="shrink-0"
            >
              <CheckSquare className="w-4 h-4" />
              {selectMode ? 'Đang chọn nhiều' : 'Chọn nhiều'}
            </Button>
          )}
          {hasPermission('settings:update') && (
            <Button size="sm" onClick={openCreateModal} className="shrink-0">
              <Plus className="w-4 h-4" />
              Tạo profile mới
            </Button>
          )}
        </div>
      )}

      {/* Bulk Selection Action Bar */}
      {selectMode && hasAnyPresets && (() => {
        const allVisible = [...filaments, ...processes, ...printers];
        const allVisibleSelected = allVisible.length > 0 && allVisible.every((p) => selectedIds.has(p.id));
        return (
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-bambu-dark border border-bambu-green/40 rounded-lg">
            <div className="flex items-center gap-3 text-xs">
              <span className="text-white font-medium">
                Đã chọn <span className="text-bambu-green">{selectedIds.size}</span> profile
              </span>
              {allVisible.length > 0 && (
                <button
                  type="button"
                  onClick={() => selectAllVisible(allVisible)}
                  className="text-bambu-green hover:underline"
                >
                  {allVisibleSelected ? `Bỏ chọn tất cả (${allVisible.length})` : `Chọn tất cả (${allVisible.length})`}
                </button>
              )}
              {selectedIds.size > 0 && (
                <button
                  type="button"
                  onClick={() => setSelectedIds(new Set())}
                  className="text-bambu-gray hover:text-white"
                >
                  Bỏ chọn
                </button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <Button variant="secondary" size="sm" onClick={clearSelection}>
                Hủy chọn
              </Button>
              <Button
                variant="danger"
                size="sm"
                disabled={selectedIds.size === 0 || bulkDeleteMutation.isPending}
                onClick={() => setBulkDeleteConfirm(true)}
              >
                <Trash2 className="w-4 h-4" />
                Xóa đã chọn ({selectedIds.size})
              </Button>
            </div>
          </div>
        );
      })()}

      {/* No presets imported at all */}
      {!hasAnyPresets && !isLoading && (
        <div className="text-center py-12">
          <HardDrive className="w-12 h-12 text-bambu-gray mx-auto mb-3 opacity-50" />
          <p className="text-bambu-gray">{t('profiles.localProfiles.noPresets')}</p>
          <p className="text-xs text-bambu-gray/60 mt-1">{t('profiles.localProfiles.importDesc')}</p>
        </div>
      )}

      {/* Presets exist, but the search query matched none of them */}
      {hasAnyPresets && totalCount === 0 && !isLoading && (
        <div className="text-center py-12">
          <Search className="w-12 h-12 text-bambu-gray mx-auto mb-3 opacity-50" />
          <p className="text-bambu-gray">{t('profiles.localProfiles.noSearchResults')}</p>
        </div>
      )}

      {/* 3-Column Preset Lists */}
      {totalCount > 0 && (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
          {/* Filament Column */}
          {filaments.length > 0 && (
            <div>
              <div className="flex items-center justify-between gap-2 mb-3">
                <div className="flex items-center gap-2">
                  <Droplet className="w-4 h-4 text-bambu-green" />
                  <h3 className="text-sm font-medium text-white">
                    {t('profiles.localProfiles.filament')}
                  </h3>
                  <span className="text-xs text-bambu-gray">({filaments.length})</span>
                </div>
                {selectMode && (
                  <button
                    type="button"
                    onClick={() => toggleGroupSelect(filaments)}
                    className="text-xs text-bambu-green hover:underline"
                  >
                    {filaments.every((p) => selectedIds.has(p.id)) ? 'Bỏ nhóm' : 'Chọn nhóm'}
                  </button>
                )}
              </div>
              <div className="space-y-2">
                {filaments.map(p => (
                  <PresetCard
                    key={p.id}
                    preset={p}
                    onEdit={openEditModal}
                    onDuplicate={openDuplicateModal}
                    onDelete={(id) => setDeleteConfirm(id)}
                    onExpand={setExpandedId}
                    isExpanded={expandedId === p.id}
                    selectMode={selectMode}
                    isSelected={selectedIds.has(p.id)}
                    onToggleSelect={toggleSelect}
                  />
                ))}
              </div>
            </div>
          )}

          {/* Process Column */}
          {processes.length > 0 && (
            <div>
              <div className="flex items-center justify-between gap-2 mb-3">
                <div className="flex items-center gap-2">
                  <Layers className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                  <h3 className="text-sm font-medium text-white">
                    {t('profiles.localProfiles.process')}
                  </h3>
                  <span className="text-xs text-bambu-gray">({processes.length})</span>
                </div>
                {selectMode && (
                  <button
                    type="button"
                    onClick={() => toggleGroupSelect(processes)}
                    className="text-xs text-bambu-green hover:underline"
                  >
                    {processes.every((p) => selectedIds.has(p.id)) ? 'Bỏ nhóm' : 'Chọn nhóm'}
                  </button>
                )}
              </div>
              <div className="space-y-2">
                {processes.map(p => (
                  <PresetCard
                    key={p.id}
                    preset={p}
                    onEdit={openEditModal}
                    onDuplicate={openDuplicateModal}
                    onDelete={(id) => setDeleteConfirm(id)}
                    onExpand={setExpandedId}
                    isExpanded={expandedId === p.id}
                    selectMode={selectMode}
                    isSelected={selectedIds.has(p.id)}
                    onToggleSelect={toggleSelect}
                  />
                ))}
              </div>
            </div>
          )}

          {/* Printer Column */}
          {printers.length > 0 && (
            <div>
              <div className="flex items-center justify-between gap-2 mb-3">
                <div className="flex items-center gap-2">
                  <Settings2 className="w-4 h-4 text-orange-600 dark:text-orange-400" />
                  <h3 className="text-sm font-medium text-white">
                    {t('profiles.localProfiles.printer')}
                  </h3>
                  <span className="text-xs text-bambu-gray">({printers.length})</span>
                </div>
                {selectMode && (
                  <button
                    type="button"
                    onClick={() => toggleGroupSelect(printers)}
                    className="text-xs text-bambu-green hover:underline"
                  >
                    {printers.every((p) => selectedIds.has(p.id)) ? 'Bỏ nhóm' : 'Chọn nhóm'}
                  </button>
                )}
              </div>
              <div className="space-y-2">
                {printers.map(p => (
                  <PresetCard
                    key={p.id}
                    preset={p}
                    onEdit={openEditModal}
                    onDuplicate={openDuplicateModal}
                    onDelete={(id) => setDeleteConfirm(id)}
                    onExpand={setExpandedId}
                    isExpanded={expandedId === p.id}
                    selectMode={selectMode}
                    isSelected={selectedIds.has(p.id)}
                    onToggleSelect={toggleSelect}
                  />
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Create / Edit / Duplicate Modal */}
      {editorState && (
        <LocalPresetEditorModal
          state={editorState}
          onClose={() => setEditorState(null)}
          onSaved={() => {
            queryClient.invalidateQueries({ queryKey: ['localPresets'] });
            queryClient.invalidateQueries({ queryKey: ['slicerPresets'] });
            if (editorState.presetId != null) {
              queryClient.invalidateQueries({ queryKey: ['localPresetDetail', editorState.presetId] });
            }
            setEditorState(null);
          }}
        />
      )}

      {/* Bulk Delete Confirmation Modal */}
      {bulkDeleteConfirm && selectedIds.size > 0 && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-bambu-dark-secondary border border-bambu-dark-tertiary rounded-lg p-6 max-w-sm mx-4">
            <div className="flex items-center gap-2 mb-3">
              <AlertCircle className="w-5 h-5 text-red-600 dark:text-red-400" />
              <h3 className="text-white font-medium">Xóa {selectedIds.size} profile đã chọn?</h3>
            </div>
            <p className="text-sm text-bambu-gray mb-4">
              Hành động này sẽ xóa vĩnh viễn {selectedIds.size} Local Profile đang chọn và không thể hoàn tác.
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" size="sm" onClick={() => setBulkDeleteConfirm(false)}>
                Hủy
              </Button>
              <Button
                variant="danger"
                size="sm"
                onClick={() => bulkDeleteMutation.mutate(Array.from(selectedIds))}
                disabled={bulkDeleteMutation.isPending}
              >
                {bulkDeleteMutation.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
                Xóa ({selectedIds.size})
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {deleteConfirm !== null && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-bambu-dark-secondary border border-bambu-dark-tertiary rounded-lg p-6 max-w-sm mx-4">
            <div className="flex items-center gap-2 mb-3">
              <AlertCircle className="w-5 h-5 text-red-600 dark:text-red-400" />
              <h3 className="text-white font-medium">{t('profiles.localProfiles.deleteConfirmTitle')}</h3>
            </div>
            <p className="text-sm text-bambu-gray mb-4">{t('profiles.localProfiles.deleteConfirm')}</p>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" size="sm" onClick={() => setDeleteConfirm(null)}>
                {t('profiles.localProfiles.cancel')}
              </Button>
              <Button
                variant="danger"
                size="sm"
                onClick={() => deleteMutation.mutate(deleteConfirm)}
                disabled={deleteMutation.isPending}
              >
                {deleteMutation.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
                {t('profiles.localProfiles.delete')}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
