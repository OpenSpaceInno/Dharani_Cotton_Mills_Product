import React, { Suspense, lazy } from "react";
import { Toaster } from "@/components/ui/toaster";
import { Toaster as Sonner } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Routes, Route, Navigate } from "react-router-dom";
import { AuthProvider } from "@/contexts/AuthContext";
import { CompanyProvider } from "@/contexts/CompanyContext";
import { ProtectedRoute } from "@/components/auth/ProtectedRoute";
import { Layout } from "@/components/Layout";

const Login = lazy(() => import("./pages/Login"));
const Dashboard = lazy(() => import("./pages/Dashboard"));
const GateMonitor = lazy(() => import("./pages/GateMonitor"));
const Weighbridge = lazy(() => import("./pages/Weighbridge"));
const Reports = lazy(() => import("./pages/Reports"));
const DeviceConfig = lazy(() => import("./pages/DeviceConfig"));
const CompanySettings = lazy(() => import("./pages/CompanySettings"));
const UserManagement = lazy(() => import("./pages/UserManagement"));
const NotFound = lazy(() => import("./pages/NotFound"));
const MobileLogin = lazy(() => import("./pages/mobile/MobileLogin"));
const MobileShell = lazy(() => import("./pages/mobile/MobileShell"));
const MobileDashboard = lazy(() => import("./pages/mobile/MobileDashboard"));
const MobileGateMonitor = lazy(() => import("./pages/mobile/MobileGateMonitor"));
const MobileReports = lazy(() => import("./pages/mobile/MobileReports"));
const MobileAlerts = lazy(() => import("./pages/mobile/MobileAlerts"));

const RouteFallback = () => (
  <div className="min-h-screen bg-slate-950 text-slate-300 flex items-center justify-center text-xs">
    Loading...
  </div>
);

const queryClient = new QueryClient();

const isNativeMobileApp =
  typeof window !== "undefined" &&
  (window.location.protocol === "capacitor:" ||
    Boolean((window as any).Capacitor?.isNativePlatform?.()));

const App = () => (
  <QueryClientProvider client={queryClient}>
    <TooltipProvider>
      <Toaster />
      <Sonner />
      <BrowserRouter>
        <AuthProvider>
          <CompanyProvider>
            <Suspense fallback={<RouteFallback />}>
              <Routes>
              {/* Public Auth Route */}
              <Route path="/login" element={isNativeMobileApp ? <Navigate to="/mobile/login" replace /> : <Login />} />
              <Route path="/mobile/login" element={<MobileLogin />} />

              {/* Admin-Only Mobile PWA Routes (4 Modules + Real-Time Alerts) */}
              <Route path="/mobile" element={<MobileShell />}>
                <Route index element={<MobileDashboard />} />
                <Route path="gate" element={<MobileGateMonitor />} />
                <Route path="reports" element={<MobileReports />} />
                <Route path="alerts" element={<MobileAlerts />} />
              </Route>

              {/* Protected Operational Routes */}
              <Route
                path="/*"
                element={
                  <ProtectedRoute>
                    <Layout>
                      <Routes>
                        {/* Core Operations */}
                        <Route path="/" element={isNativeMobileApp ? <Navigate to="/mobile" replace /> : <Dashboard />} />
                        <Route path="/gate-monitor" element={<GateMonitor />} />
                        <Route path="/weighbridge" element={<Weighbridge />} />
                        <Route path="/reports" element={<Reports />} />

                        {/* System & Configuration */}
                        <Route path="/device-config" element={<DeviceConfig />} />
                        <Route path="/settings" element={<CompanySettings />} />
                        <Route path="/company-settings" element={<CompanySettings />} />
                        <Route path="/users" element={<UserManagement />} />

                        {/* Fallback */}
                        <Route path="*" element={<NotFound />} />
                      </Routes>
                    </Layout>
                  </ProtectedRoute>
                }
              />
              </Routes>
            </Suspense>
          </CompanyProvider>
        </AuthProvider>
      </BrowserRouter>
    </TooltipProvider>
  </QueryClientProvider>
);

export default App;
