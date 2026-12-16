// @ts-nocheck — express types resolved at module-host install time.
/**
 * Write gate for the scrapers module's `/api/scrapers/*` routes.
 *
 * Every route in api.ts runs as service_role, so RLS does not apply to it.
 * Before this gate, anyone who could reach the api host could create a scraper
 * with an arbitrary URL, repoint an existing one, start any scraper (enabled or
 * not), or delete scrapers and jobs. This gate requires a signed-in admin for
 * every method that changes state.
 *
 * Read methods (GET/HEAD) and CORS preflights (OPTIONS) pass through
 * unchanged. Locking the reads down too is a separate change: the job-stream
 * route is consumed by EventSource, which cannot send an Authorization header.
 *
 * The gate is applied with `app.use('/api/scrapers', ...)` before any route is
 * registered, so a write route added later is covered without anyone having to
 * remember to wire it up.
 */

import type { Request, Response, NextFunction } from 'express';
import { requireJwt, type VerifyClient } from './require-jwt.ts';

/** Matches public.is_admin(): super_admin, admin and editor, and the row must be active. */
export const ADMIN_ROLES = ['super_admin', 'admin', 'editor'];

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Looks up the caller's admin_profiles row. Injected so the gate is testable. */
export type AdminLookup = (
  userId: string,
) => Promise<{ data: { role?: string; is_active?: boolean } | null; error: unknown }>;

// Same envelope as the rest of this module's routes: `error` is a string, which
// is what the admin UI displays.
function deny(res: Response, status: number, code: string, message: string): void {
  try {
    res.status(status).json({ success: false, error: message, code });
  } catch {
    // response already sent — nothing further to do
  }
}

/**
 * Authorization step. Runs after requireJwt has set req.userId. Fails closed on
 * a missing user, a lookup error, an inactive profile, or a non-admin role.
 */
export function requireAdmin(lookup: AdminLookup) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      if (process.env.GATEWAZE_TEST_DISABLE_AUTH === '1' && process.env.NODE_ENV !== 'production') {
        next();
        return;
      }
      const userId = (req as Request & { userId?: string }).userId;
      if (!userId) {
        deny(res, 401, 'unauthenticated', 'Authentication required');
        return;
      }
      const { data, error } = await lookup(userId);
      if (error) {
        deny(res, 500, 'INTERNAL_ERROR', 'Could not verify permissions');
        return;
      }
      if (!data || data.is_active !== true || !ADMIN_ROLES.includes(data.role ?? '')) {
        deny(res, 403, 'forbidden', 'Admin access required');
        return;
      }
      next();
    } catch (err) {
      // Express 4 does not catch rejections from async middleware; an
      // unhandledRejection here would take the api process down. Deny instead.
      console.error('[scrapers requireAdmin] authorization check threw; denying request', err);
      deny(res, 500, 'INTERNAL_ERROR', 'Could not verify permissions');
    }
  };
}

/**
 * The combined gate: reads pass, everything else must be a signed-in admin.
 */
export function scraperWriteGate(getVerifyClient: () => VerifyClient | null, lookup: AdminLookup) {
  const authenticate = requireJwt(getVerifyClient);
  const authorize = requireAdmin(lookup);
  return (req: Request, res: Response, next: NextFunction): void => {
    if (READ_METHODS.has(String(req.method).toUpperCase())) {
      next();
      return;
    }
    void authenticate(req, res, () => {
      void authorize(req, res, next);
    });
  };
}
