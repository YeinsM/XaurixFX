import { randomInt } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import type { User } from '../repository.js';
import { agree, checkUsdtTransfer, formatMicro, isTxHash, parseUsdt, RpcUnavailableError, USDT_CONTRACT, type RpcCall } from './usdt.js';

/** rpcs: nodos independientes que deben coincidir (ver agree). */
export type PaymentSettings = { rpcs: RpcCall[]; receiver: string; confirmations: number; orderTtlHours: number };

type OrderRow = {
  id: string; user_id: string; level: number; price_micro: string; amount_micro: string; receiver: string;
  status: 'awaiting_payment' | 'confirming' | 'paid'; tx_hash: string | null; created_at: Date; expires_at: Date;
  submitted_at: Date | null; paid_at: Date | null;
};

const MAX_OPEN_ORDERS = 6;
/** Precio mínimo: el sufijo único (hasta 0.009999 USDT) debe ser despreciable frente al precio. */
const MIN_PRICE_MICRO = 1_000_000n;
/** Si una transacción ya aceptada deja de verse tanto tiempo (reorganización), la orden se reabre. */
const VANISHED_MS = 60 * 60_000;
/** Margen para relojes desfasados entre el servidor y la marca de tiempo del bloque. */
const CLOCK_SKEW_MS = 2 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const fail = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

export async function listPrices(pool: Pool): Promise<Map<number, number>> {
  const { rows } = await pool.query<{ level: number; price_micro: string }>('SELECT level, price_micro FROM academy_prices');
  return new Map(rows.map(r => [r.level, Number(formatMicro(BigInt(r.price_micro), true))]));
}

export async function listOwnedLevels(pool: Pool, userId: string): Promise<Set<number>> {
  const { rows } = await pool.query<{ level: number }>("SELECT DISTINCT level FROM academy_orders WHERE user_id = $1 AND status = 'paid'", [userId]);
  return new Set(rows.map(r => r.level));
}

function view(order: OrderRow, settings: PaymentSettings | undefined, extra: { confirmations?: number; message?: string } = {}) {
  return {
    id: order.id, level: order.level, status: order.status,
    expired: order.status === 'awaiting_payment' && order.expires_at.getTime() < Date.now(),
    priceUsdt: formatMicro(BigInt(order.price_micro), true), amountUsdt: formatMicro(BigInt(order.amount_micro)),
    network: 'Ethereum (ERC-20)', token: 'USDT', contract: USDT_CONTRACT, receiver: order.receiver,
    txHash: order.tx_hash, createdAt: order.created_at.toISOString(), expiresAt: order.expires_at.toISOString(),
    paidAt: order.paid_at?.toISOString() ?? null, requiredConfirmations: settings?.confirmations ?? null, ...extra,
  };
}

/**
 * Compra de niveles con USDT. El usuario crea una orden (importe único), paga desde su billetera y
 * envía el hash; el servidor verifica en la red y libera el nivel tras las confirmaciones requeridas.
 */
export function registerPurchases(app: FastifyInstance, deps: {
  pool: Pool;
  requireUser: (request: FastifyRequest) => Promise<User>;
  isAdmin: (user: User) => boolean;
  /** Niveles del catálogo (manifiesto de la Academia). */
  levels: () => Promise<{ level: number; free: boolean }[]>;
  payments?: PaymentSettings;
}) {
  const { pool } = deps;
  const settings = () => {
    if (!deps.payments) throw fail(503, 'Los pagos con USDT no están configurados en este servidor.');
    return deps.payments;
  };
  const findOrder = async (id: string, userId: string) => {
    if (!UUID.test(id)) throw fail(404, 'Orden no encontrada.');
    const { rows } = await pool.query<OrderRow>('SELECT * FROM academy_orders WHERE id = $1 AND user_id = $2', [id, userId]);
    if (!rows[0]) throw fail(404, 'Orden no encontrada.');
    return rows[0];
  };
  const check = async (payments: PaymentSettings, order: OrderRow, txHash: string) => {
    try {
      const input = {
        txHash, receiver: order.receiver, amountMicro: BigInt(order.amount_micro), confirmations: payments.confirmations,
        notBefore: new Date(order.created_at.getTime() - CLOCK_SKEW_MS), notAfter: new Date(order.expires_at.getTime() + CLOCK_SKEW_MS),
      };
      return agree(await Promise.all(payments.rpcs.map(rpc => checkUsdtTransfer(rpc, input))));
    } catch (error) {
      if (error instanceof RpcUnavailableError) throw fail(503, 'No se pudo consultar la red Ethereum. Inténtalo de nuevo en unos minutos.');
      throw error;
    }
  };

  app.get('/api/academy/orders', async request => {
    const user = await deps.requireUser(request);
    const { rows } = await pool.query<OrderRow>('SELECT * FROM academy_orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT 30', [user.id]);
    return { orders: rows.map(order => view(order, deps.payments)) };
  });

  app.post<{ Body: { level: number } }>('/api/academy/orders', {
    schema: { body: { type: 'object', additionalProperties: false, required: ['level'], properties: { level: { type: 'integer', minimum: 1, maximum: 99 } } } },
    config: { rateLimit: { max: 10, timeWindow: '10 minutes' } },
  }, async (request, reply) => {
    const user = await deps.requireUser(request);
    const payments = settings();
    const level = (await deps.levels()).find(l => l.level === request.body.level);
    if (!level) throw fail(404, 'Ese nivel no existe.');
    if (level.free) throw fail(400, 'Este nivel es gratuito: no necesita compra.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Serializa la asignación de importes únicos entre peticiones y procesos.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('xaurix_academy_orders'))");
      const price = await client.query<{ price_micro: string }>('SELECT price_micro FROM academy_prices WHERE level = $1', [level.level]);
      if (!price.rows[0]) throw fail(409, 'Este nivel todavía no tiene precio.');
      const priceMicro = BigInt(price.rows[0].price_micro);
      // Reutiliza una orden abierta del mismo nivel y precio con margen suficiente para pagar.
      const existing = await client.query<OrderRow>(
        `SELECT * FROM academy_orders WHERE user_id = $1 AND level = $2 AND price_micro = $3 AND receiver = $4
           AND status = 'awaiting_payment' AND expires_at > now() + interval '1 hour' ORDER BY created_at DESC LIMIT 1`,
        [user.id, level.level, priceMicro.toString(), payments.receiver]);
      if (existing.rows[0]) { await client.query('COMMIT'); return view(existing.rows[0], payments); }
      const open = await client.query<{ count: string }>(
        "SELECT count(*) FROM academy_orders WHERE user_id = $1 AND status = 'awaiting_payment' AND expires_at > now()", [user.id]);
      if (Number(open.rows[0]!.count) >= MAX_OPEN_ORDERS) throw fail(429, 'Tienes demasiadas órdenes abiertas. Paga o espera a que venzan.');
      // Importe = precio + sufijo de 0.000001 a 0.009999 USDT, sin repetir entre órdenes abiertas,
      // en confirmación (pueden reabrirse) o vencidas hace poco: cada transferencia, una sola orden.
      for (let attempt = 0; attempt < 25; attempt++) {
        const amount = priceMicro + BigInt(randomInt(1, 10_000));
        const taken = await client.query(
          `SELECT 1 FROM academy_orders WHERE amount_micro = $1
             AND (status = 'confirming' OR (status = 'awaiting_payment' AND expires_at > now() - interval '10 minutes'))`,
          [amount.toString()]);
        if (taken.rowCount) continue;
        const inserted = await client.query<OrderRow>(
          `INSERT INTO academy_orders (user_id, level, price_micro, amount_micro, receiver, expires_at)
           VALUES ($1, $2, $3, $4, $5, now() + $6 * interval '1 hour') RETURNING *`,
          [user.id, level.level, priceMicro.toString(), amount.toString(), payments.receiver, payments.orderTtlHours]);
        await client.query('COMMIT');
        return reply.code(201).send(view(inserted.rows[0]!, payments));
      }
      throw fail(503, 'No se pudo reservar un importe para la orden. Inténtalo de nuevo.');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  app.post<{ Params: { id: string }; Body: { txHash: string } }>('/api/academy/orders/:id/transaction', {
    schema: { body: { type: 'object', additionalProperties: false, required: ['txHash'], properties: { txHash: { type: 'string', minLength: 1, maxLength: 80 } } } },
    config: { rateLimit: { max: 20, timeWindow: '5 minutes' } },
  }, async request => {
    const user = await deps.requireUser(request);
    const payments = settings();
    const txHash = request.body.txHash.trim().toLowerCase();
    if (!isTxHash(txHash)) throw fail(400, 'El hash debe empezar por 0x y tener 64 caracteres hexadecimales.');
    const order = await findOrder(request.params.id, user.id);
    if (order.status !== 'awaiting_payment') {
      if (order.tx_hash !== txHash) throw fail(409, 'Esta orden ya tiene registrada otra transacción.');
      return refresh(payments, order);
    }
    const result = await check(payments, order, txHash);
    if (result.status === 'not_found') {
      return view(order, payments, { message: 'La transacción aún no aparece confirmada en la red. Vuelve a intentarlo en un minuto.' });
    }
    if (result.status === 'invalid') throw fail(422, result.reason);
    // Solo se reserva el hash cuando la transferencia ya es válida para esta orden.
    try {
      const { rows } = await pool.query<OrderRow>(
        `UPDATE academy_orders SET status = $3, tx_hash = $4, log_index = $5, block_number = $6, block_hash = $7,
           submitted_at = now(), paid_at = CASE WHEN $3 = 'paid' THEN now() END
         WHERE id = $1 AND user_id = $2 AND status = 'awaiting_payment' RETURNING *`,
        [order.id, user.id, result.status === 'confirmed' ? 'paid' : 'confirming', txHash, result.transfer.logIndex,
          result.transfer.blockNumber.toString(), result.transfer.blockHash]);
      if (!rows[0]) throw fail(409, 'La orden cambió mientras se verificaba. Recarga la página.');
      return view(rows[0], payments, { confirmations: result.confirmations });
    } catch (error) {
      if ((error as { code?: string }).code === '23505') throw fail(409, 'Esa transacción ya se registró en otra compra.');
      throw error;
    }
  });

  app.post<{ Params: { id: string } }>('/api/academy/orders/:id/refresh', {
    config: { rateLimit: { max: 30, timeWindow: '5 minutes' } },
  }, async request => {
    const user = await deps.requireUser(request);
    return refresh(settings(), await findOrder(request.params.id, user.id));
  });

  /** Revisa una orden en confirmación: la marca pagada, la mantiene o la libera si dejó de ser válida. */
  async function refresh(payments: PaymentSettings, order: OrderRow) {
    if (order.status !== 'confirming' || !order.tx_hash) return view(order, payments);
    const result = await check(payments, order, order.tx_hash);
    if (result.status === 'not_found' || result.status === 'invalid') {
      const vanished = result.status === 'not_found' && Boolean(order.submitted_at) && Date.now() - order.submitted_at!.getTime() > VANISHED_MS;
      if (result.status === 'not_found' && !vanished) {
        return view(order, payments, { message: 'La red aún no muestra la transferencia de forma consistente; se volverá a comprobar en breve.' });
      }
      // Libera el hash y reabre la orden; su importe siguió reservado mientras estuvo en confirmación.
      const { rows } = await pool.query<OrderRow>(
        `UPDATE academy_orders SET status = 'awaiting_payment', tx_hash = NULL, log_index = NULL, block_number = NULL,
           block_hash = NULL, submitted_at = NULL WHERE id = $1 AND status = 'confirming' AND tx_hash = $2 RETURNING *`,
        [order.id, order.tx_hash]);
      const reason = result.status === 'invalid' ? result.reason : 'La transacción ya no aparece en la red. Comprueba el hash o vuelve a enviarlo.';
      return view(rows[0] ?? order, payments, { message: reason });
    }
    if (result.status === 'pending') {
      await pool.query('UPDATE academy_orders SET block_number = $2, block_hash = $3 WHERE id = $1 AND status = \'confirming\'',
        [order.id, result.transfer.blockNumber.toString(), result.transfer.blockHash]);
      return view(order, payments, { confirmations: result.confirmations });
    }
    const { rows } = await pool.query<OrderRow>(
      `UPDATE academy_orders SET status = 'paid', paid_at = now(), log_index = $3, block_number = $4, block_hash = $5
       WHERE id = $1 AND status = 'confirming' AND tx_hash = $2 RETURNING *`,
      [order.id, order.tx_hash, result.transfer.logIndex, result.transfer.blockNumber.toString(), result.transfer.blockHash]);
    return view(rows[0] ?? order, payments, { confirmations: result.confirmations });
  }

  /** Precio de un nivel de pago (solo administradores). null lo retira: el nivel vuelve a «Precio por definir». */
  app.post<{ Body: { level: number; priceUsdt: string | null } }>('/api/academy/prices', {
    schema: { body: { type: 'object', additionalProperties: false, required: ['level', 'priceUsdt'], properties: {
      level: { type: 'integer', minimum: 1, maximum: 99 }, priceUsdt: { type: ['string', 'null'], maxLength: 20 } } } },
    config: { rateLimit: { max: 30, timeWindow: '10 minutes' } },
  }, async request => {
    const user = await deps.requireUser(request);
    if (!deps.isAdmin(user)) throw fail(403, 'Solo un administrador puede cambiar precios.');
    const level = (await deps.levels()).find(l => l.level === request.body.level);
    if (!level) throw fail(404, 'Ese nivel no existe.');
    if (level.free) throw fail(400, 'Los niveles gratuitos no tienen precio.');
    if (request.body.priceUsdt === null) {
      await pool.query('DELETE FROM academy_prices WHERE level = $1', [level.level]);
      return { level: level.level, priceUsdt: null };
    }
    const micro = parseUsdt(request.body.priceUsdt);
    if (micro === undefined || micro < MIN_PRICE_MICRO) throw fail(400, 'Precio inválido: usa un número de al menos 1 con hasta 6 decimales, por ejemplo 49.99.');
    await pool.query(
      `INSERT INTO academy_prices (level, price_micro, updated_by) VALUES ($1, $2, $3)
       ON CONFLICT (level) DO UPDATE SET price_micro = EXCLUDED.price_micro, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [level.level, micro.toString(), user.id]);
    return { level: level.level, priceUsdt: Number(formatMicro(micro, true)) };
  });
}
