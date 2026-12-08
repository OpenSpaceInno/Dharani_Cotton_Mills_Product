import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '@/hooks/useAuth';
import { useCompany } from '@/contexts/CompanyContext';
import { isAdminMobileEligible } from '@/types/auth';
import { Lock, User as UserIcon, Eye, EyeOff, ShieldAlert, ArrowRight, Globe } from 'lucide-react';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

export default function MobileLogin() {
  const { user, role, isAuthenticated, login, logout, isLoading } = useAuth();
  const { company } = useCompany();
  const navigate = useNavigate();

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPass, setShowPass] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (isAuthenticated && user) {
      if (isAdminMobileEligible(user, role)) {
        navigate('/mobile', { replace: true });
      } else {
        setErrorMsg('Access Denied: Mobile Console is strictly limited to Admin and Super Admin accounts.');
        logout();
      }
    }
  }, [isAuthenticated, user, role, navigate, logout]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSubmitting(true);
    try {
      const res = await login({ username, password });
      if (!res.success) {
        setErrorMsg(res.error || 'Invalid credentials');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col justify-center p-5 max-w-md mx-auto">
      <div className="w-full py-6 space-y-6">
        <div className="text-center space-y-2.5">
          <div className="mx-auto w-20 h-20 rounded-2xl bg-slate-900 border border-amber-500/30 flex items-center justify-center shadow-lg">
            <img
              src="/logo-d-transparent.png"
              alt="Dharani Cotton Mills"
              className="w-14 h-14 object-contain"
              onError={(e) => { (e.currentTarget as HTMLImageElement).src = '/logo-icon.png'; }}
            />
          </div>
          <h1 className="text-xl font-bold tracking-wide text-amber-400 uppercase">
            {company?.companyName || 'Dharani Cotton Mills'}
          </h1>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 bg-slate-900/90 border border-slate-800 rounded-2xl p-5 shadow-xl">
          {errorMsg && (
            <div className="p-3 rounded-xl bg-rose-500/15 border border-rose-500/30 text-rose-300 text-xs flex items-start gap-2">
              <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5 text-rose-400" />
              <span>{errorMsg}</span>
            </div>
          )}

          <div className="space-y-1.5">
            <label className="text-xs font-medium text-slate-300">User Name</label>
            <div className="relative">
              <UserIcon className="h-4 w-4 text-slate-400 absolute left-3 top-3" />
              <Input
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="Enter user name"
                autoComplete="username"
                className="pl-9 h-11 bg-slate-950 border-slate-700 text-slate-100 text-sm"
                required
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-medium text-slate-300">Password</label>
            <div className="relative">
              <Lock className="h-4 w-4 text-slate-400 absolute left-3 top-3" />
              <Input
                type={showPass ? 'text' : 'password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter password"
                autoComplete="current-password"
                className="pl-9 pr-10 h-11 bg-slate-950 border-slate-700 text-slate-100 text-sm"
                required
              />
              <button
                type="button"
                onClick={() => setShowPass(!showPass)}
                className="absolute right-3 top-3 text-slate-400 hover:text-slate-200"
              >
                {showPass ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
          </div>

          <Button
            type="submit"
            disabled={submitting || isLoading}
            className="w-full h-11 bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-sm rounded-xl"
          >
            <span>{submitting ? 'Signing In...' : 'Sign In'}</span>
            <ArrowRight className="h-4 w-4 ml-2" />
          </Button>

          <div className="pt-2 border-t border-slate-800/80 flex items-center justify-center gap-1.5 text-[11px] text-slate-400">
            <Globe className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
            <span className="truncate">Server: {api.getOrigin() || 'Cloud Server'}</span>
          </div>
        </form>
      </div>
    </div>
  );
}

