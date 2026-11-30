import fs from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';
import type { AuditEcsEvent } from '@k2/security/audit';
import type { ContractDetails } from '@order-tracking/shared';
import { AppModule } from '../src/app.module';
import { config } from '../src/config';
import { setupApp } from '../src/setup';
import { auditSkip } from '../src/security/audit';

/** Журнал дій людей К-2 (`k2.audit`, security/audit.ts): подія на кожен запит людини — у stdout, як забирає Filebeat. */
let app: INestApplication;
let http: ReturnType<typeof request>;
let stdout: jest.SpyInstance;
let lines: string[];

beforeAll(async () => {
  const ds = await new DataSource({ type: 'postgres', url: config.databaseUrl }).initialize();
  await ds.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await ds.destroy();
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication();
  setupApp(app); // AUTH_DISABLED з setup-env: людина — dev-користувач
  await app.init();
  http = request(app.getHttpServer());
});

afterAll(async () => {
  await app.close();
  fs.rmSync(config.uploadsDir, { recursive: true, force: true });
});

beforeEach(() => {
  lines = [];
  const write = process.stdout.write.bind(process.stdout);
  stdout = jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array, ...rest: unknown[]) => {
    const text = String(chunk);
    if (text.includes('"k2.audit"')) {
      lines.push(text);
      return true;
    }
    return (write as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write);
});
afterEach(() => stdout.mockRestore());

/** Подія вже записана після `finish` відповіді — чекаємо цикл подій. */
const events = async (): Promise<AuditEcsEvent[]> => {
  await new Promise((r) => setImmediate(r));
  return lines.map((l) => JSON.parse(l) as AuditEcsEvent);
};

const contract = {
  number: 'К-1', counterparty: 'ТОВ "Ромашка"', contractDate: '2026-09-01', expectedDeliveryDate: null, notes: null,
  items: [{ name: 'Болт', unit: 'шт', quantity: 100 }],
};

describe('журнал дій К-2 (k2.audit)', () => {
  let c: ContractDetails;

  it('створення договору: людина, тіло запиту з маскованим паролем, дія й подробиці застосунку', async () => {
    c = (await http.post('/api/contracts').set('user-agent', 'jest').send({ ...contract, password: 'секрет-123' })
      .expect(201)).body;
    const [e, ...rest] = await events();
    expect(rest).toEqual([]);
    expect(e).toMatchObject({
      event: { dataset: 'k2.audit', action: 'gov-purchase.contract.create', outcome: 'success', type: ['creation'] },
      service: { name: 'gov-purchase' },
      user: { id: 'dev', name: 'dev', full_name: 'Розробник (AUTH_DISABLED)' },
      http: { request: { method: 'POST' }, response: { status_code: 201 } },
      url: { path: '/api/contracts' },
      k2: { audit: { route: '/api/contracts' } },
      user_agent: { original: 'jest' },
    });
    const body = e!.http.request.body!.content!;
    expect(body).toContain('"password":"***"');
    expect(body).not.toContain('секрет-123');
    expect(body).toContain('Болт');
    const details = JSON.parse(e!.k2.audit.details!);
    expect(details).toMatchObject({ entity: { type: 'contract', id: c.id }, contractId: c.id });
    expect(details.summary).toContain('К-1');
  });

  it('зміна договору — «до/після» в подробицях', async () => {
    await http.put(`/api/contracts/${c.id}`).send({ ...contract, notes: 'терміново', items: [{ id: c.items[0]!.id, name: 'Болт', unit: 'шт', quantity: 120 }] })
      .expect(200);
    const [e] = await events();
    expect(e).toMatchObject({ event: { action: 'gov-purchase.contract.update' }, k2: { audit: { route: '/api/contracts/:id', params: JSON.stringify({ id: String(c.id) }) } } });
    const { data } = JSON.parse(e!.k2.audit.details!);
    expect(data.before.notes).toBeNull();
    expect(data.after.notes).toBe('терміново');
  });

  it('невдала спроба: 422 з тілом відповіді й причиною', async () => {
    await http.post(`/api/contracts/${c.id}/deliveries`)
      .field('data', JSON.stringify({ date: '2026-09-15', invoiceNumber: 'ВН-1', notes: null, lines: [{ orderItemId: c.items[0]!.id, quantity: 9999 }] }))
      .expect(422);
    const [e] = await events();
    expect(e).toMatchObject({ event: { outcome: 'failure' }, http: { response: { status_code: 422 } } });
    expect(e!.event.reason).toBeTruthy();
    expect(e!.http.response.body?.content).toContain('errors');
  });

  it('POST /k2-security/audit приймає дію сторінки; сам запит прийому окремо не пишеться', async () => {
    await http.post('/k2-security/audit').set('sec-fetch-site', 'same-origin')
      .send({ events: [{ action: 'page_open', page: '/contracts' }, { action: 'export', page: '/contracts', details: { format: 'xlsx', rows: 3 } }] })
      .expect(204);
    const list = await events();
    expect(list.map((e) => e.event.action)).toEqual(['gov-purchase.ui.page_open', 'gov-purchase.ui.export']);
    expect(list[1]).toMatchObject({ user: { id: 'dev', name: 'dev' }, http: { request: { method: 'UI' } } });
    expect(JSON.parse(list[1]!.k2.audit.details!)).toMatchObject({ format: 'xlsx', rows: 3 });
  });

  it('POST /k2-security/audit: 403 з іншого сайту, 400 не JSON', async () => {
    await http.post('/k2-security/audit').set('sec-fetch-site', 'cross-site').send({ events: [{ action: 'export' }] }).expect(403);
    await http.post('/k2-security/audit').set('content-type', 'application/json').send('{"events": [').expect(400);
    expect(await events()).toEqual([]);
  });

  it('не пишемо: health, SSE, статику й сторінки SPA', () => {
    const req = (url: string, method = 'GET') => ({ url, method }) as never;
    expect(auditSkip(req('/api/health'))).toBe(true);
    expect(auditSkip(req('/api/events'))).toBe(true);
    expect(auditSkip(req('/assets/index-abc.js'))).toBe(true);
    expect(auditSkip(req('/contracts/5'))).toBe(true);
    expect(auditSkip(req('/k2-security/audit', 'POST'))).toBe(true);
    expect(auditSkip(req('/api/contracts?page=2'))).toBe(false);
    expect(auditSkip(req('/auth/me'))).toBe(false);
  });
});
