/** Verificación de transferencias USDT (ERC-20) en Ethereum mainnet mediante JSON-RPC estándar. */

/** Contrato oficial de Tether USD (USDT) en Ethereum mainnet. */
export const USDT_CONTRACT = '0xdac17f958d2ee523a2206206994597c13d831ec7';
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const MAINNET_CHAIN_ID = '0x1';

export type RpcCall = (method: string, params: unknown[]) => Promise<unknown>;

export class RpcUnavailableError extends Error {}

/** Cliente JSON-RPC mínimo; cualquier fallo de red o del nodo se trata como «red no disponible». */
export function createJsonRpc(url: string, fetchImpl: typeof fetch = fetch, timeoutMs = 10_000): RpcCall {
  let id = 0;
  return async (method, params) => {
    let data: { result?: unknown; error?: unknown };
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      data = await res.json() as typeof data;
    } catch (error) {
      throw new RpcUnavailableError(`RPC ${method} failed: ${error instanceof Error ? error.message : 'unknown'}`);
    }
    if (!data || typeof data !== 'object' || data.error) throw new RpcUnavailableError(`RPC ${method} returned an error`);
    return data.result;
  };
}

export type Transfer = { txHash: string; logIndex: number; blockNumber: bigint; blockHash: string; amountMicro: bigint; timestamp: Date };
export type TransferCheck =
  | { status: 'not_found' }
  | { status: 'invalid'; reason: string }
  | { status: 'pending'; confirmations: number; required: number; transfer: Transfer }
  | { status: 'confirmed'; confirmations: number; required: number; transfer: Transfer };

type Log = { address?: string; topics?: string[]; data?: string; logIndex?: string; removed?: boolean };
type Receipt = { status?: string; blockNumber?: string; blockHash?: string; logs?: Log[] };
type Block = { hash?: string; timestamp?: string };

/** Hex de un nodo -> BigInt; un valor mal formado es un fallo del nodo, no del usuario. */
function hex(value: unknown): bigint {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(value)) throw new RpcUnavailableError('RPC returned malformed hex');
  return BigInt(value);
}

export const isTxHash = (value: string) => /^0x[0-9a-f]{64}$/.test(value);
export const isAddress = (value: string) => /^0x[0-9a-f]{40}$/.test(value);

export function formatMicro(micro: bigint, trim = false): string {
  const whole = micro / 1_000_000n;
  const fraction = (micro % 1_000_000n).toString().padStart(6, '0');
  const text = `${whole}.${fraction}`;
  return trim ? text.replace(/\.?0+$/, '') : text;
}

/** «25», «25.5» o «25.123456» -> micro-USDT; undefined si no es un importe válido y positivo. */
export function parseUsdt(value: string): bigint | undefined {
  const match = /^(\d{1,7})(?:\.(\d{1,6}))?$/.exec(value.trim());
  if (!match) return undefined;
  const micro = BigInt(match[1]!) * 1_000_000n + BigInt((match[2] ?? '').padEnd(6, '0') || '0');
  return micro > 0n ? micro : undefined;
}

/**
 * Combina las respuestas de varios nodos independientes: un nodo erróneo o malicioso no basta
 * para dar un pago por bueno. Confirmado/pendiente solo si todos ven la misma transferencia;
 * inválido solo si todos lo dicen; cualquier desacuerdo se trata como «aún no visible».
 */
export function agree(results: TransferCheck[]): TransferCheck {
  if (!results.length) return { status: 'not_found' };
  if (results.every(r => r.status === 'invalid')) return results[0]!;
  const found = results.filter(r => r.status === 'pending' || r.status === 'confirmed');
  if (found.length !== results.length) return { status: 'not_found' };
  const first = found[0]!.transfer;
  const same = found.every(r => r.transfer.logIndex === first.logIndex && r.transfer.blockHash === first.blockHash
    && r.transfer.amountMicro === first.amountMicro);
  if (!same) return { status: 'not_found' };
  const confirmations = Math.min(...found.map(r => r.confirmations));
  const required = found[0]!.required;
  return found.every(r => r.status === 'confirmed')
    ? { status: 'confirmed', confirmations, required, transfer: first }
    : { status: 'pending', confirmations, required, transfer: first };
}

/**
 * Comprueba que txHash contiene una transferencia USDT de exactamente amountMicro a receiver,
 * minada entre notBefore y notAfter, en un bloque canónico, con las confirmaciones requeridas.
 * No modifica nada; quien llama decide cómo registrar el resultado.
 */
export async function checkUsdtTransfer(rpc: RpcCall, input: {
  txHash: string; receiver: string; amountMicro: bigint; notBefore: Date; notAfter: Date; confirmations: number;
}): Promise<TransferCheck> {
  const chainId = await rpc('eth_chainId', []);
  if (chainId !== MAINNET_CHAIN_ID) throw new RpcUnavailableError('RPC is not connected to Ethereum mainnet');

  const receipt = await rpc('eth_getTransactionReceipt', [input.txHash]) as Receipt | null;
  if (!receipt?.blockNumber || !receipt.blockHash) return { status: 'not_found' };
  if (receipt.status !== '0x1') return { status: 'invalid', reason: 'La transacción falló en la red y no transfirió fondos.' };

  const receiverTopic = '0x' + input.receiver.slice(2).padStart(64, '0');
  const transfers = (receipt.logs ?? []).filter(log =>
    !log.removed && log.address?.toLowerCase() === USDT_CONTRACT && log.topics?.length === 3
    && log.topics[0]?.toLowerCase() === TRANSFER_TOPIC && log.topics[2]?.toLowerCase() === receiverTopic && log.data && log.logIndex);
  if (!transfers.length) return { status: 'invalid', reason: 'Esa transacción no envía USDT (ERC-20) a la billetera de XaurixFX.' };
  const amounts = transfers.map(log => hex(log.data));
  const index = amounts.findIndex(amount => amount === input.amountMicro);
  if (index < 0) {
    return { status: 'invalid', reason: `El monto recibido (${amounts.map(a => formatMicro(a)).join(', ')} USDT) no coincide con el de la orden (${formatMicro(input.amountMicro)} USDT).` };
  }

  // El bloque debe seguir siendo el canónico: si hubo reorganización, se reintenta más tarde.
  const block = await rpc('eth_getBlockByNumber', [receipt.blockNumber, false]) as Block | null;
  if (!block?.hash || block.hash.toLowerCase() !== receipt.blockHash.toLowerCase() || !block.timestamp) return { status: 'not_found' };
  const timestamp = new Date(Number(hex(block.timestamp)) * 1000);
  if (timestamp < input.notBefore || timestamp > input.notAfter) {
    return { status: 'invalid', reason: 'La transferencia se hizo fuera del plazo de esta orden.' };
  }

  const head = hex(await rpc('eth_blockNumber', []));
  const blockNumber = hex(receipt.blockNumber);
  const confirmations = Math.max(0, Number(head - blockNumber + 1n));
  const transfer: Transfer = {
    txHash: input.txHash, logIndex: Number(hex(transfers[index]!.logIndex)), blockNumber,
    blockHash: receipt.blockHash.toLowerCase(), amountMicro: amounts[index]!, timestamp,
  };
  return confirmations >= input.confirmations
    ? { status: 'confirmed', confirmations, required: input.confirmations, transfer }
    : { status: 'pending', confirmations, required: input.confirmations, transfer };
}
