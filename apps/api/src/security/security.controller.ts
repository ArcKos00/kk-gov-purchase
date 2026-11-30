import {
  Controller, Get, Header, HttpCode, type OnModuleInit, Post, Req, Res, UnauthorizedException,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { acceptClientEvents, policyResponse, writeSecurityEvent } from '@k2/security/server';
import { currentUser } from '../audit/audit-context';
import { Public } from '../auth/auth.guard';
import type { SessionRequest } from '../auth/session';
import { writeAuditEvent } from '@k2/security/audit';
import { securityEventContext, securityPolicyFor, securityStartupEvents } from './security';
import { auditClientEvents } from './audit';

/**
 * Два маршрути безпекового шаблону К-2 (`@k2/security`, security.ts) — поза префіксом `/api` (setup.ts), як і
 * в інших застосунках К-2.
 *
 * Події — один рядок ECS JSON на подію в stdout (`writeSecurityEvent`, рядок починається з `{"@timestamp"`), повз
 * pino: logger застосунку їх не обгортає. Звідти — Filebeat → SIEM (`event.dataset: k2.security`).
 */
@Public()
@ApiTags('Безпековий шаблон К-2')
@Controller('k2-security')
export class SecurityController implements OnModuleInit {
  /** Перемикач середовища — теж слід: на старті по запису на кожен. */
  onModuleInit(): void {
    for (const e of securityStartupEvents()) writeSecurityEvent(e);
  }

  /**
   * Політика для цієї людини: хто на знаку, чи заборонено друк. Без входу (сторінка входу, анонімний перегляд) —
   * усе ввімкнено, знак з назвою застосунку. `no-store, private` — проксі, Cloudflare і диск браузера її не
   * кешують (інакше на спільному ПК знак показав би попередню людину).
   */
  @ApiOperation({ summary: 'Політика безпекового шаблону', description: 'Хто на водяному знаку, чи заборонено друк; no-store.' })
  @Get('policy')
  policy(@Req() req: SessionRequest, @Res() res: Response): void {
    const answer = policyResponse(securityPolicyFor(currentUser(req)));
    res.status(answer.status).set(answer.headers).send(answer.body);
  }

  /**
   * Події з браузера: спроба друку, підробка знака, політика не прочиталась. 403 / 401 / 413 / 400 віддає брама
   * `securityEventsGate` (setup.ts) ще до парсерів Nest; тут — лише відомі дії, ≤ 20 за запит
   * (`acceptClientEvents`), і 204 навіть якщо жодної не прийнято.
   */
  @ApiOperation({ summary: 'Події безпекового шаблону з браузера', description: 'Спроба друку, підробка знака тощо → SIEM.' })
  @ApiResponse({ status: 401, description: 'Потрібно увійти' })
  @ApiResponse({ status: 403, description: 'Запит з іншого сайту' })
  @Post('events')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store, private')
  events(@Req() req: SessionRequest): void {
    const user = currentUser(req);
    if (!user) throw new UnauthorizedException('Потрібно увійти');
    for (const e of acceptClientEvents(req.body, securityEventContext(req, user))) writeSecurityEvent(e);
  }

  /**
   * Дії сторінки для журналу дій К-2 (`k2.audit`): відкриття сторінок, вивантаження у файл (`export`), помилки
   * браузера — те, чого сервер сам не бачить (`installAudit` / `reportAction`, apps/web/src/Security.tsx). Брама та
   * сама, що й для events (403 / 401 / 413 / 400); тут — ≤ 50 дій (`acceptAuditClientEvents`), по рядку ECS у stdout.
   */
  @ApiOperation({ summary: 'Дії сторінки для журналу дій', description: 'Сторінки, вивантаження у файл, помилки браузера → SIEM (k2.audit).' })
  @ApiResponse({ status: 401, description: 'Потрібно увійти' })
  @ApiResponse({ status: 403, description: 'Запит з іншого сайту' })
  @Post('audit')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store, private')
  audit(@Req() req: SessionRequest): void {
    if (!currentUser(req)) throw new UnauthorizedException('Потрібно увійти');
    for (const e of auditClientEvents(req, req.body)) writeAuditEvent(e);
  }
}
