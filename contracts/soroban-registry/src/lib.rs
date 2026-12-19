#![no_std]
//! Flovia Registry — On-chain registry of providers + payment log.
//!
//! Storage layout:
//!   - DataKey::Admin               → Address (admin que puede pausar globalmente)
//!   - DataKey::PendingAdmin       → Address (siguiente admin, tras dos pasos)
//!   - DataKey::Paused             → bool (congelación global)
//!   - DataKey::Logger(Address)    → bool (allowlist de loggers de pagos)
//!   - DataKey::ProviderCounter    → u64 (auto-increment de provider_id)
//!   - DataKey::Provider(u64)      → Provider
//!   - DataKey::PaymentCounter     → u64
//!   - DataKey::Payment(u64)       → PaymentLog
//!   - DataKey::TxConsumed(BytesN<32>) → bool (replay protection)
//!
//! Events:
//!   ("registry", "provider_registered", id)        data = Provider
//!   ("registry", "provider_updated", id)           data = Provider
//!   ("registry", "provider_deactivated", id)       data = ()
//!   ("registry", "payment_logged", provider_id)    data = PaymentLog
//!   ("registry", "paused", ())                     data = ()
//!   ("registry", "unpaused", ())                   data = ()
//!   ("registry", "admin_transfer", ())             data = Address (pending)
//!   ("registry", "admin_changed", ())              data = Address (nuevo)
//!   ("registry", "logger_added", logger)           data = ()
//!   ("registry", "logger_removed", logger)         data = ()

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, symbol_short, vec,
    Address, BytesN, Env, String, Symbol, Vec,
};

// ───────────────────────────── Errors

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    NotInitialized = 1,
    AlreadyInitialized = 2,
    Unauthorized = 3,
    NotFound = 4,
    PaymentAlreadyLogged = 5,
    InvalidArgument = 6,
    Paused = 7,
    NotAllowlisted = 8,
    NoPendingTransfer = 9,
}

// ───────────────────────────── Types

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Provider {
    pub id: u64,
    pub owner: Address,
    pub name: String,
    pub endpoint: String,
    pub price_stroops: u64,     // precio por call, en stroops de USDC
    pub payment_token: Address, // contrato del activo (USDC)
    pub metadata_hash: BytesN<32>,
    pub category: Symbol,
    pub created_at: u64,
    pub updated_at: u64,
    pub active: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PaymentLog {
    pub id: u64,
    pub provider_id: u64,
    pub payer: Address,
    pub amount: u64, // stroops
    pub tx_hash: BytesN<32>,
    pub timestamp: u64,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    PendingAdmin,
    Paused,
    Logger(Address),
    ProviderCounter,
    Provider(u64),
    PaymentCounter,
    Payment(u64),
    TxConsumed(BytesN<32>),
}

// ───────────────────────────── Contract

#[contract]
pub struct FloviaRegistry;

#[contractimpl]
impl FloviaRegistry {
    // ─── Lifecycle ──────────────────────────────────────────────

    pub fn initialize(env: Env, admin: Address) {
        if env.storage().instance().has(&DataKey::Admin) {
            panic_with_error!(&env, Error::AlreadyInitialized);
        }
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage()
            .instance()
            .set(&DataKey::ProviderCounter, &0u64);
        env.storage()
            .instance()
            .set(&DataKey::PaymentCounter, &0u64);
    }

    pub fn admin(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .unwrap_or_else(|| panic_with_error!(&env, Error::NotInitialized))
    }

    pub fn paused(env: Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
    }

    pub fn pending_admin(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::PendingAdmin)
    }

    /// Pausa global del registry. Sólo el admin puede llamarla.
    pub fn set_paused(env: Env, paused: bool) {
        Self::require_admin(&env);
        env.storage().instance().set(&DataKey::Paused, &paused);
        env.events()
            .publish((symbol_short!("registry"), symbol_short!("pause")), paused);
    }

    /// Paso 1 de la transferencia: el admin actual nombra a su sucesor.
    pub fn transfer_admin(env: Env, new_admin: Address) {
        Self::require_admin(&env);
        env.storage()
            .instance()
            .set(&DataKey::PendingAdmin, &new_admin);
        env.events().publish(
            (symbol_short!("registry"), symbol_short!("adm_prop")),
            new_admin,
        );
    }

    /// Paso 2 de la transferencia: el sucesor acepta el rol con su firma.
    pub fn accept_admin(env: Env) {
        let pending: Address = env
            .storage()
            .instance()
            .get(&DataKey::PendingAdmin)
            .unwrap_or_else(|| panic_with_error!(&env, Error::NoPendingTransfer));
        pending.require_auth();
        env.storage().instance().set(&DataKey::Admin, &pending);
        env.storage().instance().remove(&DataKey::PendingAdmin);
        env.events().publish(
            (symbol_short!("registry"), symbol_short!("adm_chg")),
            pending,
        );
    }

    /// Cancela una transferencia pendiente. Sólo el admin actual.
    pub fn cancel_admin_transfer(env: Env) {
        Self::require_admin(&env);
        env.storage().instance().remove(&DataKey::PendingAdmin);
        env.events()
            .publish((symbol_short!("registry"), symbol_short!("adm_can")), ());
    }

    /// Agrega (o confirma) un logger autorizado para `log_payment`.
    pub fn add_logger(env: Env, logger: Address) {
        Self::require_admin(&env);
        env.storage()
            .instance()
            .set(&DataKey::Logger(logger.clone()), &true);
        env.events().publish(
            (symbol_short!("registry"), symbol_short!("log_add")),
            logger,
        );
    }

    /// Revoca un logger autorizado.
    pub fn remove_logger(env: Env, logger: Address) {
        Self::require_admin(&env);
        env.storage()
            .instance()
            .remove(&DataKey::Logger(logger.clone()));
        env.events().publish(
            (symbol_short!("registry"), symbol_short!("log_del")),
            logger,
        );
    }

    pub fn is_logger(env: Env, logger: Address) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Logger(logger))
            .unwrap_or(false)
    }

    // ─── Internal helpers ──────────────────────────────────────

    fn require_admin(env: &Env) -> Address {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .unwrap_or_else(|| panic_with_error!(env, Error::NotInitialized));
        admin.require_auth();
        admin
    }

    fn check_not_paused(env: &Env) {
        if env
            .storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
        {
            panic_with_error!(env, Error::Paused);
        }
    }

    // ─── Provider management ───────────────────────────────────

    /// Registra un nuevo proveedor. Requiere firma del `owner`.
    /// Devuelve el provider_id asignado.
    pub fn register_provider(
        env: Env,
        owner: Address,
        name: String,
        endpoint: String,
        price_stroops: u64,
        payment_token: Address,
        metadata_hash: BytesN<32>,
        category: Symbol,
    ) -> u64 {
        Self::check_not_paused(&env);
        owner.require_auth();

        if name.len() == 0 || endpoint.len() == 0 {
            panic_with_error!(&env, Error::InvalidArgument);
        }

        let mut counter: u64 = env
            .storage()
            .instance()
            .get(&DataKey::ProviderCounter)
            .unwrap_or(0);
        counter += 1;

        let now = env.ledger().timestamp();
        let provider = Provider {
            id: counter,
            owner: owner.clone(),
            name,
            endpoint,
            price_stroops,
            payment_token,
            metadata_hash,
            category,
            created_at: now,
            updated_at: now,
            active: true,
        };

        env.storage()
            .persistent()
            .set(&DataKey::Provider(counter), &provider);
        env.storage()
            .instance()
            .set(&DataKey::ProviderCounter, &counter);

        env.events().publish(
            (
                symbol_short!("registry"),
                symbol_short!("prov_reg"),
                counter,
            ),
            provider.clone(),
        );

        counter
    }

    /// Actualiza campos mutables del provider. Requiere firma del owner.
    pub fn update_provider(
        env: Env,
        provider_id: u64,
        price_stroops: u64,
        endpoint: String,
        metadata_hash: BytesN<32>,
    ) {
        Self::check_not_paused(&env);
        let mut p: Provider = env
            .storage()
            .persistent()
            .get(&DataKey::Provider(provider_id))
            .unwrap_or_else(|| panic_with_error!(&env, Error::NotFound));

        p.owner.require_auth();

        p.price_stroops = price_stroops;
        p.endpoint = endpoint;
        p.metadata_hash = metadata_hash;
        p.updated_at = env.ledger().timestamp();

        env.storage()
            .persistent()
            .set(&DataKey::Provider(provider_id), &p);

        env.events().publish(
            (
                symbol_short!("registry"),
                symbol_short!("prov_upd"),
                provider_id,
            ),
            p,
        );
    }

    /// Marca como inactivo. Requiere firma del owner.
    pub fn deactivate(env: Env, provider_id: u64) {
        Self::check_not_paused(&env);
        let mut p: Provider = env
            .storage()
            .persistent()
            .get(&DataKey::Provider(provider_id))
            .unwrap_or_else(|| panic_with_error!(&env, Error::NotFound));

        p.owner.require_auth();

        p.active = false;
        p.updated_at = env.ledger().timestamp();

        env.storage()
            .persistent()
            .set(&DataKey::Provider(provider_id), &p);

        env.events().publish(
            (
                symbol_short!("registry"),
                symbol_short!("prov_off"),
                provider_id,
            ),
            (),
        );
    }

    /// Reactiva un provider previamente desactivado. Requiere firma del owner.
    pub fn activate(env: Env, provider_id: u64) {
        Self::check_not_paused(&env);
        let mut p: Provider = env
            .storage()
            .persistent()
            .get(&DataKey::Provider(provider_id))
            .unwrap_or_else(|| panic_with_error!(&env, Error::NotFound));

        p.owner.require_auth();

        p.active = true;
        p.updated_at = env.ledger().timestamp();

        env.storage()
            .persistent()
            .set(&DataKey::Provider(provider_id), &p);

        env.events().publish(
            (
                symbol_short!("registry"),
                symbol_short!("prov_on"),
                provider_id,
            ),
            (),
        );
    }

    // ─── Reads ──────────────────────────────────────────────────

    pub fn get_provider(env: Env, provider_id: u64) -> Provider {
        env.storage()
            .persistent()
            .get(&DataKey::Provider(provider_id))
            .unwrap_or_else(|| panic_with_error!(&env, Error::NotFound))
    }

    pub fn provider_count(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::ProviderCounter)
            .unwrap_or(0)
    }

    /// Devuelve los providers en rango [from_id, to_id] (inclusive).
    /// Si un id no existe, se omite. Pensado para paginación desde el indexer.
    pub fn list_providers(env: Env, from_id: u64, to_id: u64) -> Vec<Provider> {
        if from_id == 0 || to_id < from_id {
            panic_with_error!(&env, Error::InvalidArgument);
        }
        let mut out: Vec<Provider> = vec![&env];
        let mut id = from_id;
        while id <= to_id {
            if let Some(p) = env
                .storage()
                .persistent()
                .get::<DataKey, Provider>(&DataKey::Provider(id))
            {
                out.push_back(p);
            }
            id += 1;
        }
        out
    }

    // ─── Payment log ────────────────────────────────────────────

    /// Registra un pago. Requiere la firma del owner del provider o de un
    /// logger habilitado por el admin. La unicidad de `tx_hash` evita replays.
    pub fn log_payment(
        env: Env,
        caller: Address,
        provider_id: u64,
        payer: Address,
        amount: u64,
        tx_hash: BytesN<32>,
    ) -> u64 {
        Self::check_not_paused(&env);

        // El provider debe existir
        let provider: Provider = env
            .storage()
            .persistent()
            .get(&DataKey::Provider(provider_id))
            .unwrap_or_else(|| panic_with_error!(&env, Error::NotFound));

        let is_owner = caller == provider.owner;
        let is_logger = env
            .storage()
            .instance()
            .get(&DataKey::Logger(caller.clone()))
            .unwrap_or(false);
        if !is_owner && !is_logger {
            panic_with_error!(&env, Error::NotAllowlisted);
        }
        caller.require_auth();

        // Replay protection
        let consumed_key = DataKey::TxConsumed(tx_hash.clone());
        if env.storage().persistent().has(&consumed_key) {
            panic_with_error!(&env, Error::PaymentAlreadyLogged);
        }

        let mut counter: u64 = env
            .storage()
            .instance()
            .get(&DataKey::PaymentCounter)
            .unwrap_or(0);
        counter += 1;

        let log = PaymentLog {
            id: counter,
            provider_id,
            payer: payer.clone(),
            amount,
            tx_hash: tx_hash.clone(),
            timestamp: env.ledger().timestamp(),
        };

        env.storage()
            .persistent()
            .set(&DataKey::Payment(counter), &log);
        env.storage().persistent().set(&consumed_key, &true);
        env.storage()
            .instance()
            .set(&DataKey::PaymentCounter, &counter);

        env.events().publish(
            (
                symbol_short!("registry"),
                symbol_short!("pay_log"),
                provider_id,
            ),
            log.clone(),
        );

        counter
    }

    pub fn get_payment(env: Env, payment_id: u64) -> PaymentLog {
        env.storage()
            .persistent()
            .get(&DataKey::Payment(payment_id))
            .unwrap_or_else(|| panic_with_error!(&env, Error::NotFound))
    }

    pub fn payment_count(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::PaymentCounter)
            .unwrap_or(0)
    }

    /// Lista pagos en rango [from_id, to_id] filtrados por provider_id.
    /// Para uso del indexer / análisis off-chain.
    pub fn list_payments(env: Env, provider_id: u64, from_id: u64, to_id: u64) -> Vec<PaymentLog> {
        if from_id == 0 || to_id < from_id {
            panic_with_error!(&env, Error::InvalidArgument);
        }
        let mut out: Vec<PaymentLog> = vec![&env];
        let mut id = from_id;
        while id <= to_id {
            if let Some(p) = env
                .storage()
                .persistent()
                .get::<DataKey, PaymentLog>(&DataKey::Payment(id))
            {
                if p.provider_id == provider_id {
                    out.push_back(p);
                }
            }
            id += 1;
        }
        out
    }
}

// ───────────────────────────── Tests

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{
        testutils::{Address as _, Ledger, MockAuth, MockAuthInvoke},
        Address, BytesN, Env, IntoVal, String, Symbol, Val, Vec,
    };

    fn setup() -> (Env, FloviaRegistryClient<'static>, Address, Address) {
        let env = Env::default();
        let admin = Address::generate(&env);
        let contract_id = env.register_contract(None, FloviaRegistry);
        let client = FloviaRegistryClient::new(&env, &contract_id);
        client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "initialize",
                    args: (admin.clone(),).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .initialize(&admin);
        (env, client, admin, contract_id)
    }

    macro_rules! mock_auth {
        ($env:expr, $address:expr, $contract:expr, $fn_name:expr, $args:expr) => {
            MockAuth {
                address: $address,
                invoke: &MockAuthInvoke {
                    contract: $contract,
                    fn_name: $fn_name,
                    args: $args.into_val($env),
                    sub_invokes: &[],
                },
            }
        };
    }

    fn register(
        env: &Env,
        client: &FloviaRegistryClient<'_>,
        contract_id: &Address,
        owner: &Address,
    ) -> u64 {
        let name = String::from_str(env, "X");
        let endpoint = String::from_str(env, "https://x.io");
        let token = Address::generate(env);
        let meta = BytesN::from_array(env, &[0u8; 32]);
        let category = Symbol::new(env, "data");
        client
            .mock_auths(&[mock_auth!(
                env,
                owner,
                contract_id,
                "register_provider",
                (
                    owner.clone(),
                    name.clone(),
                    endpoint.clone(),
                    10u64,
                    token.clone(),
                    meta.clone(),
                    category.clone(),
                )
            )])
            .register_provider(owner, &name, &endpoint, &10u64, &token, &meta, &category)
    }

    fn log(
        env: &Env,
        client: &FloviaRegistryClient<'_>,
        contract_id: &Address,
        caller: &Address,
        provider_id: u64,
        payer: &Address,
        tx_hash: &BytesN<32>,
    ) {
        client
            .mock_auths(&[mock_auth!(
                env,
                caller,
                contract_id,
                "log_payment",
                (
                    caller.clone(),
                    provider_id,
                    payer.clone(),
                    50_000u64,
                    tx_hash.clone()
                )
            )])
            .log_payment(caller, &provider_id, payer, &50_000u64, tx_hash);
    }

    #[test]
    fn initialize_requires_admin_signature() {
        let env = Env::default();
        let admin = Address::generate(&env);
        let contract_id = env.register_contract(None, FloviaRegistry);
        let client = FloviaRegistryClient::new(&env, &contract_id);

        let unauthorized = client.try_initialize(&admin);
        assert!(
            unauthorized.is_err(),
            "unsigned initialize must be rejected"
        );

        client
            .mock_auths(&[mock_auth!(
                &env,
                &admin,
                &contract_id,
                "initialize",
                (admin.clone(),)
            )])
            .initialize(&admin);
        assert_eq!(client.admin(), admin);
        assert!(client.try_initialize(&admin).is_err());
    }

    #[test]
    fn admin_controls_fail_before_initialization() {
        let env = Env::default();
        let admin = Address::generate(&env);
        let contract_id = env.register_contract(None, FloviaRegistry);
        let client = FloviaRegistryClient::new(&env, &contract_id);

        assert!(client.try_set_paused(&true).is_err());
        assert!(client.try_transfer_admin(&admin).is_err());
        assert!(client.try_add_logger(&admin).is_err());
        assert!(client.try_remove_logger(&admin).is_err());
        assert!(client.try_accept_admin().is_err());
    }

    #[test]
    fn registers_and_reads_provider() {
        let (env, client, _, contract_id) = setup();
        let owner = Address::generate(&env);
        let id = register(&env, &client, &contract_id, &owner);
        assert_eq!(id, 1);
        let p = client.get_provider(&id);
        assert_eq!(p.id, 1);
        assert_eq!(p.owner, owner);
        assert_eq!(p.active, true);
        assert_eq!(client.provider_count(), 1);
    }

    #[test]
    fn rejects_registration_without_owner_signature() {
        let (env, client, _, _) = setup();
        let owner = Address::generate(&env);
        let result = client.try_register_provider(
            &owner,
            &String::from_str(&env, "X"),
            &String::from_str(&env, "https://x.io"),
            &10u64,
            &Address::generate(&env),
            &BytesN::from_array(&env, &[0u8; 32]),
            &Symbol::new(&env, "data"),
        );
        assert!(result.is_err());
        assert_eq!(client.provider_count(), 0);
    }

    #[test]
    fn updates_provider() {
        let (env, client, _, contract_id) = setup();
        let owner = Address::generate(&env);
        let id = register(&env, &client, &contract_id, &owner);
        let new_meta = BytesN::from_array(&env, &[9u8; 32]);
        let endpoint = String::from_str(&env, "https://x.io/v2");

        client
            .mock_auths(&[mock_auth!(
                &env,
                &owner,
                &contract_id,
                "update_provider",
                (id, 20u64, endpoint.clone(), new_meta.clone())
            )])
            .update_provider(&id, &20u64, &endpoint, &new_meta);

        let p = client.get_provider(&id);
        assert_eq!(p.price_stroops, 20);
    }

    #[test]
    fn rejects_update_from_non_owner() {
        let (env, client, _, contract_id) = setup();
        let owner = Address::generate(&env);
        let id = register(&env, &client, &contract_id, &owner);
        let other = Address::generate(&env);
        let result = client
            .mock_auths(&[mock_auth!(
                &env,
                &other,
                &contract_id,
                "update_provider",
                (
                    id,
                    20u64,
                    String::from_str(&env, "https://evil.io"),
                    BytesN::from_array(&env, &[9u8; 32]),
                )
            )])
            .try_update_provider(
                &id,
                &20u64,
                &String::from_str(&env, "https://evil.io"),
                &BytesN::from_array(&env, &[9u8; 32]),
            );
        assert!(result.is_err());
        assert_eq!(client.get_provider(&id).price_stroops, 10);
    }

    #[test]
    fn deactivates_and_activates() {
        let (env, client, _, contract_id) = setup();
        let owner = Address::generate(&env);
        let id = register(&env, &client, &contract_id, &owner);

        client
            .mock_auths(&[mock_auth!(&env, &owner, &contract_id, "deactivate", (id,))])
            .deactivate(&id);
        assert_eq!(client.get_provider(&id).active, false);

        client
            .mock_auths(&[mock_auth!(&env, &owner, &contract_id, "activate", (id,))])
            .activate(&id);
        assert_eq!(client.get_provider(&id).active, true);
    }

    #[test]
    fn logs_payment_as_owner_and_rejects_duplicate() {
        let (env, client, _, contract_id) = setup();
        let owner = Address::generate(&env);
        let payer = Address::generate(&env);
        let id = register(&env, &client, &contract_id, &owner);

        let tx_hash = BytesN::from_array(&env, &[7u8; 32]);
        log(&env, &client, &contract_id, &owner, id, &payer, &tx_hash);
        assert_eq!(client.payment_count(), 1);

        let result = client.try_log_payment(&owner, &id, &payer, &50_000u64, &tx_hash);
        assert!(result.is_err());
        assert_eq!(client.payment_count(), 1);
    }

    #[test]
    fn logs_payment_as_allowlisted_logger_and_rejects_others() {
        let (env, client, admin, contract_id) = setup();
        let owner = Address::generate(&env);
        let logger = Address::generate(&env);
        let payer = Address::generate(&env);
        let id = register(&env, &client, &contract_id, &owner);

        let tx_hash = BytesN::from_array(&env, &[11u8; 32]);
        assert!(!client.is_logger(&logger));
        let result = client.try_log_payment(&logger, &id, &payer, &50_000u64, &tx_hash);
        assert!(result.is_err(), "unlisted logger must be rejected");

        client
            .mock_auths(&[mock_auth!(
                &env,
                &admin,
                &contract_id,
                "add_logger",
                (logger.clone(),)
            )])
            .add_logger(&logger);
        assert!(client.is_logger(&logger));

        log(&env, &client, &contract_id, &logger, id, &payer, &tx_hash);
        assert_eq!(client.payment_count(), 1);

        client
            .mock_auths(&[mock_auth!(
                &env,
                &admin,
                &contract_id,
                "remove_logger",
                (logger.clone(),)
            )])
            .remove_logger(&logger);
        assert!(!client.is_logger(&logger));
        let result = client.try_log_payment(
            &logger,
            &id,
            &payer,
            &50_000u64,
            &BytesN::from_array(&env, &[12u8; 32]),
        );
        assert!(result.is_err(), "revoked logger must be rejected");
    }

    #[test]
    fn logs_payment_requires_caller_signature() {
        let (env, client, admin, contract_id) = setup();
        let owner = Address::generate(&env);
        let logger = Address::generate(&env);
        let payer = Address::generate(&env);
        let id = register(&env, &client, &contract_id, &owner);

        client
            .mock_auths(&[mock_auth!(
                &env,
                &admin,
                &contract_id,
                "add_logger",
                (logger.clone(),)
            )])
            .add_logger(&logger);

        let tx_hash = BytesN::from_array(&env, &[13u8; 32]);
        let result = client.try_log_payment(&logger, &id, &payer, &50_000u64, &tx_hash);
        assert!(
            result.is_err(),
            "allowlist alone must not authorize a write"
        );
        assert_eq!(client.payment_count(), 0);
    }

    #[test]
    fn admin_can_pause_and_unpause_but_not_write_while_paused() {
        let (env, client, admin, contract_id) = setup();
        let owner = Address::generate(&env);
        let payer = Address::generate(&env);
        let id = register(&env, &client, &contract_id, &owner);

        client
            .mock_auths(&[mock_auth!(
                &env,
                &admin,
                &contract_id,
                "set_paused",
                (true,)
            )])
            .set_paused(&true);
        assert!(client.paused());

        assert!(client
            .try_register_provider(
                &owner,
                &String::from_str(&env, "X"),
                &String::from_str(&env, "https://x.io"),
                &10u64,
                &Address::generate(&env),
                &BytesN::from_array(&env, &[0u8; 32]),
                &Symbol::new(&env, "data"),
            )
            .is_err());
        assert!(client
            .try_update_provider(
                &id,
                &20u64,
                &String::from_str(&env, "https://x.io/v2"),
                &BytesN::from_array(&env, &[9u8; 32]),
            )
            .is_err());
        assert!(client.try_deactivate(&id).is_err());
        assert!(client.try_activate(&id).is_err());
        assert!(client
            .try_log_payment(
                &owner,
                &id,
                &payer,
                &50_000u64,
                &BytesN::from_array(&env, &[14u8; 32]),
            )
            .is_err());

        assert_eq!(client.get_provider(&id).price_stroops, 10);
        assert_eq!(client.payment_count(), 0);

        client
            .mock_auths(&[mock_auth!(
                &env,
                &admin,
                &contract_id,
                "set_paused",
                (false,)
            )])
            .set_paused(&false);
        assert!(!client.paused());
        log(
            &env,
            &client,
            &contract_id,
            &owner,
            id,
            &payer,
            &BytesN::from_array(&env, &[15u8; 32]),
        );
        assert_eq!(client.payment_count(), 1);
    }

    #[test]
    fn non_admin_cannot_use_admin_controls() {
        let (env, client, _, contract_id) = setup();
        let intruder = Address::generate(&env);
        let logger = Address::generate(&env);
        let new_admin = Address::generate(&env);
        let controls: [(&str, Vec<Val>); 5] = [
            ("set_paused", (true,).into_val(&env)),
            ("transfer_admin", (&new_admin,).into_val(&env)),
            ("add_logger", (&logger,).into_val(&env)),
            ("remove_logger", (&logger,).into_val(&env)),
            ("cancel_admin_transfer", ().into_val(&env)),
        ];
        for (fn_name, args) in controls {
            let invoke_args = args.clone();
            let invoke = MockAuthInvoke {
                contract: &contract_id,
                fn_name,
                args: invoke_args,
                sub_invokes: &[],
            };
            let result = match fn_name {
                "set_paused" => client
                    .mock_auths(&[MockAuth {
                        address: &intruder,
                        invoke: &invoke,
                    }])
                    .try_set_paused(&true),
                "transfer_admin" => client
                    .mock_auths(&[MockAuth {
                        address: &intruder,
                        invoke: &invoke,
                    }])
                    .try_transfer_admin(&new_admin),
                "add_logger" => client
                    .mock_auths(&[MockAuth {
                        address: &intruder,
                        invoke: &invoke,
                    }])
                    .try_add_logger(&logger),
                "remove_logger" => client
                    .mock_auths(&[MockAuth {
                        address: &intruder,
                        invoke: &invoke,
                    }])
                    .try_remove_logger(&logger),
                _ => client
                    .mock_auths(&[MockAuth {
                        address: &intruder,
                        invoke: &invoke,
                    }])
                    .try_cancel_admin_transfer(),
            };
            assert!(result.is_err(), "{fn_name} must require admin auth");
        }
        assert!(!client.paused());
        assert!(!client.paused());
        assert_eq!(client.pending_admin(), None);
        assert!(!client.is_logger(&logger));
    }

    #[test]
    fn two_step_admin_transfer_requires_new_admin_acceptance() {
        let (env, client, admin, contract_id) = setup();
        let new_admin = Address::generate(&env);
        let intruder = Address::generate(&env);

        assert!(client.try_accept_admin().is_err());

        client
            .mock_auths(&[mock_auth!(
                &env,
                &admin,
                &contract_id,
                "transfer_admin",
                (new_admin.clone(),)
            )])
            .transfer_admin(&new_admin);
        assert_eq!(client.pending_admin(), Some(new_admin.clone()));
        assert_eq!(client.admin(), admin);

        assert!(client
            .mock_auths(&[mock_auth!(
                &env,
                &intruder,
                &contract_id,
                "accept_admin",
                ()
            )])
            .try_accept_admin()
            .is_err());

        client
            .mock_auths(&[mock_auth!(
                &env,
                &new_admin,
                &contract_id,
                "accept_admin",
                ()
            )])
            .accept_admin();
        assert_eq!(client.admin(), new_admin);
        assert_eq!(client.pending_admin(), None);
        assert!(client.try_accept_admin().is_err());

        let old_admin = admin;
        assert!(client
            .mock_auths(&[mock_auth!(
                &env,
                &old_admin,
                &contract_id,
                "set_paused",
                (true,)
            )])
            .try_set_paused(&true)
            .is_err());
        client
            .mock_auths(&[mock_auth!(
                &env,
                &new_admin,
                &contract_id,
                "set_paused",
                (true,)
            )])
            .set_paused(&true);
        assert!(client.paused());
    }

    #[test]
    fn admin_can_cancel_pending_transfer() {
        let (env, client, admin, contract_id) = setup();
        let new_admin = Address::generate(&env);
        client
            .mock_auths(&[mock_auth!(
                &env,
                &admin,
                &contract_id,
                "transfer_admin",
                (new_admin.clone(),)
            )])
            .transfer_admin(&new_admin);
        client
            .mock_auths(&[mock_auth!(
                &env,
                &admin,
                &contract_id,
                "cancel_admin_transfer",
                ()
            )])
            .cancel_admin_transfer();
        assert_eq!(client.pending_admin(), None);
        assert!(client.try_accept_admin().is_err());
    }

    #[test]
    fn lists_providers_in_range() {
        let (env, client, _, contract_id) = setup();
        for _ in 0..5 {
            let owner = Address::generate(&env);
            register(&env, &client, &contract_id, &owner);
        }
        let list = client.list_providers(&1, &5);
        assert_eq!(list.len(), 5);
    }

    #[test]
    fn ledger_timestamp_used() {
        let (env, client, _, contract_id) = setup();
        env.ledger().with_mut(|li| li.timestamp = 1_700_000_000);
        let owner = Address::generate(&env);
        let id = register(&env, &client, &contract_id, &owner);
        assert_eq!(client.get_provider(&id).created_at, 1_700_000_000);
    }
}
