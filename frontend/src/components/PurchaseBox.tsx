import { useEffect, useState, type FormEvent } from 'react';
import { CheckCircle2, Copy, Loader2, Wallet } from 'lucide-react';
import { api } from '../lib/api';
import type { AcademyLevel, AcademyOrder } from '../types';

const POLL_MS = 30_000;

/** Compra de un nivel con USDT (ERC-20): crea la orden, muestra cómo pagar y verifica el hash. */
export function PurchaseBox({ level, order, signedIn, onLogin, onOrder, onPaid }: {
  level: AcademyLevel; order?: AcademyOrder; signedIn: boolean;
  onLogin?: () => void; onOrder: (order: AcademyOrder) => void; onPaid: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [hash, setHash] = useState('');
  const [copied, setCopied] = useState('');

  const apply = (next: AcademyOrder) => {
    onOrder(next);
    setNotice(next.message ?? '');
    if (next.status === 'paid') onPaid();
  };
  async function run(action: () => Promise<AcademyOrder>) {
    setBusy(true); setError('');
    try { apply(await action()); } catch (e) { setError(e instanceof Error ? e.message : 'No se pudo completar la operación.'); }
    finally { setBusy(false); }
  }

  // Mientras se acumulan confirmaciones, consulta la red periódicamente.
  useEffect(() => {
    if (order?.status !== 'confirming') return;
    const timer = setInterval(() => {
      void api<AcademyOrder>(`/academy/orders/${order.id}/refresh`, { method: 'POST' }).then(apply).catch(() => {});
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [order?.id, order?.status]);

  if (level.priceUsdt == null) return null;
  if (!signedIn) {
    return (
      <div className="purchase-box">
        <p><strong>Compra este nivel por {level.priceUsdt} USDT.</strong> Inicia sesión o crea una cuenta para comprarlo.</p>
        {onLogin && <button className="button primary" onClick={onLogin}>Iniciar sesión</button>}
      </div>
    );
  }
  const open = order && order.status !== 'paid' && !(order.status === 'awaiting_payment' && order.expired);
  if (!open) {
    return (
      <div className="purchase-box">
        <p><strong>Compra este nivel por {level.priceUsdt} USDT</strong> pagando con tu billetera o exchange por la red Ethereum (ERC-20).</p>
        <button className="button primary" disabled={busy} onClick={() => void run(() => api<AcademyOrder>('/academy/orders', { method: 'POST', body: JSON.stringify({ level: level.level }) }))}>
          {busy ? <Loader2 size={16} className="spin" /> : <Wallet size={16} />}Comprar con USDT
        </button>
        {error && <p className="purchase-error" role="alert">{error}</p>}
      </div>
    );
  }

  const copy = (text: string, what: string) => { void navigator.clipboard?.writeText(text).then(() => setCopied(what)); };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void run(() => api<AcademyOrder>(`/academy/orders/${order.id}/transaction`, { method: 'POST', body: JSON.stringify({ txHash: hash.trim() }) }));
  };
  return (
    <div className="purchase-box">
      {order.status === 'confirming' ? (
        <div className="purchase-progress" role="status">
          <Loader2 size={18} className="spin" />
          <p><strong>Pago detectado.</strong> Esperando {order.requiredConfirmations ?? 32} confirmaciones de la red
            {order.confirmations != null && <> ({Math.min(order.confirmations, order.requiredConfirmations ?? 32)} de {order.requiredConfirmations ?? 32})</>}.
            Suele tardar menos de 10 minutos; el nivel se desbloqueará solo.</p>
          <button className="text-button" disabled={busy} onClick={() => void run(() => api<AcademyOrder>(`/academy/orders/${order.id}/refresh`, { method: 'POST' }))}>Comprobar ahora</button>
        </div>
      ) : (
        <>
          <ol className="purchase-steps">
            <li>Envía <strong>exactamente</strong> este monto de <strong>USDT</strong> por la red <strong>Ethereum (ERC-20)</strong>:
              <span className="purchase-value"><code>{order.amountUsdt}</code><button type="button" className="text-button" onClick={() => copy(order.amountUsdt, 'amount')}><Copy size={13} />{copied === 'amount' ? 'Copiado' : 'Copiar'}</button></span>
              <small>Los últimos decimales identifican tu orden. Si tu exchange descuenta una comisión del envío, súmala para que llegue el monto exacto.</small>
            </li>
            <li>A esta dirección de XaurixFX:
              <span className="purchase-value"><code>{order.receiver}</code><button type="button" className="text-button" onClick={() => copy(order.receiver, 'address')}><Copy size={13} />{copied === 'address' ? 'Copiado' : 'Copiar'}</button></span>
              <small>No envíes por otra red (TRON, BNB Chain…) ni otro token: esos fondos no se pueden asignar a la orden.</small>
            </li>
            <li>Pega el hash (ID) de la transacción:
              <form className="purchase-form" onSubmit={submit}>
                <input aria-label="Hash de la transacción" placeholder="0x…" value={hash} onChange={e => setHash(e.target.value)} spellCheck={false} autoComplete="off" />
                <button className="button primary" disabled={busy || !hash.trim()}>{busy ? <Loader2 size={16} className="spin" /> : <CheckCircle2 size={16} />}Verificar pago</button>
              </form>
            </li>
          </ol>
          <p className="purchase-expiry">La orden queda guardada en tu cuenta y puedes pagarla hasta el {new Date(order.expiresAt).toLocaleString('es-DO', { dateStyle: 'medium', timeStyle: 'short' })}</p>
        </>
      )}
      {notice && <p className="purchase-notice" role="status">{notice}</p>}
      {error && <p className="purchase-error" role="alert">{error}</p>}
    </div>
  );
}

/** Editor de precio para administradores; vacío retira el precio. */
export function PriceEditor({ level, onSaved }: { level: AcademyLevel; onSaved: () => void }) {
  const [value, setValue] = useState(level.priceUsdt != null ? String(level.priceUsdt) : '');
  const [status, setStatus] = useState('');
  async function save(event: FormEvent) {
    event.preventDefault();
    setStatus('');
    try {
      await api('/academy/prices', { method: 'POST', body: JSON.stringify({ level: level.level, priceUsdt: value.trim() || null }) });
      setStatus('Precio guardado.');
      onSaved();
    } catch (e) { setStatus(e instanceof Error ? e.message : 'No se pudo guardar el precio.'); }
  }
  return (
    <form className="price-editor" onSubmit={save}>
      <label>Precio del nivel (USDT)<input inputMode="decimal" placeholder="Sin precio" value={value} onChange={e => setValue(e.target.value)} /></label>
      <button className="button secondary">Guardar</button>
      {status && <span role="status">{status}</span>}
    </form>
  );
}
