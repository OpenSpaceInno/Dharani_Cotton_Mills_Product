export interface User {
  id: string;
  username: string;
  name: string;
  email: string;
  roleId: string;
  roleName: string;
  phone?: string;
  department?: string;
  shift?: string;
  status: 'active' | 'inactive' | 'suspended';
  avatar?: string;
  allowPrintImages?: boolean;
  lastLogin?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface Role {
  id: string;
  name: string;
  description: string;
  color: string;
  modules: string[];
  permissions: string[];
  isSystem: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface AuthSession {
  user: User;
  role: Role;
  token: string;
  expiresAt: string;
}

export interface LoginCredentials {
  username: string;
  password: string;
}

export interface AuthResponse {
  success: boolean;
  token: string;
  user: User;
  role: Role;
  message?: string;
}

/**
 * Strictly determines whether the current user/role is Super Admin.
 * Plant Head / Admin ('admin') is NOT treated as Super Admin and must follow RBAC grants.
 */
export function isSuperAdminRole(
  user: User | null | undefined,
  role: Role | null | undefined
): boolean {
  const roleId = String(role?.id || user?.roleId || '').toLowerCase();
  const roleName = String(role?.name || user?.roleName || '').toLowerCase();
  const username = String(user?.username || '').toLowerCase();
  const perms = Array.isArray(role?.permissions) ? role.permissions : [];

  return (
    roleId === 'super_admin' ||
    roleId === 'superadmin' ||
    username === 'superadmin' ||
    roleName.includes('super admin') ||
    perms.includes('all:manage')
  );
}

/**
 * Checks if the given role has a specific permission.
 * 'all:manage' grants universal access.
 * Super Admin has universal access to all privileges.
 */
export function hasPermission(role: Role | null | undefined, permission: string): boolean {
  if (!role) return false;
  if (isSuperAdminRole(null, role)) {
    return true;
  }

  const perms = Array.isArray(role.permissions) ? role.permissions : [];
  return perms.includes(permission);
}

/**
 * Checks whether the current user is allowed to use the "Print Images" checkbox
 * and print camera snapshots on weighment slips.
 * Super Admin always has access; Admin and other users require explicit grant
 * (user.allowPrintImages or role permission 'weighbridge:print_images').
 */
export function canUserPrintImages(
  user: User | null | undefined,
  role: Role | null | undefined
): boolean {
  if (!user && !role) return false;
  if (isSuperAdminRole(user, role)) {
    return true;
  }

  const perms = Array.isArray(role?.permissions) ? role.permissions : [];
  return Boolean(user?.allowPrintImages) || perms.includes('weighbridge:print_images');
}

/**
 * Checks if the given role can access a specific route pathname.
 * Root dashboard '/' is always accessible if authenticated.
 * Super Admin has access to all modules and routes unconditionally.
 * All other roles (including Plant Head / Admin) are strictly governed by their configured modules list.
 */
export function canAccessRoute(role: Role | null | undefined, path: string): boolean {
  if (!role) return false;
  if (path === '/' || path === '/login') return true;

  const roleId = (role.id || '').toLowerCase();
  const roleName = (role.name || '').toLowerCase();
  const perms = Array.isArray(role.permissions) ? role.permissions : [];

  // Super Admin or roles with explicit 'all:manage' master privilege have unrestricted access
  if (
    roleId === 'super_admin' ||
    roleId === 'superadmin' ||
    roleName.includes('super admin') ||
    perms.includes('all:manage')
  ) {
    return true;
  }

  // Exact match or alias match for routes configured in role.modules
  const mods = Array.isArray(role.modules) ? role.modules : [];
  return mods.some(mod => {
    if (mod === path) return true;
    if (mod === '/settings' && (path === '/company-settings' || path.startsWith('/settings'))) return true;
    if (mod === '/company-settings' && (path === '/settings' || path.startsWith('/company-settings'))) return true;
    if (mod !== '/' && path.startsWith(mod)) return true;
    return false;
  });
}

/**
 * Checks whether the account is eligible for the Admin-only Mobile App (/mobile).
 * Strictly limited to Super Admin and Plant Head / Admin roles.
 */
export function isAdminMobileEligible(
  user: User | null | undefined,
  role: Role | null | undefined
): boolean {
  if (!user && !role) return false;
  if (isSuperAdminRole(user, role)) return true;

  const roleId = String(role?.id || user?.roleId || '').toLowerCase();
  const roleName = String(role?.name || user?.roleName || '').toLowerCase();
  const username = String(user?.username || '').toLowerCase();

  return roleId === 'admin' || username === 'admin' || roleName.includes('admin');
}
