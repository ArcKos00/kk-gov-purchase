import type { Request } from 'express';
import 'express-session';

export interface SessionUser {
  /** `sub` з Keycloak */
  id: string;
  username: string;
  displayName: string | null;
  /** Має роль адміністратора (ADMIN_ROLE) — бачить журнал дій. У сесіях до цієї зміни поля нема → не адмін. */
  admin?: boolean;
  /** Ролі realm Keycloak (realm_access.roles) — для журналу дій К-2 (`k2.audit`). У сесіях до 1.5.0 поля нема. */
  roles?: string[];
}

declare module 'express-session' {
  interface SessionData {
    /** Незавершений вхід через сторінку Keycloak (PKCE) — прибирається після callback. */
    login?: { verifier: string; state: string; returnTo: string };
    user?: SessionUser;
    /** Токени — лише для виходу (revoke / end-session); застосунок ними нікуди не ходить. */
    accessToken?: string;
    idToken?: string;
    /** password — форма застосунку; code — сторінка Keycloak (тоді при виході закриваємо і SSO Keycloak). */
    grant?: 'password' | 'code';
    /** epoch ms: після цього вхід не діє (SESSION_MAX_HOURS від логіну, не подовжується) */
    expiresAt?: number;
  }
}

export type SessionRequest = Request & {
  session?: import('express-session').Session & Partial<import('express-session').SessionData>;
};

export const DEV_USER: SessionUser = { id: 'dev', username: 'dev', displayName: 'Розробник (AUTH_DISABLED)', admin: true };
