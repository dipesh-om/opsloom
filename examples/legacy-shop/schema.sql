-- A tiny, generic, fictional legacy shop. No relation to any real system; every value is made up.
CREATE TABLE customers (
  id         integer PRIMARY KEY,
  name       text NOT NULL,
  email      text NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE TABLE orders (
  id          integer PRIMARY KEY,
  customer_id integer NOT NULL,
  total_cents integer NOT NULL,
  status      text NOT NULL,
  placed_at   timestamptz NOT NULL,
  updated_at  timestamptz NOT NULL
);

CREATE TABLE order_status_history (
  id         integer PRIMARY KEY,
  order_id   integer NOT NULL,
  status     text NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE INDEX customers_updated ON customers (updated_at, id);
CREATE INDEX orders_updated ON orders (updated_at, id);
CREATE INDEX history_updated ON order_status_history (updated_at, id);
