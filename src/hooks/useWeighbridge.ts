import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { WeightReading, WeighbridgeSession, WeighSlip, Evidence, PrintOptions } from '@/types/weighbridge';
import { api } from '@/lib/api';
import { useCompany } from '@/contexts/CompanyContext';
import { useAuth } from '@/contexts/AuthContext';
import { isAdminMobileEligible } from '@/types/auth';
import { formatToDDMMYYYY, formatToHHMMSS, getCurrentDateTimeStamp } from '@/utils/dateTimeFormatters';
import { toast } from '@/hooks/use-toast';

const STORAGE_KEY_SESSIONS = 'rmc_weighbridge_data';

// Auto-purge any stale legacy mock records (transactions >= 100) from browser localStorage
if (typeof window !== 'undefined') {
  try {
    const rawSessions = localStorage.getItem(STORAGE_KEY_SESSIONS);
    if (rawSessions && (rawSessions.includes('"transactionNo":2') || rawSessions.includes('"transaction_no":2'))) {
      const parsed = JSON.parse(rawSessions);
      if (Array.isArray(parsed) && parsed.some((s: any) => Number(s.transactionNo) >= 100)) {
        localStorage.setItem(STORAGE_KEY_SESSIONS, JSON.stringify(parsed.filter((s: any) => Number(s.transactionNo) < 100)));
      }
    }
    const rawPending = localStorage.getItem('rmc_pending_vehicles');
    if (rawPending && (rawPending.includes('"transactionNo":2') || rawPending.includes('"transaction_no":2'))) {
      const parsed = JSON.parse(rawPending);
      if (Array.isArray(parsed) && parsed.some((p: any) => Number(p.transactionNo) >= 100)) {
        localStorage.setItem('rmc_pending_vehicles', JSON.stringify(parsed.filter((p: any) => Number(p.transactionNo) < 100)));
      }
    }
  } catch (e) {}
}

export interface TerminalFormData {
  transactionNo: number;
  vehicleRegNo: string;
  partyName: string;
  product: string;
  status: string;
  locationName: string;
  cultivatorName: string;
  loadSlipNo: string;
  bagsBales: string;
  charges: number;
  rate: number;
  moisture: number;
  chessNo: string;
  chessName: string;
  chessAmount: number;
  village: string;
  mobileNo: string;
  firstWeight: number | null;
  firstWeightDate: string;
  firstWeightTime: string | null;
  secondWeight: number | null;
  secondWeightDate: string;
  secondWeightTime: string | null;
  secondWeightRequired: boolean;
  printDuplicate: boolean;
  printQrCode: boolean;
  printImages: boolean;
  // Optional / backward-compatible fields:
  firmName?: string;
  fatherName?: string;
  deduction?: number;
  vehicleType?: string;
  quality?: string;
  agent?: string;
}

export interface SaveSuccessPopupState {
  isOpen: boolean;
  title: string;
  message: string;
  transactionNo: number;
  vehicleRegNo: string;
  status: string;
  weightLabel: string;
  isSecondWeight: boolean;
  slip: WeighSlip | null;
  autoPrintOnOk: boolean;
}

const initialForm: TerminalFormData = {
  transactionNo: 1,
  vehicleRegNo: '',
  partyName: '',
  product: '',
  status: 'Inward',
  locationName: '',
  cultivatorName: '',
  loadSlipNo: '',
  bagsBales: '',
  charges: 0,
  rate: 0,
  moisture: 0,
  chessNo: '',
  chessName: '',
  chessAmount: 0,
  village: '',
  mobileNo: '',
  firstWeight: null,
  firstWeightDate: '',
  firstWeightTime: null,
  secondWeight: null,
  secondWeightDate: '',
  secondWeightTime: null,
  secondWeightRequired: true,
  printDuplicate: false,
  printQrCode: false,
  printImages: true,
  firmName: '',
  fatherName: '',
  deduction: 0,
  vehicleType: '',
  quality: '',
  agent: '',
};

export const useWeighbridge = () => {
  const { company } = useCompany();
  const [currentWeight, setCurrentWeight] = useState<WeightReading>({
    timestamp: new Date().toISOString(),
    weight: 0,
    unit: 'kg',
    stable: true,
    zero: true,
  });

  const [formData, setFormData] = useState<TerminalFormData>(initialForm);
  const [evidenceList, setEvidenceList] = useState<Evidence[]>([]);

  const [sessions, setSessions] = useState<WeighbridgeSession[]>(() => {
    try {
      const stored = localStorage.getItem(STORAGE_KEY_SESSIONS);
      if (stored) {
        const parsed = JSON.parse(stored);
        if (Array.isArray(parsed) && parsed.length > 0) {
          // Permanently filter out any legacy mock sessions (>= 100)
          return parsed.filter((s: any) => Number(s.transactionNo) < 100);
        }
      }
    } catch (e) {}
    return [];
  });

  const [pendingVehicles, setPendingVehicles] = useState<WeighbridgeSession[]>(() => {
    try {
      const stored = localStorage.getItem('rmc_pending_vehicles');
      if (stored) {
        const parsed = JSON.parse(stored);
        if (Array.isArray(parsed) && parsed.length > 0) {
          // Permanently filter out any legacy mock pending vehicles (>= 100)
          return parsed.filter((p: any) => Number(p.transactionNo) < 100);
        }
      }
    } catch (e) {}
    return [];
  });
  const [activeSlip, setActiveSlip] = useState<WeighSlip | null>(null);
  const [autoPrintSlip, setAutoPrintSlip] = useState(false);
  const [saveSuccessPopup, setSaveSuccessPopup] = useState<SaveSuccessPopupState | null>(null);
  const [loadedPendingTxNo, setLoadedPendingTxNo] = useState<number | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [savedParties, setSavedParties] = useState<any[]>([]);
  const autoSyncedPlateRef = useRef<string>('');
  const formDataRef = useRef(formData);
  formDataRef.current = formData;
  const loadedPendingTxNoRef = useRef(loadedPendingTxNo);
  loadedPendingTxNoRef.current = loadedPendingTxNo;

  // Gate Monitor Auto-Fetch & Real-Time Sync State
  const [latestGateVehicle, setLatestGateVehicle] = useState<{
    vehicleRegNo: string;
    confidence: number;
    timestamp?: string;
    source?: string;
    matchedVehicle?: any;
  } | null>(null);

  const [recentGateVehicles, setRecentGateVehicles] = useState<any[]>([]);
  const [autoSyncGateVehicle, setAutoSyncGateVehicle] = useState<boolean>(() => {
    try {
      const stored = localStorage.getItem('rmc_auto_sync_gate');
      return stored === 'true';
    } catch {
      return false;
    }
  });

  const handleSetAutoSync = useCallback((enabled: boolean) => {
    setAutoSyncGateVehicle(enabled);
    try {
      localStorage.setItem('rmc_auto_sync_gate', String(enabled));
    } catch (e) {}
  }, []);

  // Load a vehicle from Today Pending Vehicles drawer
  const loadPendingVehicle = useCallback((session: WeighbridgeSession) => {
    const { dateStr, timeStr } = getCurrentDateTimeStamp();
    const isOutward = String(session.status || '').toLowerCase().includes('outward');
    const resolvedFirstWt = session.firstWeight ?? (isOutward ? session.tareWeight : session.grossWeight) ?? session.grossWeight ?? session.tareWeight ?? null;
    const hasValidSecondWt = session.secondWeight !== null && session.secondWeight !== undefined && Number(session.secondWeight) > 0;

    setLoadedPendingTxNo(Number(session.transactionNo) || null);
    setFormData(() => ({
      ...initialForm,
      transactionNo: session.transactionNo || 1,
      vehicleRegNo: session.vehicleRegNo || '',
      partyName: session.partyName || '',
      product: session.product || session.material || '',
      firmName: session.firmName || '',
      locationName: session.locationName || (session as any).location_name || '',
      cultivatorName: session.cultivatorName || (session as any).cultivator_name || '',
      loadSlipNo: session.loadSlipNo || (session as any).load_slip_no || '',
      bagsBales: session.bagsBales || '',
      fatherName: session.fatherName || (session as any).father_name || '',
      mobileNo: session.mobileNo || (session as any).mobile_no || '',
      firstWeight: resolvedFirstWt,
      firstWeightDate: formatToDDMMYYYY((session as any).firstWeightDate || (session as any).first_weight_date || session.firstWeightTime || session.timestamp),
      firstWeightTime: formatToHHMMSS(session.firstWeightTime || session.timestamp),
      secondWeight: hasValidSecondWt ? Number(session.secondWeight) : null,
      secondWeightDate: hasValidSecondWt
        ? formatToDDMMYYYY((session as any).secondWeightDate || (session as any).second_weight_date || session.secondWeightTime)
        : dateStr,
      secondWeightTime: hasValidSecondWt
        ? formatToHHMMSS(session.secondWeightTime)
        : timeStr,
      secondWeightRequired: true,
      status: session.status && session.status !== 'completed' ? session.status : (isOutward ? 'Outward' : 'Inward'),
      rate: session.rate ?? 0,
      moisture: session.moisture ?? 0,
      deduction: session.deduction ?? 0,
      charges: session.charges ?? 0,
      vehicleType: session.vehicleType || (session as any).vehicle_type || '',
      quality: session.quality || (session as any).quality || '',
      agent: session.agent || '',
      village: session.village || '',
      chessNo: session.chessNo || '',
      chessAmount: session.chessAmount ?? 0,
      chessName: session.chessName || '',
    }));
    if (session.evidence && Array.isArray(session.evidence) && session.evidence.length > 0) {
      setEvidenceList(session.evidence);
    }
  }, []);

  // Load a full session (from database or sessions archive)
  const loadFullSession = useCallback((session: WeighbridgeSession) => {
    setLoadedPendingTxNo(null);
    const hasFirst = session.firstWeight !== null && session.firstWeight !== undefined;
    const hasSecond = session.secondWeight !== null && session.secondWeight !== undefined && Number(session.secondWeight) > 0;
    const resolvedSecond = hasSecond ? Number(session.secondWeight) : (hasFirst ? null : (session.grossWeight ?? null));
    const isDone = String(session.status || '').toLowerCase() === 'completed' || (hasFirst && resolvedSecond !== null && Number(resolvedSecond) > 0);

    setFormData(() => ({
      ...initialForm,
      transactionNo: session.transactionNo || 1,
      vehicleRegNo: session.vehicleRegNo || '',
      partyName: session.partyName || '',
      product: session.product || session.material || '',
      firmName: session.firmName || '',
      locationName: session.locationName || (session as any).location_name || '',
      cultivatorName: session.cultivatorName || (session as any).cultivator_name || '',
      loadSlipNo: session.loadSlipNo || (session as any).load_slip_no || '',
      bagsBales: session.bagsBales || '',
      fatherName: session.fatherName || (session as any).father_name || '',
      mobileNo: session.mobileNo || (session as any).mobile_no || '',
      status: isDone ? 'completed' : (session.status || 'Inward'),
      firstWeight: session.firstWeight ?? session.tareWeight ?? null,
      firstWeightDate: formatToDDMMYYYY((session as any).firstWeightDate || (session as any).first_weight_date || session.firstWeightTime || session.timestamp),
      firstWeightTime: formatToHHMMSS(session.firstWeightTime || session.timestamp),
      secondWeight: resolvedSecond,
      secondWeightDate: (resolvedSecond !== null && resolvedSecond !== undefined) ? formatToDDMMYYYY((session as any).secondWeightDate || (session as any).second_weight_date || session.secondWeightTime) : '',
      secondWeightTime: (resolvedSecond !== null && resolvedSecond !== undefined) ? formatToHHMMSS(session.secondWeightTime) : null,
      rate: session.rate ?? 0,
      moisture: session.moisture ?? 0,
      deduction: session.deduction ?? 0,
      charges: session.charges ?? 0,
      vehicleType: session.vehicleType || (session as any).vehicle_type || '',
      quality: session.quality || (session as any).quality || '',
      agent: session.agent || '',
      village: session.village || '',
      chessNo: session.chessNo || '',
      chessAmount: session.chessAmount ?? 0,
      chessName: session.chessName || '',
    }));
    if (session.evidence && Array.isArray(session.evidence) && session.evidence.length > 0) {
      setEvidenceList(session.evidence);
    }
  }, []);

  // Check if a vehicle registration number has an active pending transaction and link it
  const linkVehicleIfPending = useCallback(async (vehicleNo: string): Promise<WeighbridgeSession | null> => {
    if (!vehicleNo) return null;
    const clean = vehicleNo.replace(/[\s\-_]/g, '').toUpperCase();
    let matched = pendingVehicles.find(
      (p) => (p.vehicleRegNo || '').replace(/[\s\-_]/g, '').toUpperCase() === clean
    ) || null;

    if (!matched) {
      matched = sessions.find(
        (s) => (s.vehicleRegNo || '').replace(/[\s\-_]/g, '').toUpperCase() === clean &&
               (s.firstWeight !== null || s.tareWeight !== null) &&
               (!s.secondWeight || s.status === 'pending_2nd_weight')
      ) || null;
    }

    if (!matched) {
      try {
        const res = await api.getPendingVehicleByNo(clean);
        if (res && res.success && res.session) {
          matched = res.session;
        }
      } catch (e) {}
    }

    if (matched) {
      loadPendingVehicle(matched);
      return matched;
    }
    return null;
  }, [pendingVehicles, sessions, loadPendingVehicle]);

  // Function to apply a gate vehicle to form (links pending vehicle if one exists) & sets Gate Evidence Snapshot
  const applyGateVehicle = useCallback((veh: { vehicleRegNo: string; matchedVehicle?: any; imageUrl?: string; evidenceImageUrl?: string; fileName?: string }) => {
    if (!veh || !veh.vehicleRegNo) return;
    const cleanReg = veh.vehicleRegNo.trim().toUpperCase();

    // 1. Show Gate Monitor vehicle snapshot as "Vehicle Evidence" snapshot (Slot 0 / angle: 'front')
    const evUrl = veh.imageUrl || veh.evidenceImageUrl || (veh.fileName ? `/snapshots/${veh.fileName}` : '');
    if (evUrl) {
      setEvidenceList((prev) => {
        const others = prev.filter(e => e.id !== 'gate-evidence-slot');
        const gateEvItem: Evidence = {
          id: 'gate-evidence-slot',
          type: 'image',
          url: evUrl,
          angle: 'front', // Corresponds to Slot 0: "Vehicle Evidence"
          timestamp: new Date().toISOString(),
        };
        return [gateEvItem, ...others.slice(0, 2)];
      });
    }

    const pendingMatch = pendingVehicles.find(
      (p) => p.vehicleRegNo && p.vehicleRegNo.trim().toUpperCase() === cleanReg
    );
    if (pendingMatch) {
      loadPendingVehicle(pendingMatch);
      if (evUrl) {
        setEvidenceList((prev) => {
          const others = prev.filter(e => e.id !== 'gate-evidence-slot');
          return [{
            id: 'gate-evidence-slot',
            type: 'image',
            url: evUrl,
            angle: 'front',
            timestamp: new Date().toISOString(),
          }, ...others.slice(0, 2)];
        });
      }
      return;
    }

    setFormData((prev) => ({
      ...prev,
      vehicleRegNo: cleanReg,
      partyName: prev.partyName || veh.matchedVehicle?.partyName || '',
      product: prev.product || veh.matchedVehicle?.product || '',
      agent: prev.agent || veh.matchedVehicle?.driverName || '',
      vehicleType: prev.vehicleType || (veh.matchedVehicle?.make ? `${veh.matchedVehicle.make} ${veh.matchedVehicle.model || ''}`.trim() : prev.vehicleType),
    }));
  }, [pendingVehicles, loadPendingVehicle]);

  // Manually fetch and apply active weighbridge platform vehicle
  const fetchAndApplyGateVehicle = useCallback(async () => {
    try {
      let res = await api.getLatestGateVehicle().catch(() => null);
      if (res && res.vehicleOnPlatform === false) {
        setLatestGateVehicle(null);
        return null;
      }

      if (res && res.success && res.vehicleRegNo && res.vehicleOnPlatform !== false) {
        autoSyncedPlateRef.current = res.vehicleRegNo.trim().toUpperCase();
        setLatestGateVehicle(res as any);
        applyGateVehicle(res);
        return res;
      }
    } catch (err) {
      console.warn('Error fetching latest gate vehicle:', err);
    }
    return null;
  }, [applyGateVehicle]);

  // Synchronize with Gate Monitor Platform 1 Camera & active weighbridge occupancy
  useEffect(() => {
    let active = true;

    const isMock = (plate: string) => ['KA05AB1234', 'MH02CD5678', 'DL01EF9012', 'TN09GH3456', 'GJ06IJ7890', 'MH12AB1234'].includes((plate || '').replace(/\s+/g, '').toUpperCase());

    const syncGate = async () => {
      try {
        const [latestRes, recentRes] = await Promise.all([
          api.getLatestGateVehicle().catch(() => null),
          api.getRecentGateVehicles().catch(() => null),
        ]);

        if (!active) return;

        if (recentRes && recentRes.vehicles) {
          setRecentGateVehicles(recentRes.vehicles);
        }

        const currForm = formDataRef.current;
        const currVeh = (currForm.vehicleRegNo || '').trim().toUpperCase();
        const isLockedRecord =
          currForm.status === 'completed' ||
          (currForm.firstWeight !== null && currForm.secondWeight !== null && Number(currForm.secondWeight) > 0);

        if (latestRes && latestRes.success && latestRes.vehicleRegNo && latestRes.vehicleOnPlatform !== false && !isMock(latestRes.vehicleRegNo)) {
          const incomingPlate = latestRes.vehicleRegNo.trim().toUpperCase();
          setLatestGateVehicle(latestRes as any);

          if (!isLockedRecord && (autoSyncGateVehicle || !currVeh || currVeh === autoSyncedPlateRef.current)) {
            if (currVeh !== incomingPlate) {
              autoSyncedPlateRef.current = incomingPlate;
              applyGateVehicle(latestRes as any);
            } else {
              autoSyncedPlateRef.current = incomingPlate;
            }
          }
        } else if (!latestRes || !latestRes.success || latestRes.vehicleOnPlatform === false) {
          setLatestGateVehicle(null);
          if (
            autoSyncedPlateRef.current &&
            currVeh === autoSyncedPlateRef.current &&
            currForm.firstWeight === null &&
            currForm.secondWeight === null &&
            !loadedPendingTxNoRef.current &&
            !isLockedRecord
          ) {
            autoSyncedPlateRef.current = '';
            setFormData((prev) => ({
              ...prev,
              vehicleRegNo: '',
            }));
          }
        }
      } catch (err) {
        // Silently catch network errors
      }
    };

    syncGate();
    const timer = setInterval(syncGate, 2000);

    let channel: BroadcastChannel | null = null;
    try {
      channel = new BroadcastChannel('rmc_gate_sync');
      channel.onmessage = (e) => {
        if (e.data?.type === 'GATE_VEHICLE_CLEARED') {
          setLatestGateVehicle(null);
          const currForm = formDataRef.current;
          const currVeh = (currForm.vehicleRegNo || '').trim().toUpperCase();
          const isLocked =
            currForm.status === 'completed' ||
            (currForm.firstWeight !== null && currForm.secondWeight !== null && Number(currForm.secondWeight) > 0);
          if (
            autoSyncedPlateRef.current &&
            currVeh === autoSyncedPlateRef.current &&
            currForm.firstWeight === null &&
            currForm.secondWeight === null &&
            !loadedPendingTxNoRef.current &&
            !isLocked
          ) {
            autoSyncedPlateRef.current = '';
            setFormData((prev) => ({
              ...prev,
              vehicleRegNo: '',
            }));
          }
          return;
        }
        if (e.data && e.data.vehicleRegNo && !isMock(e.data.vehicleRegNo)) {
          syncGate();
        }
      };
    } catch (e) {}

    const handleCustomEvent = (e: any) => {
      if (e.detail && e.detail.vehicleRegNo && !isMock(e.detail.vehicleRegNo)) {
        syncGate();
      }
    };
    window.addEventListener('rmc_gate_vehicle_detected', handleCustomEvent);

    return () => {
      active = false;
      clearInterval(timer);
      if (channel) channel.close();
      window.removeEventListener('rmc_gate_vehicle_detected', handleCustomEvent);
    };
  }, [autoSyncGateVehicle, applyGateVehicle]);

  // Load next transaction number, pending vehicles, and saved parties from MySQL
  const refreshTerminalData = useCallback(async () => {
    try {
      setIsLoading(true);
      const [txRes, pendingRes, sessionsRes, partiesRes] = await Promise.all([
        api.getNextTransactionNo().catch(() => ({ nextTransactionNo: 1 })),
        api.getPendingVehicles().catch(() => []),
        api.getWeighbridgeSessions().catch(() => []),
        api.getSavedParties().catch(() => []),
      ]);

      if (txRes && txRes.nextTransactionNo) {
        setFormData((prev) => ({
          ...prev,
          transactionNo: (prev.transactionNo && prev.firstWeight !== null) ? prev.transactionNo : txRes.nextTransactionNo,
        }));
      }

      if (Array.isArray(pendingRes)) {
        setPendingVehicles(pendingRes);
        try {
          localStorage.setItem('rmc_pending_vehicles', JSON.stringify(pendingRes));
        } catch (e) {}
      }

      if (Array.isArray(sessionsRes)) {
        setSessions(sessionsRes);
        try {
          localStorage.setItem(STORAGE_KEY_SESSIONS, JSON.stringify(sessionsRes));
        } catch (e) {}
      }

      if (Array.isArray(partiesRes) && partiesRes.length > 0) {
        setSavedParties(partiesRes);
      } else if (Array.isArray(sessionsRes)) {
        // Fallback: extract distinct parties from sessions
        const partyMap = new Map<string, any>();
        sessionsRes.forEach((s: any) => {
          const pName = (s.partyName || s.party_name || '').trim();
          if (pName && !partyMap.has(pName.toLowerCase())) {
            partyMap.set(pName.toLowerCase(), {
              partyName: pName,
              locationName: s.locationName || s.location_name || '',
              cultivatorName: s.cultivatorName || s.cultivator_name || '',
              village: s.village || '',
              mobileNo: s.mobileNo || s.mobile_no || '',
              product: s.product || s.material || '',
              bagsBales: s.bagsBales || s.bags_bales || '',
              rate: s.rate || 0,
              chessName: s.chessName || s.chess_name || '',
              chessNo: s.chessNo || s.chess_no || '',
              chessAmount: s.chessAmount || s.chess_amount || 0,
              charges: s.charges || 0,
              fatherName: s.fatherName || s.father_name || '',
              status: s.status || 'Inward',
            });
          }
        });
        setSavedParties(Array.from(partyMap.values()));
      }
    } catch (err) {
      console.warn('Error fetching terminal data:', err);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    refreshTerminalData();
  }, [refreshTerminalData]);

  // Live Scale Telemetry: default is strictly 0 (displaying 00000).
  // Polls third-party scale software API/file/TCP monitor every 600ms.
  const isManualOverrideRef = useRef<boolean>(false);

  const setManualWeight = useCallback((weight: number) => {
    const cleanWeight = Math.max(0, weight);
    isManualOverrideRef.current = true;
    setCurrentWeight({
      timestamp: new Date().toISOString(),
      weight: cleanWeight,
      weightQtl: Number((cleanWeight / 100).toFixed(2)),
      unit: 'kg',
      stable: true,
      zero: cleanWeight === 0,
      connected: true,
      serialPort: 'MANUAL',
      source: 'admin_manual',
      deviceCode: 'MANUAL',
    });
    api.pushThirdPartyWeight({ weight: cleanWeight, stable: true, source: 'admin_manual' }).catch(() => {});
  }, []);

  const clearManualWeight = useCallback(() => {
    isManualOverrideRef.current = false;
    setCurrentWeight({
      timestamp: new Date().toISOString(),
      weight: 0,
      weightQtl: 0,
      unit: 'kg',
      stable: true,
      zero: true,
      connected: false,
      serialPort: 'COM2',
      source: 'ventek_serial',
      deviceCode: 'VMS',
    });
    api.zeroScale().catch(() => {});
  }, []);

  useEffect(() => {
    let active = true;

    const pollLiveScale = async () => {
      try {
        const reading = await api.getLiveScaleWeight();
        if (active && reading && typeof reading.weight === 'number') {
          // If admin has set manual override, retain admin manual weight
          if (isManualOverrideRef.current) return;
          setCurrentWeight({
            timestamp: reading.timestamp || new Date().toISOString(),
            weight: reading.weight,
            weightQtl: reading.weightQtl !== undefined ? reading.weightQtl : Number((reading.weight / 100).toFixed(2)),
            unit: reading.unit || 'kg',
            stable: reading.stable !== undefined ? reading.stable : true,
            zero: reading.weight === 0,
            connected: reading.connected ?? reading.serialConnected ?? false,
            serialPort: reading.serialPort || 'COM2',
            source: reading.source || 'ventek_serial',
            deviceCode: reading.deviceCode || 'VMS',
          });
        }
      } catch (err) {
        // If third party endpoint has not responded, keep zero reading (00000)
      }
    };

    pollLiveScale();
    const interval = setInterval(pollLiveScale, 600);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, []);

  const zeroScale = useCallback(async () => {
    isManualOverrideRef.current = false;
    setCurrentWeight({
      timestamp: new Date().toISOString(),
      weight: 0,
      weightQtl: 0,
      unit: 'kg',
      stable: true,
      zero: true,
    });
    try {
      await api.zeroScale();
    } catch (e) {}
  }, []);

  // Auto-populate saved party profile details from database
  const applyPartyDetails = useCallback((partyNameOrObj: string | any): boolean => {
    if (!partyNameOrObj) return false;
    const name = typeof partyNameOrObj === 'string' ? partyNameOrObj.trim() : (partyNameOrObj.partyName || partyNameOrObj.party_name || '').trim();
    if (!name) return false;

    const clean = name.toLowerCase();

    // 1. Check in savedParties state
    let matched: any = savedParties.find(
      (p) => (p.partyName || p.party_name || '').trim().toLowerCase() === clean
    );

    // 2. Check in sessions state
    if (!matched) {
      matched = sessions.find(
        (s) => (s.partyName || '').trim().toLowerCase() === clean
      );
    }

    if (matched) {
      setFormData((prev) => ({
        ...prev,
        partyName: matched.partyName || matched.party_name || name,
        cultivatorName: matched.cultivatorName || matched.cultivator_name || prev.cultivatorName,
        locationName: matched.locationName || matched.location_name || prev.locationName,
        village: matched.village || prev.village,
        mobileNo: matched.mobileNo || matched.mobile_no || prev.mobileNo,
        product: matched.product || matched.material || prev.product,
        rate: matched.rate !== undefined && matched.rate !== null && Number(matched.rate) > 0 ? Number(matched.rate) : prev.rate,
        charges: matched.charges !== undefined && matched.charges !== null && Number(matched.charges) > 0 ? Number(matched.charges) : prev.charges,
        chessNo: matched.chessNo || matched.chess_no || prev.chessNo,
        chessName: matched.chessName || matched.chess_name || prev.chessName,
        chessAmount: matched.chessAmount !== undefined && matched.chessAmount !== null && Number(matched.chessAmount) > 0 ? Number(matched.chessAmount) : prev.chessAmount,
        bagsBales: matched.bagsBales || matched.bags_bales || prev.bagsBales,
        fatherName: matched.fatherName || matched.father_name || prev.fatherName,
        status: prev.status || matched.status || 'Inward',
      }));
      return true;
    }

    // 3. Fallback: query API asynchronously
    api.getPartyDetails(name).then((res) => {
      const party = res?.party || (res && !(res as any).success ? res : null);
      if (party && (party.partyName || party.party_name)) {
        setFormData((prev) => ({
          ...prev,
          partyName: party.partyName || party.party_name || name,
          cultivatorName: party.cultivatorName || party.cultivator_name || prev.cultivatorName,
          locationName: party.locationName || party.location_name || prev.locationName,
          village: party.village || prev.village,
          mobileNo: party.mobileNo || party.mobile_no || prev.mobileNo,
          product: party.product || party.material || prev.product,
          quality: party.quality || prev.quality,
          rate: party.rate !== undefined && party.rate !== null && Number(party.rate) > 0 ? Number(party.rate) : prev.rate,
          charges: party.charges !== undefined && party.charges !== null && Number(party.charges) > 0 ? Number(party.charges) : prev.charges,
          chessNo: party.chessNo || party.chess_no || prev.chessNo,
          chessName: party.chessName || party.chess_name || prev.chessName,
          chessAmount: party.chessAmount !== undefined && party.chessAmount !== null && Number(party.chessAmount) > 0 ? Number(party.chessAmount) : prev.chessAmount,
          bagsBales: party.bagsBales || party.bags_bales || prev.bagsBales,
          fatherName: party.fatherName || party.father_name || prev.fatherName,
          status: prev.status || party.status || 'Inward',
        }));
      }
    }).catch(() => {});

    return false;
  }, [savedParties, sessions]);

  // Form field updater helper
  const updateFormField = useCallback(<K extends keyof TerminalFormData>(field: K, value: TerminalFormData[K]) => {
    if (field === 'vehicleRegNo') {
      autoSyncedPlateRef.current = '';
    }
    setFormData((prev) => {
      if (field === 'status') {
        const { dateStr, timeStr } = getCurrentDateTimeStamp();
        if (prev.firstWeight === null) {
          return {
            ...prev,
            status: String(value),
            firstWeightDate: prev.firstWeightDate || dateStr,
            firstWeightTime: prev.firstWeightTime || timeStr,
          };
        } else {
          return {
            ...prev,
            status: String(value),
            secondWeightDate: prev.secondWeightDate || dateStr,
            secondWeightTime: prev.secondWeightTime || timeStr,
          };
        }
      }
      return { ...prev, [field]: value };
    });
  }, [currentWeight.weight]);

  // Automated Commercial Calculations
  const calculations = useMemo(() => {
    const { firstWeight, secondWeight, rate, moisture, charges, chessAmount } = formData;
    
    // Nett Weight = |1st Weight - 2nd Weight|
    const nettWeight = (firstWeight !== null && secondWeight !== null)
      ? Math.abs(secondWeight - firstWeight)
      : (firstWeight !== null ? firstWeight : 0);

    // Moisture deduction in kg = nettWeight * (moisture / 100)
    const moistureDeductionKg = Math.round(nettWeight * ((moisture || 0) / 100));

    // Final Weight = Nett - Moisture Deduction
    const finalWeight = Math.max(0, Math.round(nettWeight - moistureDeductionKg));

    const finalRate = rate || 0;

    // Commercial calculation:
    // In cotton/quintal trade, if finalRate >= 500, rate is per Quintal (100 kg)
    // If finalRate < 500, rate is per kg
    let materialCost = 0;
    if (finalRate >= 500) {
      const weightInQtl = finalWeight / 100;
      materialCost = Math.round(weightInQtl * finalRate);
    } else {
      materialCost = Math.round(finalWeight * finalRate);
    }

    const totalAmount = materialCost + (charges || 0) + (chessAmount || 0);

    return {
      nettWeight,
      moistureDeductionKg,
      finalWeight,
      finalRate,
      totalAmount,
    };
  }, [formData]);

  // F1: New Transaction (Redirects to next unalloted sequence number, stays until weight is latched, clears all data)
  const handleNew = useCallback(async () => {
    // 1. Fetch highest alloted sequence number from database
    let dbNextTx = 1;
    try {
      const res = await api.getNextTransactionNo();
      if (res && res.nextTransactionNo) {
        dbNextTx = Number(res.nextTransactionNo);
      }
    } catch {
      dbNextTx = 1;
    }

    const currentHasWeight = formData.firstWeight !== null || formData.secondWeight !== null;

    // Filter local sessions/pending for actual recorded weights
    const localAllocated = [...sessions, ...pendingVehicles]
      .filter((s) => s.firstWeight !== null || s.tareWeight !== null || s.secondWeight !== null)
      .map((s) => Number(s.transactionNo) || 0)
      .filter((n) => n > 0);

    const maxRecordedAllocated = localAllocated.length > 0 ? Math.max(...localAllocated) : 0;

    // The highest allocated sequence number across DB, local memory, and currently latched form weight:
    const maxAllocatedTx = Math.max(
      dbNextTx - 1,
      maxRecordedAllocated,
      currentHasWeight ? (Number(formData.transactionNo) || 0) : 0
    );

    // The next available unalloted transaction sequence number (Rules 1-4)
    const unallotedTx = Math.max(1, maxAllocatedTx + 1);
    const targetTx = unallotedTx;

    setFormData({
      ...initialForm,
      transactionNo: targetTx,
      vehicleRegNo: '',
      partyName: '',
      product: '',
      status: 'Inward',
      locationName: '',
      cultivatorName: '',
      loadSlipNo: '',
      bagsBales: '',
      charges: 0,
      rate: 0,
      moisture: 0,
      chessNo: '',
      chessName: '',
      chessAmount: 0,
      village: '',
      mobileNo: '',
      firstWeight: null,
      firstWeightDate: '',
      firstWeightTime: null,
      secondWeight: null,
      secondWeightDate: '',
      secondWeightTime: null,
      fatherName: '',
      deduction: 0,
      vehicleType: '',
      quality: '',
      agent: '',
    });

    setEvidenceList([]);
    setActiveSlip(null);
    setLoadedPendingTxNo(null);
    autoSyncedPlateRef.current = '';
    return targetTx;
  }, [formData.transactionNo, formData.firstWeight, formData.secondWeight, sessions, pendingVehicles]);

  // Safe Date Helpers for Weighbridge
  const toSafeIsoTimestamp = (dateVal?: string | null, timeVal?: string | null): string => {
    const now = new Date();
    if (!dateVal && !timeVal) return now.toISOString();
    try {
      let year = now.getFullYear();
      let month = now.getMonth();
      let day = now.getDate();
      let hour = now.getHours();
      let min = now.getMinutes();
      let sec = now.getSeconds();

      if (dateVal) {
        const dParts = dateVal.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
        if (dParts) {
          day = parseInt(dParts[1], 10);
          month = parseInt(dParts[2], 10) - 1;
          year = parseInt(dParts[3], 10);
        } else {
          const isoParts = dateVal.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
          if (isoParts) {
            year = parseInt(isoParts[1], 10);
            month = parseInt(isoParts[2], 10) - 1;
            day = parseInt(isoParts[3], 10);
          }
        }
      }

      if (timeVal) {
        const tParts = timeVal.match(/^(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?/);
        if (tParts) {
          hour = parseInt(tParts[1], 10);
          min = parseInt(tParts[2], 10);
          sec = tParts[3] ? parseInt(tParts[3], 10) : 0;
        }
      }

      const d = new Date(year, month, day, hour, min, sec);
      if (!isNaN(d.getTime())) return d.toISOString();
    } catch (e) {}
    return now.toISOString();
  };

  const safeFormatDateString = (dateVal?: string | null, timeVal?: string | null): string => {
    if (dateVal && dateVal.trim() && dateVal !== '-') {
      return formatToDDMMYYYY(dateVal);
    }
    if (timeVal) {
      return formatToDDMMYYYY(timeVal);
    }
    const { dateStr } = getCurrentDateTimeStamp();
    return dateStr;
  };

  const safeFormatTimeString = (timeVal?: string | null): string => {
    if (!timeVal || timeVal === '-') return '';
    return formatToHHMMSS(timeVal);
  };

  // Check whether current form displays a completed record (both weights captured & saved -> locked read-only)
  const { user, role, hasPermission } = useAuth();
  const isAdminEditor = useMemo(
    () => isAdminMobileEligible(user, role) || hasPermission('all:manage') || hasPermission('weighbridge:edit_completed'),
    [user, role, hasPermission]
  );

  const matchingSessionRecord = useMemo(
    () => sessions.find((s) => Number(s.transactionNo) === Number(formData.transactionNo)) || null,
    [sessions, formData.transactionNo]
  );

  const isCompletedRecord = useMemo(() => {
    if (loadedPendingTxNo !== null && loadedPendingTxNo === formData.transactionNo) {
      return false;
    }
    const statusLower = String(formData.status || '').toLowerCase();
    if (statusLower === 'completed') return true;
    const hasBothWeights =
      formData.firstWeight !== null &&
      Number(formData.firstWeight) > 0 &&
      formData.secondWeight !== null &&
      Number(formData.secondWeight) > 0;
    if (hasBothWeights && matchingSessionRecord) {
      return (
        matchingSessionRecord.firstWeight !== null &&
        Number(matchingSessionRecord.firstWeight) > 0 &&
        matchingSessionRecord.secondWeight !== null &&
        Number(matchingSessionRecord.secondWeight) > 0
      );
    }
    return false;
  }, [formData.status, formData.transactionNo, formData.firstWeight, formData.secondWeight, loadedPendingTxNo, matchingSessionRecord]);

  const isHistoricalRecord = useMemo(() => {
    if (!matchingSessionRecord) return false;
    if (loadedPendingTxNo !== null && loadedPendingTxNo === formData.transactionNo) {
      return false;
    }
    const storedStatus = String(matchingSessionRecord.status || '').toLowerCase();
    const hasStoredSecond =
      matchingSessionRecord.secondWeight !== null &&
      matchingSessionRecord.secondWeight !== undefined &&
      Number(matchingSessionRecord.secondWeight) > 0;
    // Open pending 1st-weight records must remain completable by operators
    if (!hasStoredSecond && storedStatus !== 'completed') {
      return false;
    }
    const rawDate = (matchingSessionRecord as any).createdAt || matchingSessionRecord.timestamp || matchingSessionRecord.firstWeightTime || formData.firstWeightDate;
    if (!rawDate) return false;
    const recFormatted = formatToDDMMYYYY(rawDate);
    const todayFormatted = getCurrentDateTimeStamp().dateStr;
    if (!recFormatted || !todayFormatted) return false;
    const toKey = (ddmmyyyy: string) => {
      const parts = ddmmyyyy.split(/[-/]/);
      return parts.length === 3 ? `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}` : '';
    };
    const recKey = toKey(recFormatted);
    const todayKey = toKey(todayFormatted);
    return Boolean(recKey && todayKey && recKey < todayKey);
  }, [matchingSessionRecord, formData.firstWeightDate, formData.transactionNo, loadedPendingTxNo]);

  const isLockedRecord = isCompletedRecord || isHistoricalRecord;

  // F3: Get Weight (Primary Action - Latches current scale weight)
  const handleGetWeight = useCallback(async (options?: { allowAdminOverride?: boolean }) => {
    const canEditLocked = isAdminEditor && Boolean(options?.allowAdminOverride);
    if (isLockedRecord && !canEditLocked) {
      if (isAdminEditor) {
        toast({
          title: 'Record Locked',
          description: 'Enable Admin Edit Mode to modify completed or historical transactions.',
          variant: 'destructive',
        });
      }
      return null;
    }
    const weightToLatch = currentWeight.weight;
    const { dateStr, timeStr } = getCurrentDateTimeStamp();

    const cleanVeh = (formData.vehicleRegNo || '').replace(/[\s\-_]/g, '').toUpperCase();
    
    // Check if this vehicle is currently loaded from pending vehicles for 2nd weight
    let pendingMatch: WeighbridgeSession | null = null;
    if (loadedPendingTxNo !== null) {
      pendingMatch = pendingVehicles.find((p) => Number(p.transactionNo) === Number(loadedPendingTxNo)) || null;
    } else if (cleanVeh) {
      pendingMatch = pendingVehicles.find((p) => (p.vehicleRegNo || '').replace(/[\s\-_]/g, '').toUpperCase() === cleanVeh && Number(p.transactionNo) === Number(formData.transactionNo)) || null;
    }

    const isSecondWeight = (loadedPendingTxNo !== null && loadedPendingTxNo === formData.transactionNo) ||
      (pendingMatch !== null && Number(pendingMatch.transactionNo) === Number(formData.transactionNo) && (pendingMatch.firstWeight !== null || pendingMatch.tareWeight !== null || pendingMatch.grossWeight !== null));

    if (isSecondWeight) {
      const resolved1stWeight = formData.firstWeight !== null
        ? formData.firstWeight
        : (pendingMatch?.firstWeight ?? pendingMatch?.tareWeight ?? pendingMatch?.grossWeight ?? 0);
      const resolved1stDate = formData.firstWeightDate || (pendingMatch as any)?.firstWeightDate || dateStr;
      const resolved1stTime = formData.firstWeightTime || pendingMatch?.firstWeightTime || timeStr;

      const updatedForm: TerminalFormData = {
        ...formData,
        firstWeight: resolved1stWeight,
        firstWeightDate: resolved1stDate,
        firstWeightTime: resolved1stTime,
        secondWeight: weightToLatch,
        secondWeightDate: formData.secondWeightDate || dateStr,
        secondWeightTime: formData.secondWeightTime || timeStr,
        status: formData.status || pendingMatch?.status || 'Inward',
      };

      setFormData(updatedForm);
      return { isFirstWeight: false, weight: weightToLatch };
    }

    // 1st Weight Latch (Fresh vehicle)
    const updatedForm: TerminalFormData = {
      ...formData,
      firstWeight: weightToLatch,
      firstWeightDate: dateStr,
      firstWeightTime: timeStr,
      secondWeight: null,
      secondWeightDate: '',
      secondWeightTime: null,
      status: formData.status || 'Inward',
    };
    setFormData(updatedForm);

    return { isFirstWeight: true, weight: weightToLatch };
  }, [isCompletedRecord, currentWeight.weight, loadedPendingTxNo, pendingVehicles, formData]);

  // Save session payload to MySQL
  const buildSessionPayload = useCallback((): WeighbridgeSession => {
    const { dateStr, timeStr } = getCurrentDateTimeStamp();
    const effectiveSecondDate = formData.secondWeightDate || (formData.secondWeight !== null ? dateStr : '');
    const effectiveSecondTime = formData.secondWeightTime || (formData.secondWeight !== null ? timeStr : null);
    const effectiveSecondWeight = (formData.secondWeight !== null && formData.secondWeight !== undefined)
      ? formData.secondWeight
      : null;

    const isCompleted = formData.firstWeight !== null && effectiveSecondWeight !== null && Number(effectiveSecondWeight) > 0;
    const isOutward = (formData.status || '').toLowerCase().includes('outward');

    const calculatedNett = (formData.firstWeight !== null && effectiveSecondWeight !== null)
      ? Math.abs(effectiveSecondWeight - formData.firstWeight)
      : calculations.nettWeight;

    const printOptions: PrintOptions = {
      printDuplicate: formData.printDuplicate,
      printQrCode: formData.printQrCode,
      printImages: formData.printImages,
    };

    let tareWeight = null;
    let grossWeight = null;
    if (isOutward) {
      tareWeight = formData.firstWeight;
      grossWeight = effectiveSecondWeight;
    } else {
      grossWeight = formData.firstWeight;
      tareWeight = effectiveSecondWeight;
    }

    return {
      sessionId: `WB-TX-${formData.transactionNo}-${Date.now()}`,
      transactionNo: formData.transactionNo,
      vehicleRegNo: formData.vehicleRegNo || '',
      vehicleNo: formData.vehicleRegNo || '',
      partyName: formData.partyName || '',
      firmName: formData.firmName || company.firmName || 'DHARANI COTTON MILLS',
      companyName: company.firmName || company.companyName || formData.firmName || 'DHARANI COTTON MILLS',
      locationName: formData.locationName || '',
      cultivatorName: formData.cultivatorName || '',
      loadSlipNo: formData.loadSlipNo || '',
      bagsBales: formData.bagsBales || '',
      fatherName: formData.fatherName || '',
      mobileNo: formData.mobileNo || '',
      product: formData.product || '',
      material: formData.product || '',
      timestamp: new Date().toISOString(),
      firstWeight: formData.firstWeight,
      firstWeightTime: formData.firstWeight ? toSafeIsoTimestamp(formData.firstWeightDate, formData.firstWeightTime) : null,
      secondWeight: effectiveSecondWeight,
      secondWeightTime: effectiveSecondWeight ? toSafeIsoTimestamp(effectiveSecondDate, effectiveSecondTime) : null,
      tareWeight,
      grossWeight,
      netWeight: calculatedNett,
      nettWeight: calculatedNett,
      rate: formData.rate,
      moisture: formData.moisture,
      deduction: formData.deduction,
      charges: formData.charges,
      vehicleType: formData.vehicleType || '',
      quality: formData.quality || '',
      agent: formData.agent,
      village: formData.village,
      chessNo: formData.chessNo,
      chessAmount: formData.chessAmount,
      chessName: formData.chessName,
      finalRate: calculations.finalRate,
      totalAmount: calculations.totalAmount,
      printOptions,
      evidence: evidenceList,
      status: isCompleted ? 'completed' : (formData.status || (isOutward ? 'Outward' : 'Inward')),
      operatorId: user?.id || 'OP001',
      operatorName: user?.name || 'Weighbridge Operator',
      adminName: isAdminEditor ? (user?.name || 'System Admin') : 'System Admin',
    };
  }, [formData, calculations, evidenceList, company, user, isAdminEditor]);

  // F2: Save / F4: Save & Print
  const handleSave = useCallback(async (options?: { fromSaveAndPrint?: boolean; allowAdminOverride?: boolean }) => {
    const canEditLocked = isAdminEditor && Boolean(options?.allowAdminOverride);
    if (isLockedRecord && !canEditLocked) {
      if (isAdminEditor) {
        toast({
          title: 'Record Locked',
          description: 'Enable Admin Edit Mode to modify completed or historical records.',
          variant: 'destructive',
        });
      }
      return null;
    }
    const rawVeh = (formData.vehicleRegNo || '').trim().toUpperCase();
    if (!rawVeh || rawVeh.length < 3) {
      toast({
        title: 'Vehicle Number Required',
        description: 'Please enter a valid Vehicle Registration Number (min 3 characters).',
        variant: 'destructive',
      });
      return null;
    }

    const { dateStr, timeStr } = getCurrentDateTimeStamp();
    const liveScale = currentWeight.weight > 0 ? currentWeight.weight : null;

    // Check if this vehicle is an existing pending vehicle returning for 2nd weight
    const isPendingVehicle = (loadedPendingTxNo !== null && loadedPendingTxNo === formData.transactionNo) ||
      pendingVehicles.some((p) => Number(p.transactionNo) === Number(formData.transactionNo) && (p.firstWeight !== null || p.tareWeight !== null || p.grossWeight !== null));

    // 2nd weight mode applies if it is a pending vehicle OR if 2nd weight has been explicitly entered > 0
    const isSecondWeightMode = isPendingVehicle || (formData.secondWeight !== null && Number(formData.secondWeight) > 0);
    
    let finalFirstWeight = formData.firstWeight !== null ? Number(formData.firstWeight) : null;
    let finalSecondWeight = formData.secondWeight !== null ? Number(formData.secondWeight) : null;

    if (!isSecondWeightMode) {
      // 1st Weight weighment for a new incoming vehicle
      if (finalFirstWeight === null || finalFirstWeight <= 0) {
        if (liveScale !== null && liveScale > 0) {
          finalFirstWeight = liveScale;
        } else {
          toast({
            title: 'Scale Weight Required',
            description: 'Please capture a scale weight from the live indicator or enter 1st weight.',
            variant: 'destructive',
          });
          return null;
        }
      }
      // Guarantee second weight is null for 1st weight weighments
      finalSecondWeight = null;
    } else {
      // 2nd Weight weighment for returning pending vehicle
      if (finalFirstWeight === null || finalFirstWeight <= 0) {
        const foundPending = pendingVehicles.find((p) => Number(p.transactionNo) === Number(formData.transactionNo));
        if (foundPending) {
          finalFirstWeight = Number(foundPending.firstWeight ?? foundPending.tareWeight ?? foundPending.grossWeight ?? 0);
        }
      }

      if (finalSecondWeight === null || finalSecondWeight <= 0) {
        if (liveScale !== null && liveScale > 0 && liveScale !== finalFirstWeight) {
          finalSecondWeight = liveScale;
        } else {
          toast({
            title: '2nd Weight Required',
            description: 'Please capture 2nd scale weight before saving.',
            variant: 'destructive',
          });
          return null;
        }
      }

      if (finalSecondWeight === finalFirstWeight) {
        toast({
          title: 'Identical Weights',
          description: '2nd weight cannot be identical to 1st weight (Net Weight is 0 kg).',
          variant: 'destructive',
        });
        return null;
      }
    }

    const resolvedFirstDate = formData.firstWeightDate || dateStr;
    const resolvedFirstTime = formData.firstWeightTime || timeStr;
    const resolvedSecondDate = formData.secondWeightDate || (finalSecondWeight !== null ? dateStr : '');
    const resolvedSecondTime = formData.secondWeightTime || (finalSecondWeight !== null ? timeStr : null);

    const isCompleted = finalFirstWeight !== null && finalFirstWeight > 0 && finalSecondWeight !== null && finalSecondWeight > 0;
    const isOutward = (formData.status || '').toLowerCase().includes('outward');
    const transactionStatus = isCompleted ? 'completed' : (formData.status || (isOutward ? 'Outward' : 'Inward'));

    // Update local form state
    setFormData((prev) => ({
      ...prev,
      vehicleRegNo: rawVeh,
      firstWeight: finalFirstWeight,
      firstWeightDate: resolvedFirstDate,
      firstWeightTime: resolvedFirstTime,
      secondWeight: finalSecondWeight,
      secondWeightDate: resolvedSecondDate,
      secondWeightTime: resolvedSecondTime,
      status: transactionStatus,
    }));

    const payload = buildSessionPayload();
    payload.vehicleRegNo = rawVeh;
    payload.vehicleNo = rawVeh;
    payload.firstWeight = finalFirstWeight;
    payload.firstWeightTime = toSafeIsoTimestamp(resolvedFirstDate, resolvedFirstTime);

    if (isOutward) {
      payload.tareWeight = finalFirstWeight;
      payload.grossWeight = finalSecondWeight;
    } else {
      payload.grossWeight = finalFirstWeight;
      payload.tareWeight = finalSecondWeight;
    }

    if (finalSecondWeight !== null) {
      payload.secondWeight = finalSecondWeight;
      payload.secondWeightTime = toSafeIsoTimestamp(resolvedSecondDate, resolvedSecondTime);
      payload.netWeight = Math.abs(finalSecondWeight - finalFirstWeight!);
      payload.nettWeight = Math.abs(finalSecondWeight - finalFirstWeight!);
    } else {
      payload.secondWeight = null;
      payload.secondWeightTime = null;
      payload.netWeight = null;
      payload.nettWeight = null;
    }

    payload.status = transactionStatus;
    const apiPayload: any = {
      ...payload,
      isNewEntry: !isPendingVehicle && !options?.allowAdminOverride && !isLockedRecord,
      allowAdminOverride: Boolean(options?.allowAdminOverride),
    };

    // Prepare WeighSlip snapshot before handleNew() clears the form
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const nowTimeStr = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    const fDate = safeFormatDateString(formData.firstWeightDate || resolvedFirstDate, payload.firstWeightTime);
    const fTime = safeFormatTimeString(formData.firstWeightTime || resolvedFirstTime || nowTimeStr);
    const sDate = isCompleted ? safeFormatDateString(resolvedSecondDate, payload.secondWeightTime) : '';
    const sTime = isCompleted ? safeFormatTimeString(resolvedSecondTime || nowTimeStr) : '';

    const companyAddressParts = [
      company.address || 'Industrial Zone, Highway Bypass, Vikarabad',
      company.city || 'Hyderabad',
      company.state ? `${company.state}${company.pincode ? ` - ${company.pincode}` : ''}` : 'Telangana - 500033'
    ].filter(Boolean);
    const resolvedCompanyAddress = companyAddressParts.join(', ');

    const slip: WeighSlip = {
      sessionId: payload.sessionId,
      slipNumber: `WS-${payload.transactionNo}`,
      transactionNo: payload.transactionNo,
      companyName: company.firmName || company.companyName || payload.firmName || formData.firmName || 'DHARANI COTTON MILLS',
      companyAddress: resolvedCompanyAddress,
      phoneNo: company.phone || '+91 20 2712 8899',
      partyName: payload.partyName || formData.partyName || '-',
      product: payload.product || payload.material || formData.product || 'Cotton',
      material: payload.product || payload.material || formData.product || 'Cotton',
      status: payload.status || 'Inward',
      locationName: payload.locationName || formData.locationName || '',
      cultivatorName: payload.cultivatorName || formData.cultivatorName || '',
      loadSlipNo: payload.loadSlipNo || formData.loadSlipNo || '',
      bagsBales: payload.bagsBales || formData.bagsBales || '',
      charges: payload.charges !== undefined ? payload.charges : (formData.charges || 0),
      rate: payload.rate !== undefined ? payload.rate : (formData.rate || 0),
      moisture: payload.moisture !== undefined ? payload.moisture : (formData.moisture || 0),
      chessNo: payload.chessNo || formData.chessNo || '',
      chessName: payload.chessName || formData.chessName || '',
      chessAmount: payload.chessAmount !== undefined ? payload.chessAmount : (formData.chessAmount || 0),
      village: payload.village || formData.village || '',
      mobileNo: payload.mobileNo || formData.mobileNo || '',
      vehicleNo: rawVeh,
      vehicleRegNo: rawVeh,
      firstWeight: finalFirstWeight || 0,
      firstWeightDate: fDate,
      firstWeightTime: fTime,
      secondWeight: finalSecondWeight || 0,
      secondWeightDate: sDate,
      secondWeightTime: sTime,
      nettWeight: isCompleted ? (payload.netWeight || 0) : 0,
      netWeight: isCompleted ? (payload.netWeight || 0) : 0,
      finalRate: payload.finalRate || calculations.finalRate,
      totalAmount: isCompleted ? (payload.totalAmount || calculations.totalAmount) : 0,
      adminName: 'System Admin',
      operatorName: 'Weighbridge Operator',
      firmName: payload.firmName || formData.firmName || 'DHARANI COTTON MILLS',
      dateTime: now.toISOString(),
      tareWeight: payload.tareWeight || 0,
      grossWeight: payload.grossWeight || 0,
      deduction: payload.deduction || formData.deduction,
      vehicleType: payload.vehicleType || formData.vehicleType || '',
      quality: payload.quality || formData.quality || '',
      agent: payload.agent || formData.agent,
      printOptions: payload.printOptions,
      driverName: payload.driverName || 'Driver',
      destination: payload.destination || formData.village || '',
      evidence: evidenceList,
    };

    try {
      const saveRes: any = await api.createWeighbridgeSession(apiPayload);
      if (saveRes?.transactionNo && Number(saveRes.transactionNo) !== Number(payload.transactionNo)) {
        payload.transactionNo = Number(saveRes.transactionNo);
        slip.transactionNo = Number(saveRes.transactionNo);
        slip.slipNumber = `WS-${saveRes.transactionNo}`;
      }
      if (saveRes?.sessionId) {
        payload.sessionId = saveRes.sessionId;
        slip.sessionId = saveRes.sessionId;
      }
      api.createWeighSlip(slip).catch((e) => console.warn('Weigh slip save to DB warning:', e));

      if (isCompleted) {
        // Remove completed vehicle from pending queue
        setLoadedPendingTxNo(null);
        setPendingVehicles((curr) => {
          const next = curr.filter((p) => p.transactionNo !== payload.transactionNo && (p.vehicleRegNo || '').toUpperCase() !== rawVeh);
          try { localStorage.setItem('rmc_pending_vehicles', JSON.stringify(next)); } catch (e) {}
          return next;
        });
        setSessions((curr) => [payload, ...curr.filter(s => s.transactionNo !== payload.transactionNo)]);

        // Clear the saved record from the form and advance to next transaction number
        await handleNew();

        setSaveSuccessPopup({
          isOpen: true,
          title: 'Record Saved Successfully',
          message: `Transaction #${payload.transactionNo} (${rawVeh}) 2nd weighment completed (Nett: ${(payload.netWeight || 0).toLocaleString()} kg).`,
          transactionNo: payload.transactionNo,
          vehicleRegNo: rawVeh,
          status: 'Completed',
          weightLabel: `Nett: ${(payload.netWeight || 0).toLocaleString()} kg`,
          isSecondWeight: true,
          slip,
          autoPrintOnOk: Boolean(options?.fromSaveAndPrint),
        });
      } else {
        // 1st weight recorded -> add to pending vehicles immediately
        setLoadedPendingTxNo(null);
        setPendingVehicles((curr) => {
          const filtered = curr.filter((p) => p.transactionNo !== payload.transactionNo && (p.vehicleRegNo || '').toUpperCase() !== rawVeh);
          const next = [payload, ...filtered];
          try { localStorage.setItem('rmc_pending_vehicles', JSON.stringify(next)); } catch (e) {}
          return next;
        });

        // After saving 1st weight, advance to next transaction number and clear inputs
        await handleNew();

        setSaveSuccessPopup({
          isOpen: true,
          title: 'Record Saved Successfully',
          message: `Transaction #${payload.transactionNo} (${rawVeh}) added to Pending Vehicles for 2nd weighment.`,
          transactionNo: payload.transactionNo,
          vehicleRegNo: rawVeh,
          status: isOutward ? 'Outward' : 'Inward',
          weightLabel: `1st Wt (${isOutward ? 'Tare' : 'Gross'}): ${(finalFirstWeight || 0).toLocaleString()} kg`,
          isSecondWeight: false,
          slip,
          autoPrintOnOk: Boolean(options?.fromSaveAndPrint),
        });
      }

      if (payload.partyName && payload.partyName.trim()) {
        setSavedParties((curr) => {
          const clean = payload.partyName.trim().toLowerCase();
          const filtered = curr.filter((p) => (p.partyName || p.party_name || '').trim().toLowerCase() !== clean);
          return [
            {
              partyName: payload.partyName.trim(),
              locationName: payload.locationName || '',
              cultivatorName: payload.cultivatorName || '',
              village: payload.village || '',
              mobileNo: payload.mobileNo || '',
              product: payload.product || payload.material || '',
              bagsBales: payload.bagsBales || '',
              rate: payload.rate || 0,
              chessName: payload.chessName || '',
              chessNo: payload.chessNo || '',
              chessAmount: payload.chessAmount || 0,
              charges: payload.charges || 0,
              status: payload.status || 'Inward',
            },
            ...filtered,
          ];
        });
      }
      await refreshTerminalData();
      return payload;
    } catch (err: any) {
      console.error('Save session error:', err);
      toast({
        title: 'Save Failed',
        description: err?.message ? `Could not save weighbridge record: ${err.message}` : 'Could not save weighbridge record to database. Please try again.',
        variant: 'destructive',
      });
      return null;
    }
  }, [isCompletedRecord, isLockedRecord, isAdminEditor, buildSessionPayload, formData, currentWeight.weight, refreshTerminalData, handleNew, toast, company, evidenceList, calculations, loadedPendingTxNo, pendingVehicles]);

  // Confirm OK on Centered Save Success Popup -> triggers automatic print if initiated via Save & Print (F4)
  const confirmSaveSuccessPopup = useCallback(() => {
    const popup = saveSuccessPopup;
    setSaveSuccessPopup(null);
    if (!popup) return;

    if (popup.autoPrintOnOk && popup.slip) {
      setAutoPrintSlip(true);
      setActiveSlip(popup.slip);
    } else if (popup.isSecondWeight && popup.slip) {
      setAutoPrintSlip(false);
      setActiveSlip(popup.slip);
    }
  }, [saveSuccessPopup]);

  const dismissSaveSuccessPopup = useCallback(() => {
    setSaveSuccessPopup(null);
  }, []);

  // F4: Save & Print (Saves record, shows centered "Record Saved Successfully" popup with OK -> auto prints slip)
  const handleSaveAndPrint = useCallback(async (options?: { allowAdminOverride?: boolean }) => {
    return await handleSave({ fromSaveAndPrint: true, allowAdminOverride: options?.allowAdminOverride });
  }, [handleSave]);

  // F5: Print (Open slip modal for current transaction)
  const handlePrint = useCallback(() => {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const todayStr = `${pad(now.getDate())}/${pad(now.getMonth() + 1)}/${now.getFullYear()}`;
    const nowTimeStr = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;

    const fDate = safeFormatDateString(formData.firstWeightDate, formData.firstWeightTime);
    const fTime = safeFormatTimeString(formData.firstWeightTime || nowTimeStr);
    const sDate = formData.secondWeight ? safeFormatDateString(formData.secondWeightDate, formData.secondWeightTime) : '';
    const sTime = formData.secondWeight ? safeFormatTimeString(formData.secondWeightTime || nowTimeStr) : '';

    const companyAddressParts = [
      company.address || 'Vikarabad',
      company.city || 'Hyderabad',
      company.state ? `${company.state}${company.pincode ? ` - ${company.pincode}` : ''}` : 'Telangana - 500033'
    ].filter(Boolean);
    const resolvedCompanyAddress = companyAddressParts.join(', ');

    const slip: WeighSlip = {
      sessionId: `WB-TX-${formData.transactionNo}`,
      transactionNo: formData.transactionNo,
      companyName: company.firmName || company.companyName || formData.firmName || 'DHARANI COTTON MILLS',
      companyAddress: resolvedCompanyAddress,
      phoneNo: company.phone || '+91 20 2712 8899',
      partyName: formData.partyName || '',
      product: formData.product || '',
      material: formData.product || '',
      status: formData.status || 'Inward',
      locationName: formData.locationName || '',
      cultivatorName: formData.cultivatorName || '',
      loadSlipNo: formData.loadSlipNo || '',
      bagsBales: formData.bagsBales || '',
      charges: formData.charges !== undefined ? formData.charges : 0,
      rate: formData.rate !== undefined ? formData.rate : 0,
      moisture: formData.moisture !== undefined ? formData.moisture : 0,
      chessNo: formData.chessNo || '',
      chessName: formData.chessName || '',
      chessAmount: formData.chessAmount !== undefined ? formData.chessAmount : 0,
      village: formData.village || '',
      mobileNo: formData.mobileNo || '',
      vehicleNo: formData.vehicleRegNo || '',
      vehicleRegNo: formData.vehicleRegNo || '',
      firstWeight: formData.firstWeight || 0,
      firstWeightDate: fDate,
      firstWeightTime: formData.firstWeightTime,
      secondWeight: formData.secondWeight || 0,
      secondWeightDate: sDate,
      secondWeightTime: formData.secondWeightTime,
      nettWeight: calculations.nettWeight,
      netWeight: calculations.nettWeight,
      finalRate: calculations.finalRate,
      totalAmount: calculations.totalAmount,
      adminName: 'System Admin',
      operatorName: 'System Admin',
      firmName: formData.firmName,
      dateTime: now.toISOString(),
      tareWeight: formData.firstWeight || 0,
      grossWeight: formData.secondWeight || 0,
      deduction: formData.deduction,
      vehicleType: formData.vehicleType || '',
      quality: formData.quality || '',
      agent: formData.agent,
      printOptions: {
        printDuplicate: formData.printDuplicate,
        printQrCode: formData.printQrCode,
        printImages: formData.printImages,
      },
      driverName: 'Driver',
      destination: formData.village || '',
      evidence: evidenceList,
    };
    setAutoPrintSlip(false);
    setActiveSlip(slip);
    api.createWeighSlip(slip).catch((e) => console.warn('Weigh slip save to DB warning:', e));
  }, [formData, calculations, evidenceList, company]);

  // F7: Close / Clear
  const handleClose = useCallback(() => {
    setFormData((prev) => ({
      ...initialForm,
      transactionNo: prev.transactionNo,
    }));
    setActiveSlip(null);
    setAutoPrintSlip(false);
    setLoadedPendingTxNo(null);
  }, []);

  // Transaction Navigation (◀ [ txNo ] ▶)
  const navigateTransaction = useCallback((dir: 'prev' | 'next') => {
    const validTxs = [...sessions, ...pendingVehicles]
      .map((s) => Number(s.transactionNo) || 0)
      .filter((n) => n > 0);
    const maxRecordedTx = validTxs.length > 0 ? Math.max(...validTxs) : 0;
    const maxAllowed = Math.max(1, maxRecordedTx + 1);
    const newTx = dir === 'prev' ? Math.max(1, formData.transactionNo - 1) : Math.min(maxAllowed, formData.transactionNo + 1);
    const foundPending = pendingVehicles.find((p) => Number(p.transactionNo) === newTx);
    if (foundPending) {
      loadPendingVehicle(foundPending);
      return;
    }

    const foundSession = sessions.find((s) => Number(s.transactionNo) === newTx);
    if (foundSession) {
      const isPending = (foundSession.secondWeight === null || Number(foundSession.secondWeight) === 0) &&
                        (foundSession.firstWeight !== null && Number(foundSession.firstWeight) > 0) &&
                        foundSession.status !== 'completed' && foundSession.status !== 'Completed';
      if (isPending) {
        loadPendingVehicle(foundSession);
      } else {
        loadFullSession(foundSession);
      }
      return;
    }

    setLoadedPendingTxNo(null);
    setFormData({
      ...initialForm,
      transactionNo: newTx,
    });
  }, [sessions, pendingVehicles, formData.transactionNo, loadPendingVehicle, loadFullSession]);

  // Search and fetch transaction from pending vehicles, sessions, or backend
  const searchAndLoadTransaction = useCallback(async (txNo: number | string) => {
    const num = Number(txNo);
    if (!num || isNaN(num) || num <= 0) {
      return { found: false, source: 'none' as const, message: 'Please enter a valid Transaction Number' };
    }

    // 1. Search in Pending Vehicles first
    const pendingMatch = pendingVehicles.find((p) => Number(p.transactionNo) === num);
    if (pendingMatch) {
      loadPendingVehicle(pendingMatch);
      const vehStatus = (pendingMatch.status || 'Inward').toLowerCase().includes('outward') ? 'Outward' : 'Inward';
      return {
        found: true,
        source: 'pending' as const,
        data: pendingMatch,
        message: `Ticket #${num} (${pendingMatch.vehicleRegNo}) loaded for ${vehStatus} 2nd weight`,
      };
    }

    // 2. Search in local sessions list
    const sessionMatch = sessions.find((s) => Number(s.transactionNo) === num);
    if (sessionMatch) {
      const isPending = (sessionMatch.secondWeight === null || Number(sessionMatch.secondWeight) === 0) &&
                        (sessionMatch.firstWeight !== null && Number(sessionMatch.firstWeight) > 0) &&
                        sessionMatch.status !== 'completed' && sessionMatch.status !== 'Completed';
      if (isPending) {
        loadPendingVehicle(sessionMatch);
        const vehStatus = (sessionMatch.status || 'Inward').toLowerCase().includes('outward') ? 'Outward' : 'Inward';
        return {
          found: true,
          source: 'pending' as const,
          data: sessionMatch,
          message: `Ticket #${num} (${sessionMatch.vehicleRegNo}) loaded for ${vehStatus} 2nd weight`,
        };
      } else {
        loadFullSession(sessionMatch);
        return {
          found: true,
          source: 'sessions' as const,
          data: sessionMatch,
          message: `Ticket #${num} (${sessionMatch.vehicleRegNo}) loaded`,
        };
      }
    }

    // 3. Search via Backend API
    try {
      const fetched = await api.getWeighbridgeSession(String(num));
      if (fetched && (fetched.transactionNo || fetched.sessionId)) {
        const isPending = (fetched.secondWeight === null || Number(fetched.secondWeight) === 0) &&
                          (fetched.firstWeight !== null && Number(fetched.firstWeight) > 0) &&
                          fetched.status !== 'completed' && fetched.status !== 'Completed';
        if (isPending) {
          loadPendingVehicle(fetched);
          const vehStatus = (fetched.status || 'Inward').toLowerCase().includes('outward') ? 'Outward' : 'Inward';
          return {
            found: true,
            source: 'pending' as const,
            data: fetched,
            message: `Ticket #${num} (${fetched.vehicleRegNo}) loaded for ${vehStatus} 2nd weight`,
          };
        } else {
          loadFullSession(fetched);
          return {
            found: true,
            source: 'database' as const,
            data: fetched,
            message: `Ticket #${num} (${fetched.vehicleRegNo}) loaded`,
          };
        }
      }
    } catch (e) {
      // not found
    }

    return {
      found: false,
      source: 'none' as const,
      message: `Ticket #${num} was not found in pending vehicles or past records.`,
    };
  }, [pendingVehicles, sessions, loadPendingVehicle, loadFullSession]);

  // Snapshot Capture Trigger (fallback)
  const takeSnapshot = useCallback((angle: 'front' | 'side' | 'rear') => {
    const urls: Record<string, string> = {
      front: '/snapshots/wb-tx' + (formData.transactionNo || 1) + '-cam1.jpg',
      side: '/snapshots/wb-tx' + (formData.transactionNo || 1) + '-cam2.jpg',
      rear: '/snapshots/wb-tx' + (formData.transactionNo || 1) + '-cam3.jpg',
    };

    const newEvidence: Evidence = {
      id: `ev-${Date.now()}`,
      type: 'image',
      url: urls[angle] || urls.front,
      angle,
      timestamp: new Date().toISOString(),
    };

    setEvidenceList((prev) => [newEvidence, ...prev.slice(0, 2)]);
  }, [formData.transactionNo]);

  const addEvidenceItems = useCallback((items: Evidence[]) => {
    setEvidenceList((prev) => {
      const incomingAngles = new Set(items.map((it) => it.angle).filter(Boolean));
      const keptPrev = prev.filter((p) => !p.angle || !incomingAngles.has(p.angle));
      const combined = [...items, ...keptPrev];
      const unique = combined.filter((v, i, a) => a.findIndex((t) => t.id === v.id || t.url === v.url) === i);
      return unique.slice(0, 6);
    });
  }, []);

  return {
    currentWeight,
    formData,
    setFormData,
    calculations,
    evidenceList,
    setEvidenceList,
    addEvidenceItems,
    sessions,
    pendingVehicles,
    isCompletedRecord,
    isHistoricalRecord,
    isLockedRecord,
    activeSlip,
    autoPrintSlip,
    setAutoPrintSlip,
    saveSuccessPopup,
    confirmSaveSuccessPopup,
    dismissSaveSuccessPopup,
    isLoading,
    setActiveSlip,
    updateFormField,
    handleNew,
    handleGetWeight,
    handleSave,
    handleSaveAndPrint,
    handlePrint,
    handleClose,
    navigateTransaction,
    loadPendingVehicle,
    loadFullSession,
    linkVehicleIfPending,
    searchAndLoadTransaction,
    takeSnapshot,
    refreshTerminalData,
    setCurrentWeight,
    setManualWeight,
    clearManualWeight,
    isManualOverride: isManualOverrideRef.current,
    zeroScale,
    savedParties,
    setSavedParties,
    applyPartyDetails,
    latestGateVehicle,
    recentGateVehicles,
    autoSyncGateVehicle,
    setAutoSyncGateVehicle: handleSetAutoSync,
    fetchAndApplyGateVehicle,
    applyGateVehicle,
  };
};
