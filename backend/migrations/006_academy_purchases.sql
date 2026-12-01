-- Compra de niveles de la Academia con USDT (ERC-20, Ethereum). Importes en micro-USDT (6 decimales).
CREATE TABLE academy_prices (
  level smallint PRIMARY KEY CHECK (level BETWEEN 1 AND 99),
  price_micro bigint NOT NULL CHECK (price_micro > 0),
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Cada orden tiene un importe único (precio + sufijo) para atribuir la transferencia sin depender
-- de la dirección remitente. Una transacción solo puede pagar una orden (tx_hash único).
CREATE TABLE academy_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  level smallint NOT NULL CHECK (level BETWEEN 1 AND 99),
  price_micro bigint NOT NULL CHECK (price_micro > 0),
  amount_micro bigint NOT NULL CHECK (amount_micro > price_micro),
  receiver char(42) NOT NULL CHECK (receiver ~ '^0x[0-9a-f]{40}$'),
  status text NOT NULL DEFAULT 'awaiting_payment' CHECK (status IN ('awaiting_payment', 'confirming', 'paid')),
  tx_hash char(66) UNIQUE CHECK (tx_hash ~ '^0x[0-9a-f]{64}$'),
  log_index integer,
  block_number bigint,
  block_hash char(66),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  submitted_at timestamptz,
  paid_at timestamptz,
  CHECK ((status = 'awaiting_payment') = (tx_hash IS NULL)),
  CHECK ((status = 'paid') = (paid_at IS NOT NULL))
);
CREATE INDEX academy_orders_user_idx ON academy_orders (user_id, created_at DESC);
CREATE INDEX academy_orders_open_amount_idx ON academy_orders (amount_micro, expires_at) WHERE status = 'awaiting_payment';
CREATE INDEX academy_orders_paid_idx ON academy_orders (user_id, level) WHERE status = 'paid';
