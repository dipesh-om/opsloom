# 0003. The apps never hold the secret key or open Postgres connections

Status: accepted

## Decision

The apps never hold the secret key or open Postgres connections; every business operation goes to `/v1` with the user's Better Auth JWT.

## Reason

One enforcement point; a compromised browser app cannot reach data outside what the user's token allows.
