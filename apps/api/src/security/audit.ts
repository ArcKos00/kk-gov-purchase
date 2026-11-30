import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Request } from 'express';
import {
  acceptAuditClientEvents, auditMiddleware, noteAudit, type AuditEcsEvent, type AuditPerson,
} from '@k2/security/audit';
import { currentUser } from '../audit/audit-context';
import type { SessionRequest, SessionUser } from '../auth/session';
import { clientIp, SECURITY_APP, securityEnvironment } from './security';

/**
 * Журнал дій людей К-2 (`@k2/security/audit`, контракт — kk-security-lib `spec/README.md` §10): кожен запит людини —
 * один рядок ECS JSON у stdout (`event.dataset: k2.audit`) → Filebeat → SIEM `sec-k2audit-*` → Варта. Хто (з сесії),
 * коли, що (маршрут, параметри), тіло запиту (паролі/токени/ключі — `***`), тіло відповіді при помилці, виняток зі
 * стеком і подробиці застосунку (`noteAudit`: дії з `audit_log` — договори, поставки, нерозподілене, етапи — з
 * «до/після», див. AuditService.recordMany).
 *
 * Це не заміна таблиці `audit_log` (сторінка «Журнал» для адміністратора) — та лишається як є; це другий, спільний
 * для всього К-2 слід у SIEM.
 */

/** Людина запиту — з тієї ж сесії, що й водяний знак (`currentUser`). */
export function auditPerson(user: SessionUser | null): AuditPerson | null {
  if (!user) return null;
  return { id: user.id, login: user.username, name: user.displayName, roles: user.roles ?? null };
}

/** Сесія в журналі — не id кукі, а префікс його SHA-256 (зв'язати запити однієї сесії, не відкриваючи її). */
export function auditSession(req: IncomingMessage): string | null {
  const r = req as SessionRequest;
  const id = r.session?.user ? r.sessionID : undefined;
  return id ? createHash('sha256').update(id).digest('hex').slice(0, 16) : null;
}

/**
 * Що не пишемо: статика фронту й сторінки SPA (відкриття сторінки пише браузер — `page_open` через
 * `/k2-security/audit`), довгий потік живих оновлень SSE `/api/events`, сам прийом дій сторінки (кожна дія з нього —
 * окрема подія) і кліки старого журналу (`/api/audit/events` — уже в `audit_log`); health — як у бібліотеці.
 */
export function auditSkip(req: IncomingMessage): boolean {
  const path = (req.url ?? '/').split('?')[0]!.toLowerCase().replace(/\/{2,}/g, '/');
  if (req.method === 'OPTIONS' || req.method === 'HEAD') return true;
  if (!/^\/(api|auth|k2-security)(\/|$)/.test(path)) return true;
  return /^\/api\/(health|events|audit\/events)\/?$/.test(path) || /^\/k2-security\/audit\/?$/.test(path);
}

/** Адаптер — першим у setup.ts (до CORS, сесії й парсерів тіла): бачить і 403 від origin-check, і 401 від AuthGuard. */
export const k2Audit = (write?: (line: string) => void) =>
  auditMiddleware({
    app: SECURITY_APP,
    environment: securityEnvironment(),
    who: (req) => auditPerson(currentUser(req as SessionRequest)),
    session: auditSession,
    sourceIp: (req) => clientIp((req as Request).ip ?? req.socket?.remoteAddress),
    skip: auditSkip,
    write,
  });

/** Дії сторінки з `POST /k2-security/audit` → події `gov-purchase.ui.<дія>` (лише з людиною). */
export function auditClientEvents(req: Request, body: unknown): AuditEcsEvent[] {
  return acceptAuditClientEvents(body, {
    app: SECURITY_APP,
    environment: securityEnvironment(),
    person: auditPerson(currentUser(req as SessionRequest)),
    session: auditSession(req),
    sourceIp: clientIp(req.ip),
    userAgent: req.get('user-agent') || undefined,
    requestId: req.get('x-request-id') || undefined,
  });
}

export { noteAudit };
