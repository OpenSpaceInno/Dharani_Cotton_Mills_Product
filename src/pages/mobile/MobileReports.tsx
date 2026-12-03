import React, { useEffect, useState, useCallback } from 'react';
import { api } from '@/lib/api';
import { useMobileApp } from './MobileShell';
import { Input } from '@/components/ui/input';
import { Search, Share2, RefreshCw, ChevronDown, ChevronUp } from 'lucide-react';
import { toast } from 'sonner';

type RangeKey = 'today' | 'yesterday' | '7d' | 'all';

export default function MobileReports() {
  const { alertCounter } = useMobileApp();
  const [range, setRange] = useState<RangeKey>('today');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [expandedId, setExpandedId] = useState<string | number | null>(null);
  const [report, setReport] = useState<{
    summary: { count: number; totalGrossKg: number; totalTareKg: number; totalNetKg: number; totalNetMt: number };
    slips: any[];
  }>({
    summary: { count: 0, totalGrossKg: 0, totalTareKg: 0, totalNetKg: 0, totalNetMt: 0 },
    slips: [],
  });

  const loadReports = useCallback(async () => {
    try {
      setLoading(true);
      const res = await api.getMobileReports(range, search);
      setReport(res);
    } catch {
      // ignore transient error
    } finally {
      setLoading(false);
    }
  }, [range, search]);

  useEffect(() => {
    const t = setTimeout(() => {
      loadReports();
    }, 200);
    return () => clearTimeout(t);
  }, [loadReports]);

  useEffect(() => {
    if (alertCounter > 0) loadReports();
  }, [alertCounter, loadReports]);

  const handleShareSlip = async (slip: any) => {
    const summary = [
      `Dharani Weighbridge Slip: ${slip.slipNumber}`,
      `Vehicle: ${slip.vehicleRegNo}`,
      `Party: ${slip.partyName || '-'}`,
      `Material: ${slip.material || '-'}`,
      `1st Weight: ${slip.firstWeight} kg`,
      `2nd Weight: ${slip.secondWeight} kg`,
      `Net Weight: ${slip.nettWeight} kg`,
      `Status: ${slip.status}`,
    ].join('\n');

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
          <p className="text-xs text-slate-400">Central synced slips &amp; tonnage summary</p>
        </div>
        <button
          type="button"
          onClick={loadReports}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-800 text-xs font-semibold text-slate-200"
        >
          <RefreshCw className={`h-3.5 w-3.5 text-amber-400 ${loading ? 'animate-spin' : ''}`} />
          <span>Sync</span>
        </button>
      </div>

      {/* Date Range Chips */}
      <div className="flex gap-2 overflow-x-auto pb-1">
        {(
          [
            { key: 'today', label: 'Today' },
            { key: 'yesterday', label: 'Yesterday' },
            { key: '7d', label: 'Last 7 Days' },
            { key: 'all', label: 'All Recent' },
          ] as Array<{ key: RangeKey; label: string }>
        ).map((item) => (
          <button
            key={item.key}
            type="button"
            onClick={() => setRange(item.key)}
            className={`px-3 py-1.5 rounded-full text-xs font-semibold whitespace-nowrap border transition ${
              range === item.key
                ? 'bg-amber-500 text-slate-950 border-amber-400'
                : 'bg-slate-900 text-slate-300 border-slate-800'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {/* Search */}
      <div className="relative">
        <Search className="h-4 w-4 text-slate-400 absolute left-3 top-3" />
        <Input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search vehicle no, slip #, party, material..."
          className="pl-9 h-10 bg-slate-900 border-slate-800 text-slate-100 text-xs rounded-xl"
        />
      </div>

      {/* Totals Strip */}
      <div className="p-3 rounded-2xl bg-slate-900 border border-slate-800 grid grid-cols-3 gap-2 text-center">
        <div>
          <div className="text-[11px] text-slate-400">Slips</div>
          <div className="text-sm font-bold text-white">{report.summary.count}</div>
        </div>
        <div>
          <div className="text-[11px] text-slate-400">Net Total</div>
          <div className="text-sm font-bold text-emerald-400">{report.summary.totalNetMt} MT</div>
        </div>
        <div>
          <div className="text-[11px] text-slate-400">Total Gross</div>
          <div className="text-sm font-bold text-amber-400">
            {(report.summary.totalGrossKg / 1000).toFixed(1)} MT
          </div>
        </div>
      </div>

      {/* Slips List */}
      <div className="space-y-2.5">
        {report.slips.length === 0 ? (
          <div className="p-6 rounded-2xl bg-slate-900 border border-slate-800 text-center text-xs text-slate-400">
            {loading ? 'Loading reports...' : 'No weighment slips matched this filter.'}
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
                      {slip.partyName || 'Walk-in'} • {slip.material || 'Material'}
                    </div>
                  </div>

                  <div className="text-right shrink-0">
                    <div className="text-sm font-extrabold font-mono text-emerald-400">
                      {Number(slip.nettWeight || 0).toLocaleString()} kg
                    </div>
                    <div className="text-[11px] text-slate-400 flex items-center justify-end gap-1 mt-1">
                      <span>{new Date(slip.createdAt).toLocaleDateString()}</span>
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
                        {slip.evidence.map((ev: any, i: number) =>
                          ev?.imageUrl ? (
                            <img
                              key={i}
                              src={ev.imageUrl}
                              alt={`Evidence ${i + 1}`}
                              className="h-16 w-24 rounded-lg object-cover border border-slate-700 shrink-0"
                            />
                          ) : null
                        )}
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
    </div>
  );
}

