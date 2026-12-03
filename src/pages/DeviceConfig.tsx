import React, { useState, useEffect } from 'react';
import { 
  Camera, 
  Scale, 
  Printer, 
  FolderGit2, 
  Settings2, 
  Lock
} from 'lucide-react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { useAuth } from '@/hooks/useAuth';
import { isSuperAdminRole } from '@/types/auth';

import { CameraManager } from '@/components/device/CameraManager';
import { WeighbridgeScaleManager } from '@/components/device/WeighbridgeScaleManager';
import { PrinterManager } from '@/components/device/PrinterManager';
import { FtpConfigManager } from '@/components/device/FtpConfigManager';

export default function DeviceConfig() {
  const { user, role, hasPermission } = useAuth();
  const isSuperAdmin = isSuperAdminRole(user, role);

  const canCamerasTab = isSuperAdmin || hasPermission('device:tab_cameras');
  const canScaleTab = isSuperAdmin || hasPermission('device:tab_scale');
  const canPrintersTab = isSuperAdmin || hasPermission('device:tab_printers');
  const canFtpTab = isSuperAdmin || hasPermission('device:tab_ftp');

  const [activeTab, setActiveTab] = useState(() => {
    if (canCamerasTab) return 'cameras';
    if (canScaleTab) return 'weighbridge';
    if (canPrintersTab) return 'printers';
    if (canFtpTab) return 'ftp';
    return 'cameras';
  });

  useEffect(() => {
    const allowed: Record<string, boolean> = {
      cameras: canCamerasTab,
      weighbridge: canScaleTab,
      printers: canPrintersTab,
      ftp: canFtpTab,
    };
    if (!allowed[activeTab]) {
      const first = (['cameras', 'weighbridge', 'printers', 'ftp'] as const).find(t => allowed[t]);
      if (first) setActiveTab(first);
    }
  }, [activeTab, canCamerasTab, canScaleTab, canPrintersTab, canFtpTab]);

  return (
    <div className="space-y-6">
      {/* Top Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-foreground flex items-center gap-2">
            <Settings2 className="h-6 w-6 text-primary" />
            Device & Hardware Configuration Hub
          </h1>
          <p className="text-xs sm:text-sm text-muted-foreground mt-1">
            Centrally manage and test connected IP cameras, digital weighbridge scale indicators, thermal/matrix slip printers, and FTP storage.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Badge variant="outline" className="px-2.5 py-1 text-xs font-mono bg-card text-foreground border-border flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-emerald-500 animate-pulse" />
            Hardware Controller Active
          </Badge>
        </div>
      </div>

      {/* Main Tabs */}
      {!canCamerasTab && !canScaleTab && !canPrintersTab && !canFtpTab ? (
        <Card className="border-amber-500/30 bg-amber-500/5">
          <CardContent className="p-8 text-center space-y-2">
            <Lock className="h-8 w-8 text-amber-500 mx-auto" />
            <h3 className="text-base font-semibold text-foreground">No Device Config Tabs Enabled</h3>
            <p className="text-xs text-muted-foreground max-w-md mx-auto">
              Super Admin has not enabled specific device tabs for your role. Contact Super Admin to grant access to Cameras, Weighbridge Indicator, Slip Printers, or FTP Server Profiles.
            </p>
          </CardContent>
        </Card>
      ) : (
        <Tabs value={activeTab} onValueChange={setActiveTab} className="space-y-4">
          <TabsList className="flex flex-wrap w-full h-auto p-1 bg-muted/60 border border-border rounded-xl gap-1">
            {canCamerasTab && (
              <TabsTrigger
                value="cameras"
                className="flex-1 flex items-center justify-center gap-2 py-2.5 data-[state=active]:bg-card data-[state=active]:text-foreground data-[state=active]:shadow-sm rounded-lg text-xs sm:text-sm font-semibold transition-all"
              >
                <Camera className="h-4 w-4 text-blue-500" />
                <span>Cameras (ANPR & CCTV)</span>
              </TabsTrigger>
            )}

            {canScaleTab && (
              <TabsTrigger
                value="weighbridge"
                className="flex-1 flex items-center justify-center gap-2 py-2.5 data-[state=active]:bg-card data-[state=active]:text-foreground data-[state=active]:shadow-sm rounded-lg text-xs sm:text-sm font-semibold transition-all"
              >
                <Scale className="h-4 w-4 text-emerald-500" />
                <span>Weighbridge Indicator</span>
              </TabsTrigger>
            )}

            {canPrintersTab && (
              <TabsTrigger
                value="printers"
                className="flex-1 flex items-center justify-center gap-2 py-2.5 data-[state=active]:bg-card data-[state=active]:text-foreground data-[state=active]:shadow-sm rounded-lg text-xs sm:text-sm font-semibold transition-all"
              >
                <Printer className="h-4 w-4 text-purple-500" />
                <span>Slip Printers</span>
              </TabsTrigger>
            )}

            {canFtpTab && (
              <TabsTrigger
                value="ftp"
                className="flex-1 flex items-center justify-center gap-2 py-2.5 data-[state=active]:bg-card data-[state=active]:text-foreground data-[state=active]:shadow-sm rounded-lg text-xs sm:text-sm font-semibold transition-all"
              >
                <FolderGit2 className="h-4 w-4 text-amber-500" />
                <span>FTP Server Profiles</span>
              </TabsTrigger>
            )}
          </TabsList>

          {canCamerasTab && (
            <TabsContent value="cameras" className="mt-0 focus-visible:outline-none">
              <CameraManager />
            </TabsContent>
          )}

          {canScaleTab && (
            <TabsContent value="weighbridge" className="mt-0 focus-visible:outline-none">
              <WeighbridgeScaleManager />
            </TabsContent>
          )}

          {canPrintersTab && (
            <TabsContent value="printers" className="mt-0 focus-visible:outline-none">
              <PrinterManager />
            </TabsContent>
          )}

          {canFtpTab && (
            <TabsContent value="ftp" className="mt-0 focus-visible:outline-none">
              <FtpConfigManager />
            </TabsContent>
          )}
        </Tabs>
      )}
    </div>
  );
}
