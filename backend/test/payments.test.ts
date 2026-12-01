import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agree, checkUsdtTransfer, createJsonRpc, formatMicro, parseUsdt, RpcUnavailableError, USDT_CONTRACT, type RpcCall } from '../src/payments/usdt.ts';

const receiver = '0x0738f7da0ab0e5651b7a8ce4e2dc2dbaf14fbe59';
const txHash = '0x' + 'ab'.repeat(32);
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const pad = (address: string) => '0x' + address.slice(2).padStart(64, '0');
const blockTime = Date.parse('2026-12-01T12:00:00Z');

function chain(overrides: { receipt?: unknown; block?: unknown; head?: number; chainId?: string; amount?: bigint; to?: string; token?: string } = {}): RpcCall {
  const amount = overrides.amount ?? 25_004_321n;
  const receipt = overrides.receipt !== undefined ? overrides.receipt : {
    status: '0x1', blockNumber: '0x64', blockHash: '0x' + '11'.repeat(32),
    logs: [{ address: overrides.token ?? USDT_CONTRACT, topics: [TRANSFER, pad('0x' + '22'.repeat(20)), pad(overrides.to ?? receiver)],
      data: '0x' + amount.toString(16).padStart(64, '0'), logIndex: '0x3', removed: false }],
  };
  const block = overrides.block !== undefined ? overrides.block : { hash: '0x' + '11'.repeat(32), timestamp: '0x' + (blockTime / 1000).toString(16) };
  return async method => {
    if (method === 'eth_chainId') return overrides.chainId ?? '0x1';
    if (method === 'eth_getTransactionReceipt') return receipt;
    if (method === 'eth_getBlockByNumber') return block;
    if (method === 'eth_blockNumber') return '0x' + (overrides.head ?? 100 + 31).toString(16);
    throw new Error(method);
  };
}
const input = {
  txHash, receiver, amountMicro: 25_004_321n, confirmations: 32,
  notBefore: new Date(blockTime - 3_600_000), notAfter: new Date(blockTime + 3_600_000),
};

test('confirms an exact USDT transfer with enough confirmations', async () => {
  const result = await checkUsdtTransfer(chain(), input);
  assert.equal(result.status, 'confirmed');
  if (result.status !== 'confirmed') return;
  assert.equal(result.confirmations, 32);
  assert.equal(result.transfer.logIndex, 3);
  assert.equal(result.transfer.amountMicro, 25_004_321n);
});

test('reports pending until the required confirmations', async () => {
  const result = await checkUsdtTransfer(chain({ head: 110 }), input);
  assert.equal(result.status, 'pending');
  assert.equal(result.status === 'pending' && result.confirmations, 11);
});

test('rejects wrong amount, recipient, token and failed transactions', async () => {
  const wrongAmount = await checkUsdtTransfer(chain({ amount: 25_000_000n }), input);
  assert.equal(wrongAmount.status, 'invalid');
  assert.match(wrongAmount.status === 'invalid' ? wrongAmount.reason : '', /25\.000000 USDT/);
  assert.equal((await checkUsdtTransfer(chain({ to: '0x' + '33'.repeat(20) }), input)).status, 'invalid');
  assert.equal((await checkUsdtTransfer(chain({ token: '0x' + '44'.repeat(20) }), input)).status, 'invalid');
  const failed = chain({ receipt: { status: '0x0', blockNumber: '0x64', blockHash: '0x' + '11'.repeat(32), logs: [] } });
  assert.equal((await checkUsdtTransfer(failed, input)).status, 'invalid');
});

test('rejects transfers outside the order window', async () => {
  const late = await checkUsdtTransfer(chain(), { ...input, notAfter: new Date(blockTime - 1000) });
  assert.equal(late.status, 'invalid');
  const early = await checkUsdtTransfer(chain(), { ...input, notBefore: new Date(blockTime + 1000) });
  assert.equal(early.status, 'invalid');
});

test('treats unmined or reorganized transactions as not found', async () => {
  assert.equal((await checkUsdtTransfer(chain({ receipt: null }), input)).status, 'not_found');
  const reorg = chain({ block: { hash: '0x' + '99'.repeat(32), timestamp: '0x1' } });
  assert.equal((await checkUsdtTransfer(reorg, input)).status, 'not_found');
});

test('refuses an RPC that is not Ethereum mainnet', async () => {
  await assert.rejects(checkUsdtTransfer(chain({ chainId: '0xaa36a7' }), input), RpcUnavailableError);
});

test('RPC client maps HTTP and node errors to RpcUnavailableError', async () => {
  const down = createJsonRpc('http://rpc.test', (async () => new Response('', { status: 502 })) as typeof fetch);
  await assert.rejects(down('eth_chainId', []), RpcUnavailableError);
  const erroring = createJsonRpc('http://rpc.test', (async () => Response.json({ jsonrpc: '2.0', id: 1, error: { message: 'x' } })) as typeof fetch);
  await assert.rejects(erroring('eth_chainId', []), RpcUnavailableError);
  const ok = createJsonRpc('http://rpc.test', (async () => Response.json({ jsonrpc: '2.0', id: 1, result: '0x1' })) as typeof fetch);
  assert.equal(await ok('eth_chainId', []), '0x1');
});

test('parses and formats USDT amounts with six decimals', () => {
  assert.equal(parseUsdt('49.99'), 49_990_000n);
  assert.equal(parseUsdt('25'), 25_000_000n);
  assert.equal(parseUsdt('0'), undefined);
  assert.equal(parseUsdt('1.1234567'), undefined);
  assert.equal(parseUsdt('-5'), undefined);
  assert.equal(formatMicro(25_004_321n), '25.004321');
  assert.equal(formatMicro(49_990_000n, true), '49.99');
  assert.equal(formatMicro(25_000_000n, true), '25');
});

test('independent nodes must agree before a payment counts', async () => {
  const good = await checkUsdtTransfer(chain(), input);
  const slow = await checkUsdtTransfer(chain({ head: 110 }), input);
  const forged = await checkUsdtTransfer(chain({ block: { hash: '0x' + '11'.repeat(32), timestamp: '0x' + (blockTime / 1000).toString(16) }, receipt: {
    status: '0x1', blockNumber: '0x64', blockHash: '0x' + '11'.repeat(32), logs: [] } }), input);
  assert.equal(agree([good, good]).status, 'confirmed');
  assert.equal(agree([good, slow]).status, 'pending');
  assert.equal(agree([good, { status: 'not_found' }]).status, 'not_found');
  // Un nodo que dice «inválido» frente a otro que ve el pago no libera ni confirma nada.
  assert.equal(agree([good, forged]).status, 'not_found');
  assert.equal(agree([forged, forged]).status, 'invalid');
  const otherBlock = { ...good, transfer: { ...(good as { transfer: object }).transfer, blockHash: '0x' + '22'.repeat(32) } } as typeof good;
  assert.equal(agree([good, otherBlock]).status, 'not_found');
});

test('malformed node data is a node failure, not a server error', async () => {
  await assert.rejects(checkUsdtTransfer(chain({ amount: 0n, receipt: {
    status: '0x1', blockNumber: '0x64', blockHash: '0x' + '11'.repeat(32),
    logs: [{ address: USDT_CONTRACT, topics: [TRANSFER, pad(receiver), pad(receiver)], data: '0x', logIndex: '0x0' }] } }), input), RpcUnavailableError);
  const nullBody = createJsonRpc('http://rpc.test', (async () => Response.json(null)) as typeof fetch);
  await assert.rejects(nullBody('eth_chainId', []), RpcUnavailableError);
});
