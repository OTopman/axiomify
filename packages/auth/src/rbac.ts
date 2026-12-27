import type {
  AxiomifyRequest,
  AxiomifyResponse,
  RouteMiddleware,
} from '@axiomify/core';
import type { AuthUser } from './index';

export interface RbacOptions<U extends AuthUser = AuthUser> {
  /**
   * Whether the user must match `'any'` or `'all'` of the required items.
   * Defaults to `'any'` for `requireRoles` and `'all'` for `requirePermissions`.
   */
  mode?: 'any' | 'all';
  /** Custom user extractor. Defaults to `req.state.user`. */
  getUser?: (req: AxiomifyRequest) => U | undefined;
  /** Custom role list extractor. Defaults to `user.roles` or `[user.role]`. */
  extractRoles?: (user: U) => readonly string[];
  /**
   * Custom permission extractor. Defaults to `user.permissions`, falling back
   * to whitespace-delimited OAuth `user.scope` / `user.scopes`.
   */
  extractPermissions?: (user: U) => readonly string[];
  /** Custom 401 message when unauthenticated. */
  unauthenticatedMessage?: string;
  /** Custom 403 message when unauthorized. */
  forbiddenMessage?: string;
}

export interface AuthorizeOptions<U extends AuthUser = AuthUser> {
  /** Custom user extractor. Defaults to `req.state.user`. */
  getUser?: (req: AxiomifyRequest) => U | undefined;
  /** Custom 401 message when unauthenticated. */
  unauthenticatedMessage?: string;
  /** Custom 403 message when the policy denies access. */
  forbiddenMessage?: string;
}

function defaultGetUser<U extends AuthUser>(
  req: AxiomifyRequest,
): U | undefined {
  return req.state?.user as U | undefined;
}

function defaultExtractRoles(user: AuthUser): readonly string[] {
  if (Array.isArray(user.roles)) {
    return user.roles.filter((r): r is string => typeof r === 'string');
  }
  if (typeof user.role === 'string' && user.role.length > 0) {
    return [user.role];
  }
  return [];
}

function defaultExtractPermissions(user: AuthUser): readonly string[] {
  if (Array.isArray(user.permissions)) {
    return user.permissions.filter((p): p is string => typeof p === 'string');
  }
  if (Array.isArray(user.scopes)) {
    return user.scopes.filter((s): s is string => typeof s === 'string');
  }
  if (typeof user.scope === 'string' && user.scope.trim().length > 0) {
    return user.scope.trim().split(/\s+/);
  }
  return [];
}

function matchesRequirements(
  owned: readonly string[],
  required: readonly string[],
  mode: 'any' | 'all',
): boolean {
  if (required.length === 0) return true;
  const ownedSet = new Set(owned);
  if (mode === 'all') {
    for (let i = 0; i < required.length; i++) {
      if (!ownedSet.has(required[i])) return false;
    }
    return true;
  }
  for (let i = 0; i < required.length; i++) {
    if (ownedSet.has(required[i])) return true;
  }
  return false;
}

/**
 * Route middleware enforcing role membership on the authenticated user
 * (`req.state.user`). Returns `401` if unauthenticated and `403` if the user
 * lacks the required role(s).
 */
export function requireRoles<U extends AuthUser = AuthUser>(
  roles: string | readonly string[],
  options: RbacOptions<U> = {},
): RouteMiddleware {
  const required = Array.isArray(roles) ? [...roles] : [roles];
  const mode = options.mode ?? 'any';
  const getUser = options.getUser ?? defaultGetUser<U>;
  const extractRoles = options.extractRoles ?? defaultExtractRoles;
  const unauthMsg = options.unauthenticatedMessage ?? 'Unauthorized';
  const forbiddenMsg =
    options.forbiddenMessage ?? 'Forbidden: Insufficient role';

  return (req: AxiomifyRequest, res: AxiomifyResponse) => {
    const user = getUser(req);
    if (!user) {
      res.status(401).send(null, unauthMsg);
      return;
    }
    if (!matchesRequirements(extractRoles(user), required, mode)) {
      res.status(403).send(null, forbiddenMsg);
      return;
    }
  };
}

/**
 * Route middleware enforcing fine-grained permissions (or OAuth scopes) on the
 * authenticated user (`req.state.user`). Defaults to requiring `'all'` listed
 * permissions.
 */
export function requirePermissions<U extends AuthUser = AuthUser>(
  permissions: string | readonly string[],
  options: RbacOptions<U> = {},
): RouteMiddleware {
  const required = Array.isArray(permissions)
    ? [...permissions]
    : [permissions];
  const mode = options.mode ?? 'all';
  const getUser = options.getUser ?? defaultGetUser<U>;
  const extractPermissions =
    options.extractPermissions ?? defaultExtractPermissions;
  const unauthMsg = options.unauthenticatedMessage ?? 'Unauthorized';
  const forbiddenMsg =
    options.forbiddenMessage ?? 'Forbidden: Insufficient permissions';

  return (req: AxiomifyRequest, res: AxiomifyResponse) => {
    const user = getUser(req);
    if (!user) {
      res.status(401).send(null, unauthMsg);
      return;
    }
    if (!matchesRequirements(extractPermissions(user), required, mode)) {
      res.status(403).send(null, forbiddenMsg);
      return;
    }
  };
}

/**
 * Route middleware enforcing an arbitrary ABAC / resource-ownership predicate.
 * Returns `401` if unauthenticated and `403` if `policy(user, req)` resolves
 * to `false`.
 */
export function authorize<U extends AuthUser = AuthUser>(
  policy: (user: U, req: AxiomifyRequest) => boolean | Promise<boolean>,
  options: AuthorizeOptions<U> = {},
): RouteMiddleware {
  const getUser = options.getUser ?? defaultGetUser<U>;
  const unauthMsg = options.unauthenticatedMessage ?? 'Unauthorized';
  const forbiddenMsg = options.forbiddenMessage ?? 'Forbidden';

  return async (req: AxiomifyRequest, res: AxiomifyResponse) => {
    const user = getUser(req);
    if (!user) {
      res.status(401).send(null, unauthMsg);
      return;
    }
    const allowed = await policy(user, req);
    if (!allowed) {
      res.status(403).send(null, forbiddenMsg);
      return;
    }
  };
}
