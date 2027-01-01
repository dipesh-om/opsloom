# Local KEK on the live VM (D16)

Live uses a local key-encryption key instead of Cloud KMS. Production refuses this unless explicitly opted in.

```bash
(umask 077; openssl rand -hex 32 > /var/lib/wb/secrets-kek)   # 64 hex characters, owned by the server user; never the public dev key
chmod 0400 /var/lib/wb/secrets-kek
```

Run these as the server user (not root, or the ownership check fails); `/var/lib/wb` comes from `ops/files/setup-data-dirs.sh`.

Server environment:

```
SECRETS_KEK=local
SECRETS_LOCAL_KEK_ALLOW_PRODUCTION=true     # only the literal "true"
SECRETS_LOCAL_KEK_FILE=/var/lib/wb/secrets-kek
```

Use `SECRETS_LOCAL_KEK_FILE`, not the inline `SECRETS_LOCAL_KEK`, so the key is not in the process environment. The server
refuses to boot if the file is a symlink or directory, is larger than 1 KiB, has group/other bits, is not owned by the server
user, or holds the dev key or an unparseable value (errors never print the key). Set only one of the key and the file.

The key is not covered by the nightly dump (`docs/operations/backups-and-restore.md`): back it up separately, offline. Losing it makes
every stored workspace secret unrecoverable.
