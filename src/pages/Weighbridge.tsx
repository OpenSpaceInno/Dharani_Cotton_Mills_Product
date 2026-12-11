import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  Scale,
  FileText,
  Calculator as CalcIcon,
  ChevronLeft,
  ChevronRight,
  Search,
  CheckSquare,
  Square,
  Mail,
  Printer,
  X,
  AlertCircle,
  Truck,
  Sparkles,
  Camera,
  RefreshCw,
  Radio,
  Scan,
  Clock,
  Edit3,
  List as ListIcon,
  CheckCircle2,
} from 'lucide-react';
import { useWeighbridge } from '@/hooks/useWeighbridge';
import { IndustrialDigitalIndicator } from '@/components/weighbridge/IndustrialDigitalIndicator';
import DualCameraFeedPanel, { DualCameraFeedPanelHandle } from '@/components/weighbridge/DualCameraFeedPanel';
import { PendingVehiclesDrawer, PendingVehiclesList } from '@/components/weighbridge/PendingVehiclesDrawer';
import { CalculatorModal } from '@/components/weighbridge/CalculatorModal';
import { IndustrialWeighSlipModal } from '@/components/weighbridge/IndustrialWeighSlipModal';
import { WeighmentF5PrintModal } from '@/components/weighbridge/WeighmentF5PrintModal';
import { ReportsModal } from '@/components/weighbridge/ReportsModal';
import { ThirdPartyScaleModal } from '@/components/weighbridge/ThirdPartyScaleModal';
import { useToast } from '@/hooks/use-toast';
import { useCompany } from '@/contexts/CompanyContext';
import { useAuth } from '@/contexts/AuthContext';
import { canUserPrintImages, isAdminMobileEligible, isSuperAdminRole } from '@/types/auth';
import { WeighSlip } from '@/types/weighbridge';
import { api } from '@/lib/api';
import { COTTON_PRODUCTS, VEHICLE_TYPES, QUALITY_GRADES } from '@/constants/products';
import { formatToDDMMYYYY, formatToHHMMSS, getCurrentDateTimeStamp } from '@/utils/dateTimeFormatters';

export const Weighbridge: React.FC = () => {
  const {
    currentWeight,
    formData,
    setFormData,
    calculations,
    evidenceList,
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
    searchAndLoadTransaction,
    linkVehicleIfPending,
    takeSnapshot,
    setCurrentWeight,
    setManualWeight,
    clearManualWeight,
    zeroScale,
    savedParties,
    applyPartyDetails,
    latestGateVehicle,
    recentGateVehicles,
    autoSyncGateVehicle,
    setAutoSyncGateVehicle,
    fetchAndApplyGateVehicle,
    applyGateVehicle,
  } = useWeighbridge();

  const { toast } = useToast();
  const { company } = useCompany();
  const { user, role, hasPermission, canAccessRoute } = useAuth();
  const isSuperAdmin = isSuperAdminRole(user, role);
  const canManualOverride = isSuperAdmin || hasPermission('override:approve');
  const canOperateScale = isSuperAdmin || hasPermission('weighbridge:operate');
  const canPrintSlip = isSuperAdmin || hasPermission('weighbridge:print');
  const canOpenReportsModal = isSuperAdmin || hasPermission('weighbridge:reports_modal') || canAccessRoute('/reports');
  const isAdmin = isAdminMobileEligible(user, role) || hasPermission('all:manage') || hasPermission('weighbridge:edit_completed');
  const canPrintImages = canUserPrintImages(user, role);

  useEffect(() => {
    if (!canPrintImages && formData.printImages) {
      updateFormField('printImages', false);
    }
  }, [canPrintImages, formData.printImages, updateFormField]);

  // Product & Vehicle Type Selection
  const [isCustomProduct, setIsCustomProduct] = useState(false);
  const [isCustomVehicleType, setIsCustomVehicleType] = useState(false);
  const [isPartyAutoPopulated, setIsPartyAutoPopulated] = useState(false);
  const [isPartyInputFocused, setIsPartyInputFocused] = useState(false);
  const [highlightedPartyIdx, setHighlightedPartyIdx] = useState(0);

  // Dual camera panel ref for automated snapshot extraction & live ANPR access
  const cameraPanelRef = useRef<DualCameraFeedPanelHandle>(null);
  const txEditedRef = useRef(false);
  const hasAttemptedInitialGateSyncRef = useRef(false);
  const [isCapturingSnapshots, setIsCapturingSnapshots] = useState(false);

  // Modals visibility state
  const [isPendingDrawerOpen, setIsPendingDrawerOpen] = useState(false);
  const [isCalculatorOpen, setIsCalculatorOpen] = useState(false);
  const [isReportsOpen, setIsReportsOpen] = useState(false);
  const [reportInitialQuality, setReportInitialQuality] = useState('');
  const [searchParams, setSearchParams] = useSearchParams();

  useEffect(() => {
    const wantsReports = searchParams.get('reports') === '1';
    const paramQuality = searchParams.get('quality') || '';
    if (wantsReports) {
      setReportInitialQuality(paramQuality);
      setIsReportsOpen(true);
      setSearchParams({}, { replace: true });
    }
  }, [searchParams, setSearchParams]);
  const [isScaleBridgeOpen, setIsScaleBridgeOpen] = useState(false);
  const [searchFleetEnabled, setSearchFleetEnabled] = useState(false);
  const [isF5PrintOpen, setIsF5PrintOpen] = useState(false);
  const [adminEditMode, setAdminEditMode] = useState(false);
  const [activeCameraIndex, setActiveCameraIndex] = useState<number | null>(null);
  const isRecordDisabled = isLockedRecord && !(isAdmin && adminEditMode);

  // Ensure non-admin users cannot stay in custom Type/List input mode
  useEffect(() => {
    if (!isAdmin) {
      setIsCustomProduct(false);
      setIsCustomVehicleType(false);
      setAdminEditMode(false);
    }
  }, [isAdmin]);

  // Auto-detect vehicle from Gate Monitor ANPR / FTP only once on initial mount
  useEffect(() => {
    if (!hasAttemptedInitialGateSyncRef.current && !formData.vehicleRegNo) {
      hasAttemptedInitialGateSyncRef.current = true;
      fetchAndApplyGateVehicle();
    }
  }, [formData.vehicleRegNo, fetchAndApplyGateVehicle]);

  // Reset Admin Edit lock toggle cleanly whenever navigating or clearing to a different transaction
  useEffect(() => {
    setAdminEditMode(false);
  }, [formData.transactionNo]);

  // Reset local form helper flags whenever the form is cleared after Save / New / Close
  useEffect(() => {
    if (!formData.vehicleRegNo && !formData.partyName && formData.firstWeight === null && formData.secondWeight === null) {
      setIsPartyAutoPopulated(false);
      setIsCustomProduct(false);
      setIsCustomVehicleType(false);
      setIsPartyInputFocused(false);
    }
  }, [formData.vehicleRegNo, formData.partyName, formData.firstWeight, formData.secondWeight]);

  // Filtered inline party suggestions (only shown while typing an existing party prefix/match)
  const partySuggestions = useMemo(() => {
    const query = (formData.partyName || '').trim().toLowerCase();
    if (!query) return [];
    const seen = new Set<string>();
    const combined: any[] = [];
    for (const p of savedParties) {
      const name = (p.partyName || p.party_name || '').trim();
      if (!name) continue;
      const lower = name.toLowerCase();
      if (!seen.has(lower) && lower.includes(query)) {
        seen.add(lower);
        combined.push(p);
      }
    }
    for (const s of sessions) {
      const name = (s.partyName || '').trim();
      if (!name) continue;
      const lower = name.toLowerCase();
      if (!seen.has(lower) && lower.includes(query)) {
        seen.add(lower);
        combined.push(s);
      }
    }
    return combined.slice(0, 6);
  }, [formData.partyName, savedParties, sessions]);

  const handleFetchGate = useCallback(async () => {
    const res = await fetchAndApplyGateVehicle();
    if (res?.vehicleRegNo) {
      toast({
        title: 'Gate Vehicle Synced',
        description: `Vehicle ${res.vehicleRegNo} loaded from Gate Monitor ANPR`,
      });
    } else {
      toast({
        title: 'No Gate Vehicle Found',
        description: 'No recent plate detection available from Gate Monitor.',
        variant: 'destructive',
      });
    }
  }, [fetchAndApplyGateVehicle, toast]);

  const handleFetchCameraANPR = useCallback(async () => {
    if (cameraPanelRef.current) {
      const plate = cameraPanelRef.current.fetchDetectedPlate();
      if (plate) {
        updateFormField('vehicleRegNo', plate);
        toast({
          title: 'ANPR Plate Fetched',
          description: `Vehicle ${plate} read from live camera ANPR.`,
        });
        return;
      }
    }
    // 1. Check active Platform 1 / FTP Gate detection first
    const res = await fetchAndApplyGateVehicle();
    if (res?.vehicleRegNo) {
      toast({
        title: 'ANPR Plate Fetched from Platform 1',
        description: `Vehicle ${res.vehicleRegNo} loaded from Platform 1 camera / FTP`,
      });
      return;
    }

    // 2. Actively capture sub-stream frame from Platform 1 (cam_scale_1) then Entry Gate (cam_gate_1)
    for (const camId of ['cam_scale_1', 'cam_gate_1']) {
      try {
        const cap = await api.captureCameraAnpr(camId);
        const topPlate = cap?.detection?.plates?.[0]?.plate;
        if (cap?.success && topPlate) {
          const clean = String(topPlate).replace(/\s+/g, '').toUpperCase();
          updateFormField('vehicleRegNo', clean);
          toast({
            title: 'ANPR Plate Captured',
            description: `Vehicle ${clean} detected via live sub-stream (${camId === 'cam_scale_1' ? 'Platform 1' : 'Gate 1'}).`,
          });
          return;
        }
      } catch {
        // Camera unreachable or no plate visible; continue fallback
      }
    }

    toast({
      title: 'No Vehicle on Camera',
      description: 'Platform 1 camera & FTP show no plate captured yet.',
    });
  }, [fetchAndApplyGateVehicle, updateFormField, toast]);

  const handlePrintF5 = useCallback(() => {
    handlePrint();
    setIsF5PrintOpen(true);
  }, [handlePrint]);

  const handleSearchTx = useCallback(async (txNo: number) => {
    if (!txNo) {
      toast({
        title: 'Transaction Number Required',
        description: 'Please enter a valid Transaction Number to search.',
        variant: 'destructive',
      });
      return;
    }
    const result = await searchAndLoadTransaction(txNo);
    if (result.found) {
      toast({
        title: result.source === 'pending' ? 'Pending Vehicle Loaded' : 'Transaction Loaded',
        description: result.message,
      });
    } else {
      toast({
        title: 'Transaction Not Found',
        description: result.message,
        variant: 'destructive',
      });
    }
  }, [searchAndLoadTransaction, toast]);

  const handleVehicleBlur = useCallback(async (vehNo: string) => {
    if (!vehNo || isRecordDisabled) return;
    const clean = vehNo.trim().toUpperCase();
    const matched = await linkVehicleIfPending(clean);
    if (matched) {
      toast({
        title: 'Pending Vehicle Loaded',
        description: `Vehicle ${clean} loaded for 2nd weight (Ticket #${matched.transactionNo}). Ready for scale capture.`,
      });
    }
  }, [linkVehicleIfPending, toast]);

  // Automated Get Weight (F3) + Multi-camera snapshot capture + FTP sync
  const handleGetWeightWithSnapshots = useCallback(async () => {
    if (isRecordDisabled) {
      toast({
        title: 'Record Locked',
        description: 'Both weighments are completed. Editing is disabled.',
        variant: 'destructive',
      });
      return;
    }
    // 1. Latch current scale weight into form state and auto-register pending vehicle
    const res = await handleGetWeight({ allowAdminOverride: isAdmin && adminEditMode });
    if (!res) return;

    // 2. Concurrently capture live frames from active ANPR and IP cameras
    try {
      setIsCapturingSnapshots(true);
      if (cameraPanelRef.current) {
        const capturedFrames = await cameraPanelRef.current.captureAllSnapshots({
          weight: currentWeight.weight,
          vehicleNo: formData.vehicleRegNo,
          transactionNo: formData.transactionNo,
        });

        if (capturedFrames && capturedFrames.length > 0) {
          const uploadRes = await api.uploadWeighbridgeSnapshots({
            transactionNo: formData.transactionNo,
            vehicleRegNo: formData.vehicleRegNo,
            weight: currentWeight.weight,
            images: capturedFrames,
          });

          if (uploadRes && uploadRes.snapshots && uploadRes.snapshots.length > 0) {
            addEvidenceItems(uploadRes.snapshots as any);
          }
        }
      }

      if (res?.isFirstWeight) {
        toast({
          title: '1st Weight Latched (F3)',
          description: `${currentWeight.weight.toLocaleString()} kg captured. Press Save (F2) to store vehicle in Pending queue.`,
        });
      } else {
        toast({
          title: '2nd Weight Latched (F3)',
          description: `${currentWeight.weight.toLocaleString()} kg captured. Net Weight: ${calculations.nettWeight.toLocaleString()} kg. Press Save (F2) or Save & Print (F4).`,
        });
      }
    } catch (err: any) {
      console.error('Camera capture error during Get Weight:', err);
      toast({
        title: 'Weight Latched (F3)',
        description: `${currentWeight.weight.toLocaleString()} kg recorded from live scale.`,
      });
    } finally {
      setIsCapturingSnapshots(false);
    }
  }, [currentWeight.weight, formData.transactionNo, formData.vehicleRegNo, handleGetWeight, addEvidenceItems, toast]);

  // Manual snapshot capture from Camera 1 / Camera 2 / Camera 3 or Snapshot slots
  const handleManualSnapshot = useCallback(async (angle: 'front' | 'side' | 'rear') => {
    try {
      const screenIdx = angle === 'front' ? 0 : (angle === 'side' ? 1 : 2);
      setActiveCameraIndex(screenIdx);
      if (cameraPanelRef.current) {
        const snap = await cameraPanelRef.current.captureSingleSnapshot(screenIdx, {
          weight: currentWeight.weight,
          vehicleNo: formData.vehicleRegNo,
          transactionNo: formData.transactionNo,
        });
        if (snap) {
          // Immediately show live captured frame in Active Snapshots
          addEvidenceItems([{
            id: `ev-live-${screenIdx}-${Date.now()}`,
            type: 'image',
            url: snap.dataUrl,
            angle: snap.angle,
            camId: snap.camId,
            camName: snap.camName,
            timestamp: new Date().toISOString(),
          }]);

          toast({
            title: `Camera ${screenIdx + 1} Snapshot Captured`,
            description: `${snap.camName} active vehicle snap updated.`,
          });

          // Upload snapshot in background to persist & sync FTP
          api.uploadWeighbridgeSnapshots({
            transactionNo: formData.transactionNo,
            vehicleRegNo: formData.vehicleRegNo,
            weight: currentWeight.weight,
            images: [snap],
          }).then((uploadRes) => {
            if (uploadRes && uploadRes.snapshots && uploadRes.snapshots.length > 0) {
              addEvidenceItems(uploadRes.snapshots as any);
            }
          }).catch(() => {});
          return;
        }
      }
      takeSnapshot(angle);
    } catch (e: any) {
      takeSnapshot(angle);
    }
  }, [currentWeight.weight, formData.transactionNo, formData.vehicleRegNo, addEvidenceItems, takeSnapshot, toast]);

  const handleCameraButtonClick = useCallback((camIdx: number) => {
    const angles: Array<'front' | 'side' | 'rear'> = ['front', 'side', 'rear'];
    handleManualSnapshot(angles[camIdx] || 'front');
  }, [handleManualSnapshot]);

  // Global Keyboard Shortcuts (F1–F7) with browser default override
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (saveSuccessPopup?.isOpen) {
        if (e.key === 'Enter') {
          e.preventDefault();
          confirmSaveSuccessPopup();
        }
        return;
      }

      // F1: New
      if (e.key === 'F1') {
        e.preventDefault();
        setIsPartyAutoPopulated(false);
        setIsCustomVehicleType(false);
        setIsCustomProduct(false);
        handleNew().then((newTx) => {
          toast({
            title: 'New Transaction (F1)',
            description: `Transaction #${newTx || formData.transactionNo} ready. All fields cleared.`,
          });
        });
      }
      // F2: Save
      else if (e.key === 'F2') {
        e.preventDefault();
        if (canOperateScale) handleSave({ allowAdminOverride: isAdmin && adminEditMode });
      }
      // F3: Get Weight + Camera Snapshots
      else if (e.key === 'F3') {
        e.preventDefault();
        if (canOperateScale) handleGetWeightWithSnapshots();
      }
      // F4: Save & Print
      else if (e.key === 'F4') {
        e.preventDefault();
        if (canOperateScale && canPrintSlip) handleSaveAndPrint({ allowAdminOverride: isAdmin && adminEditMode });
      }
      // F5: Print
      else if (e.key === 'F5') {
        e.preventDefault();
        if (canPrintSlip) handlePrintF5();
      }
      // F7: Close
      else if (e.key === 'F7') {
        e.preventDefault();
        handleClose();
        toast({ title: 'Terminal Cleared (F7)', description: 'Current inputs reset' });
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleNew, handleSave, handleGetWeightWithSnapshots, handleSaveAndPrint, handlePrintF5, handleClose, formData.transactionNo, toast, saveSuccessPopup, confirmSaveSuccessPopup]);

  const handleEmailSlip = (slip: WeighSlip) => {
    toast({
      title: 'E-Mail Dispatched',
      description: `Weigh slip ${slip.slipNumber} emailed to ${slip.partyName || 'Customer'} & Accounts`,
    });
  };

  return (
    <div className="space-y-4 font-sans select-none text-foreground">
      {/* 1. TOP HARDWARE & NAVIGATION RIBBON */}
      <header className="bg-card border border-border rounded-xl px-3 sm:px-4 py-2 shadow-xs flex flex-wrap lg:flex-nowrap items-center justify-between gap-2.5 min-h-[54px]">
        {/* Left: Weighment & Reports Buttons */}
        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          <button
            type="button"
            onClick={() => {}}
            className="px-3 py-1.5 rounded-lg bg-primary text-primary-foreground text-xs font-bold flex items-center gap-1.5 shadow-xs whitespace-nowrap"
            title="Weighment Terminal Active"
          >
            <Scale className="w-3.5 h-3.5 shrink-0" />
            <span>Weighment</span>
          </button>

          {canOpenReportsModal && (
            <button
              type="button"
              onClick={() => setIsReportsOpen(true)}
              className="px-2.5 sm:px-3 py-1.5 rounded-lg bg-muted/60 hover:bg-muted text-foreground border border-border text-xs font-semibold flex items-center gap-1.5 transition-colors shadow-2xs cursor-pointer whitespace-nowrap"
              title="View Daily Register & Reports"
            >
              <FileText className="w-3.5 h-3.5 text-blue-500 shrink-0" />
              <span>Reports</span>
            </button>
          )}
        </div>

        {/* Center: Digital Scale Weighment Capture Readout */}
        <div className="flex-1 min-w-0 flex items-center justify-center px-1">
          <IndustrialDigitalIndicator
            reading={currentWeight}
            mode="GROSS"
            digitsCount={6}
            isAdmin={isAdmin}
            isManual={currentWeight.source === 'admin_manual'}
            onManualWeightSet={(val) => {
              setManualWeight(val);
              toast({
                title: 'Manual Weight Applied',
                description: `${val.toLocaleString()} kg set on digital indicator by Admin.`,
              });
            }}
            onResetToLive={() => {
              clearManualWeight();
              toast({
                title: 'Live Scale Active',
                description: 'Reset to live USB indicator reading.',
              });
            }}
          />
        </div>

        {/* Right: Camera 1, Camera 2, Camera 3 Capture Buttons */}
        <div className="flex items-center gap-1.5 shrink-0 justify-end">
          {[0, 1, 2].map((camIdx) => {
            const isActiveCam = activeCameraIndex === camIdx;
            return (
              <button
                key={camIdx}
                type="button"
                onClick={() => handleCameraButtonClick(camIdx)}
                className={`px-2 sm:px-2.5 py-1.5 rounded-lg border text-xs font-semibold flex items-center gap-1 transition-all shadow-2xs cursor-pointer active:scale-95 whitespace-nowrap ${
                  isActiveCam
                    ? 'bg-primary text-primary-foreground border-primary'
                    : 'bg-muted/60 hover:bg-muted text-foreground border-border'
                }`}
                title={`Capture Active Snapshot from Camera ${camIdx + 1}`}
              >
                <Camera className={`w-3.5 h-3.5 shrink-0 ${isActiveCam ? 'text-primary-foreground' : 'text-emerald-500'}`} />
                <span>Camera {camIdx + 1}</span>
              </button>
            );
          })}
        </div>
      </header>

      {/* 2. MAIN WORKSTATION WORKSPACE */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3">
        {/* Left Section: Two-Column Form & Calculation Grid (LG+: 8 cols) */}
        <div className="lg:col-span-8 flex flex-col gap-3">
          {/* Upper Transaction Panel */}
          <div className="bg-card border border-border rounded-xl p-4 shadow-xs flex flex-col">
            {/* Transaction Navigator Bar: Transaction No / ◀ [ 001 ] ▶ */}
            <div className="flex flex-col items-center justify-center mb-4 pb-3 border-b border-border">
              <div className="flex items-center gap-2 mb-1.5 flex-wrap justify-center">
                <span className="text-xs font-bold text-muted-foreground uppercase tracking-wider">
                  Transaction No
                </span>
                {isAdmin && isLockedRecord && (
                  <span className="px-2 py-0.5 rounded bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-border text-[10px] font-mono font-bold uppercase tracking-wider">
                    {adminEditMode
                      ? 'Admin Edit Unlocked'
                      : `${isCompletedRecord ? 'Completed' : 'Historical'} · Locked`}
                  </span>
                )}
                {isAdmin && isLockedRecord && (
                  <button
                    type="button"
                    onClick={() => {
                      const next = !adminEditMode;
                      setAdminEditMode(next);
                      toast({
                        title: next ? 'Admin Edit Unlocked' : 'Record Re-Locked',
                        description: next
                          ? 'You can now modify this completed/historical record and save changes.'
                          : 'Record editing has been locked again.',
                      });
                    }}
                    className={`px-2 py-0.5 rounded text-[10px] font-bold flex items-center gap-1 transition-all cursor-pointer border ${
                      adminEditMode
                        ? 'bg-amber-500 text-slate-950 border-amber-400'
                        : 'bg-primary/10 hover:bg-primary/20 text-primary border-primary/30'
                    }`}
                  >
                    <Edit3 className="w-3 h-3" />
                    <span>{adminEditMode ? 'Lock Record' : 'Edit Record (Admin)'}</span>
                  </button>
                )}
              </div>
              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => navigateTransaction('prev')}
                  className="w-10 h-9 rounded-lg bg-primary/10 hover:bg-primary/20 text-primary border border-primary/20 font-black text-sm flex items-center justify-center shadow-2xs transition-all active:scale-95 cursor-pointer"
                  title="Previous Transaction (◀)"
                >
                  <ChevronLeft className="w-5 h-5" />
                </button>
                <input
                  type="text"
                  inputMode="numeric"
                  value={formData.transactionNo || ''}
                  onChange={(e) => {
                    txEditedRef.current = true;
                    const raw = e.target.value.replace(/[^0-9]/g, '');
                    const val = raw === '' ? 0 : parseInt(raw, 10);
                    updateFormField('transactionNo', isNaN(val) ? 0 : val);
                  }}
                  onBlur={() => {
                    if (txEditedRef.current && formData.transactionNo) {
                      txEditedRef.current = false;
                      handleSearchTx(formData.transactionNo);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      txEditedRef.current = false;
                      handleSearchTx(formData.transactionNo);
                    }
                  }}
                  placeholder="1"
                  className="w-32 py-1.5 px-3 bg-background border-2 border-primary/40 focus:border-primary rounded-lg text-center font-mono font-black text-2xl text-primary shadow-2xs focus:outline-none focus:ring-2 focus:ring-primary/20 [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                  title="Transaction Number: Type number and press Enter or tab out to search"
                />
                <button
                  type="button"
                  onClick={() => navigateTransaction('next')}
                  className="w-10 h-9 rounded-lg bg-primary/10 hover:bg-primary/20 text-primary border border-primary/20 font-black text-sm flex items-center justify-center shadow-2xs transition-all active:scale-95 cursor-pointer"
                  title="Next Transaction (▶)"
                >
                  <ChevronRight className="w-5 h-5" />
                </button>
              </div>
            </div>

            {/* 2-Column Form Fields (Exactly 8 rows per column matching reference layout) */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-2.5 text-xs">
              {/* Column 1 (Left - 8 rows) */}
              <div className="space-y-2.5">
                {/* 1. Vehicle No * */}
                <div className="flex items-center gap-2">
                  <div className="w-28 flex flex-col">
                    <label className="font-bold text-destructive whitespace-nowrap">
                      Vehicle No *
                    </label>
                  </div>
                  <div className="flex-1 relative flex items-center">
                    <input
                      type="text"
                      disabled={isRecordDisabled}
                      value={formData.vehicleRegNo}
                      onChange={(e) => {
                        const val = e.target.value.toUpperCase();
                        updateFormField('vehicleRegNo', val);
                      }}
                      onBlur={() => handleVehicleBlur(formData.vehicleRegNo)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleVehicleBlur(formData.vehicleRegNo);
                        }
                      }}
                      placeholder={latestGateVehicle?.vehicleRegNo ? 'e.g. TG 15 T 4448' : 'Waiting for Vehicle'}
                      className="w-full px-2.5 py-1.5 bg-background border border-input rounded-md text-foreground font-mono font-bold uppercase focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary transition-all text-xs disabled:bg-muted/70 disabled:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-75"
                    />
                  </div>
                </div>

                {/* 2. Vehicle Type Dropdown / Input (Type/List toggle visible to Admin only) */}
                <div className="flex items-center gap-2">
                  <label className="w-28 font-semibold text-foreground whitespace-nowrap flex items-center justify-between pr-1">
                    <span>Vehicle Type</span>
                    {isAdmin && !isRecordDisabled && (
                      <button
                        type="button"
                        onClick={() => setIsCustomVehicleType(!isCustomVehicleType)}
                        title={isCustomVehicleType ? "Select from Vehicle Types Dropdown" : "Type custom vehicle type"}
                        className="text-[10px] text-primary hover:underline font-normal cursor-pointer flex items-center gap-0.5"
                      >
                        {isCustomVehicleType ? <ListIcon className="w-2.5 h-2.5" /> : <Edit3 className="w-2.5 h-2.5" />}
                        <span>{isCustomVehicleType ? 'List' : 'Type'}</span>
                      </button>
                    )}
                  </label>
                  {isAdmin && isCustomVehicleType && !isRecordDisabled ? (
                    <div className="flex-1 flex items-center gap-1">
                      <input
                        type="text"
                        disabled={isRecordDisabled}
                        value={formData.vehicleType || ''}
                        onChange={(e) => updateFormField('vehicleType', e.target.value)}
                        placeholder="Enter custom vehicle type..."
                        className="flex-1 px-2.5 py-1.5 bg-background border border-input rounded-md text-foreground font-medium focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary transition-all text-xs disabled:bg-muted/70 disabled:text-muted-foreground disabled:cursor-not-allowed"
                        autoFocus
                      />
                      <button
                        type="button"
                        onClick={() => setIsCustomVehicleType(false)}
                        className="px-2 py-1.5 bg-muted hover:bg-accent text-foreground text-[11px] font-semibold rounded-md border border-border cursor-pointer transition-colors"
                        title="Back to Vehicle Type Dropdown List"
                      >
                        List
                      </button>
                    </div>
                  ) : (
                    <div className="flex-1 flex items-center gap-1">
                      <select
                        disabled={isRecordDisabled}
                        value={formData.vehicleType || ''}
                        onChange={(e) => {
                          if (isAdmin && e.target.value === '__OTHER_VEHICLE_TYPE__') {
                            setIsCustomVehicleType(true);
                          } else {
                            updateFormField('vehicleType', e.target.value);
                          }
                        }}
                        className="flex-1 px-2.5 py-1.5 bg-background border border-input rounded-md text-foreground font-medium focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary transition-all cursor-pointer text-xs disabled:bg-muted/70 disabled:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-75"
                      >
                        <option value="">Select Vehicle Type</option>
                        {formData.vehicleType && !VEHICLE_TYPES.includes(formData.vehicleType) && (
                          <option value={formData.vehicleType}>{formData.vehicleType}</option>
                        )}
                        {VEHICLE_TYPES.map((vt) => (
                          <option key={vt} value={vt}>
                            {vt}
                          </option>
                        ))}
                        {isAdmin && !isRecordDisabled && (
                          <option value="__OTHER_VEHICLE_TYPE__">+ Other / Custom Vehicle Type...</option>
                        )}
                      </select>
                      {isAdmin && !isRecordDisabled && (
                        <button
                          type="button"
                          onClick={() => setIsCustomVehicleType(true)}
                          className="p-1.5 bg-muted hover:bg-accent text-muted-foreground hover:text-foreground rounded-md border border-border cursor-pointer transition-colors"
                          title="Type custom vehicle type"
                        >
                          <Edit3 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {/* 3. Party Name * (Free Text with Smart Suggestion & Auto-Populate for Existing Parties) */}
                <div className="flex items-center gap-2">
                  <label className="w-28 font-bold text-destructive whitespace-nowrap flex items-center justify-between pr-1">
                    <span>Party Name *</span>
                    {isPartyAutoPopulated && (
                      <span className="text-[9px] bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-400 px-1 py-0.5 rounded font-mono font-bold" title="Auto-populated from existing party profile">
                        Auto
                      </span>
                    )}
                  </label>
                  <div className="flex-1 relative">
                    <input
                      type="text"
                      disabled={isRecordDisabled}
                      autoComplete="off"
                      value={formData.partyName}
                      onFocus={() => {
                        if (isRecordDisabled) return;
                        setIsPartyInputFocused(true);
                        setHighlightedPartyIdx(0);
                      }}
                      onChange={(e) => {
                        if (isRecordDisabled) return;
                        const newName = e.target.value;
                        updateFormField('partyName', newName);
                        setIsPartyInputFocused(true);
                        setHighlightedPartyIdx(0);
                        if (newName.trim()) {
                          const populated = applyPartyDetails(newName);
                          setIsPartyAutoPopulated(populated);
                        } else {
                          setIsPartyAutoPopulated(false);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (isRecordDisabled) return;
                        const showList = isPartyInputFocused && partySuggestions.length > 0;
                        if (!showList) return;
                        if (e.key === 'ArrowDown') {
                          e.preventDefault();
                          setHighlightedPartyIdx((prev) => (prev + 1) % partySuggestions.length);
                        } else if (e.key === 'ArrowUp') {
                          e.preventDefault();
                          setHighlightedPartyIdx((prev) => (prev - 1 + partySuggestions.length) % partySuggestions.length);
                        } else if (e.key === 'Enter') {
                          const selected = partySuggestions[highlightedPartyIdx];
                          if (selected) {
                            e.preventDefault();
                            applyPartyDetails(selected);
                            setIsPartyAutoPopulated(true);
                            setIsPartyInputFocused(false);
                          }
                        } else if (e.key === 'Escape') {
                          setIsPartyInputFocused(false);
                        }
                      }}
                      onBlur={(e) => {
                        setIsPartyInputFocused(false);
                        if (isRecordDisabled) return;
                        const val = e.target.value.trim();
                        if (val) {
                          const populated = applyPartyDetails(val);
                          if (populated) {
                            setIsPartyAutoPopulated(true);
                          }
                        }
                      }}
                      placeholder="Enter Party Name..."
                      className="w-full px-2.5 py-1.5 bg-background border border-input rounded-md text-foreground font-medium focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary transition-all text-xs disabled:bg-muted/70 disabled:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-75"
                    />
                    {!isRecordDisabled && isPartyInputFocused && partySuggestions.length > 0 && !(
                      partySuggestions.length === 1 &&
                      (partySuggestions[0].partyName || partySuggestions[0].party_name || '').trim().toLowerCase() === (formData.partyName || '').trim().toLowerCase()
                    ) && (
                      <div className="absolute z-50 left-0 right-0 top-full mt-1 bg-popover border border-border rounded-lg shadow-lg overflow-hidden max-h-48 overflow-y-auto">
                        {partySuggestions.map((p, idx) => {
                          const pName = (p.partyName || p.party_name || '').trim();
                          const sub = [p.locationName || p.location_name, p.village, p.mobileNo || p.mobile_no].filter(Boolean).join(' · ');
                          return (
                            <button
                              key={`${pName}-${idx}`}
                              type="button"
                              onMouseDown={(e) => {
                                e.preventDefault();
                                applyPartyDetails(p);
                                setIsPartyAutoPopulated(true);
                                setIsPartyInputFocused(false);
                              }}
                              className={`w-full text-left px-3 py-1.5 text-xs transition-colors flex flex-col border-b border-border/50 last:border-b-0 cursor-pointer ${
                                idx === highlightedPartyIdx ? 'bg-accent text-accent-foreground' : 'hover:bg-muted/70'
                              }`}
                            >
                              <span className="font-semibold text-foreground">{pName}</span>
                              {sub && <span className="text-[10px] text-muted-foreground truncate">{sub}</span>}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>

                {/* 4. Product Dropdown / Input (Type/List toggle visible to Admin only) */}
                <div className="flex items-center gap-2">
                  <label className="w-28 font-semibold text-foreground whitespace-nowrap flex items-center justify-between pr-1">
                    <span>Product</span>
                    {isAdmin && !isRecordDisabled && (
                      <button
                        type="button"
                        onClick={() => setIsCustomProduct(!isCustomProduct)}
                        title={isCustomProduct ? "Select from Product Catalog Dropdown" : "Type custom product name"}
                        className="text-[10px] text-primary hover:underline font-normal cursor-pointer flex items-center gap-0.5"
                      >
                        {isCustomProduct ? <ListIcon className="w-2.5 h-2.5" /> : <Edit3 className="w-2.5 h-2.5" />}
                        <span>{isCustomProduct ? 'List' : 'Type'}</span>
                      </button>
                    )}
                  </label>
                  {isAdmin && isCustomProduct && !isRecordDisabled ? (
                    <div className="flex-1 flex items-center gap-1">
                      <input
                        type="text"
                        disabled={isRecordDisabled}
                        value={formData.product}
                        onChange={(e) => updateFormField('product', e.target.value)}
                        placeholder="Enter custom product name..."
                        className="flex-1 px-2.5 py-1.5 bg-background border border-input rounded-md text-foreground font-medium focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary transition-all text-xs disabled:bg-muted/70 disabled:text-muted-foreground disabled:cursor-not-allowed"
                        autoFocus
                      />
                      <button
                        type="button"
                        onClick={() => setIsCustomProduct(false)}
                        className="px-2 py-1.5 bg-muted hover:bg-accent text-foreground text-[11px] font-semibold rounded-md border border-border cursor-pointer transition-colors"
                        title="Back to Product Dropdown List"
                      >
                        List
                      </button>
                    </div>
                  ) : (
                    <div className="flex-1 flex items-center gap-1">
                      <select
                        disabled={isRecordDisabled}
                        value={formData.product || ''}
                        onChange={(e) => {
                          if (isAdmin && e.target.value === '__OTHER_CUSTOM__') {
                            setIsCustomProduct(true);
                          } else {
                            updateFormField('product', e.target.value);
                          }
                        }}
                        className="flex-1 px-2.5 py-1.5 bg-background border border-input rounded-md text-foreground font-medium focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary transition-all cursor-pointer text-xs disabled:bg-muted/70 disabled:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-75"
                      >
                        <option value="">Select Product</option>
                        {formData.product && !COTTON_PRODUCTS.includes(formData.product) && (
                          <option value={formData.product}>{formData.product}</option>
                        )}
                        {COTTON_PRODUCTS.map((prod) => (
                          <option key={prod} value={prod}>
                            {prod}
                          </option>
                        ))}
                        {isAdmin && !isRecordDisabled && (
                          <option value="__OTHER_CUSTOM__">+ Other / Custom Product...</option>
                        )}
                      </select>
                      {isAdmin && !isRecordDisabled && (
                        <button
                          type="button"
                          onClick={() => setIsCustomProduct(true)}
                          className="p-1.5 bg-muted hover:bg-accent text-muted-foreground hover:text-foreground rounded-md border border-border cursor-pointer transition-colors"
                          title="Type custom product name"
                        >
                          <Edit3 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {/* 5. Status (Inward vs Outward) */}
                <div className="flex items-center gap-2">
                  <label className="w-28 font-semibold text-foreground whitespace-nowrap">
                    Status
                  </label>
                  <div className="flex-1">
                    <select
                      disabled={isRecordDisabled}
                      value={formData.status || 'Inward'}
                      onChange={(e) => {
                        const newStatus = e.target.value;
                        updateFormField('status', newStatus);
                        toast({
                          title: `Status: ${newStatus}`,
                          description: newStatus === 'Inward'
                            ? 'Inward: Farmer/Cultivator produce arrival (1st Wt = Gross, 2nd Wt = Tare)'
                            : 'Outward: Factory product dispatch (1st Wt = Tare, 2nd Wt = Gross)',
                        });
                      }}
                      className="w-full px-2.5 py-1.5 bg-background border border-input rounded-md text-foreground font-bold focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary transition-all cursor-pointer text-xs disabled:bg-muted/70 disabled:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-75"
                    >
                      <option value="Inward">Inward (Farmer Produce)</option>
                      <option value="Outward">Outward (Factory Dispatch)</option>
                      {isRecordDisabled && (
                        <option value="completed">{isAdmin ? 'Completed (Locked)' : 'Completed'}</option>
                      )}
                    </select>
                  </div>
                </div>

                {/* 6. LocationName */}
                <div className="flex items-center gap-2">
                  <label className="w-28 font-semibold text-foreground whitespace-nowrap">
                    LocationName
                  </label>
                  <input
                    type="text"
                    disabled={isRecordDisabled}
                    value={formData.locationName || ''}
                    onChange={(e) => updateFormField('locationName', e.target.value)}
                    className="flex-1 px-2.5 py-1.5 bg-background border border-input rounded-md text-foreground font-medium focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary transition-all disabled:bg-muted/70 disabled:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-75"
                  />
                </div>

                {/* 7. CultivatorName */}
                <div className="flex items-center gap-2">
                  <label className="w-28 font-semibold text-foreground whitespace-nowrap">
                    CultivatorName
                  </label>
                  <input
                    type="text"
                    disabled={isRecordDisabled}
                    value={formData.cultivatorName}
                    onChange={(e) => updateFormField('cultivatorName', e.target.value)}
                    className="flex-1 px-2.5 py-1.5 bg-background border border-input rounded-md text-foreground font-medium focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary transition-all disabled:bg-muted/70 disabled:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-75"
                  />
                </div>

                {/* 8. LoadSlipNo */}
                <div className="flex items-center gap-2">
                  <label className="w-28 font-semibold text-foreground whitespace-nowrap">
                    LoadSlipNo
                  </label>
                  <input
                    type="text"
                    disabled={isRecordDisabled}
                    value={formData.loadSlipNo}
                    onChange={(e) => updateFormField('loadSlipNo', e.target.value)}
                    className="flex-1 px-2.5 py-1.5 bg-background border border-input rounded-md text-foreground font-medium focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary transition-all disabled:bg-muted/70 disabled:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-75"
                  />
                </div>

                {/* 9. BagsBales */}
                <div className="flex items-center gap-2">
                  <label className="w-28 font-semibold text-foreground whitespace-nowrap">
                    BagsBales
                  </label>
                  <input
                    type="text"
                    disabled={isRecordDisabled}
                    value={formData.bagsBales}
                    onChange={(e) => updateFormField('bagsBales', e.target.value)}
                    className="flex-1 px-2.5 py-1.5 bg-background border border-input rounded-md text-foreground font-medium focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary transition-all disabled:bg-muted/70 disabled:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-75"
                  />
                </div>
              </div>

              {/* Column 2 (Right - 9 rows) */}
              <div className="space-y-2.5">
                {/* 1. Charges */}
                <div className="flex items-center gap-2">
                  <label className="w-28 font-semibold text-foreground whitespace-nowrap">
                    Charges
                  </label>
                  <input
                    type="text"
                    inputMode="decimal"
                    disabled={isRecordDisabled}
                    value={formData.charges || ''}
                    onChange={(e) => {
                      const val = e.target.value.replace(/[^0-9.]/g, '');
                      updateFormField('charges', val === '' ? 0 : parseFloat(val) || 0);
                    }}
                    placeholder="0"
                    className="flex-1 px-2.5 py-1.5 bg-background border border-input rounded-md font-mono text-foreground focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none disabled:bg-muted/70 disabled:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-75"
                  />
                </div>

                {/* 2. Rate (Manual entry, NO up/down spinner arrows) */}
                <div className="flex items-center gap-2">
                  <label className="w-28 font-semibold text-foreground whitespace-nowrap">
                    Rate
                  </label>
                  <input
                    type="text"
                    inputMode="decimal"
                    disabled={isRecordDisabled}
                    value={formData.rate || ''}
                    onChange={(e) => {
                      const val = e.target.value.replace(/[^0-9.]/g, '');
                      updateFormField('rate', val === '' ? 0 : parseFloat(val) || 0);
                    }}
                    placeholder="0"
                    className="flex-1 px-2.5 py-1.5 bg-background border border-input rounded-md font-mono text-foreground focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none disabled:bg-muted/70 disabled:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-75"
                  />
                </div>

                {/* 3. Moisture (Manual entry, NO up/down spinner arrows) */}
                <div className="flex items-center gap-2">
                  <label className="w-28 font-semibold text-foreground whitespace-nowrap">
                    Moisture
                  </label>
                  <input
                    type="text"
                    inputMode="decimal"
                    disabled={isRecordDisabled}
                    value={formData.moisture || ''}
                    onChange={(e) => {
                      const val = e.target.value.replace(/[^0-9.]/g, '');
                      updateFormField('moisture', val === '' ? 0 : parseFloat(val) || 0);
                    }}
                    placeholder="0"
                    className="flex-1 px-2.5 py-1.5 bg-background border border-input rounded-md font-mono text-foreground focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none disabled:bg-muted/70 disabled:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-75"
                  />
                </div>

                {/* 4. Quality (Grade A, B, C, D) */}
                <div className="flex items-center gap-2">
                  <label className="w-28 font-semibold text-foreground whitespace-nowrap">
                    Quality
                  </label>
                  <div className="flex-1">
                    <select
                      disabled={isRecordDisabled}
                      value={formData.quality || ''}
                      onChange={(e) => updateFormField('quality', e.target.value)}
                      className="w-full px-2.5 py-1.5 bg-background border border-input rounded-md text-foreground font-medium focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary transition-all cursor-pointer text-xs disabled:bg-muted/70 disabled:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-75"
                    >
                      <option value="">Select Quality</option>
                      {formData.quality && !QUALITY_GRADES.includes(formData.quality) && (
                        <option value={formData.quality}>{formData.quality}</option>
                      )}
                      {QUALITY_GRADES.map((grade) => (
                        <option key={grade} value={grade}>
                          {grade}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {/* 5. ChessNo */}
                <div className="flex items-center gap-2">
                  <label className="w-28 font-semibold text-foreground whitespace-nowrap">
                    ChessNo
                  </label>
                  <input
                    type="text"
                    disabled={isRecordDisabled}
                    value={formData.chessNo}
                    onChange={(e) => updateFormField('chessNo', e.target.value)}
                    className="flex-1 px-2.5 py-1.5 bg-background border border-input rounded-md text-foreground font-medium focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary transition-all disabled:bg-muted/70 disabled:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-75"
                  />
                </div>

                {/* 6. ChessName */}
                <div className="flex items-center gap-2">
                  <label className="w-28 font-semibold text-foreground whitespace-nowrap">
                    ChessName
                  </label>
                  <input
                    type="text"
                    disabled={isRecordDisabled}
                    value={formData.chessName}
                    onChange={(e) => updateFormField('chessName', e.target.value)}
                    className="flex-1 px-2.5 py-1.5 bg-background border border-input rounded-md text-foreground font-medium focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary transition-all disabled:bg-muted/70 disabled:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-75"
                  />
                </div>

                {/* 7. ChessAmount */}
                <div className="flex items-center gap-2">
                  <label className="w-28 font-semibold text-foreground whitespace-nowrap">
                    ChessAmount
                  </label>
                  <input
                    type="text"
                    inputMode="decimal"
                    disabled={isRecordDisabled}
                    value={formData.chessAmount || ''}
                    onChange={(e) => {
                      const val = e.target.value.replace(/[^0-9.]/g, '');
                      updateFormField('chessAmount', val === '' ? 0 : parseFloat(val) || 0);
                    }}
                    placeholder="0"
                    className="flex-1 px-2.5 py-1.5 bg-background border border-input rounded-md font-mono text-foreground focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none disabled:bg-muted/70 disabled:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-75"
                  />
                </div>

                {/* 8. Village */}
                <div className="flex items-center gap-2">
                  <label className="w-28 font-semibold text-foreground whitespace-nowrap">
                    Village
                  </label>
                  <input
                    type="text"
                    disabled={isRecordDisabled}
                    value={formData.village}
                    onChange={(e) => updateFormField('village', e.target.value)}
                    className="flex-1 px-2.5 py-1.5 bg-background border border-input rounded-md text-foreground font-medium focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary transition-all disabled:bg-muted/70 disabled:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-75"
                  />
                </div>

                {/* 9. MobileNo */}
                <div className="flex items-center gap-2">
                  <label className="w-28 font-semibold text-foreground whitespace-nowrap">
                    MobileNo
                  </label>
                  <input
                    type="text"
                    disabled={isRecordDisabled}
                    value={formData.mobileNo}
                    onChange={(e) => updateFormField('mobileNo', e.target.value)}
                    className="flex-1 px-2.5 py-1.5 bg-background border border-input rounded-md font-mono text-foreground focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary transition-all disabled:bg-muted/70 disabled:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-75"
                  />
                </div>
              </div>
            </div>
          </div>

          {/* Lower Dual-Weighment & Calculation Matrix */}
          <div className="bg-card border border-border rounded-xl p-4 shadow-xs">
            {/* Header: Weighbridge Mode & Admin Controls */}
            <div className="flex items-center justify-between border-b border-border pb-2.5 mb-3">
              <div className="flex items-center gap-2">
                <span className="font-bold text-xs uppercase tracking-wide text-foreground">
                  Dual-Weighment & Commercial Matrix
                </span>
                {isAdmin && isRecordDisabled ? (
                  <span className="text-[10px] bg-slate-500/15 border border-slate-500/30 text-slate-600 dark:text-slate-300 px-2 py-0.5 rounded font-mono font-bold">
                    Completed · Locked (Read-Only)
                  </span>
                ) : !isAdmin && (
                  <span className="text-[10px] bg-sky-500/10 border border-sky-500/30 text-sky-600 dark:text-sky-400 px-2 py-0.5 rounded font-mono font-bold flex items-center gap-1" title="Weighbridge scale connected via USB. Weights captured directly from indicator.">
                    <Scale className="w-3 h-3 text-sky-500" />
                    <span>Scale Direct Capture</span>
                  </span>
                )}
              </div>

              {isAdmin && (
                <div className="flex items-center gap-2">
                  <span className="text-[11px] text-muted-foreground font-medium">Admin Option:</span>
                  <button
                    type="button"
                    onClick={() => {
                      const next = !adminEditMode;
                      setAdminEditMode(next);
                      toast({
                        title: next ? 'Admin Edit Mode: ON' : 'Scale Lock: Active',
                        description: next
                          ? 'Manual editing unlocked for weights and completed/historical records.'
                          : 'Weights and completed records locked.',
                      });
                    }}
                    className={`px-2.5 py-1 rounded-md text-[11px] font-bold flex items-center gap-1.5 transition-all cursor-pointer ${
                      adminEditMode
                        ? 'bg-amber-500 text-slate-950 ring-2 ring-amber-400 shadow-xs'
                        : 'bg-muted hover:bg-accent text-foreground border border-border'
                    }`}
                    title="Admin: Toggle manual & historical record edit access"
                  >
                    <Edit3 className="w-3 h-3" />
                    <span>{adminEditMode ? 'Admin Edit: ON' : 'Admin Edit: OFF'}</span>
                  </button>
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-2.5 text-xs">
              {/* Row 1: 1st Weight | Date Time */}
              <div className="flex items-center gap-2">
                <label className="w-28 font-semibold text-foreground whitespace-nowrap flex items-center justify-between pr-1">
                  <span>1st Wt {formData.status === 'Outward' ? '(Tare)' : '(Gross)'}</span>
                  {isAdmin && adminEditMode && !isRecordDisabled ? (
                    <span className="text-[9px] bg-amber-500 text-slate-950 px-1 py-0.5 rounded font-mono font-bold">
                      Admin Edit
                    </span>
                  ) : (
                    <span className="text-[9px] bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 px-1 py-0.5 rounded font-mono font-bold">
                      {isRecordDisabled ? 'Locked' : 'Scale Direct'}
                    </span>
                  )}
                </label>
                <input
                  type="text"
                  inputMode="decimal"
                  disabled={isRecordDisabled}
                  readOnly={isRecordDisabled || !(isAdmin && adminEditMode)}
                  value={formData.firstWeight !== null && formData.firstWeight !== undefined ? `${formData.firstWeight}` : ''}
                  onChange={(e) => {
                    if (isRecordDisabled) return;
                    const raw = e.target.value.replace(/[^0-9.]/g, '');
                    const num = raw === '' ? null : parseFloat(raw);
                    const { dateStr, timeStr } = getCurrentDateTimeStamp();
                    setFormData((prev) => ({
                      ...prev,
                      firstWeight: num,
                      firstWeightDate: num !== null ? (prev.firstWeightDate || dateStr) : prev.firstWeightDate,
                      firstWeightTime: num !== null ? (prev.firstWeightTime || timeStr) : prev.firstWeightTime,
                    }));
                  }}
                  placeholder="0"
                  className={`flex-1 px-2.5 py-1.5 border rounded-md font-mono font-bold text-foreground focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none disabled:bg-muted/70 disabled:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-75 ${
                    (isAdmin && adminEditMode && !isRecordDisabled)
                      ? 'bg-amber-50 dark:bg-amber-950/30 border-amber-500 text-amber-900 dark:text-amber-200'
                      : 'bg-muted/70 border-muted-foreground/30 cursor-not-allowed text-foreground'
                  }`}
                />
              </div>
              <div className="flex items-center gap-2">
                <label className="w-24 font-semibold text-foreground whitespace-nowrap flex items-center justify-between pr-1">
                  <span>Date Time</span>
                  <button
                    type="button"
                    disabled={isRecordDisabled}
                    onClick={() => {
                      const { dateStr, timeStr } = getCurrentDateTimeStamp();
                      setFormData((prev) => ({
                        ...prev,
                        firstWeightDate: dateStr,
                        firstWeightTime: timeStr,
                      }));
                      toast({
                        title: '1st Wt Timestamp Latched',
                        description: `${dateStr} ${timeStr}`,
                      });
                    }}
                    title="Stamp current Date & Time (DD-MM-YYYY HH:MM:SS) for 1st Weight"
                    className="text-muted-foreground hover:text-primary transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <Clock className="w-3.5 h-3.5" />
                  </button>
                </label>
                <div className="flex-1 grid grid-cols-2 gap-2">
                  <input
                    type="text"
                    disabled={isRecordDisabled}
                    value={formData.firstWeightDate || ''}
                    onChange={(e) => updateFormField('firstWeightDate', e.target.value)}
                    placeholder="DD-MM-YYYY"
                    className="px-2.5 py-1.5 bg-background border border-input rounded-md font-mono text-center text-foreground focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary disabled:bg-muted/70 disabled:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-75"
                  />
                  <input
                    type="text"
                    disabled={isRecordDisabled}
                    value={formData.firstWeightTime || ''}
                    onChange={(e) => updateFormField('firstWeightTime', e.target.value)}
                    placeholder="HH:MM:SS"
                    className="px-2.5 py-1.5 bg-background border border-input rounded-md font-mono text-center text-foreground focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary disabled:bg-muted/70 disabled:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-75"
                  />
                </div>
              </div>

              {/* Row 2: 2nd Weight | Date Time */}
              <div className="flex items-center gap-2">
                <label className="w-28 font-semibold text-foreground whitespace-nowrap flex items-center justify-between pr-1">
                  <span>2nd Wt {formData.status === 'Outward' ? '(Gross)' : '(Tare)'}</span>
                  {isAdmin && adminEditMode && !isRecordDisabled ? (
                    <span className="text-[9px] bg-amber-500 text-slate-950 px-1 py-0.5 rounded font-mono font-bold">
                      Admin Edit
                    </span>
                  ) : (
                    <span className="text-[9px] bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 px-1 py-0.5 rounded font-mono font-bold">
                      {isRecordDisabled ? 'Locked' : 'Scale Direct'}
                    </span>
                  )}
                </label>
                <input
                  type="text"
                  inputMode="decimal"
                  disabled={isRecordDisabled}
                  readOnly={isRecordDisabled || !(isAdmin && adminEditMode)}
                  value={formData.secondWeight !== null && formData.secondWeight !== undefined ? `${formData.secondWeight}` : ''}
                  onChange={(e) => {
                    if (isRecordDisabled) return;
                    const raw = e.target.value.replace(/[^0-9.]/g, '');
                    const num = raw === '' ? null : parseFloat(raw);
                    const { dateStr, timeStr } = getCurrentDateTimeStamp();
                    setFormData((prev) => ({
                      ...prev,
                      secondWeight: num,
                      secondWeightDate: num !== null ? (prev.secondWeightDate || dateStr) : prev.secondWeightDate,
                      secondWeightTime: num !== null ? (prev.secondWeightTime || timeStr) : prev.secondWeightTime,
                    }));
                  }}
                  placeholder="0"
                  className={`flex-1 px-2.5 py-1.5 border rounded-md font-mono font-bold text-foreground focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none disabled:bg-muted/70 disabled:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-75 ${
                    (isAdmin && adminEditMode && !isRecordDisabled)
                      ? 'bg-amber-50 dark:bg-amber-950/30 border-amber-500 text-amber-900 dark:text-amber-200'
                      : 'bg-muted/70 border-muted-foreground/30 cursor-not-allowed text-foreground'
                  }`}
                />
              </div>
              <div className="flex items-center gap-2">
                <label className="w-24 font-semibold text-foreground whitespace-nowrap flex items-center justify-between pr-1">
                  <span>Date Time</span>
                  <button
                    type="button"
                    disabled={isRecordDisabled}
                    onClick={() => {
                      const { dateStr, timeStr } = getCurrentDateTimeStamp();
                      setFormData((prev) => ({
                        ...prev,
                        secondWeightDate: dateStr,
                        secondWeightTime: timeStr,
                      }));
                      toast({
                        title: '2nd Wt Timestamp Latched',
                        description: `${dateStr} ${timeStr}`,
                      });
                    }}
                    title="Stamp current Date & Time (DD-MM-YYYY HH:MM:SS) for 2nd Weight"
                    className="text-muted-foreground hover:text-primary transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <Clock className="w-3.5 h-3.5" />
                  </button>
                </label>
                <div className="flex-1 grid grid-cols-2 gap-2">
                  <input
                    type="text"
                    disabled={isRecordDisabled}
                    value={formData.secondWeightDate || ''}
                    onChange={(e) => updateFormField('secondWeightDate', e.target.value)}
                    placeholder="DD-MM-YYYY"
                    className="px-2.5 py-1.5 bg-background border border-input rounded-md font-mono text-center text-foreground focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary disabled:bg-muted/70 disabled:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-75"
                  />
                  <input
                    type="text"
                    disabled={isRecordDisabled}
                    value={formData.secondWeightTime || ''}
                    onChange={(e) => updateFormField('secondWeightTime', e.target.value)}
                    placeholder="HH:MM:SS"
                    className="px-2.5 py-1.5 bg-background border border-input rounded-md font-mono text-center text-foreground focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary disabled:bg-muted/70 disabled:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-75"
                  />
                </div>
              </div>

              {/* Row 3: Nett Weight | Final Rate */}
              <div className="flex items-center gap-2">
                <label className="w-24 font-semibold text-foreground whitespace-nowrap">
                  Nett Weight
                </label>
                <input
                  type="text"
                  readOnly
                  value={calculations.nettWeight > 0 ? `${calculations.nettWeight}` : ''}
                  className="flex-1 px-2.5 py-1.5 bg-muted/60 border border-border rounded-md font-mono font-bold text-foreground"
                />
              </div>
              <div className="flex items-center gap-2">
                <label className="w-24 font-semibold text-foreground whitespace-nowrap">
                  Final Rate
                </label>
                <input
                  type="text"
                  readOnly
                  value={calculations.finalRate > 0 ? `${calculations.finalRate}` : ''}
                  className="flex-1 px-2.5 py-1.5 bg-muted/60 border border-border rounded-md font-mono font-bold text-foreground"
                />
              </div>

              {/* Row 4: Final Weight (Shaded) | Total Amount (Shaded) */}
              <div className="flex items-center gap-2">
                <label className="w-24 font-semibold text-foreground whitespace-nowrap">
                  Final Weight
                </label>
                <input
                  type="text"
                  readOnly
                  value={calculations.finalWeight > 0 ? `${calculations.finalWeight}` : ''}
                  className="flex-1 px-2.5 py-1.5 bg-muted border border-border rounded-md font-mono font-extrabold text-foreground"
                />
              </div>
              <div className="flex items-center gap-2">
                <label className="w-24 font-semibold text-foreground whitespace-nowrap">
                  Total Amount
                </label>
                <input
                  type="text"
                  readOnly
                  value={calculations.totalAmount > 0 ? `${calculations.totalAmount.toLocaleString()}` : ''}
                  className="flex-1 px-2.5 py-1.5 bg-muted border border-border rounded-md font-mono font-extrabold text-primary"
                />
              </div>
            </div>
          </div>
        </div>

        {/* Right Section: Active Camera Snapshots + Pending Vehicles List (LG+: 4 cols) */}
        <div className="lg:col-span-4 flex flex-col gap-3">
          <DualCameraFeedPanel
            ref={cameraPanelRef}
            snapshotsOnly
            evidenceList={evidenceList}
            onTakeSnapshot={handleManualSnapshot}
            onPlateDetected={(plate) => {
              if (!isRecordDisabled) {
                updateFormField('vehicleRegNo', plate);
              }
            }}
            currentWeight={currentWeight.weight}
            vehicleRegNo={formData.vehicleRegNo}
            transactionNo={formData.transactionNo}
            companyName={company.firmName || company.companyName || 'DHARANI COTTON MILLS'}
            weighbridgeLicense={company.weighbridgeLicense}
          />

          {/* Pending Vehicles Button & Inline List (Placed where cameras were) */}
          <div className="bg-card border border-border rounded-xl overflow-hidden shadow-xs flex flex-col flex-1 min-h-[320px]">
            <div className="px-3 py-2 bg-muted/50 border-b border-border flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setIsPendingDrawerOpen(true)}
                className="px-3 py-1.5 bg-amber-500/15 hover:bg-amber-500/25 text-amber-700 dark:text-amber-300 border border-amber-500/35 font-bold text-xs rounded-lg flex items-center gap-2 shadow-2xs transition-colors cursor-pointer"
                title="Open Full Pending Vehicles Drawer"
              >
                <Truck className="w-4 h-4 text-amber-500" />
                <span>Pending Vehicles</span>
                <span className="bg-amber-500 text-white px-2 py-0.5 rounded-full text-[11px] font-mono font-bold leading-tight min-w-[20px] text-center shadow-xs">
                  {pendingVehicles.length}
                </span>
              </button>
              <span className="text-[11px] font-mono text-muted-foreground">
                Awaiting 2nd Wt
              </span>
            </div>

            <PendingVehiclesList
              compact
              maxHeightClass="max-h-[420px]"
              pendingList={pendingVehicles}
              onSelectVehicle={(veh) => {
                loadPendingVehicle(veh);
                const vehStatus = (veh.status || 'Inward').toLowerCase().includes('outward') ? 'Outward' : 'Inward';
                toast({
                  title: 'Pending Vehicle Loaded',
                  description: `Vehicle ${veh.vehicleRegNo} (Ticket #${veh.transactionNo}) ready for ${vehStatus} 2nd weight.`,
                });
              }}
            />
          </div>
        </div>
      </div>

      {/* 4. BOTTOM ACTION & PRINT SETTINGS RIBBON */}
      <footer className="bg-card border border-border rounded-xl p-3.5 shadow-xs flex flex-wrap items-center justify-between gap-3 select-none">
        {/* Left Side: Checkboxes & Inline Moisture / Rate Inputs */}
        <div className="flex items-center gap-4 text-xs font-sans">
          <div className="flex flex-col gap-1.5 pr-2">
            <label className="flex items-center gap-2 text-foreground font-medium cursor-pointer">
              <input
                type="checkbox"
                disabled={isRecordDisabled}
                checked={formData.printDuplicate}
                onChange={(e) => updateFormField('printDuplicate', e.target.checked)}
                className="w-3.5 h-3.5 rounded text-primary border-input focus:ring-primary disabled:opacity-60 disabled:cursor-not-allowed"
              />
              <span className="text-[11px]">Print Duplicate</span>
            </label>

            <label className="flex items-center gap-2 text-foreground font-medium cursor-pointer">
              <input
                type="checkbox"
                disabled={isRecordDisabled}
                checked={formData.printQrCode}
                onChange={(e) => updateFormField('printQrCode', e.target.checked)}
                className="w-3.5 h-3.5 rounded text-primary border-input focus:ring-primary disabled:opacity-60 disabled:cursor-not-allowed"
              />
              <span className="text-[11px]">Print QR Code</span>
            </label>

            {canPrintImages && (
              <label className="flex items-center gap-2 text-foreground font-medium cursor-pointer">
                <input
                  type="checkbox"
                  disabled={isRecordDisabled}
                  checked={formData.printImages}
                  onChange={(e) => updateFormField('printImages', e.target.checked)}
                  className="w-3.5 h-3.5 rounded text-primary border-input focus:ring-primary disabled:opacity-60 disabled:cursor-not-allowed"
                />
                <span className="text-[11px]">Print Images</span>
              </label>
            )}
          </div>

          <div className="flex flex-col gap-2 border-l border-border pl-4 font-sans">
            <div className="flex items-center gap-2">
              <span className="w-14 text-foreground font-semibold text-[11px]">Moisture</span>
              <input
                type="text"
                inputMode="decimal"
                disabled={isRecordDisabled}
                value={formData.moisture || ''}
                onChange={(e) => {
                  const val = e.target.value.replace(/[^0-9.]/g, '');
                  updateFormField('moisture', val === '' ? 0 : parseFloat(val) || 0);
                }}
                placeholder="0"
                className="w-20 px-2 py-1 bg-background border border-input rounded-md text-center font-mono font-bold text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none disabled:bg-muted/70 disabled:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-75"
              />
            </div>

            <div className="flex items-center gap-2">
              <span className="w-14 text-foreground font-semibold text-[11px]">Rate</span>
              <input
                type="text"
                inputMode="decimal"
                disabled={isRecordDisabled}
                value={formData.rate || ''}
                onChange={(e) => {
                  const val = e.target.value.replace(/[^0-9.]/g, '');
                  updateFormField('rate', val === '' ? 0 : parseFloat(val) || 0);
                }}
                placeholder="0"
                className="w-20 px-2 py-1 bg-background border border-input rounded-md text-center font-mono font-bold text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none disabled:bg-muted/70 disabled:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-75"
              />
            </div>
          </div>
        </div>

        {/* Center: Action Buttons */}
        <div className="flex items-center gap-2 flex-wrap">
          {/* New F1 */}
          <button
            type="button"
            onClick={async () => {
              setIsPartyAutoPopulated(false);
              setIsCustomVehicleType(false);
              setIsCustomProduct(false);
              const targetTx = await handleNew();
              toast({
                title: 'New Transaction (F1)',
                description: `Transaction #${targetTx || formData.transactionNo} ready. All fields cleared.`,
              });
            }}
            className="px-4 py-2 bg-card hover:bg-accent text-foreground border border-border font-bold text-xs rounded-lg shadow-2xs transition-all active:scale-95 cursor-pointer"
          >
            New F1
          </button>

          {/* Save & Print F4 */}
          {canOperateScale && canPrintSlip && (
            <button
              type="button"
              disabled={isRecordDisabled}
              onClick={async () => {
                await handleSaveAndPrint({ allowAdminOverride: isAdmin && adminEditMode });
              }}
              className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 disabled:cursor-not-allowed text-white font-bold text-xs rounded-lg shadow-2xs transition-all active:scale-95 cursor-pointer"
              title="Save & Print Slip (F4)"
            >
              Save & Print F4
            </button>
          )}

          {/* Get Weight F3 */}
          {canOperateScale && (
            <button
              type="button"
              onClick={handleGetWeightWithSnapshots}
              disabled={isCapturingSnapshots || isRecordDisabled}
              className="px-6 py-2.5 bg-primary hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed text-primary-foreground font-bold text-xs rounded-lg shadow-md ring-2 ring-primary/20 transition-all active:scale-95 cursor-pointer flex items-center gap-1.5"
              title="Capture Scale Weight (F3)"
            >
              {isCapturingSnapshots ? (
                <span>Capturing...</span>
              ) : (
                <span><u>G</u>et Weight F3</span>
              )}
            </button>
          )}

          {/* Save F2 */}
          {canOperateScale && (
            <button
              type="button"
              disabled={isRecordDisabled}
              onClick={async () => {
                await handleSave({ allowAdminOverride: isAdmin && adminEditMode });
              }}
              className="px-4 py-2 bg-card hover:bg-accent disabled:opacity-50 disabled:cursor-not-allowed text-foreground border border-border font-bold text-xs rounded-lg shadow-2xs transition-all active:scale-95 cursor-pointer"
              title="Save Record (F2)"
            >
              <u>S</u>ave F2
            </button>
          )}

          {/* Print F5 */}
          {canPrintSlip && (
            <button
              type="button"
              onClick={handlePrintF5}
              className="px-4 py-2 bg-card hover:bg-accent text-foreground border border-border font-bold text-xs rounded-lg shadow-2xs transition-all active:scale-95 cursor-pointer"
            >
              Print F5
            </button>
          )}

          {/* Close F7 */}
          <button
            type="button"
            onClick={() => {
              handleClose();
              toast({
                title: 'Terminal Cleared (F7)',
                description: 'Current ticket cleared without saving.',
              });
            }}
            className="px-4 py-2 bg-destructive/10 hover:bg-destructive/20 text-destructive border border-destructive/20 font-bold text-xs rounded-lg shadow-2xs transition-all active:scale-95 cursor-pointer"
          >
            Close F7
          </button>
        </div>

        {/* Right Side: Calculator & E-Mail Buttons */}
        <div className="flex items-center gap-2.5">
          {/* Calculator Button (Moved from top to bottom) */}
          <button
            type="button"
            onClick={() => setIsCalculatorOpen(true)}
            className="px-3.5 py-2 bg-card hover:bg-accent text-foreground border border-border font-bold text-xs rounded-lg shadow-2xs transition-all active:scale-95 cursor-pointer flex items-center gap-1.5"
            title="Open Industrial Math Calculator"
          >
            <CalcIcon className="w-3.5 h-3.5 text-amber-500" />
            <span>Calculator</span>
          </button>

          {/* E-Mail Button */}
          <button
            type="button"
            onClick={() => {
              if (activeSlip) {
                handleEmailSlip(activeSlip);
              } else {
                toast({
                  title: 'E-Mail Dispatched',
                  description: `Weigh slip for Transaction #${formData.transactionNo} (${formData.vehicleRegNo}) sent to Customer & Accounts.`,
                });
              }
            }}
            className="px-4 py-2 bg-card hover:bg-accent text-foreground border border-border font-bold text-xs rounded-lg shadow-2xs transition-colors cursor-pointer flex items-center gap-1.5"
          >
            <Mail className="w-3.5 h-3.5 text-muted-foreground" />
            <span>E-Mail</span>
          </button>
        </div>
      </footer>

      {/* 5. MODALS & DRAWERS */}
      <PendingVehiclesDrawer
        isOpen={isPendingDrawerOpen}
        onClose={() => setIsPendingDrawerOpen(false)}
        pendingList={pendingVehicles}
        onSelectVehicle={(veh) => {
          loadPendingVehicle(veh);
          const vehStatus = (veh.status || 'Inward').toLowerCase().includes('outward') ? 'Outward' : 'Inward';
          toast({
            title: 'Pending Vehicle Loaded',
            description: `Vehicle ${veh.vehicleRegNo} (Ticket #${veh.transactionNo}) ready for ${vehStatus} 2nd weight.`,
          });
        }}
      />

      <CalculatorModal
        isOpen={isCalculatorOpen}
        onClose={() => setIsCalculatorOpen(false)}
        onApplyResult={(val) => {
          if (isRecordDisabled) return;
          const { dateStr, timeStr } = getCurrentDateTimeStamp();
          if (formData.firstWeight === null) {
            setFormData((prev) => ({
              ...prev,
              firstWeight: val,
              firstWeightDate: prev.firstWeightDate || dateStr,
              firstWeightTime: prev.firstWeightTime || timeStr,
            }));
          } else {
            setFormData((prev) => ({
              ...prev,
              secondWeight: val,
              secondWeightDate: prev.secondWeightDate || dateStr,
              secondWeightTime: prev.secondWeightTime || timeStr,
              status: prev.status || 'Outward',
            }));
          }
        }}
      />

      <ReportsModal
        isOpen={isReportsOpen}
        onClose={() => {
          setIsReportsOpen(false);
          setReportInitialQuality('');
        }}
        sessions={sessions}
        initialQuality={reportInitialQuality}
      />

      {/* Centered Record Saved Successfully Popup Modal */}
      {saveSuccessPopup?.isOpen && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 print:hidden">
          <div className="bg-card border-2 border-emerald-500/50 rounded-2xl shadow-2xl max-w-md w-full p-6 text-center space-y-4 animate-in fade-in zoom-in-95 duration-150">
            <div className="mx-auto w-14 h-14 rounded-full bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center">
              <CheckCircle2 className="w-8 h-8 text-emerald-500" />
            </div>

            <div className="space-y-1.5">
              <h3 className="text-xl font-black text-foreground tracking-tight">
                {saveSuccessPopup.title}
              </h3>
              <p className="text-sm text-muted-foreground">
                {saveSuccessPopup.message}
              </p>
            </div>

            <div className="bg-muted/60 border border-border rounded-xl px-4 py-2.5 flex items-center justify-center gap-3 text-xs font-mono">
              <span className="font-black text-primary">
                TX #{saveSuccessPopup.transactionNo}
              </span>
              <span className="text-muted-foreground">•</span>
              <span className="font-bold text-foreground">
                {saveSuccessPopup.vehicleRegNo}
              </span>
              <span className="text-muted-foreground">•</span>
              <span className="font-semibold text-emerald-600 dark:text-emerald-400">
                {saveSuccessPopup.weightLabel}
              </span>
            </div>

            {saveSuccessPopup.autoPrintOnOk && (
              <p className="text-xs text-muted-foreground">
                Click <strong>OK</strong> to automatically open and print the weighment slip.
              </p>
            )}

            <div className="pt-1 flex justify-center">
              <button
                type="button"
                autoFocus
                onClick={confirmSaveSuccessPopup}
                className="px-10 py-2.5 bg-emerald-600 hover:bg-emerald-500 active:bg-emerald-700 text-white font-bold text-sm rounded-xl shadow-md transition-all active:scale-95 cursor-pointer focus:outline-none focus:ring-2 focus:ring-emerald-400"
              >
                OK
              </button>
            </div>
          </div>
        </div>
      )}

      <IndustrialWeighSlipModal
        isOpen={!!activeSlip}
        onClose={() => {
          setActiveSlip(null);
          setAutoPrintSlip(false);
        }}
        slip={activeSlip}
        onEmail={handleEmailSlip}
        autoPrint={autoPrintSlip}
        onAutoPrintTriggered={() => setAutoPrintSlip(false)}
      />

      <WeighmentF5PrintModal
        isOpen={isF5PrintOpen}
        onClose={() => setIsF5PrintOpen(false)}
        transactionNo={formData.transactionNo}
        activeSlip={activeSlip}
        formData={formData}
        evidenceList={evidenceList}
        calculations={calculations}
        adminName={user?.name || 'System Admin'}
      />

      <ThirdPartyScaleModal
        isOpen={isScaleBridgeOpen}
        onClose={() => setIsScaleBridgeOpen(false)}
        currentWeight={currentWeight}
        onWeightUpdate={(reading) => setCurrentWeight(reading)}
      />
    </div>
  );
};

export default Weighbridge;
