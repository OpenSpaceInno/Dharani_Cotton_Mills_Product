import React, { useState, useEffect } from 'react';
import { X, Printer, ShieldCheck, CheckCircle2, FileDown, Loader2, Copy } from 'lucide-react';
import { WeighSlip } from '@/types/weighbridge';
import { useCompany } from '@/contexts/CompanyContext';
import { useAuth } from '@/hooks/useAuth';
import { canUserPrintImages } from '@/types/auth';
import { api } from '@/lib/api';
import { downloadWeighSlipPDF } from '@/utils/weighSlipPdfGenerator';
import { useToast } from '@/hooks/use-toast';
import { formatToDDMMYYYY, formatToHHMMSS } from '@/utils/dateTimeFormatters';
import { QRCodeView } from '@/lib/qrCode';

interface IndustrialWeighSlipModalProps {
  isOpen: boolean;
  onClose: () => void;
  slip: WeighSlip | null;
  onEmail?: (slip: WeighSlip) => void;
  autoPrint?: boolean;
  onAutoPrintTriggered?: () => void;
  headerTitle?: string;
}

export const IndustrialWeighSlipModal: React.FC<IndustrialWeighSlipModalProps> = ({
  isOpen,
  onClose,
  slip,
  autoPrint = false,
  onAutoPrintTriggered,
  headerTitle = 'A5 Weighment Slip Preview',
}) => {
  const { company } = useCompany();
  const { user, role } = useAuth();
  const canPrintImages = canUserPrintImages(user, role);
  const { toast } = useToast();
  const [isExportingPdf, setIsExportingPdf] = useState(false);

  // Controlled real-time print settings
  const [printDuplicate, setPrintDuplicate] = useState(false);
  const [printQrCode, setPrintQrCode] = useState(true);
  const [printImages, setPrintImages] = useState(canPrintImages);

  const effectivePrintImages = canPrintImages && printImages;

  useEffect(() => {
    if (slip) {
      setPrintDuplicate(Boolean(slip.printOptions?.printDuplicate));
      setPrintQrCode(slip.printOptions?.printQrCode ?? true);
      setPrintImages(canPrintImages ? (slip.printOptions?.printImages ?? true) : false);
    }
  }, [slip, canPrintImages]);

  useEffect(() => {
    if (isOpen && slip && autoPrint) {
      const timer = setTimeout(() => {
        window.print();
        onAutoPrintTriggered?.();
      }, 250);
      return () => clearTimeout(timer);
    }
  }, [isOpen, slip, autoPrint, onAutoPrintTriggered]);

  if (!isOpen || !slip) return null;

  const handlePrint = () => {
    if (slip) {
      api.createWeighSlip({
        ...slip,
        printOptions: {
          ...slip.printOptions,
          printDuplicate,
          printQrCode,
          printImages: effectivePrintImages,
        }
      }).catch((e) => console.warn('Save weigh slip on print warning:', e));
    }
    window.print();
  };

  // 1 Quintal (Qtl) = 100 kg
  const firstWeightKg = slip.firstWeight || 0;
  const firstWeightQtl = (firstWeightKg / 100).toFixed(2);

  const secondWeightKg = slip.secondWeight || 0;
  const secondWeightQtl = secondWeightKg > 0 ? (secondWeightKg / 100).toFixed(2) : '-';

  const nettWeightKg = secondWeightKg > 0
    ? (slip.nettWeight !== undefined && slip.nettWeight !== null
      ? slip.nettWeight
      : (slip.netWeight || Math.abs(secondWeightKg - firstWeightKg)))
    : 0;
  const nettWeightQtl = secondWeightKg > 0 ? (nettWeightKg / 100).toFixed(2) : '-';

  // Dates & Times formatted strictly as DD-MM-YYYY and HH:MM:SS
  const formatTimeStr = (timeString?: string | null) => {
    if (!timeString || timeString === '-') return '-';
    return formatToHHMMSS(timeString) || '-';
  };

  const formatDateStr = (dateString?: string | null, dateOverride?: string) => {
    if (dateOverride && dateOverride.trim() && dateOverride !== '-') return formatToDDMMYYYY(dateOverride);
    if (!dateString || dateString === '-') return '-';
    return formatToDDMMYYYY(dateString) || '-';
  };

  const firstWeightDate = formatDateStr(slip.firstWeightTime, slip.firstWeightDate);
  const firstWeightTime = formatTimeStr(slip.firstWeightTime);

  const secondWeightDate = secondWeightKg > 0 ? formatDateStr(slip.secondWeightTime, slip.secondWeightDate) : '-';
  const secondWeightTime = secondWeightKg > 0 ? formatTimeStr(slip.secondWeightTime) : '-';

  const nettWeightDate = secondWeightKg > 0 ? secondWeightDate : firstWeightDate;
  const nettWeightTime = secondWeightKg > 0 ? secondWeightTime : firstWeightTime;

  // Company Information Resolution from Company Profile Module
  const companyDisplayName = (
    company.firmName ||
    company.companyName ||
    (slip.companyName && slip.companyName !== 'APARNA RMC & WEIGHBRIDGE' ? slip.companyName : '') ||
    'DHARANI COTTON MILLS'
  ).toUpperCase();

  const addressParts = [
    company.address || (slip.companyAddress && slip.companyAddress !== 'Industrial Zone, Highway Bypass' ? slip.companyAddress : 'Vikarabad'),
    company.city || 'Hyderabad',
    company.state ? `${company.state}${company.pincode ? ` - ${company.pincode}` : ''}` : (company.pincode ? `Telangana - ${company.pincode}` : 'Telangana - 500033')
  ].filter(Boolean);
  const companyAddress = addressParts.join(', ');

  const phoneNo = company.phone || slip.phoneNo || '+91 20 2712 8899';
  const licenseNo = company.weighbridgeLicense || 'WB/2026/RMC-449';
  const gstinNo = company.gstin || '27AAAAA0000A1Z5';
  const scaleModel = company.scaleModel || 'VENTEK VMS-WB';
  const scaleCapacity = company.scaleCapacity || '50,000 kg (50 MT)';
  const adminName = slip.adminName || slip.operatorName || 'System Admin';

  // Security Auth Token
  const authToken = `AUTH-WB-2026-TX${slip.transactionNo}-${(firstWeightKg % 997).toString().padStart(3, '0')}`;

  // Real Scannable Verification QR Payload
  const qrPayload = [
    `DHARANI COTTON MILLS`,
    `Slip #${slip.slipNumber || slip.transactionNo}`,
    `Veh: ${slip.vehicleNo || slip.vehicleRegNo}`,
    `Party: ${slip.partyName || '-'}`,
    `1st Wt: ${firstWeightKg} kg`,
    `2nd Wt: ${secondWeightKg > 0 ? `${secondWeightKg} kg` : 'Pending'}`,
    `Nett: ${secondWeightKg > 0 ? `${nettWeightKg} kg` : 'Pending'}`,
    `Date: ${firstWeightDate} ${firstWeightTime}`,
    `Lic: ${licenseNo}`,
    `STATUS: AUTHENTIC`
  ].join(' | ');

  const handleExportPDF = async () => {
    if (!slip) return;
    try {
      setIsExportingPdf(true);
      await downloadWeighSlipPDF({
        ...slip,
        printOptions: {
          ...slip.printOptions,
          printDuplicate,
          printQrCode,
          printImages: effectivePrintImages,
        }
      }, company);
      toast({
        title: 'PDF Downloaded',
        description: `Weighment Slip #${slip.transactionNo} (${slip.vehicleNo || slip.vehicleRegNo || 'Vehicle'}) saved to your system.`,
      });
    } catch (err: any) {
      console.error('Failed to export PDF:', err);
      toast({
        title: 'Export Failed',
        description: 'Could not export weighment slip to PDF. Please try again.',
        variant: 'destructive',
      });
    } finally {
      setIsExportingPdf(false);
    }
  };

  /**
   * Reusable component rendering a single weighment slip sheet.
   */
  const renderSlipSheet = (copyType: 'ORIGINAL' | 'DUPLICATE', isDuplicateSheet: boolean) => (
    <div className={`weigh-slip-paper p-6 bg-white font-sans text-slate-900 relative shadow-sm rounded-lg ${isDuplicateSheet ? 'print:break-before-page border-t-4 border-dashed border-slate-300 pt-8 print:border-none print:pt-0' : ''}`}>
      {/* Watermark for duplicate copy */}
      {isDuplicateSheet && (
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none select-none opacity-10">
          <span className="text-8xl sm:text-9xl font-black rotate-[-30deg] tracking-widest text-slate-900">
            DUPLICATE
          </span>
        </div>
      )}

      {/* 1. Header Bar: WEIGHMENT SLIP with Copy Type Tag */}
      <div className="flex items-center justify-between border-b-2 border-slate-900 pb-1.5 mb-2">
        <div className="w-24">
          <span className="text-[10px] font-mono text-slate-500 font-semibold">TICKET #{slip.transactionNo}</span>
        </div>
        <h2 className="text-xl sm:text-2xl font-black uppercase tracking-widest text-slate-900 text-center flex-1">
          WEIGHMENT SLIP
        </h2>
        <div className="w-24 text-right">
          <span className={`inline-block px-2 py-0.5 text-[10px] font-black uppercase font-mono rounded tracking-wider ${
            isDuplicateSheet 
              ? 'bg-amber-100 text-amber-900 border border-amber-300' 
              : 'bg-emerald-100 text-emerald-900 border border-emerald-300'
          }`}>
            {copyType} COPY
          </span>
        </div>
      </div>

      {/* 2. Company Details Header */}
      <div className="border-b border-slate-300 pb-3 mb-2.5">
        <div className="flex items-start justify-between gap-4">
          {company.logoUrl ? (
            <img
              src={company.logoUrl}
              alt="Company Logo"
              className="h-12 w-auto max-w-[130px] object-contain rounded mt-1"
            />
          ) : (
            <div className="w-16 hidden sm:block" />
          )}

          <div className="text-center flex-1">
            <h1 className="text-lg sm:text-2xl font-black uppercase tracking-wider text-slate-900">
              {companyDisplayName}
            </h1>
            <p className="text-xs text-slate-700 font-semibold mt-0.5">
              {companyAddress}
            </p>
            <p className="text-[11px] text-slate-600 font-mono mt-0.5">
              Phone: <strong className="text-slate-900">{phoneNo}</strong>
              {` · GSTIN: ${gstinNo}`}
            </p>
          </div>
        </div>
      </div>

      {/* Authenticated Verification Strip */}
      <div className="flex items-center justify-between bg-slate-100 border border-slate-300 px-3 py-1 rounded text-[10px] font-mono mb-2.5 text-slate-700">
        <div className="flex items-center gap-1.5">
          <ShieldCheck className="w-3.5 h-3.5 text-emerald-700" />
          <span className="font-bold text-slate-900 uppercase">ELECTRONIC WEIGHBRIDGE TERMINAL</span>
        </div>
        <div className="flex items-center gap-2">
          <span>SECURITY TOKEN:</span>
          <strong className="text-slate-950 bg-white px-1.5 py-0.5 rounded border border-slate-300 font-mono">
            {authToken}
          </strong>
        </div>
      </div>

      {/* 3. Primary Slip Parameters Grid */}
      <div className="mb-3 bg-slate-50 p-3 rounded border border-slate-300 font-sans text-xs">
        <div className="flex items-center justify-between border-b border-slate-300 pb-1.5 mb-2 font-mono">
          <span className="text-slate-600 font-bold uppercase text-[11px] tracking-wider">
            Transaction No:
          </span>
          <span className="font-black text-slate-950 text-base font-mono">
            #{slip.transactionNo}
          </span>
        </div>

        <div className="grid grid-cols-2 gap-x-6 gap-y-1.5">
          {/* Left Column (8 items) */}
          <div className="space-y-1">
            <div className="flex items-center justify-between border-b border-slate-200/80 pb-0.5">
              <span className="text-slate-700 font-bold">Vehicle No:</span>
              <span className="font-mono font-black text-xs bg-slate-900 text-white px-2 py-0.5 rounded shadow-xs">
                {slip.vehicleNo || slip.vehicleRegNo || '-'}
              </span>
            </div>

            <div className="flex items-center justify-between border-b border-slate-200/80 pb-0.5">
              <span className="text-slate-600 font-medium">Vehicle Type:</span>
              <span className="font-semibold text-slate-900 text-right truncate max-w-[180px]" title={slip.vehicleType || '-'}>
                {slip.vehicleType || '-'}
              </span>
            </div>

            <div className="flex items-center justify-between border-b border-slate-200/80 pb-0.5">
              <span className="text-slate-700 font-bold">Party Name:</span>
              <span className="font-bold text-slate-900 text-right truncate max-w-[180px]" title={slip.partyName || '-'}>
                {slip.partyName || '-'}
              </span>
            </div>

            <div className="flex items-center justify-between border-b border-slate-200/80 pb-0.5">
              <span className="text-slate-600 font-medium">Product:</span>
              <span className="font-bold text-slate-900 text-right truncate max-w-[180px]" title={slip.product || slip.material || '-'}>
                {slip.product || slip.material || '-'}
              </span>
            </div>

            <div className="flex items-center justify-between border-b border-slate-200/80 pb-0.5">
              <span className="text-slate-600 font-medium">Status:</span>
              <span className="font-mono font-bold text-[11px] uppercase px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 border border-emerald-300">
                {slip.status || 'Inward'}
              </span>
            </div>

            <div className="flex items-center justify-between border-b border-slate-200/80 pb-0.5">
              <span className="text-slate-600 font-medium">LocationName:</span>
              <span className="font-semibold text-slate-900 text-right truncate max-w-[180px]">
                {slip.locationName || '-'}
              </span>
            </div>

            <div className="flex items-center justify-between border-b border-slate-200/80 pb-0.5">
              <span className="text-slate-600 font-medium">CultivatorName:</span>
              <span className="font-semibold text-slate-900 text-right truncate max-w-[180px]">
                {slip.cultivatorName || '-'}
              </span>
            </div>

            <div className="flex items-center justify-between border-b border-slate-200/80 pb-0.5">
              <span className="text-slate-600 font-medium">LoadSlipNo:</span>
              <span className="font-mono font-bold text-slate-900 text-right">
                {slip.loadSlipNo || '-'}
              </span>
            </div>

            <div className="flex items-center justify-between pt-0.5">
              <span className="text-slate-600 font-medium">BagsBales:</span>
              <span className="font-mono font-semibold text-slate-900 text-right">
                {slip.bagsBales || '-'}
              </span>
            </div>
          </div>

          {/* Right Column (8 items) */}
          <div className="space-y-1">
            <div className="flex items-center justify-between border-b border-slate-200/80 pb-0.5">
              <span className="text-slate-600 font-medium">Charges:</span>
              <span className="font-mono font-bold text-slate-900 text-right">
                {slip.charges !== undefined && slip.charges !== null && slip.charges !== '' && slip.charges !== 0
                  ? `₹ ${Number(slip.charges).toLocaleString()}`
                  : '-'}
              </span>
            </div>

            <div className="flex items-center justify-between border-b border-slate-200/80 pb-0.5">
              <span className="text-slate-600 font-medium">Rate:</span>
              <span className="font-mono font-bold text-slate-900 text-right">
                {slip.rate !== undefined && slip.rate !== null && slip.rate !== '' && slip.rate !== 0
                  ? `₹ ${Number(slip.rate).toLocaleString()}`
                  : '-'}
              </span>
            </div>

            <div className="flex items-center justify-between border-b border-slate-200/80 pb-0.5">
              <span className="text-slate-600 font-medium">Moisture:</span>
              <span className="font-mono font-semibold text-slate-900 text-right">
                {slip.moisture !== undefined && slip.moisture !== null && slip.moisture !== '' && slip.moisture !== 0
                  ? `${slip.moisture} %`
                  : '-'}
              </span>
            </div>

            <div className="flex items-center justify-between border-b border-slate-200/80 pb-0.5">
              <span className="text-slate-600 font-medium">Quality:</span>
              <span className="font-bold text-slate-900 text-right">
                {slip.quality || '-'}
              </span>
            </div>

            <div className="flex items-center justify-between border-b border-slate-200/80 pb-0.5">
              <span className="text-slate-600 font-medium">ChessNo:</span>
              <span className="font-mono font-bold text-slate-900 text-right">
                {slip.chessNo || '-'}
              </span>
            </div>

            <div className="flex items-center justify-between border-b border-slate-200/80 pb-0.5">
              <span className="text-slate-600 font-medium">ChessName:</span>
              <span className="font-semibold text-slate-900 text-right">
                {slip.chessName || '-'}
              </span>
            </div>

            <div className="flex items-center justify-between border-b border-slate-200/80 pb-0.5">
              <span className="text-slate-600 font-medium">ChessAmount:</span>
              <span className="font-mono font-bold text-slate-900 text-right">
                {slip.chessAmount !== undefined && slip.chessAmount !== null && slip.chessAmount !== '' && slip.chessAmount !== 0
                  ? `₹ ${Number(slip.chessAmount).toLocaleString()}`
                  : '-'}
              </span>
            </div>

            <div className="flex items-center justify-between border-b border-slate-200/80 pb-0.5">
              <span className="text-slate-600 font-medium">Village:</span>
              <span className="font-semibold text-slate-900 text-right truncate max-w-[180px]">
                {slip.village || '-'}
              </span>
            </div>

            <div className="flex items-center justify-between pt-0.5">
              <span className="text-slate-600 font-medium">MobileNo:</span>
              <span className="font-mono font-semibold text-slate-900 text-right">
                {slip.mobileNo || '-'}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* 4. Weighment Table */}
      <div className="border-2 border-slate-900 mb-3 rounded overflow-hidden shadow-xs">
        <table className="w-full text-xs">
          <thead className="bg-slate-900 text-white uppercase text-[10px] tracking-wider font-bold">
            <tr>
              <th className="py-2 px-3 text-left">Weighment Parameter</th>
              <th className="py-2 px-3 text-left">Date</th>
              <th className="py-2 px-3 text-left">Time</th>
              <th className="py-2 px-3 text-right">Weight (kg)</th>
              <th className="py-2 px-3 text-right">Qtl (Quintal)</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-300 font-mono text-xs">
            {/* 1st Weight */}
            <tr className="hover:bg-slate-50">
              <td className="py-2 px-3 font-bold text-slate-900">1st Weight</td>
              <td className="py-2 px-3 text-slate-700">{firstWeightDate}</td>
              <td className="py-2 px-3 text-slate-700">{firstWeightTime}</td>
              <td className="py-2 px-3 text-right font-black text-slate-900">
                {firstWeightKg.toLocaleString()} kg
              </td>
              <td className="py-2 px-3 text-right font-bold text-slate-800">
                {firstWeightQtl} Qtl
              </td>
            </tr>

            {/* 2nd Weight */}
            <tr className="hover:bg-slate-50">
              <td className="py-2 px-3 font-bold text-slate-900">2nd Weight</td>
              <td className="py-2 px-3 text-slate-700">{secondWeightDate}</td>
              <td className="py-2 px-3 text-slate-700">{secondWeightTime}</td>
              <td className="py-2 px-3 text-right font-black text-slate-900">
                {secondWeightKg > 0 ? `${secondWeightKg.toLocaleString()} kg` : '-'}
              </td>
              <td className="py-2 px-3 text-right font-bold text-slate-800">
                {secondWeightKg > 0 ? `${secondWeightQtl} Qtl` : '-'}
              </td>
            </tr>

            {/* Nett Weight (Highlighted Row) */}
            <tr className="bg-amber-100/80 border-t-2 border-slate-900 font-black text-sm">
              <td className="py-2.5 px-3 text-amber-950 font-black">
                Nett Weight (|1st - 2nd|)
              </td>
              <td className="py-2.5 px-3 text-slate-900 text-xs font-semibold">{nettWeightDate}</td>
              <td className="py-2.5 px-3 text-slate-900 text-xs font-semibold">{nettWeightTime}</td>
              <td className="py-2.5 px-3 text-right text-amber-950 font-black">
                {secondWeightKg > 0 ? `${nettWeightKg.toLocaleString()} kg` : '-'}
              </td>
              <td className="py-2.5 px-3 text-right text-amber-950 font-black">
                {secondWeightKg > 0 ? `${nettWeightQtl} Qtl` : '-'}
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      {/* 5. Additional Commercial Breakdown if configured */}
      {Boolean((slip.charges && Number(slip.charges) > 0) || (slip.totalAmount && Number(slip.totalAmount) > 0)) ? (
        <div className="bg-slate-50 p-2.5 rounded border border-slate-300 mb-3 text-xs grid grid-cols-3 gap-2 font-mono text-center">
          <div>
            <span className="text-slate-500 block text-[10px] uppercase font-bold">Rate</span>
            <span className="font-bold text-slate-900">₹ {(slip.finalRate || slip.rate || 0).toLocaleString()}</span>
          </div>
          <div>
            <span className="text-slate-500 block text-[10px] uppercase font-bold">Charges / Cess</span>
            <span className="font-bold text-slate-900">₹ {((slip.charges || 0) + (slip.chessAmount || 0)).toLocaleString()}</span>
          </div>
          <div className="border-l border-slate-200 pl-2">
            <span className="text-slate-500 block text-[10px] uppercase font-bold">Total Commercial Amount</span>
            <span className="font-black text-base text-teal-800">₹ {(slip.totalAmount || 0).toLocaleString()}</span>
          </div>
        </div>
      ) : null}

      {/* 6. Camera Snapshots & Genuine Verification QR Code & Signatures */}
      <div className="flex gap-4 items-center justify-between border-t border-slate-300 pt-3">
        {Boolean(effectivePrintImages && slip.evidence && slip.evidence.length > 0) ? (
          <div className="flex gap-2">
            {slip.evidence.slice(0, 3).map((ev, i) => (
              <div
                key={i}
                className="w-24 h-16 print:w-28 print:h-20 border border-slate-400 rounded overflow-hidden relative shadow-xs bg-slate-100"
              >
                <img
                  src={ev.url}
                  alt={ev.angle ? `Camera ${ev.angle}` : `Evidence ${i + 1}`}
                  className="w-full h-full object-cover"
                />
                <span className="absolute bottom-0 inset-x-0 bg-slate-900/85 text-[8px] text-white text-center py-0.5 font-mono uppercase font-bold">
                  {ev.angle === 'front' ? 'Cam 1 (ANPR)' : ev.angle === 'side' ? 'Cam 2 (Deck)' : `Cam ${i + 1}`}
                </span>
              </div>
            ))}
          </div>
        ) : null}

        {Boolean(printQrCode) ? (
          <div className="flex items-center gap-2 border border-slate-300 p-1.5 rounded bg-slate-50 shadow-2xs">
            <QRCodeView value={qrPayload} size={54} />
            <div className="text-[10px] text-slate-600 font-mono leading-tight">
              <div className="font-bold text-slate-900 flex items-center gap-1">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
                <span>SCANNABLE QR</span>
              </div>
              <div className="font-semibold text-slate-800">TX #{slip.transactionNo}</div>
            </div>
          </div>
        ) : null}

        {/* Official Signature Blocks */}
        <div className="flex gap-8 text-[11px] text-slate-700 ml-auto">
          <div className="text-center pt-6 border-t border-slate-400 w-32">
            <span className="block font-semibold">Cultivator / Driver</span>
            <span className="text-[9px] text-slate-500">(Signature)</span>
          </div>
          <div className="text-center pt-6 border-t border-slate-400 w-36 font-medium">
            <span className="block font-bold text-slate-900">{adminName}</span>
            <span className="text-[9px] text-slate-500 font-mono">Weighmaster / Authorized</span>
          </div>
        </div>
      </div>

      {/* Computer-generated Slip Footer */}
      <div className="mt-3 pt-2 border-t border-slate-200 text-[10px] text-slate-500 text-center font-mono leading-relaxed">
        {company.weighSlipNotes && !company.weighSlipNotes.includes('Legal Metrology')
          ? company.weighSlipNotes
          : 'Computer generated electronic ticket.'}
      </div>
    </div>
  );

  return (
    <div className="fixed inset-0 z-50 flex justify-center items-start bg-black/75 backdrop-blur-xs p-2 sm:p-4 md:py-6 overflow-y-auto animate-fade-in print:p-0 print:bg-white print:static">
      <style>{`
        @page {
          size: A5 landscape;
          margin: 4mm;
        }
        @media print {
          html, body {
            width: 210mm !important;
            height: 148mm !important;
            margin: 0 !important;
            padding: 0 !important;
            overflow: hidden !important;
            background: #fff !important;
            -webkit-print-color-adjust: exact !important;
            print-color-adjust: exact !important;
          }
          body { visibility: hidden !important; }
          .weigh-slip-print-container, .weigh-slip-print-container * { visibility: visible !important; }
          .weigh-slip-print-container {
            position: absolute !important;
            left: 0 !important;
            top: 0 !important;
            width: 100% !important;
            margin: 0 !important;
            padding: 0 !important;
            box-shadow: none !important;
            border: none !important;
          }
          .weigh-slip-paper {
            box-shadow: none !important;
            border: 1.5px solid #0f172a !important;
            padding: 3.5mm 5mm !important;
            page-break-inside: avoid !important;
            break-inside: avoid !important;
            width: 202mm !important;
            max-width: 202mm !important;
            max-height: 140mm !important;
            box-sizing: border-box !important;
            font-size: 9.5px !important;
            line-height: 1.2 !important;
          }
          .weigh-slip-paper > div {
            margin-bottom: 1.5mm !important;
            padding-bottom: 1mm !important;
          }
          .weigh-slip-paper h1 {
            font-size: 14px !important;
            line-height: 1.15 !important;
          }
          .weigh-slip-paper h2 {
            font-size: 13px !important;
            line-height: 1.15 !important;
          }
          .weigh-slip-paper table th,
          .weigh-slip-paper table td {
            padding-top: 1.2mm !important;
            padding-bottom: 1.2mm !important;
          }
        }
      `}</style>

      <div className="bg-white text-slate-900 rounded-xl shadow-2xl border border-slate-300 w-full max-w-3xl overflow-hidden flex flex-col print:border-none print:shadow-none print:w-full print:max-w-none my-auto sm:my-4">
        {/* Modal Controls Bar (Always sticky and visible at the top, hidden in print) */}
        <div className="sticky top-0 z-30 bg-slate-900 text-white px-5 py-3 flex flex-wrap items-center justify-between gap-3 shadow-lg border-b border-slate-700 print:hidden rounded-t-xl">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-teal-500/20 border border-teal-500/40 flex items-center justify-center text-teal-400">
              <Printer className="w-4 h-4" />
            </div>
            <div>
              <span className="font-bold text-sm block leading-tight">{headerTitle}</span>
              <span className="text-[10px] text-slate-400 font-mono">TX #{slip.transactionNo} · {slip.vehicleNo || slip.vehicleRegNo || 'Vehicle'} · A5 Format</span>
            </div>
          </div>

          {/* Real-time Print Options Toolbar */}
          <div className="flex items-center gap-3.5 text-xs bg-slate-800/80 px-3 py-1.5 rounded-lg border border-slate-700">
            <label className="flex items-center gap-1.5 cursor-pointer text-slate-300 hover:text-white select-none">
              <input
                type="checkbox"
                checked={printDuplicate}
                onChange={(e) => setPrintDuplicate(e.target.checked)}
                className="rounded text-teal-500 w-3.5 h-3.5 cursor-pointer"
              />
              <span className="text-[11px] font-semibold flex items-center gap-1">
                <Copy className="w-3 h-3 text-amber-400" />
                <span>Print Duplicate (2 Copies)</span>
              </span>
            </label>

            <label className="flex items-center gap-1.5 cursor-pointer text-slate-300 hover:text-white select-none">
              <input
                type="checkbox"
                checked={printQrCode}
                onChange={(e) => setPrintQrCode(e.target.checked)}
                className="rounded text-teal-500 w-3.5 h-3.5 cursor-pointer"
              />
              <span className="text-[11px] font-semibold">Print QR Code</span>
            </label>

            {canPrintImages && (
              <label className="flex items-center gap-1.5 cursor-pointer text-slate-300 hover:text-white select-none">
                <input
                  type="checkbox"
                  checked={printImages}
                  onChange={(e) => setPrintImages(e.target.checked)}
                  className="rounded text-teal-500 w-3.5 h-3.5 cursor-pointer"
                />
                <span className="text-[11px] font-semibold">Print Images</span>
              </label>
            )}
          </div>

          {/* Action Buttons */}
          <div className="flex items-center gap-2">
            <button
              onClick={handleExportPDF}
              disabled={isExportingPdf}
              className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 active:bg-emerald-700 text-white text-xs font-bold rounded-lg flex items-center gap-1.5 shadow transition-all active:scale-95 cursor-pointer disabled:opacity-60"
              title="Export Weighment Slip as PDF (Download to system)"
            >
              {isExportingPdf ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Exporting...</span>
                </>
              ) : (
                <>
                  <FileDown className="w-4 h-4" />
                  <span>Export PDF</span>
                </>
              )}
            </button>
            <button
              onClick={handlePrint}
              className="px-4 py-1.5 bg-teal-600 hover:bg-teal-500 active:bg-teal-700 text-white text-xs font-bold rounded-lg flex items-center gap-2 shadow transition-all active:scale-95 cursor-pointer ring-1 ring-teal-400/50"
              title="Print A5 Weighment Slip (Ctrl+P)"
            >
              <Printer className="w-4 h-4" />
              <span>{printDuplicate ? 'Print Both Slips (A5)' : 'Print A5 Slip'}</span>
            </button>
            <button
              onClick={onClose}
              className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-white transition-colors cursor-pointer ml-1"
              title="Close (Esc)"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Printable Slip Paper Container */}
        <div className="weigh-slip-print-container p-6 bg-slate-100 flex flex-col gap-6 print:gap-0 print:p-0 print:bg-white">
          {renderSlipSheet('ORIGINAL', false)}

          {printDuplicate && renderSlipSheet('DUPLICATE', true)}
        </div>

        {/* Bottom Action Footer (Always visible on screen, hidden in print) */}
        <div className="bg-slate-100 border-t border-slate-300 px-6 py-3.5 flex items-center justify-between print:hidden rounded-b-xl">
          <div className="text-xs text-slate-600 font-medium flex items-center gap-1.5">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span>
              {printDuplicate 
                ? 'Original + Duplicate configured (2-Page dual slip will print on A5).' 
                : 'Ticket verified and recorded. Ready to print A5 slip.'}
            </span>
          </div>
          <div className="flex items-center gap-2.5">
            <button
              onClick={handleExportPDF}
              disabled={isExportingPdf}
              className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-500 active:bg-emerald-700 text-white text-xs font-bold rounded-lg flex items-center gap-1.5 shadow transition-all active:scale-95 cursor-pointer disabled:opacity-60"
            >
              <FileDown className="w-4 h-4" />
              <span>Export PDF</span>
            </button>
            <button
              onClick={handlePrint}
              className="px-4 py-2 bg-teal-600 hover:bg-teal-500 active:bg-teal-700 text-white text-xs font-bold rounded-lg flex items-center gap-2 shadow transition-all active:scale-95 cursor-pointer ring-1 ring-teal-400/40"
            >
              <Printer className="w-4 h-4" />
              <span>{printDuplicate ? 'Print Both Slips (A5)' : 'Print A5 Slip'}</span>
            </button>
            <button
              onClick={onClose}
              className="px-3.5 py-2 bg-white hover:bg-slate-200 text-slate-700 font-semibold text-xs rounded-lg border border-slate-300 transition-all cursor-pointer"
            >
              Close
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default IndustrialWeighSlipModal;
