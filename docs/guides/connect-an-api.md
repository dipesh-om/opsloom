# Connect an API

You will read how the `parts_supplier` connector of Sample Ops is described in files, how an environment file gives it a URL and canned answers, and how to set a secret without putting it in the repository. The supplier is fictional. Start from the package copy and the key of [Your first workspace](../getting-started/first-workspace.md).

1. A connector is one file plus one file per operation. The connector names the base URL and how to sign in. The URL is a placeholder, `${PARTS_SUPPLIER_URL}`, so the same file works in every environment.

<!-- snippet: examples/sample-ops/connectors/parts_supplier/connector.yaml#L1-L9 -->
```
key: parts_supplier
name: Parts supplier
description: A fictional spare-parts supplier
baseUrl: ${PARTS_SUPPLIER_URL}
authType: none
authConfig: {}
defaultHeaders:
  Accept: application/json
timeoutMs: 5000
```

2. Read an operation. `get_part` is a `GET` that fills the SKU into the path, and picks two fields out of the answer with `outputMapping`. It is marked `readOnly`, which matters for allowed hosts (step 5). `order_part` in `connectors/parts_supplier/operations/order_part.yaml` is a `POST` with `readOnly: false`.

3. Give the placeholder a value in the environment file. `values` holds plain settings. They are not secret and they are committed.

<!-- snippet: examples/sample-ops/environments/local.yaml#L5-L9 -->
```
values:
  PARTS_SUPPLIER_URL: http://127.0.0.1:3999/parts
  SITE_DIRECTORY_URL: http://127.0.0.1:3999
secrets: []
schedules: []
```

4. Add canned answers under `mocks`. Each entry names `connector.operation` and the response the operation should return. A mock is meant for dev and QA, where you do not want to call a real supplier. A mock is never used in `prod`.

<!-- snippet: examples/sample-ops/environments/local.yaml#L12-L23 -->
```
mocks:
  - operation: parts_supplier.get_part
    response:
      part:
        in_stock: 12
        name: Fictional filter
        sku: SKU-0001
  - operation: parts_supplier.order_part
    response:
      order:
        id: ORD-0001
        status: accepted
```

5. Limit where writes may go with `allowedHosts`. A list means: an operation that writes (not `readOnly`) may only call a host on the list. A read-only operation is always allowed. Leave the key out and nothing is limited.

<!-- snippet: examples/sample-ops/environments/local.yaml#L10-L11 -->
```
allowedHosts:
  - "127.0.0.1"
```

6. If the supplier needs a credential, do not write it in a file. Add only its name to `secrets:` in the environment file (for example `PARTS_SUPPLIER_KEY`), then set the value. `wb` reads it from a hidden prompt, or from standard input when you pipe it. It refuses a value given as an argument.

   ```
   wb secrets set PARTS_SUPPLIER_KEY --env dev
   wb secrets list --env dev
   ```

   A name is 1 to 64 characters: upper case letters, digits and `_`, starting with a letter. `list` shows the names, whether each is set, who changed it and when. It never shows a value. A secret is write-only: to change it, set it again.

7. Check the files before you plan.

   ```
   wb lint
   wb test
   ```

   Then `wb plan --env dev` and the apply with approval, as in [Your first workspace](../getting-started/first-workspace.md).

## Known limits

- Mocks and `allowedHosts` are read and checked by `wb`, but the server rules that use them when an operation runs are not connected yet. Do not rely on them to stop a real call today (see `docs/features/config-env-overlay.md`).
- The package copy must point at a server you run. The sample `local.yaml` also names a supplier address, `127.0.0.1:3999`, where nothing runs unless you start a stand-in yourself.

See also: [add a report](add-a-report.md), [promote dev to qa to prod](promote-dev-qa-prod.md), [the guide index](README.md).
