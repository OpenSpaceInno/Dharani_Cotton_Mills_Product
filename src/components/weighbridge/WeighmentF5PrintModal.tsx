import React, { useEffect, useState } from 'react';
import { Loader2, X } from 'lucide-react';
import { Evidence, WeighSlip } from '@/types/weighbridge';
import { useCompany } from '@/contexts/CompanyContext';
import { useAuth } from '@/hooks/useAuth';
import { canUserPrintImages } from '@/types/auth';
import { api } from '@/lib/api';
import { formatToDDMMYYYY, formatToHHMMSS } from '@/utils/dateTimeFormatters';
import { IndustrialWeighSlipModal } from './IndustrialWeighSlipModal';

interface WeighmentF5PrintModalProps {
  isOpen: boolean;
  onClose: () => void;
  transactionNo: number;
  activeSlip?: WeighSlip | null;
  formData?: any;
  evidenceList?: Evidence[];
  calculations?: {
    nettWeight: number;
    finalRate: number;
    finalWeight: number;
    totalAmount: number;
  };
  adminName?: string;
}

/**
 * F5 Print modal rendering the exact same A5 Weighment Slip format as Save & Print F4.
 */
export const WeighmentF5PrintModal: React.FC<WeighmentF5PrintModalProps> = ({
  isOpen,
  onClose,
  transactionNo,
  activeSlip,
  formData,
  evidenceList = [],
  calculations,
  adminName = 'System Admin',
}) => {
  const { company } = useCompany();
  const { user, role } = useAuth();
  const canPrintImages = canUserPrintImages(user, role);
  const [loading, setLoading] = useState(false);
  const [resolvedSlip, setResolvedSlip] = useState<WeighSlip | null>(null);

  useEffect(() => {
    if (!isOpen) {
      setResolvedSlip(null);
      return;
    }

    if (activeSlip) {
      setResolvedSlip(activeSlip);
      return;
    }

    let isMounted = true;

    const buildSlipFromForm = (): WeighSlip => {
      const firstWt = formData?.firstWeight ?? 0;
      const secondWt = formData?.secondWeight ?? 0;
      const nettWt = calculations?.nettWeight ?? (secondWt > 0 ? Math.abs(secondWt - firstWt) : firstWt);
      const isOutward = String(formData?.status || '').toLowerCase().includes('outward');

      return {
        id: `slip-f5-${transactionNo}-${Date.now()}`,
        slipNumber: `WS-${transactionNo}`,
        sessionId: `WB-TX-${transactionNo}`,
        transactionNo: transactionNo || formData?.transactionNo || 1,
        vehicleRegNo: formData?.vehicleRegNo || '',
        vehicleNo: formData?.vehicleRegNo || '',
        vehicleType: formData?.vehicleType || '',
        quality: formData?.quality || '',
        partyName: formData?.partyName || '',
        firmName: company.firmName || company.companyName || 'Dharani Cotton Mills',
        dateTime: new Date().toISOString(),
        firstWeight: firstWt,
        firstWeightDate: formData?.firstWeightDate ? formatToDDMMYYYY(formData.firstWeightDate) : formatToDDMMYYYY(new Date()),
        firstWeightTime: formData?.firstWeightTime ? formatToHHMMSS(formData.firstWeightTime) : formatToHHMMSS(new Date()),
        secondWeight: secondWt,
        secondWeightDate: secondWt > 0 && formData?.secondWeightDate ? formatToDDMMYYYY(formData.secondWeightDate) : '',
        secondWeightTime: secondWt > 0 && formData?.secondWeightTime ? formatToHHMMSS(formData.secondWeightTime) : '',
        tareWeight: isOutward ? firstWt : secondWt,
        grossWeight: isOutward ? secondWt : firstWt,
        netWeight: nettWt,
        nettWeight: nettWt,
        material: formData?.product || '',
        product: formData?.product || '',
        status: formData?.status || 'Inward',
        locationName: formData?.locationName || '',
        cultivatorName: formData?.cultivatorName || '',
        loadSlipNo: formData?.loadSlipNo || '',
        bagsBales: formData?.bagsBales || '',
        fatherName: formData?.fatherName || '',
        mobileNo: formData?.mobileNo || '',
        rate: formData?.rate ?? 0,
        moisture: formData?.moisture ?? 0,
        deduction: formData?.deduction ?? 0,
        charges: formData?.charges ?? 0,
        agent: formData?.agent || '',
        village: formData?.village || '',
        chessNo: formData?.chessNo || '',
        chessName: formData?.chessName || '',
        chessAmount: formData?.chessAmount ?? 0,
        finalRate: calculations?.finalRate ?? formData?.rate ?? 0,
        totalAmount: calculations?.totalAmount ?? 0,
        printOptions: {
          printDuplicate: Boolean(formData?.printDuplicate),
          printQrCode: formData?.printQrCode ?? true,
          printImages: canPrintImages ? (formData?.printImages ?? true) : false,
        },
        driverName: 'Driver',
        destination: formData?.village || formData?.locationName || '',
        operatorName: adminName,
        adminName,
        evidence: evidenceList,
        companyName: company.firmName || company.companyName || 'Dharani Cotton Mills',
        companyAddress: `${company.address || 'Vikarabad'}, ${company.city || 'Hyderabad'}, ${company.state || 'Telangana'} - ${company.pincode || '500033'}`,
        phoneNo: company.phone || '+91 20 2712 8899',
      };
    };

    const loadSlipForF5 = async () => {
      const hasFormVehicle = Boolean(formData?.vehicleRegNo || formData?.firstWeight !== null);
      if (hasFormVehicle) {
        if (isMounted) setResolvedSlip(buildSlipFromForm());
        return;
      }

      setLoading(true);
      try {
        const txId = transactionNo || formData?.transactionNo || 1;
        const res = await api.getWeighbridgeSessionByTx(txId).catch(() => null);
        const session = res?.session;
        if (isMounted && session) {
          const sFirst = session.firstWeight ?? session.tareWeight ?? 0;
          const sSecond = session.secondWeight ?? 0;
          const sNett = session.netWeight ?? session.nettWeight ?? (sSecond > 0 ? Math.abs(sSecond - sFirst) : sFirst);
          setResolvedSlip({
            id: `slip-f5-${txId}-${Date.now()}`,
            slipNumber: `WS-${txId}`,
            sessionId: session.sessionId || `WB-TX-${txId}`,
            transactionNo: Number(session.transactionNo) || txId,
            vehicleRegNo: session.vehicleRegNo || '',
            vehicleNo: session.vehicleRegNo || '',
            vehicleType: session.vehicleType || '',
            quality: session.quality || '',
            partyName: session.partyName || '',
            firmName: session.firmName || company.firmName || 'Dharani Cotton Mills',
            dateTime: session.timestamp || new Date().toISOString(),
            firstWeight: sFirst,
            firstWeightDate: formatToDDMMYYYY(session.firstWeightDate || session.firstWeightTime || session.timestamp),
            firstWeightTime: formatToHHMMSS(session.firstWeightTime || session.timestamp),
            secondWeight: sSecond,
            secondWeightDate: sSecond > 0 ? formatToDDMMYYYY(session.secondWeightDate || session.secondWeightTime) : '',
            secondWeightTime: sSecond > 0 ? formatToHHMMSS(session.secondWeightTime) : '',
            tareWeight: session.tareWeight ?? 0,
            grossWeight: session.grossWeight ?? 0,
            netWeight: sNett,
            nettWeight: sNett,
            material: session.product || session.material || '',
            product: session.product || session.material || '',
            status: session.status || 'Inward',
            locationName: session.locationName || '',
            cultivatorName: session.cultivatorName || '',
            loadSlipNo: session.loadSlipNo || '',
            bagsBales: session.bagsBales || '',
            fatherName: session.fatherName || '',
            mobileNo: session.mobileNo || '',
            rate: session.rate ?? 0,
            moisture: session.moisture ?? 0,
            deduction: session.deduction ?? 0,
            charges: session.charges ?? 0,
            agent: session.agent || '',
            village: session.village || '',
            chessNo: session.chessNo || '',
            chessName: session.chessName || '',
            chessAmount: session.chessAmount ?? 0,
            finalRate: session.finalRate ?? session.rate ?? 0,
            totalAmount: session.totalAmount ?? 0,
            printOptions: {
              printDuplicate: Boolean(formData?.printDuplicate),
              printQrCode: formData?.printQrCode ?? true,
              printImages: canPrintImages ? (formData?.printImages ?? true) : false,
            },
            driverName: session.driverName || 'Driver',
            destination: session.village || session.locationName || '',
            operatorName: session.operatorName || adminName,
            adminName: session.adminName || adminName,
            evidence: session.evidence || evidenceList,
            companyName: company.firmName || company.companyName || 'Dharani Cotton Mills',
            companyAddress: `${company.address || 'Vikarabad'}, ${company.city || 'Hyderabad'}, ${company.state || 'Telangana'} - ${company.pincode || '500033'}`,
            phoneNo: company.phone || '+91 20 2712 8899',
          });
          return;
        }
      } catch (err) {
        console.warn('F5 session fetch fallback:', err);
      } finally {
        if (isMounted) setLoading(false);
      }

      if (isMounted) {
        setResolvedSlip(buildSlipFromForm());
      }
    };

    loadSlipForF5();

    return () => {
      isMounted = false;
    };
  }, [isOpen, transactionNo, activeSlip, formData, evidenceList, calculations, company, adminName]);

  if (!isOpen) return null;

  if (loading || !resolvedSlip) {
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-xs p-4">
        <div className="bg-white text-slate-900 rounded-xl shadow-2xl p-6 flex items-center gap-3">
          <Loader2 className="w-5 h-5 animate-spin text-teal-600" />
          <span className="text-sm font-semibold">Preparing A5 Weighment Slip (F5)...</span>
          <button
            type="button"
            onClick={onClose}
            className="ml-2 p-1 rounded hover:bg-slate-100 text-slate-500"
            title="Cancel"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>
    );
  }

  return (
    <IndustrialWeighSlipModal
      isOpen={isOpen}
      onClose={onClose}
      slip={resolvedSlip}
      headerTitle="A5 Weighment Slip Print (F5)"
    />
  );
};
