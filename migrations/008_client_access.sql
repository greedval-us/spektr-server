CREATE TABLE client_access_requests (
  proof_hash bytea PRIMARY KEY CHECK (octet_length(proof_hash) = 32),
  approval_code text NOT NULL UNIQUE CHECK (approval_code ~ '^[A-F0-9]{8}$'),
  peer_hash bytea NOT NULL,
  nonce bytea NOT NULL CHECK (octet_length(nonce) = 32),
  approved boolean NOT NULL DEFAULT false,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '10 minutes')
);

CREATE TABLE client_access_tokens (
  token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash) = 32),
  issued_at timestamptz NOT NULL DEFAULT now()
);
