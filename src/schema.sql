CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  lat           double precision,
  lng           double precision,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- load = orders assigned and not finished, held = offers waiting for an answer.
-- The CHECK is the last line of defence for capacity.
CREATE TABLE IF NOT EXISTS riders (
  id       uuid PRIMARY KEY REFERENCES users(id),
  capacity int NOT NULL DEFAULT 2 CHECK (capacity > 0),
  load     int NOT NULL DEFAULT 0 CHECK (load >= 0),
  held     int NOT NULL DEFAULT 0 CHECK (held >= 0),
  CHECK (load + held <= capacity)
);

CREATE TABLE IF NOT EXISTS orders (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id     uuid NOT NULL REFERENCES users(id),
  restaurant_id   uuid NOT NULL REFERENCES users(id),
  rider_id        uuid REFERENCES riders(id),
  status          text NOT NULL DEFAULT 'PLACED'
                  CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status  text NOT NULL DEFAULT 'PENDING'
                  CHECK (payment_status IN ('PENDING','PAID','REFUND_PENDING')),
  total           numeric(12,2) NOT NULL CHECK (total >= 0),
  items           jsonb NOT NULL,
  drop_lat        double precision NOT NULL,
  drop_lng        double precision NOT NULL,
  idempotency_key text NOT NULL,
  request_hash    text NOT NULL,
  cancel_reason   text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  paid_at         timestamptz,
  accepted_at     timestamptz,
  ready_at        timestamptz,
  assigned_at     timestamptz,
  picked_up_at    timestamptz,
  delivered_at    timestamptz,
  cancelled_at    timestamptz,
  UNIQUE (customer_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS orders_unassigned ON orders (ready_at) WHERE status = 'READY' AND rider_id IS NULL;
CREATE INDEX IF NOT EXISTS orders_rider_active ON orders (rider_id) WHERE status IN ('READY','PICKED_UP');

CREATE TABLE IF NOT EXISTS offers (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id    uuid NOT NULL REFERENCES orders(id),
  rider_id    uuid NOT NULL REFERENCES riders(id),
  status      text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ACCEPTED','EXPIRED','CANCELLED')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  resolved_at timestamptz
);
-- At most one live offer, and at most one accepted offer, per order.
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_live_per_order ON offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_winner_per_order ON offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX IF NOT EXISTS offers_rider_pending ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_order ON offers (order_id);
CREATE INDEX IF NOT EXISTS offers_expiry ON offers (expires_at) WHERE status = 'PENDING';

CREATE TABLE IF NOT EXISTS payment_events (
  id          text PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES orders(id),
  body_hash   text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
