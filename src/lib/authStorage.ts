const TOKEN_KEY = 'rmc_auth_token';
const USER_KEY = 'rmc_auth_user';
const ROLE_KEY = 'rmc_auth_role';

export function isNativeCapacitorApp(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    window.location.protocol === 'capacitor:' ||
    Boolean((window as any).Capacitor?.isNativePlatform?.())
  );
}

function getActiveStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    // Desktop / Electron closes sessions automatically when the app closes via sessionStorage.
    // Native Capacitor APK retains localStorage so mobile login persists across app switch.
    return isNativeCapacitorApp() ? window.localStorage : window.sessionStorage;
  } catch {
    return null;
  }
}

// Clear any legacy persistent desktop tokens left in localStorage from earlier builds
function scrubLegacyDesktopLocalStorage() {
  if (typeof window === 'undefined' || isNativeCapacitorApp()) return;
  try {
    window.localStorage.removeItem(TOKEN_KEY);
    window.localStorage.removeItem(USER_KEY);
    window.localStorage.removeItem(ROLE_KEY);
  } catch {}
}

if (typeof window !== 'undefined') {
  scrubLegacyDesktopLocalStorage();
}

export function getAuthToken(): string | null {
  scrubLegacyDesktopLocalStorage();
  try {
    return getActiveStorage()?.getItem(TOKEN_KEY) || null;
  } catch {
    return null;
  }
}

export function getStoredUser<T = any>(): T | null {
  scrubLegacyDesktopLocalStorage();
  try {
    const raw = getActiveStorage()?.getItem(USER_KEY);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

export function getStoredRole<T = any>(): T | null {
  scrubLegacyDesktopLocalStorage();
  try {
    const raw = getActiveStorage()?.getItem(ROLE_KEY);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

export function saveAuthSession(token: string, user: any, role: any): void {
  const storage = getActiveStorage();
  if (!storage) return;
  try {
    storage.setItem(TOKEN_KEY, token);
    storage.setItem(USER_KEY, JSON.stringify(user));
    storage.setItem(ROLE_KEY, JSON.stringify(role));
    scrubLegacyDesktopLocalStorage();
  } catch {}
}

export function clearAuthSession(): void {
  if (typeof window === 'undefined') return;
  for (const s of [window.sessionStorage, window.localStorage]) {
    try {
      s.removeItem(TOKEN_KEY);
      s.removeItem(USER_KEY);
      s.removeItem(ROLE_KEY);
    } catch {}
  }
}

