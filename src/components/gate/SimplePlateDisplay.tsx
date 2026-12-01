import { useState, useEffect } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Camera, Car, CheckCircle2, FolderSync, RefreshCw, AlertCircle, Upload } from "lucide-react";

interface SimplePlateDisplayProps {
  plateNumber: string | null;
  confidence?: number;
  fileName?: string;
  ftpDir?: string;
  ftpHost?: string;
  ftpSaved?: boolean;
  imageUrl?: string;
  timestamp?: string;
  source?: string;
  isSyncingFtp?: boolean;
  isSavingFtp?: boolean;
  onSyncFtp?: () => void;
  onConfirmToFtp?: (plate: string) => void;
}

export function SimplePlateDisplay({
  plateNumber,
  confidence,
  fileName,
  ftpDir,
  ftpHost,
  ftpSaved,
  imageUrl,
  timestamp,
  source,
  isSyncingFtp,
  isSavingFtp,
  onSyncFtp,
  onConfirmToFtp,
}: SimplePlateDisplayProps) {
  const [manualPlate, setManualPlate] = useState(plateNumber || "");

  useEffect(() => {
    if (plateNumber) {
      setManualPlate(plateNumber);
    }
  }, [plateNumber]);

  const formattedTs = timestamp
    ? new Date(timestamp.includes("T") ? timestamp : timestamp.replace(" ", "T")).toLocaleString("en-IN", {
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      })
    : null;

  return (
    <Card className="border-primary/40 shadow-md">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-base font-semibold flex items-center gap-2">
            <Car className="h-4 w-4 text-primary" />
            Gate 1 Vehicle Registration Number (Visual Confirmation)
          </CardTitle>
          <div className="flex items-center gap-2">
            {plateNumber && (
              <span className="text-xs font-mono text-emerald-600 dark:text-emerald-400 bg-emerald-500/10 border border-emerald-500/30 px-2 py-0.5 rounded-full flex items-center gap-1">
                <Camera className="h-3 w-3" />
                {confidence ? `Detected (${Math.round(confidence * 100)}%)` : "Detected Live"}
              </span>
            )}
            {onSyncFtp && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 text-xs gap-1.5"
                disabled={isSyncingFtp}
                onClick={onSyncFtp}
                title="Read latest unnamed_vehicleno file from Device Config FTP folder"
              >
                <RefreshCw className={`h-3 w-3 ${isSyncingFtp ? "animate-spin" : ""}`} />
                Sync FTP
              </Button>
            )}
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {/* Visual Number Plate + Snapshot Row */}
        <div className="flex flex-col md:flex-row items-center justify-center gap-4">
          <div className="w-full max-w-2xl bg-amber-50 dark:bg-slate-900 border-4 border-slate-900 dark:border-amber-400/80 rounded-xl px-4 py-5 sm:py-6 text-center shadow-md relative overflow-hidden">
            <div className="absolute top-2 left-3 flex items-center gap-1 text-[11px] font-black text-slate-700 dark:text-slate-300">
              <span className="h-2.5 w-2.5 rounded-full bg-blue-600 inline-block" />
              IND • GATE 1
            </div>
            <div className="mt-1">
              {plateNumber ? (
                <span className="font-mono text-3xl sm:text-5xl font-black tracking-widest text-slate-950 dark:text-amber-300 select-all uppercase drop-shadow-xs">
                  {plateNumber}
                </span>
              ) : (
                <span className="font-mono text-xl sm:text-3xl font-bold tracking-wider text-muted-foreground/60 uppercase">
                  Waiting for Gate 1 Vehicle...
                </span>
              )}
            </div>
          </div>

          {imageUrl && (
            <div className="shrink-0 w-44 h-28 rounded-lg border border-border overflow-hidden bg-black/90 shadow-sm relative">
              <img
                src={imageUrl}
                alt={plateNumber || "Gate 1 Vehicle Snapshot"}
                className="w-full h-full object-cover"
              />
              <span className="absolute bottom-1 right-1 text-[9px] font-mono bg-black/75 text-white px-1.5 py-0.5 rounded">
                Gate 1 FTP
              </span>
            </div>
          )}
        </div>

        {/* FTP Location & File Status Strip */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-lg bg-muted/50 border border-border text-xs font-mono">
          <div className="flex items-center gap-2 min-w-0">
            <FolderSync className="h-4 w-4 text-primary shrink-0" />
            <span className="text-muted-foreground shrink-0">Device Config FTP:</span>
            <span className="font-semibold text-foreground truncate">
              {ftpHost || "Configured FTP"}{ftpDir ? ` • ${ftpDir}` : ""}
            </span>
          </div>
          <div className="flex items-center gap-2">
            {fileName ? (
              <span
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border ${
                  ftpSaved === false
                    ? "bg-amber-500/10 text-amber-600 border-amber-500/30"
                    : "bg-emerald-500/10 text-emerald-600 border-emerald-500/30"
                }`}
              >
                {ftpSaved === false ? <AlertCircle className="h-3 w-3" /> : <CheckCircle2 className="h-3 w-3" />}
                {fileName}
              </span>
            ) : (
              <span className="text-muted-foreground">Reads unnamed_&lt;vehicleno&gt;_&lt;timestamp&gt;.jpg</span>
            )}
            {formattedTs && <span className="text-muted-foreground">{formattedTs}</span>}
          </div>
        </div>

        {/* Visual Confirmation & Manual FTP Save Bar */}
        {onConfirmToFtp && (
          <form
            className="flex flex-wrap items-center gap-2 pt-1"
            onSubmit={(e) => {
              e.preventDefault();
              const clean = manualPlate.replace(/\s+/g, "").toUpperCase();
              if (clean.length >= 4) {
                onConfirmToFtp(clean);
              }
            }}
          >
            <span className="text-xs font-medium text-muted-foreground">
              Confirm / Push Gate 1 Vehicle to FTP:
            </span>
            <Input
              value={manualPlate}
              onChange={(e) => setManualPlate(e.target.value.toUpperCase())}
              placeholder="e.g. TN15MF2815"
              className="w-44 h-8 font-mono font-bold uppercase text-xs"
            />
            <Button
              type="submit"
              size="sm"
              className="h-8 text-xs gap-1.5"
              disabled={isSavingFtp || manualPlate.replace(/\s+/g, "").length < 4}
            >
              <Upload className="h-3.5 w-3.5" />
              {isSavingFtp ? "Saving..." : "Confirm & Save to FTP"}
            </Button>
            {source && <span className="text-[11px] text-muted-foreground ml-auto">{source}</span>}
          </form>
        )}
      </CardContent>
    </Card>
  );
}
