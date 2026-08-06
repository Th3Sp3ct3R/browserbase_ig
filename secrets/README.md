# Secrets (age)

Ciphertext for runtime secrets. **Do not commit** `AGE_SECRET_KEY` or plaintext `.env` / `accounts.json`.

`patronum.org` is **not** encrypted here (local notebook only; gitignored).

## Files

| Ciphertext | Decrypts to |
|------------|-------------|
| `env.age` | `.env` |
| `accounts.json.age` | `accounts.json` |
| `contexts.json.age` | `data/contexts.json` |
| `agents-config.toml.age` | `.agents/config.toml` |
| `age.pubkey` | public recipient (safe to commit) |

## Decrypt (homie)

Install [age](https://github.com/FiloSottile/age), get the private key from the repo owner, then:

```bash
# one-shot (env var)
AGE_SECRET_KEY='AGE-SECRET-KEY-...' npm run secrets:decrypt

# or write the key file (gitignored) then:
#   secrets/AGE_SECRET_KEY
npm run secrets:decrypt
```

Bun works the same: `bun run secrets:decrypt`.

## Re-encrypt after rotating plaintext

```bash
npm run secrets:encrypt
```

Uses `secrets/age.pubkey` unless `AGE_RECIPIENT` is set.
