import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { buildApp } from '../src/app.js';
import { findAnalysisByDate, saveAnalysisRecord, withAnalysisDateLock } from '../src/analysisRepository.js';
import { migrate } from '../src/migrate.js';
import type { AnalysisRecord, AnalysisScenario } from '../src/analysis/types.js';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL must point to a disposable PostgreSQL database. Tests use an isolated schema.');
const schema = `test_${randomUUID().replaceAll('-', '')}`;
const admin = new Pool({ connectionString: url });
const pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
const app = buildApp({ pool, origin: 'http://localhost:5173', secureCookies: false });
const headers = { origin: 'http://localhost:5173' };
const password = 'testing-a-long-secret';
function cookie(response: { headers: Record<string, unknown> }) {
  return String(response.headers['set-cookie']).split(';')[0]!;
}
function waitingScenario(name: 'A' | 'B'): AnalysisScenario {
  return {
    name,
    direction: 'wait',
    context: 'No hay una configuración confirmada.',
    preconditions: 'Esperar cierre de vela.',
    m15Zone: 'No disponible',
    m5Confirmation: 'Esperar confirmación.',
    entryType: 'wait',
    entryLow: null,
    entryHigh: null,
    stopLoss: null,
    takeProfits: [null, null, null],
    cancellation: 'No aplica.',
    management: 'No aplica.',
    validity: 'Reanalizar tras nuevo cierre.',
    invalidation: 'No aplica.',
    rationale: 'Esperar.',
  };
}
function analysisRecord(analysisDate: string, status: AnalysisRecord['status']): AnalysisRecord {
  return {
    analysisDate,
    status,
    report: status === 'published'
      ? {
          macro: 'H4 alcista', confluence: 'EMA alineadas', entryPlan: 'Esperar BOS M5',
          scenarios: [waitingScenario('A'), waitingScenario('B')],
        }
      : null,
    sources: {
      market: [],
      calendar: { status: 'unavailable', summary: 'No se pudo verificar el calendario.', citations: [] },
    },
    referencePrice: status === 'published' ? '2000.00' : null,
    referenceAt: status === 'published' ? '2026-11-18T12:00:00Z' : null,
    generatedAt: status === 'published' ? '2026-11-18T12:01:00Z' : null,
    model: status === 'published' ? 'gemini-test' : null,
    promptVersion: status === 'published' ? 'test-v1' : null,
    errorCode: status === 'failed' ? 'provider_error' : null,
  };
}
before(async () => {
  await admin.query(`CREATE SCHEMA ${schema}`);
  await migrate(pool);
  await migrate(pool);
  await app.ready();
});
after(async () => {
  await app.close();
  await pool.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

test('anonymous users have no session', async () => {
  assert.equal((await app.inject('/api/auth/me')).statusCode, 401);
  assert.equal((await app.inject('/api/dashboard')).statusCode, 404);
});

test('registration is atomic and case-normalized duplicate requests create one user', async () => {
  const payload = { name: 'Test Investor', email: ' Investor@Example.com ', password };
  const results = await Promise.all(Array.from({ length: 4 }, () => app.inject({ method: 'POST', url: '/api/auth/register', headers, payload })));
  assert.deepEqual(results.map(r => r.statusCode).sort(), [201, 409, 409, 409]);
  const registered = results.find(r => r.statusCode === 201)!;
  assert.match(String(registered.headers['set-cookie']), /HttpOnly/);
  assert.match(String(registered.headers['set-cookie']), /SameSite=Strict/);
  const user = registered.json().user;
  assert.equal(user.email, 'investor@example.com');
  const stored = await pool.query('SELECT token_hash FROM sessions WHERE user_id = $1', [user.id]);
  assert.notEqual(stored.rows[0].token_hash, cookie(registered).split('=')[1]);
});

test('unsafe requests require exact origin and reject client-owned identities', async () => {
  for (const origin of [undefined, 'https://evil.example']) {
    const response = await app.inject({ method: 'POST', url: '/api/auth/login', headers: origin ? { origin } : {}, payload: { email: 'x@example.com', password } });
    assert.equal(response.statusCode, 403);
  }
  const invalid = await app.inject({ method: 'POST', url: '/api/auth/register', headers, payload: { name: 'Other', email: 'other@example.com', password, userId: 'x', role: 'admin' } });
  assert.equal(invalid.statusCode, 400);
});

test('profile updates use session identity; expiry and logout revoke access', async () => {
  const register = async (email: string) => app.inject({ method: 'POST', url: '/api/auth/register', headers, payload: { name: 'Private Investor', email, password } });
  const a = await register('client-a@example.com');
  const b = await register('client-b@example.com');
  const aHeaders = { ...headers, cookie: cookie(a) };
  const bHeaders = { ...headers, cookie: cookie(b) };
  assert.equal((await app.inject({ url: '/api/auth/me', headers: aHeaders })).json().user.id, a.json().user.id);
  assert.equal((await app.inject({ url: '/api/auth/me', headers: bHeaders })).json().user.id, b.json().user.id);
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/profile', headers, payload: { name: 'Anonymous' } })).statusCode, 401);
  const invalid = await app.inject({ method: 'PATCH', url: '/api/profile', headers: aHeaders, payload: { name: 'Attack', userId: b.json().user.id } });
  assert.equal(invalid.statusCode, 400);
  const updated = await app.inject({ method: 'PATCH', url: '/api/profile', headers: aHeaders, payload: { name: 'Updated Name' } });
  assert.equal(updated.json().user.name, 'Updated Name');
  assert.equal((await app.inject({ url: '/api/auth/me', headers: bHeaders })).json().user.name, 'Private Investor');
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/logout', headers: aHeaders })).statusCode, 204);
  assert.equal((await app.inject({ url: '/api/auth/me', headers: aHeaders })).statusCode, 401);
  await pool.query("UPDATE sessions SET expires_at = NOW() - INTERVAL '1 hour' WHERE user_id = $1", [b.json().user.id]);
  assert.equal((await app.inject({ url: '/api/auth/me', headers: bHeaders })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/login', headers, payload: { email: 'client-a@example.com', password: 'incorrect-secret' } })).statusCode, 401);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers, payload: { email: 'CLIENT-A@example.com', password } });
  assert.equal(login.statusCode, 200);
  const rotated = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { ...headers, cookie: cookie(login) }, payload: { email: 'client-a@example.com', password } });
  assert.notEqual(cookie(login), cookie(rotated));
  assert.equal((await app.inject({ url: '/api/auth/me', headers: { cookie: cookie(login) } })).statusCode, 401);
});

test('database session failure rolls back the new user', async () => {
  await pool.query("CREATE FUNCTION reject_session() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test session failure'; END $$");
  await pool.query('CREATE TRIGGER reject_session BEFORE INSERT ON sessions FOR EACH ROW EXECUTE FUNCTION reject_session()');
  try {
    const response = await app.inject({ method: 'POST', url: '/api/auth/register', headers, payload: { name: 'Rollback', email: 'rollback@example.com', password } });
    assert.equal(response.statusCode, 500);
    assert.equal((await pool.query('SELECT id FROM users WHERE email = $1', ['rollback@example.com'])).rowCount, 0);
  } finally {
    await pool.query('DROP TRIGGER reject_session ON sessions');
    await pool.query('DROP FUNCTION reject_session()');
  }
});

test('starter catalog has actual text lessons and health checks PostgreSQL', async () => {
  assert.equal((await app.inject('/api/health')).statusCode, 200);
  const content = (await app.inject('/api/content')).json();
  assert.equal(content.courses.length, 3);
  assert.ok(content.courses.every((course: { body: string[] }) => course.body.length >= 3));
  assert.equal(content.analyses, undefined);
});

test('daily analyses are unique by date and public history is descending and paginated', async () => {
  await saveAnalysisRecord(pool, analysisRecord('2026-11-18', 'published'));
  await saveAnalysisRecord(pool, analysisRecord('2026-11-17', 'insufficient_data'));
  await saveAnalysisRecord(pool, analysisRecord('2026-11-16', 'failed'));
  // Reintentar el mismo día actualiza el registro sin duplicar el historial.
  await saveAnalysisRecord(pool, analysisRecord('2026-11-18', 'published'));
  assert.equal((await pool.query("SELECT count(*)::int AS count FROM market_analyses WHERE analysis_date = '2026-11-18'")).rows[0].count, 1);

  const first = await app.inject('/api/analysis?limit=2');
  assert.equal(first.statusCode, 200);
  assert.deepEqual(first.json().analyses.map((record: { analysisDate: string }) => record.analysisDate), ['2026-11-18', '2026-11-17']);
  assert.equal(first.json().nextBefore, '2026-11-16');
  assert.equal(first.json().analyses[0].report.macro, 'H4 alcista');
  assert.equal(first.json().analyses[1].report, null);

  const second = await app.inject(`/api/analysis?before=${first.json().nextBefore}&limit=2`);
  assert.equal(second.statusCode, 200);
  assert.deepEqual(second.json().analyses.map((record: { analysisDate: string }) => record.analysisDate), ['2026-11-16']);
  assert.equal(second.json().nextBefore, null);
  assert.doesNotMatch(JSON.stringify(first.json()), /GEMINI_API_KEY|GOLDPRICE_API_KEY|apiKey/);
});

test('raw Gemini text persists without market prices and replaces a failed daily record', async () => {
  const date = '2026-11-14';
  await saveAnalysisRecord(pool, analysisRecord(date, 'failed'));
  const record = analysisRecord(date, 'published');
  record.report = { rawText: '## Respuesta original\nSin JSON y con limitaciones del modelo.', macro: '', confluence: '', entryPlan: '', scenarios: [] };
  record.marketSource = null;
  record.referencePrice = null;
  record.referenceAt = null;
  await saveAnalysisRecord(pool, record);
  const stored = await findAnalysisByDate(pool, date);
  assert.equal(stored?.status, 'published');
  assert.equal(stored?.report?.rawText, record.report.rawText);
  const response = await app.inject(`/api/analysis?limit=1&before=${date}`);
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().analyses[0].report.rawText, record.report.rawText);
  await pool.query('DELETE FROM market_analyses WHERE analysis_date = $1', [date]);
});

test('daily advisory lock serializes same-date jobs and releases after errors', async () => {
  let releaseFirst!: () => void;
  let markFirstEntered!: () => void;
  const firstEntered = new Promise<void>(resolve => { markFirstEntered = resolve; });
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
  let secondEntered = false;
  const first = withAnalysisDateLock(pool, '2026-11-15', async () => {
    markFirstEntered();
    await firstGate;
    return 'first';
  });
  await firstEntered;
  const second = withAnalysisDateLock(pool, '2026-11-15', async () => {
    secondEntered = true;
    return 'second';
  });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(secondEntered, false);
  releaseFirst();
  assert.deepEqual(await Promise.all([first, second]), ['first', 'second']);
  await assert.rejects(
    withAnalysisDateLock(pool, '2026-11-15', async () => { throw new Error('test failure'); }),
    /test failure/,
  );
  assert.equal(
    await withAnalysisDateLock(pool, '2026-11-15', async () => 'released'),
    'released',
  );
});

test('analysis history validates query parameters and treats before as inclusive', async () => {
  const response = await app.inject('/api/analysis?limit=1&before=2026-11-17');
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json().analyses.map((record: { analysisDate: string }) => record.analysisDate), ['2026-11-17']);
  assert.equal((await app.inject('/api/analysis?limit=31')).statusCode, 400);
  assert.equal((await app.inject('/api/analysis?before=2026-02-31')).statusCode, 400);
});

test('production cookie is host-only and secure; login attempts are rate limited', async () => {
  const production = buildApp({ pool, origin: 'https://app.example.com', secureCookies: true });
  try {
    const registered = await production.inject({ method: 'POST', url: '/api/auth/register', headers: { origin: 'https://app.example.com' }, payload: { name: 'Secure Session', email: 'secure@example.com', password } });
    assert.equal(registered.statusCode, 201);
    const setCookie = String(registered.headers['set-cookie']);
    assert.match(setCookie, /^__Host-xaurix_session=/);
    assert.match(setCookie, /; Secure/);
    assert.doesNotMatch(setCookie, /Domain=/);
    let result;
    for (let attempt = 0; attempt < 11; attempt++) {
      result = await production.inject({ method: 'POST', url: '/api/auth/login', headers: { origin: 'https://app.example.com' }, payload: { email: 'unknown@example.com', password } });
      assert.equal(result.statusCode, attempt === 10 ? 429 : 401);
    }
    assert.equal(typeof result!.json().message, 'string');
  } finally {
    await production.close();
  }
});

test('migration checksum changes are rejected without changing applied schema', async () => {
  const original = await pool.query('SELECT checksum FROM schema_migrations WHERE version = $1', ['001_initial.sql']);
  await pool.query('UPDATE schema_migrations SET checksum = $1 WHERE version = $2', ['0'.repeat(64), '001_initial.sql']);
  try {
    await assert.rejects(migrate(pool), /checksum mismatch/);
    assert.equal((await pool.query("SELECT to_regclass('users') AS table_name")).rows[0].table_name, 'users');
  } finally {
    await pool.query('UPDATE schema_migrations SET checksum = $1 WHERE version = $2', [original.rows[0].checksum, '001_initial.sql']);
  }
});

test('USDT purchase: unique amount, verified transfer, single use of a hash and level unlock', async () => {
  const register = async (email: string) => app.inject({ method: 'POST', url: '/api/auth/register', headers, payload: { name: 'Buyer Person', email, password } });
  const buyer = await register('buyer@example.com');
  const other = await register('other-buyer@example.com');
  const boss = await register('boss@example.com');
  const receiver = '0x0738f7da0ab0e5651b7a8ce4e2dc2dbaf14fbe59';
  const transfer = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  // Cadena simulada: hash -> importe; head controla las confirmaciones.
  const txs = new Map<string, bigint>();
  let head = 1000;
  const rpc = async (method: string, params: unknown[]) => {
    if (method === 'eth_chainId') return '0x1';
    if (method === 'eth_blockNumber') return '0x' + head.toString(16);
    if (method === 'eth_getBlockByNumber') return { hash: '0x' + '11'.repeat(32), timestamp: '0x' + Math.floor(Date.now() / 1000).toString(16) };
    const amount = txs.get(params[0] as string);
    if (amount === undefined) return null;
    return { status: '0x1', blockNumber: '0x3e8', blockHash: '0x' + '11'.repeat(32), logs: [{
      address: '0xdac17f958d2ee523a2206206994597c13d831ec7', topics: [transfer, '0x' + '0'.repeat(64), '0x' + receiver.slice(2).padStart(64, '0')],
      data: '0x' + amount.toString(16).padStart(64, '0'), logIndex: '0x0' }] };
  };
  const shop = buildApp({
    pool, origin: 'http://localhost:5173', secureCookies: false,
    analysis: { adminUserIds: [boss.json().user.id], generate: async () => { throw new Error('not used'); } },
    payments: { rpcs: [rpc, rpc], receiver, confirmations: 32, orderTtlHours: 24 },
  });
  await shop.ready();
  try {
    const as = (response: { headers: Record<string, unknown> }) => ({ ...headers, cookie: cookie(response) });
    const level = (await shop.inject('/api/academy')).json().levels.find((l: { free: boolean }) => !l.free).level as number;
    const levelOf = async (who: { headers: Record<string, unknown> }) =>
      (await shop.inject({ url: '/api/academy', headers: as(who) })).json().levels.find((l: { level: number }) => l.level === level);

    // Sin precio no hay compra; solo un administrador fija precios.
    assert.equal((await shop.inject({ method: 'POST', url: '/api/academy/orders', headers: as(buyer), payload: { level } })).statusCode, 409);
    assert.equal((await shop.inject({ method: 'POST', url: '/api/academy/prices', headers: as(buyer), payload: { level, priceUsdt: '1' } })).statusCode, 403);
    const priced = await shop.inject({ method: 'POST', url: '/api/academy/prices', headers: as(boss), payload: { level, priceUsdt: '49.99' } });
    assert.equal(priced.json().priceUsdt, 49.99);
    assert.equal((await levelOf(other)).priceUsdt, 49.99);
    assert.equal((await shop.inject({ method: 'POST', url: '/api/academy/orders', payload: { level }, headers })).statusCode, 401);

    // Importes únicos por orden abierta y reutilización de la orden del mismo usuario.
    const order = (await shop.inject({ method: 'POST', url: '/api/academy/orders', headers: as(buyer), payload: { level } })).json();
    const again = (await shop.inject({ method: 'POST', url: '/api/academy/orders', headers: as(buyer), payload: { level } })).json();
    const rival = (await shop.inject({ method: 'POST', url: '/api/academy/orders', headers: as(other), payload: { level } })).json();
    assert.equal(again.id, order.id);
    assert.notEqual(rival.amountUsdt, order.amountUsdt);
    assert.match(order.amountUsdt, /^49\.99\d{4}$/);
    assert.equal(order.receiver, receiver);
    const micro = (usdt: string) => BigInt(usdt.replace('.', ''));

    // Otro usuario no puede usar la orden ajena, ni el pago ajeno sirve para su orden (importe distinto).
    const hash = '0x' + 'aa'.repeat(32);
    txs.set(hash, micro(order.amountUsdt));
    assert.equal((await shop.inject({ method: 'POST', url: `/api/academy/orders/${order.id}/transaction`, headers: as(other), payload: { txHash: hash } })).statusCode, 404);
    assert.equal((await shop.inject({ method: 'POST', url: `/api/academy/orders/${rival.id}/transaction`, headers: as(other), payload: { txHash: hash } })).statusCode, 422);
    assert.equal((await shop.inject({ method: 'POST', url: `/api/academy/orders/${order.id}/transaction`, headers: as(buyer), payload: { txHash: 'nope' } })).statusCode, 400);
    const unknown = await shop.inject({ method: 'POST', url: `/api/academy/orders/${order.id}/transaction`, headers: as(buyer), payload: { txHash: '0x' + 'bb'.repeat(32) } });
    assert.equal(unknown.json().status, 'awaiting_payment');

    // Con pocas confirmaciones queda en confirmación y el nivel sigue bloqueado.
    head = 1010;
    const submitted = await shop.inject({ method: 'POST', url: `/api/academy/orders/${order.id}/transaction`, headers: as(buyer), payload: { txHash: hash } });
    assert.equal(submitted.json().status, 'confirming');
    assert.equal(submitted.json().confirmations, 11);
    assert.equal((await levelOf(buyer)).unlocked, false);

    // Tras 32 confirmaciones se marca pagada y solo el comprador ve el nivel desbloqueado.
    head = 1031;
    const paid = await shop.inject({ method: 'POST', url: `/api/academy/orders/${order.id}/refresh`, headers: as(buyer) });
    assert.equal(paid.json().status, 'paid');
    assert.equal((await levelOf(buyer)).unlocked, true);
    assert.equal((await levelOf(buyer)).owned, true);
    assert.equal((await levelOf(other)).unlocked, false);

    // El mismo hash no paga una segunda orden, aunque el importe coincidiera.
    await pool.query('UPDATE academy_orders SET amount_micro = $1 WHERE id = $2', [micro(order.amountUsdt).toString(), rival.id]);
    const reused = await shop.inject({ method: 'POST', url: `/api/academy/orders/${rival.id}/transaction`, headers: as(other), payload: { txHash: hash } });
    assert.equal(reused.statusCode, 409);
    // Puede recomprarse: una nueva orden del mismo nivel.
    const rebuy = await shop.inject({ method: 'POST', url: '/api/academy/orders', headers: as(buyer), payload: { level } });
    assert.equal(rebuy.statusCode, 201);
    assert.notEqual(rebuy.json().id, order.id);
    // Precio mínimo de 1 USDT.
    assert.equal((await shop.inject({ method: 'POST', url: '/api/academy/prices', headers: as(boss), payload: { level, priceUsdt: '0.5' } })).statusCode, 400);

    // Un importe en confirmación sigue reservado aunque su orden haya vencido.
    const third = await register('third-buyer@example.com');
    const pending = (await shop.inject({ method: 'POST', url: '/api/academy/orders', headers: as(third), payload: { level } })).json();
    const pendingHash = '0x' + 'cc'.repeat(32);
    txs.set(pendingHash, micro(pending.amountUsdt));
    head = 1005;
    assert.equal((await shop.inject({ method: 'POST', url: `/api/academy/orders/${pending.id}/transaction`, headers: as(third), payload: { txHash: pendingHash } })).json().status, 'confirming');
    await pool.query("UPDATE academy_orders SET expires_at = now() - interval '1 day' WHERE id = $1", [pending.id]);
    const taken = await pool.query(
      `SELECT count(*)::int AS n FROM academy_orders WHERE amount_micro = $1
         AND (status = 'confirming' OR (status = 'awaiting_payment' AND expires_at > now() - interval '10 minutes'))`, [micro(pending.amountUsdt).toString()]);
    assert.equal(taken.rows[0].n, 1);

    // Si la transacción desaparece más de una hora, la orden se reabre y libera el hash.
    txs.delete(pendingHash);
    assert.equal((await shop.inject({ method: 'POST', url: `/api/academy/orders/${pending.id}/refresh`, headers: as(third) })).json().status, 'confirming');
    await pool.query("UPDATE academy_orders SET submitted_at = now() - interval '2 hours' WHERE id = $1", [pending.id]);
    const reopened = (await shop.inject({ method: 'POST', url: `/api/academy/orders/${pending.id}/refresh`, headers: as(third) })).json();
    assert.equal(reopened.status, 'awaiting_payment');
    assert.equal(reopened.txHash, null);

    // Sin configuración de pagos, las órdenes responden 503.
    assert.equal((await app.inject({ method: 'POST', url: '/api/academy/orders', headers: as(buyer), payload: { level } })).statusCode, 503);
  } finally {
    await shop.close();
  }
});
