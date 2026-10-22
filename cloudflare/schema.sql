CREATE TABLE IF NOT EXISTS market_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  payload TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'closed')),
  sent_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);
