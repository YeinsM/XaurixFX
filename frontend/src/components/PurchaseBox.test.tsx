import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AcademyLevel, AcademyOrder } from '../types';
import { PurchaseBox } from './PurchaseBox';

const level: AcademyLevel = { level: 3, name: 'Análisis', free: false, priceUsdt: 49.99, unlocked: false, capsules: [] };
const order: AcademyOrder = {
  id: 'o1', level: 3, status: 'awaiting_payment', expired: false, priceUsdt: '49.99', amountUsdt: '49.994321',
  network: 'Ethereum (ERC-20)', token: 'USDT', contract: '0xdac17f958d2ee523a2206206994597c13d831ec7',
  receiver: '0x0738f7da0ab0e5651b7a8ce4e2dc2dbaf14fbe59', txHash: null, createdAt: '2026-12-01T12:00:00Z',
  expiresAt: '2026-12-02T12:00:00Z', paidAt: null, requiredConfirmations: 32,
};
const noop = () => {};
const render = (props: Partial<Parameters<typeof PurchaseBox>[0]>) =>
  renderToStaticMarkup(<PurchaseBox level={level} signedIn onOrder={noop} onPaid={noop} {...props} />);

describe('PurchaseBox', () => {
  it('no ofrece compra si el nivel no tiene precio', () => {
    expect(render({ level: { ...level, priceUsdt: null } })).toBe('');
  });
  it('pide iniciar sesión a los visitantes', () => {
    expect(render({ signedIn: false, onLogin: noop })).toContain('Iniciar sesión');
  });
  it('ofrece crear la orden con el precio', () => {
    const html = render({});
    expect(html).toContain('49.99 USDT');
    expect(html).toContain('Comprar con USDT');
  });
  it('muestra monto exacto, billetera, red y campo de hash de una orden abierta', () => {
    const html = render({ order });
    expect(html).toContain('49.994321');
    expect(html).toContain(order.receiver);
    expect(html).toContain('Ethereum (ERC-20)');
    expect(html).toContain('Hash de la transacción');
  });
  it('muestra el progreso de confirmaciones', () => {
    const html = render({ order: { ...order, status: 'confirming', txHash: '0x' + 'a'.repeat(64), confirmations: 12 } });
    expect(html).toContain('12 de 32');
    expect(html).not.toContain('Hash de la transacción');
  });
  it('una orden vencida sin pago permite crear otra', () => {
    expect(render({ order: { ...order, expired: true } })).toContain('Comprar con USDT');
  });
});
