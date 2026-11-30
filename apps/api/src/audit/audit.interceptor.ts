import { CallHandler, ExecutionContext, HttpException, Injectable, NestInterceptor } from '@nestjs/common';
import { catchError, from, mergeMap, Observable, throwError } from 'rxjs';
import type { SessionRequest } from '../auth/session';
import { noteAudit } from '../security/audit';
import { auditContext } from './audit-context';
import { AuditService } from './audit.service';

const WRITE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const BODY_MAX = 8 * 1024;

/** contracts/5/..., deliveries/7 → що це за сутність і до якого договору */
export function entityOfPath(path: string) {
  const contract = path.match(/\/contracts\/(\d+)/);
  const delivery = path.match(/\/deliveries\/(\d+)/);
  const pool = path.match(/\/pool\/(\d+)/);
  return {
    contractId: contract ? Number(contract[1]) : null,
    entityType: delivery ? 'delivery' : contract ? 'contract' : pool ? 'pool' : null,
    entityId: delivery ? Number(delivery[1]) : contract ? Number(contract[1]) : pool ? Number(pool[1]) : null,
  };
}

/** Тіло запиту для журналу: JSON — як є (з обмеженням розміру), файл — лише ім'я і розмір. */
function bodyOf(req: SessionRequest & { file?: Express.Multer.File }) {
  const file = req.file ? { name: Buffer.from(req.file.originalname, 'latin1').toString('utf8'), size: req.file.size } : undefined;
  let body: unknown = req.body;
  const text = body === undefined ? '' : JSON.stringify(body);
  if (text.length > BODY_MAX) body = { truncated: true, start: text.slice(0, BODY_MAX) };
  return { body, file };
}

/** Повідомлення помилки для людини: `message` відповіді Nest, інакше повідомлення винятку; `withErrors` — і перше поле з 422. */
function messageOf(err: unknown, withErrors = false): string {
  const response = err instanceof HttpException ? err.getResponse() : undefined;
  const m =
    typeof response === 'object' && response && 'message' in response && typeof response.message === 'string'
      ? response.message
      : (err as Error)?.message;
  if (withErrors && typeof response === 'object' && response && 'errors' in response && response.errors && typeof response.errors === 'object') {
    const first = Object.values(response.errors as Record<string, unknown>).find((v) => typeof v === 'string');
    if (typeof first === 'string') return m && m !== first ? `${m}: ${first}` : first;
  }
  return m || 'помилка';
}

/**
 * Невдалі спроби змінити дані (422, 404, 409, 500...) — теж у журнал: видно, хто намагався
 * видалити чи змінити і що саме відповів сервер. Успішні зміни пишуть самі сервіси (з описом і знімками).
 */
@Injectable()
export class AuditFailuresInterceptor implements NestInterceptor {
  constructor(private readonly audit: AuditService) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = ctx.switchToHttp().getRequest<SessionRequest>();
    if (ctx.getType() !== 'http') return next.handle();
    return this.handle(req, next).pipe(
      catchError((err: unknown) => {
        // Журнал К-2 (k2.audit): помилка 5xx — зі стеком; 4xx — причина людською мовою (повідомлення відповіді).
        const status = err instanceof HttpException ? err.getStatus() : 500;
        noteAudit(req, status >= 500 ? { error: err } : { reason: messageOf(err, true) });
        return throwError(() => err);
      }),
    );
  }

  private handle(req: SessionRequest, next: CallHandler): Observable<unknown> {
    // Лише API даних: /auth/* не пишемо (у тілі входу — пароль), /api/audit/* — щоб журнал не писав сам себе.
    if (!WRITE.has(req.method) || !req.path.startsWith('/api/') || req.path.startsWith('/api/audit/')) return next.handle();
    return next.handle().pipe(
      catchError((err: unknown) => {
        const status = err instanceof HttpException ? err.getStatus() : 500;
        const response = err instanceof HttpException ? err.getResponse() : undefined;
        const message = messageOf(err);
        const errors = typeof response === 'object' && response && 'errors' in response ? response.errors : undefined;
        const record = this.audit.recordSafe(auditContext(req), {
          action: 'request.failed',
          success: false,
          ...entityOfPath(req.path),
          summary: `Невдала спроба ${req.method} ${req.path} → ${status}: ${message}`,
          details: { method: req.method, path: req.originalUrl, status, message, errors, ...bodyOf(req) },
        });
        // відповідь із помилкою — лише після запису в журнал
        return from(record).pipe(mergeMap(() => throwError(() => err)));
      }),
    );
  }
}
