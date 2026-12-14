import React, { useEffect, useState, useCallback, useMemo } from 'react';
import { api } from '@/lib/api';
import { ALL_STANDARD_PRODUCTS } from '@/constants/products';
import { useMobileApp } from './MobileShell';
import { Input } from '@/components/ui/input';
import {
  Share2,
  RefreshCw,
  ChevronDown,
  ChevronUp,
  Calendar,
  FileBarChart2,
  RotateCcw,
} from 'lucide-react';
import { toast } from 'sonner';
import MobileImageZoomModal, { MobileZoomPreviewItem } from '@/components/mobile/MobileImageZoomModal';
import { getAuthToken } from '@/lib/authStorage';

function getTodayIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatToDDMMYYYYDisplay(isoDate: string): string {
  const m = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return 'DD-MM-YYYY';
  return `${m[3]}-${m[2]}-${m[1]}`;
}

function getSlipLocalDateIso(slip: any): string {
  const raw = slip?.secondWeightTime || slip?.createdAt || slip?.firstWeightTime;
  if (!raw) return '';
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return '';
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

const DEFAULT_COTTON_QUALITIES = ['Grade A', 'Grade B', 'Grade C', 'Grade D'];
const REPORTS_CACHE_KEY = 'dharani_mobile_reports_cache_v1';

function readCachedReport() {
  try {
    const raw = sessionStorage.getItem(REPORTS_CACHE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export default function MobileReports() {
  const { alertCounter } = useMobileApp();
  const todayIso = useMemo(() => getTodayIso(), []);
  const initialCachedReport = useMemo(() => readCachedReport(), []);

  const [fromDate, setFromDate] = useState<string>(todayIso);
  const [toDate, setToDate] = useState<string>(todayIso);
  const [party, setParty] = useState<string>('');
  const [commodity, setCommodity] = useState<string>('');
  const [quality, setQuality] = useState<string>('');
  const [status, setStatus] = useState<string>('');
  const [vehicleRegNo, setVehicleRegNo] = useState<string>('');

  const [partyOptions, setPartyOptions] = useState<string[]>([]);
  const [commodityOptions, setCommodityOptions] = useState<string[]>(ALL_STANDARD_PRODUCTS);
  const [qualityOptions, setQualityOptions] = useState<string[]>(DEFAULT_COTTON_QUALITIES);
  const [loading, setLoading] = useState(!initialCachedReport);
  const [expandedId, setExpandedId] = useState<string | number | null>(null);
  const [previewItem, setPreviewItem] = useState<MobileZoomPreviewItem | null>(null);
  const [report, setReport] = useState<{
    summary: { count: number; totalGrossKg: number; totalTareKg: number; totalNetKg: number; totalNetMt: number };
    slips: any[];
  }>(
    initialCachedReport || {
      summary: { count: 0, totalGrossKg: 0, totalTareKg: 0, totalNetKg: 0, totalNetMt: 0 },
      slips: [],
    }
  );

  const generateReport = useCallback(
    async (overrides?: {
      fromDate?: string;
      toDate?: string;
      party?: string;
      commodity?: string;
      quality?: string;
      status?: string;
      vehicleRegNo?: string;
    }) => {
      const fFrom = overrides?.fromDate ?? fromDate;
      const fTo = overrides?.toDate ?? toDate;
      const fParty = overrides?.party ?? party;
      const fCommodity = overrides?.commodity ?? commodity;
      const fQuality = overrides?.quality ?? quality;
      const fStatus = overrides?.status ?? status;
      const fVehicle = overrides?.vehicleRegNo ?? vehicleRegNo;

      try {
        setLoading(true);
        const res = await api.getMobileReports({
          range: 'all',
          fromDate: fFrom,
          toDate: fTo,
          party: fParty || undefined,
          commodity: fCommodity || undefined,
          quality: fQuality || undefined,
          status: fStatus || undefined,
          vehicleRegNo: fVehicle || undefined,
          limit: 200,
        });

        const rawSlips = Array.isArray(res?.slips) ? res.slips : [];

        // Collect all party, commodity, and Cotton Quality names seen so dropdowns stay rich
        const partySet = new Set<string>(res?.filters?.parties || []);
        const commSet = new Set<string>([...ALL_STANDARD_PRODUCTS, ...(res?.filters?.commodities || [])]);
        const qualSet = new Set<string>([...DEFAULT_COTTON_QUALITIES, ...(res?.filters?.qualities || [])]);
        for (const s of rawSlips) {
          if (s.partyName && String(s.partyName).trim()) partySet.add(String(s.partyName).trim());
          if (s.material && String(s.material).trim()) commSet.add(String(s.material).trim());
          if (s.quality && String(s.quality).trim()) qualSet.add(String(s.quality).trim());
        }
        setPartyOptions(Array.from(partySet).sort((a, b) => a.localeCompare(b)));
        setCommodityOptions(Array.from(commSet).sort((a, b) => a.localeCompare(b)));
        setQualityOptions(Array.from(qualSet).sort((a, b) => a.localeCompare(b)));

        // Also enforce exact filter predicates client-side for complete consistency across backend versions
        const cleanVehFilter = fVehicle.replace(/\s+/g, '').toUpperCase();
        const filteredSlips = rawSlips.filter((s) => {
          const dIso = getSlipLocalDateIso(s);
          if (fFrom && dIso && dIso < fFrom) return false;
          if (fTo && dIso && dIso > fTo) return false;
          if (fParty && String(s.partyName || '').trim().toLowerCase() !== fParty.trim().toLowerCase()) {
            return false;
          }
          if (fCommodity && String(s.material || '').trim().toLowerCase() !== fCommodity.trim().toLowerCase()) {
            return false;
          }
          if (fQuality && String(s.quality || '').trim().toLowerCase() !== fQuality.trim().toLowerCase()) {
            return false;
          }
          if (fStatus) {
            const st = String(s.status || '').toLowerCase();
            const isCompleted = st === 'completed' || st === 'closed';
            if (fStatus === 'completed' && !isCompleted) return false;
            if (fStatus === 'pending' && isCompleted) return false;
          }
          if (cleanVehFilter) {
            const slipVeh = String(s.vehicleRegNo || '').replace(/\s+/g, '').toUpperCase();
            if (!slipVeh.includes(cleanVehFilter)) return false;
          }
          return true;
        });

        const totalGrossKg = filteredSlips.reduce(
          (sum, s) => sum + Math.max(Number(s.firstWeight || 0), Number(s.secondWeight || 0)),
          0
        );
        const totalTareKg = filteredSlips.reduce(
          (sum, s) => sum + Math.min(Number(s.firstWeight || 0), Number(s.secondWeight || 0)),
          0
        );
        const totalNetKg = filteredSlips.reduce((sum, s) => sum + Number(s.nettWeight || 0), 0);

        const useServerSummary = res?.summary && filteredSlips.length === rawSlips.length;
        const nextReport = {
          summary: useServerSummary
            ? res.summary
            : {
                count: filteredSlips.length,
                totalGrossKg,
                totalTareKg,
                totalNetKg,
                totalNetMt: Number((totalNetKg / 1000).toFixed(2)),
              },
          slips: filteredSlips,
        };
        setReport(nextReport);
        if (!fParty && !fCommodity && !fQuality && !fStatus && !fVehicle && fFrom === todayIso && fTo === todayIso) {
          try {
            sessionStorage.setItem(REPORTS_CACHE_KEY, JSON.stringify(nextReport));
          } catch {}
        }
      } catch {
        toast.error('Unable to load weighment reports');
      } finally {
        setLoading(false);
      }
    },
    [fromDate, toDate, party, commodity, quality, status, vehicleRegNo, todayIso]
  );

  useEffect(() => {
    generateReport();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (alertCounter > 0) {
      generateReport();
    }
  }, [alertCounter, generateReport]);

  const handleResetFilters = () => {
    setFromDate(todayIso);
    setToDate(todayIso);
    setParty('');
    setCommodity('');
    setQuality('');
    setStatus('');
    setVehicleRegNo('');
    generateReport({
      fromDate: todayIso,
      toDate: todayIso,
      party: '',
      commodity: '',
      quality: '',
      status: '',
      vehicleRegNo: '',
    });
  };

  const handleShareSlip = async (slip: any) => {
    const summary = [
      `Dharani Weighbridge Slip: ${slip.slipNumber}`,
      `Vehicle: ${slip.vehicleRegNo}`,
      `Party: ${slip.partyName || '-'}`,
      `Material: ${slip.material || '-'}`,
      slip.quality ? `Cotton Quality: ${slip.quality}` : '',
      `1st Weight: ${slip.firstWeight} kg`,
      `2nd Weight: ${slip.secondWeight} kg`,
      `Net Weight: ${slip.nettWeight} kg`,
      `Status: ${slip.status}`,
    ].filter(Boolean).join('\n');

    if (navigator.share) {
      try {
        await navigator.share({ title: `Slip ${slip.slipNumber}`, text: summary });
        return;
      } catch {}
    }

    try {
      await navigator.clipboard.writeText(summary);
      toast.success(`Slip ${slip.slipNumber} summary copied to clipboard`);
    } catch {
      toast.info(summary);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-base font-bold text-slate-100">Weighment Reports</h1>
        </div>
        <button
          type="button"
          onClick={() => generateReport()}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-800 text-xs font-semibold text-slate-200"
        >
          <RefreshCw className={`h-3.5 w-3.5 text-amber-400 ${loading ? 'animate-spin' : ''}`} />
          <span>Refresh</span>
        </button>
      </div>

      {/* Report Filter Form */}
      <div className="p-3.5 rounded-2xl bg-slate-900 border border-slate-800 space-y-3">
        {/* Date Range: From Date (DD-MM-YYYY) & To Date (DD-MM-YYYY) */}
        <div className="grid grid-cols-2 gap-2.5">
          <div className="space-y-1">
            <label className="text-[11px] font-semibold text-slate-300 flex items-center gap-1">
              <Calendar className="h-3 w-3 text-amber-400" />
              <span>From Date</span>
            </label>
            <div className="relative">
              <input
                type="date"
                value={fromDate}
                onChange={(e) => setFromDate(e.target.value)}
                aria-label="From Date"
                className="w-full h-9 px-2.5 rounded-xl bg-slate-950 border border-slate-700 text-slate-100 text-xs font-mono opacity-0 absolute inset-0 cursor-pointer z-10"
              />
              <div className="w-full h-9 px-2.5 rounded-xl bg-slate-950 border border-slate-700 text-slate-100 text-xs font-mono flex items-center justify-between">
                <span>{formatToDDMMYYYYDisplay(fromDate)}</span>
                <Calendar className="h-3.5 w-3.5 text-slate-400" />
              </div>
            </div>
          </div>

          <div className="space-y-1">
            <label className="text-[11px] font-semibold text-slate-300 flex items-center gap-1">
              <Calendar className="h-3 w-3 text-amber-400" />
              <span>To Date</span>
            </label>
            <div className="relative">
              <input
                type="date"
                value={toDate}
                onChange={(e) => setToDate(e.target.value)}
                aria-label="To Date"
                className="w-full h-9 px-2.5 rounded-xl bg-slate-950 border border-slate-700 text-slate-100 text-xs font-mono opacity-0 absolute inset-0 cursor-pointer z-10"
              />
              <div className="w-full h-9 px-2.5 rounded-xl bg-slate-950 border border-slate-700 text-slate-100 text-xs font-mono flex items-center justify-between">
                <span>{formatToDDMMYYYYDisplay(toDate)}</span>
                <Calendar className="h-3.5 w-3.5 text-slate-400" />
              </div>
            </div>
          </div>
        </div>

        {/* Supplier / Party & Commodity */}
        <div className="grid grid-cols-2 gap-2.5">
          <div className="space-y-1">
            <label className="text-[11px] font-semibold text-slate-300 block">Supplier / Party</label>
            <select
              value={party}
              onChange={(e) => setParty(e.target.value)}
              className="w-full h-9 px-2.5 rounded-xl bg-slate-950 border border-slate-700 text-slate-100 text-xs focus:outline-none focus:border-amber-400"
            >
              <option value="">All Parties</option>
              {partyOptions.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1">
            <label className="text-[11px] font-semibold text-slate-300 block">Commodity</label>
            <select
              value={commodity}
              onChange={(e) => setCommodity(e.target.value)}
              className="w-full h-9 px-2.5 rounded-xl bg-slate-950 border border-slate-700 text-slate-100 text-xs focus:outline-none focus:border-amber-400"
            >
              <option value="">All Commodities</option>
              {commodityOptions.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Cotton Quality Filter */}
        <div className="space-y-1">
          <label className="text-[11px] font-semibold text-slate-300 block">Cotton Quality</label>
          <select
            value={quality}
            onChange={(e) => setQuality(e.target.value)}
            className="w-full h-9 px-2.5 rounded-xl bg-slate-950 border border-slate-700 text-slate-100 text-xs focus:outline-none focus:border-amber-400"
          >
            <option value="">All Cotton Qualities</option>
            {qualityOptions.map((qOpt) => (
              <option key={qOpt} value={qOpt}>
                {qOpt}
              </option>
            ))}
          </select>
        </div>

        {/* Status & Vehicle Reg No */}
        <div className="grid grid-cols-2 gap-2.5">
          <div className="space-y-1">
            <label className="text-[11px] font-semibold text-slate-300 block">Status</label>
            <select
              value={status}
              onChange={(e) => setStatus(e.target.value)}
              className="w-full h-9 px-2.5 rounded-xl bg-slate-950 border border-slate-700 text-slate-100 text-xs focus:outline-none focus:border-amber-400"
            >
              <option value="">All Status</option>
              <option value="completed">Completed</option>
              <option value="pending">Pending 2nd Weight</option>
            </select>
          </div>

          <div className="space-y-1">
            <label className="text-[11px] font-semibold text-slate-300 block">Vehicle Reg No</label>
            <Input
              value={vehicleRegNo}
              onChange={(e) => setVehicleRegNo(e.target.value.toUpperCase())}
              placeholder="e.g. TG15T4448"
              className="h-9 bg-slate-950 border-slate-700 text-slate-100 text-xs font-mono uppercase rounded-xl"
            />
          </div>
        </div>

        {/* Action Buttons */}
        <div className="flex gap-2 pt-0.5">
          <button
            type="button"
            onClick={() => generateReport()}
            disabled={loading}
            className="flex-1 h-10 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs inline-flex items-center justify-center gap-1.5 shadow-sm"
          >
            <FileBarChart2 className="h-4 w-4" />
            <span>{loading ? 'Generating...' : 'Generate Report'}</span>
          </button>
          <button
            type="button"
            onClick={handleResetFilters}
            className="px-3 h-10 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold text-xs inline-flex items-center justify-center gap-1"
            title="Reset Filters"
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Totals Strip */}
      <div className="p-3 rounded-2xl bg-gradient-to-r from-slate-900 via-slate-900 to-emerald-950/30 border border-slate-800 grid grid-cols-3 gap-2 text-center">
        <div>
          <div className="text-[11px] text-slate-400">Slips</div>
          <div className="text-sm font-bold text-white">{report.summary.count}</div>
        </div>
        <div>
          <div className="text-[11px] text-slate-400">Net Total</div>
          <div className="text-sm font-bold text-emerald-400">
            {(Number(report.summary.totalNetKg || 0) / 100).toFixed(2)} Qtl
          </div>
        </div>
        <div>
          <div className="text-[11px] text-slate-400">Total Gross</div>
          <div className="text-sm font-bold text-amber-400">
            {(Number(report.summary.totalGrossKg || 0) / 100).toFixed(2)} Qtl
          </div>
        </div>
      </div>

      {/* Slips List */}
      <div className="space-y-2.5">
        {report.slips.length === 0 ? (
          <div className="p-6 rounded-2xl bg-slate-900 border border-slate-800 text-center text-xs text-slate-400">
            {loading ? 'Generating report...' : 'No weighment slips matched these filters.'}
          </div>
        ) : (
          report.slips.map((slip) => {
            const isOpen = expandedId === (slip.id || slip.slipNumber);
            const isDone = String(slip.status || '').toLowerCase() === 'completed';
            return (
              <div
                key={slip.id || slip.slipNumber}
                className="p-3.5 rounded-2xl bg-slate-900 border border-slate-800 space-y-2"
              >
                <div
                  className="flex items-start justify-between gap-2 cursor-pointer"
                  onClick={() => setExpandedId(isOpen ? null : slip.id || slip.slipNumber)}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-[11px] font-mono text-slate-400">{slip.slipNumber}</span>
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase ${
                          isDone ? 'bg-emerald-500/15 text-emerald-400' : 'bg-amber-500/15 text-amber-400'
                        }`}
                      >
                        {slip.status}
                      </span>
                    </div>
                    <div className="text-sm font-extrabold font-mono text-white mt-0.5">
                      {slip.vehicleRegNo || 'N/A'}
                    </div>
                    <div className="text-xs text-slate-400 truncate">
                      {slip.partyName || 'Walk-in'} • {slip.material || 'Material'}{slip.quality ? ` • ${slip.quality}` : ''}
                    </div>
                  </div>

                  <div className="text-right shrink-0">
                    <div className="text-sm font-extrabold font-mono text-emerald-400">
                      {Number(slip.nettWeight || 0).toLocaleString()} kg
                    </div>
                    <div className="text-[11px] text-slate-400 flex items-center justify-end gap-1 mt-1">
                      <span>{formatToDDMMYYYYDisplay(getSlipLocalDateIso(slip))}</span>
                      {isOpen ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                    </div>
                  </div>
                </div>

                {isOpen && (
                  <div className="pt-2.5 border-t border-slate-800 space-y-2.5 text-xs">
                    <div className="grid grid-cols-3 gap-2 text-center bg-slate-950/70 p-2 rounded-xl">
                      <div>
                        <div className="text-[10px] text-slate-400">1st Weight</div>
                        <div className="font-mono font-bold text-slate-200">{slip.firstWeight} kg</div>
                      </div>
                      <div>
                        <div className="text-[10px] text-slate-400">2nd Weight</div>
                        <div className="font-mono font-bold text-slate-200">{slip.secondWeight} kg</div>
                      </div>
                      <div>
                        <div className="text-[10px] text-slate-400">Net Weight</div>
                        <div className="font-mono font-bold text-emerald-400">{slip.nettWeight} kg</div>
                      </div>
                    </div>

                    {Array.isArray(slip.evidence) && slip.evidence.length > 0 && (
                      <div className="flex gap-2 overflow-x-auto pb-1">
                        {slip.evidence.map((ev: any, i: number) => {
                          if (!ev?.imageUrl) return null;
                          const tok = getAuthToken();
                          const origin = api.getOrigin();
                          let resolvedUrl = String(ev.imageUrl);
                          if (!resolvedUrl.startsWith('http://') && !resolvedUrl.startsWith('https://') && !resolvedUrl.startsWith('data:')) {
                            resolvedUrl = `${origin}${resolvedUrl.startsWith('/') ? resolvedUrl : `/${resolvedUrl}`}`;
                          }
                          if (resolvedUrl.includes('/api/') && tok && !resolvedUrl.includes('token=')) {
                            resolvedUrl += `${resolvedUrl.includes('?') ? '&' : '?'}token=${encodeURIComponent(tok)}`;
                          }
                          return (
                            <img
                              key={i}
                              src={resolvedUrl}
                              alt={`Evidence ${i + 1}`}
                              onClick={() =>
                                setPreviewItem({
                                  url: resolvedUrl,
                                  title: `${slip.vehicleRegNo || 'N/A'} • ${slip.slipNumber}`,
                                  subtitle: `Evidence Photo ${i + 1}`,
                                })
                              }
                              className="h-16 w-24 rounded-lg object-cover border border-slate-700 shrink-0 cursor-pointer active:opacity-80"
                            />
                          );
                        })}
                      </div>
                    )}

                    <button
                      type="button"
                      onClick={() => handleShareSlip(slip)}
                      className="w-full py-2 rounded-xl bg-emerald-600/20 border border-emerald-500/30 text-emerald-300 font-semibold inline-flex items-center justify-center gap-1.5"
                    >
                      <Share2 className="h-3.5 w-3.5" />
                      <span>Share Slip Summary</span>
                    </button>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      <MobileImageZoomModal item={previewItem} onClose={() => setPreviewItem(null)} />
    </div>
  );
}
