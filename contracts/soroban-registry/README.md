# flovia-registry — Contrato Soroban

> Registry on-chain de proveedores + log de pagos. Es el "anchor" de identidad y reputación de Flovia.

## Stellar Public release gate

A Public deployment is blocked until the [Stellar mainnet go-live checklist](../../docs/stellar-mainnet-go-live-checklist.md) has a signed `GO` decision. In particular, do not deploy while `log_payment` authorization, pause/admin recovery, TTL persistence, Testnet evidence, or WASM verification is unresolved. Issue [#41](https://github.com/DonCervantes/x402-Handle/issues/41) tracks the approval and any explicit waivers.

## Qué hace

- **`register_provider(...)`** — un proveedor registra su servicio en el catálogo público.
- **`update_provider(id, ...)`** — el owner actualiza campos mutables (precio, endpoint, metadata).
- **`deactivate(id)`** — el owner pausa el listing.
- **`log_payment(caller, provider_id, payer, amount, tx_hash)`** — registra que se cobró por uso. Requiere la firma del owner del provider o de un logger habilitado por el admin; `tx_hash` es único (replay protection).
- **Admin:** `set_paused(bool)`, `transfer_admin(new_admin)` + `accept_admin()` (dos pasos), `cancel_admin_transfer()`, `add_logger(address)`, `remove_logger(address)`.
- **Lecturas:** `get_provider(id)`, `list_providers()`, `get_payment_log(provider_id, limit)`, `paused()`, `pending_admin()`, `is_logger(address)`.

## Eventos

- `provider_registered(id, owner)` — emitido al crear.
- `provider_updated(id)` — emitido al actualizar.
- `provider_deactivated(id)` — emitido al pausar.
- `payment_logged(provider_id, payer, amount, tx_hash)` — emitido al loguear pago.

El indexer de Flovia (`apps/cli/indexer.ts`) consume estos eventos.

## Build

```bash
cd code/soroban-registry
cargo build --target wasm32-unknown-unknown --release
# o:
stellar contract build
```

## Test

```bash
cargo test
```

## Deploy e initialize (testnet)

`initialize` exige la firma del admin, así que deploy e initialize **deben ocurrir en la misma transacción**. Usar un constructor (`__constructor`) o un script que envíe ambas operaciones atómicamente; si se envían por separado, cualquier cuenta puede intentar inicializar primero.

```bash
# Patrón recomendado: constructor/atómico en el deploy (Protocol 22+).
stellar contract deploy \
  --wasm target/wasm32-unknown-unknown/release/flovia_registry.wasm \
  --source <admin-secret> \
  --network testnet \
  -- initialize --admin <admin-public-key>
```

Guardar el contract ID en `.env` como `REGISTRY_CONTRACT_ID`.

Si el deploy existente no permite initialize atómico, construir una transacción con `deploy` seguido de `initialize` y firmarla con la cuenta admin antes de enviarla. Nunca dejar un contrato sin inicializar desplegado.

## Admin ops (testnet)

```bash
# Pausar / reanudar todos los writes (las lecturas siguen disponibles).
stellar contract invoke --id $REGISTRY_CONTRACT_ID --source <admin-secret> --network testnet -- set_paused --paused true
stellar contract invoke --id $REGISTRY_CONTRACT_ID --source <admin-secret> --network testnet -- set_paused --paused false

# Transferencia en dos pasos: propone y luego el nuevo admin acepta con su firma.
stellar contract invoke --id $REGISTRY_CONTRACT_ID --source <admin-secret> --network testnet -- transfer_admin --new_admin <new-admin-public-key>
stellar contract invoke --id $REGISTRY_CONTRACT_ID --source <new-admin-secret> --network testnet -- accept_admin

# Allowlist de loggers autorizados a llamar log_payment.
stellar contract invoke --id $REGISTRY_CONTRACT_ID --source <admin-secret> --network testnet -- add_logger --logger <logger-public-key>
stellar contract invoke --id $REGISTRY_CONTRACT_ID --source <admin-secret> --network testnet -- remove_logger --logger <logger-public-key>
```

Tras desplegar esta versión, el admin debe agregar cada logger (por ejemplo la cuenta del middleware) con `add_logger`; la allowlist empieza vacía. El owner de un provider puede loguear sus propios pagos sin estar en la allowlist.

## Notas de seguridad / scope

- `initialize` exige la firma del admin y debe ser atómico con el deploy para evitar front-running.
- `log_payment` requiere autorización explícita: el firmante debe ser el owner del provider o un logger allowlisted. El firmante verifica el pago fuera de cadena; el contrato no consulta Horizon.
- Mientras `paused == true`, fallan `register_provider`, `update_provider`, `deactivate`, `activate` y `log_payment`. Las operaciones de admin siguen disponibles para recuperar el contrato.
- `transfer_admin` es de dos pasos: el nuevo admin debe aceptar con su firma. `cancel_admin_transfer` permite abortar una propuesta pendiente.
- El contrato no custodia fondos: sólo registra metadata.
- `metadata_hash` es un `BytesN<32>` para apuntar a metadata extendida off-chain (IPFS, gateway HTTP), manteniéndolo barato en storage.
