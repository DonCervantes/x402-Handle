#![no_std]
//! Flovia Registry — On-chain registry of providers + payment log.
//!
//! Storage layout:
//!   - DataKey::Admin               → Address (admin que puede pausar globalmente)
//!   - DataKey::ProviderCounter     → u64 (auto-increment de provider_id)
//!   - DataKey::Provider(u64)       → Provider
//!   - DataKey::PaymentCounter      → u64
//!   - DataKey::Payment(u64)        → PaymentLog
//!   - DataKey::TxConsumed(BytesN<32>) → bool (replay protection)
//!
//! Events:
//!   ("registry", "provider_registered", id)        data = Provider
//!   ("registry", "provider_updated", id)           data = Provider
//!   ("registry", "provider_deactivated", id)       data = ()
//!   ("registry", "payment_logged", provider_id)    data = PaymentLog

use soroban_sdk::{
    contract, contractimpl, contracttype, contracterror, panic_with_error,
    symbol_short, vec, Address, BytesN, Env, String, Symbol, Vec,
};

// ───────────────────────────── Constants

/// Approximate number of ledgers closed per day (~5 seconds per ledger).
pub const DAY_IN_LEDGERS: u32 = 17_280;

/// Threshold (in ledgers) below which instance storage TTL is extended (~7 days).
pub const INSTANCE_TTL_THRESHOLD: u32 = 7 * DAY_IN_LEDGERS;

/// Target TTL (in ledgers) when extending instance storage (~30 days).
pub const INSTANCE_TTL_BUMP: u32 = 30 * DAY_IN_LEDGERS;

/// Threshold (in ledgers) below which persistent entry TTL is extended (~30 days).
pub const PERSISTENT_TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;

/// Target TTL (in ledgers) when extending persistent entries (~90 days).
pub const PERSISTENT_TTL_BUMP: u32 = 90 * DAY_IN_LEDGERS;

/// Maximum number of IDs that may be queried in a single paginated call
/// (`list_providers` / `list_payments`).
pub const MAX_PAGE_SIZE: u64 = 100;

fn bump_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_BUMP);
}

fn bump_persistent(env: &Env, key: &DataKey) {
    env.storage()
        .persistent()
        .extend_ttl(key, PERSISTENT_TTL_THRESHOLD, PERSISTENT_TTL_BUMP);
}

// ───────────────────────────── Errors

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    NotInitialized       = 1,
    AlreadyInitialized   = 2,
    Unauthorized         = 3,
    NotFound             = 4,
    PaymentAlreadyLogged = 5,
    InvalidArgument      = 6,
}

// ───────────────────────────── Types

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Provider {
    pub id:             u64,
    pub owner:          Address,
    pub name:           String,
    pub endpoint:       String,
    pub price_stroops:  u64,     // precio por call, en stroops de USDC
    pub payment_token:  Address, // contrato del activo (USDC)
    pub metadata_hash:  BytesN<32>,
    pub category:       Symbol,
    pub created_at:     u64,
    pub updated_at:     u64,
    pub active:         bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PaymentLog {
    pub id:           u64,
    pub provider_id:  u64,
    pub payer:        Address,
    pub amount:       u64,         // stroops
    pub tx_hash:      BytesN<32>,
    pub timestamp:    u64,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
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
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::ProviderCounter, &0u64);
        env.storage().instance().set(&DataKey::PaymentCounter, &0u64);
        bump_instance(&env);
    }

    pub fn admin(env: Env) -> Address {
        let admin = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .unwrap_or_else(|| panic_with_error!(&env, Error::NotInitialized));
        bump_instance(&env);
        admin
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

        let provider_key = DataKey::Provider(counter);
        env.storage().persistent().set(&provider_key, &provider);
        bump_persistent(&env, &provider_key);
        env.storage().instance().set(&DataKey::ProviderCounter, &counter);
        bump_instance(&env);

        env.events().publish(
            (symbol_short!("registry"), symbol_short!("prov_reg"), counter),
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
        let provider_key = DataKey::Provider(provider_id);
        let mut p: Provider = env
            .storage()
            .persistent()
            .get(&provider_key)
            .unwrap_or_else(|| panic_with_error!(&env, Error::NotFound));

        p.owner.require_auth();

        p.price_stroops = price_stroops;
        p.endpoint = endpoint;
        p.metadata_hash = metadata_hash;
        p.updated_at = env.ledger().timestamp();

        env.storage().persistent().set(&provider_key, &p);
        bump_persistent(&env, &provider_key);
        bump_instance(&env);

        env.events().publish(
            (symbol_short!("registry"), symbol_short!("prov_upd"), provider_id),
            p,
        );
    }

    /// Marca como inactivo. Requiere firma del owner.
    pub fn deactivate(env: Env, provider_id: u64) {
        let provider_key = DataKey::Provider(provider_id);
        let mut p: Provider = env
            .storage()
            .persistent()
            .get(&provider_key)
            .unwrap_or_else(|| panic_with_error!(&env, Error::NotFound));

        p.owner.require_auth();

        p.active = false;
        p.updated_at = env.ledger().timestamp();

        env.storage().persistent().set(&provider_key, &p);
        bump_persistent(&env, &provider_key);
        bump_instance(&env);

        env.events().publish(
            (symbol_short!("registry"), symbol_short!("prov_off"), provider_id),
            (),
        );
    }

    /// Reactiva un provider previamente desactivado. Requiere firma del owner.
    pub fn activate(env: Env, provider_id: u64) {
        let provider_key = DataKey::Provider(provider_id);
        let mut p: Provider = env
            .storage()
            .persistent()
            .get(&provider_key)
            .unwrap_or_else(|| panic_with_error!(&env, Error::NotFound));

        p.owner.require_auth();

        p.active = true;
        p.updated_at = env.ledger().timestamp();

        env.storage().persistent().set(&provider_key, &p);
        bump_persistent(&env, &provider_key);
        bump_instance(&env);

        env.events().publish(
            (symbol_short!("registry"), symbol_short!("prov_on"), provider_id),
            (),
        );
    }

    // ─── Reads ──────────────────────────────────────────────────

    pub fn get_provider(env: Env, provider_id: u64) -> Provider {
        let provider_key = DataKey::Provider(provider_id);
        let provider = env
            .storage()
            .persistent()
            .get(&provider_key)
            .unwrap_or_else(|| panic_with_error!(&env, Error::NotFound));
        bump_persistent(&env, &provider_key);
        bump_instance(&env);
        provider
    }

    pub fn provider_count(env: Env) -> u64 {
        let count = env
            .storage()
            .instance()
            .get(&DataKey::ProviderCounter)
            .unwrap_or(0);
        bump_instance(&env);
        count
    }

    /// Devuelve los providers en rango [from_id, to_id] (inclusive).
    /// Si un id no existe, se omite. Pensado para paginación desde el indexer.
    pub fn list_providers(env: Env, from_id: u64, to_id: u64) -> Vec<Provider> {
        if from_id == 0 || to_id < from_id || (to_id - from_id) >= MAX_PAGE_SIZE {
            panic_with_error!(&env, Error::InvalidArgument);
        }
        bump_instance(&env);
        let mut out: Vec<Provider> = vec![&env];
        let mut id = from_id;
        while id <= to_id {
            let key = DataKey::Provider(id);
            if let Some(p) = env
                .storage()
                .persistent()
                .get::<DataKey, Provider>(&key)
            {
                bump_persistent(&env, &key);
                out.push_back(p);
            }
            id += 1;
        }
        out
    }

    // ─── Payment log ────────────────────────────────────────────

    /// Loguea un pago. Cualquiera puede llamar; la protección es
    /// la unicidad de `tx_hash` (replay-proof).
    /// En v2: restringir a llamadores autorizados (oracle, provider's middleware).
    pub fn log_payment(
        env: Env,
        provider_id: u64,
        payer: Address,
        amount: u64,
        tx_hash: BytesN<32>,
    ) -> u64 {
        // El provider debe existir
        let provider_key = DataKey::Provider(provider_id);
        let provider: Provider = env
            .storage()
            .persistent()
            .get(&provider_key)
            .unwrap_or_else(|| panic_with_error!(&env, Error::NotFound));
        bump_persistent(&env, &provider_key);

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

        let payment_key = DataKey::Payment(counter);
        env.storage().persistent().set(&payment_key, &log);
        bump_persistent(&env, &payment_key);
        env.storage().persistent().set(&consumed_key, &true);
        bump_persistent(&env, &consumed_key);
        env.storage().instance().set(&DataKey::PaymentCounter, &counter);
        bump_instance(&env);

        env.events().publish(
            (symbol_short!("registry"), symbol_short!("pay_log"), provider_id),
            log.clone(),
        );

        // silenciar warning por unused
        let _ = provider;

        counter
    }

    pub fn get_payment(env: Env, payment_id: u64) -> PaymentLog {
        let payment_key = DataKey::Payment(payment_id);
        let payment = env
            .storage()
            .persistent()
            .get(&payment_key)
            .unwrap_or_else(|| panic_with_error!(&env, Error::NotFound));
        bump_persistent(&env, &payment_key);
        bump_instance(&env);
        payment
    }

    pub fn payment_count(env: Env) -> u64 {
        let count = env
            .storage()
            .instance()
            .get(&DataKey::PaymentCounter)
            .unwrap_or(0);
        bump_instance(&env);
        count
    }

    /// Lista pagos en rango [from_id, to_id] filtrados por provider_id.
    /// Para uso del indexer / análisis off-chain.
    pub fn list_payments(
        env: Env,
        provider_id: u64,
        from_id: u64,
        to_id: u64,
    ) -> Vec<PaymentLog> {
        if from_id == 0 || to_id < from_id || (to_id - from_id) >= MAX_PAGE_SIZE {
            panic_with_error!(&env, Error::InvalidArgument);
        }
        bump_instance(&env);
        let mut out: Vec<PaymentLog> = vec![&env];
        let mut id = from_id;
        while id <= to_id {
            let key = DataKey::Payment(id);
            if let Some(p) = env
                .storage()
                .persistent()
                .get::<DataKey, PaymentLog>(&key)
            {
                bump_persistent(&env, &key);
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
    use soroban_sdk::{testutils::Address as _, testutils::Ledger, BytesN, Env, String, Symbol};

    fn setup() -> (Env, FloviaRegistryClient<'static>, Address) {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let contract_id = env.register_contract(None, FloviaRegistry);
        let client = FloviaRegistryClient::new(&env, &contract_id);
        client.initialize(&admin);
        (env, client, admin)
    }

    #[test]
    fn registers_and_reads_provider() {
        let (env, client, _admin) = setup();
        let owner = Address::generate(&env);
        let token = Address::generate(&env);
        let meta = BytesN::from_array(&env, &[1u8; 32]);

        let id = client.register_provider(
            &owner,
            &String::from_str(&env, "FX Rates Oracle"),
            &String::from_str(&env, "https://fx.example.com/rate"),
            &50_000u64,
            &token,
            &meta,
            &Symbol::new(&env, "fx"),
        );
        assert_eq!(id, 1);
        let p = client.get_provider(&id);
        assert_eq!(p.id, 1);
        assert_eq!(p.owner, owner);
        assert_eq!(p.active, true);
        assert_eq!(client.provider_count(), 1);
    }

    #[test]
    fn updates_provider() {
        let (env, client, _) = setup();
        let owner = Address::generate(&env);
        let token = Address::generate(&env);
        let meta = BytesN::from_array(&env, &[0u8; 32]);
        let id = client.register_provider(
            &owner,
            &String::from_str(&env, "X"),
            &String::from_str(&env, "https://x.io"),
            &10u64,
            &token,
            &meta,
            &Symbol::new(&env, "data"),
        );

        let new_meta = BytesN::from_array(&env, &[9u8; 32]);
        client.update_provider(
            &id,
            &20u64,
            &String::from_str(&env, "https://x.io/v2"),
            &new_meta,
        );

        let p = client.get_provider(&id);
        assert_eq!(p.price_stroops, 20);
    }

    #[test]
    fn deactivates_and_activates() {
        let (env, client, _) = setup();
        let owner = Address::generate(&env);
        let token = Address::generate(&env);
        let meta = BytesN::from_array(&env, &[0u8; 32]);
        let id = client.register_provider(
            &owner,
            &String::from_str(&env, "X"),
            &String::from_str(&env, "https://x.io"),
            &10u64,
            &token,
            &meta,
            &Symbol::new(&env, "data"),
        );
        client.deactivate(&id);
        assert_eq!(client.get_provider(&id).active, false);
        client.activate(&id);
        assert_eq!(client.get_provider(&id).active, true);
    }

    #[test]
    fn logs_payment_and_rejects_duplicate() {
        let (env, client, _) = setup();
        let owner = Address::generate(&env);
        let payer = Address::generate(&env);
        let token = Address::generate(&env);
        let meta = BytesN::from_array(&env, &[0u8; 32]);
        let id = client.register_provider(
            &owner,
            &String::from_str(&env, "X"),
            &String::from_str(&env, "https://x.io"),
            &10u64,
            &token,
            &meta,
            &Symbol::new(&env, "data"),
        );

        let tx_hash = BytesN::from_array(&env, &[7u8; 32]);
        let pid1 = client.log_payment(&id, &payer, &50_000u64, &tx_hash);
        assert_eq!(pid1, 1);

        // Duplicado debe fallar
        let result = client.try_log_payment(&id, &payer, &50_000u64, &tx_hash);
        assert!(result.is_err());
    }

    #[test]
    fn lists_providers_in_range() {
        let (env, client, _) = setup();
        let token = Address::generate(&env);
        let meta = BytesN::from_array(&env, &[0u8; 32]);
        for i in 0..5 {
            let owner = Address::generate(&env);
            let _ = client.register_provider(
                &owner,
                &String::from_str(&env, "P"),
                &String::from_str(&env, "https://p"),
                &(10 + i as u64),
                &token,
                &meta,
                &Symbol::new(&env, "data"),
            );
        }
        let list = client.list_providers(&1, &5);
        assert_eq!(list.len(), 5);
    }

    #[test]
    fn ledger_timestamp_used() {
        let (env, client, _) = setup();
        env.ledger().with_mut(|li| li.timestamp = 1_700_000_000);
        let owner = Address::generate(&env);
        let token = Address::generate(&env);
        let meta = BytesN::from_array(&env, &[0u8; 32]);
        let id = client.register_provider(
            &owner,
            &String::from_str(&env, "X"),
            &String::from_str(&env, "https://x.io"),
            &10u64,
            &token,
            &meta,
            &Symbol::new(&env, "data"),
        );
        let p = client.get_provider(&id);
        assert_eq!(p.created_at, 1_700_000_000);
    }

    #[test]
    fn list_providers_enforces_max_page_size() {
        let (_env, client, _) = setup();

        // Exactly MAX_PAGE_SIZE (100 IDs: 1..=100) is allowed
        let ok = client.try_list_providers(&1, &MAX_PAGE_SIZE);
        assert!(ok.is_ok());

        // MAX_PAGE_SIZE + 1 (101 IDs: 1..=101) must fail with InvalidArgument
        let err = client.try_list_providers(&1, &(MAX_PAGE_SIZE + 1));
        assert_eq!(
            err,
            Err(Ok(soroban_sdk::Error::from_contract_error(
                Error::InvalidArgument as u32
            )))
        );
    }

    #[test]
    fn list_payments_enforces_max_page_size() {
        let (_env, client, _) = setup();

        // Exactly MAX_PAGE_SIZE (100 IDs: 1..=100) is allowed
        let ok = client.try_list_payments(&1, &1, &MAX_PAGE_SIZE);
        assert!(ok.is_ok());

        // MAX_PAGE_SIZE + 1 (101 IDs: 1..=101) must fail with InvalidArgument
        let err = client.try_list_payments(&1, &1, &(MAX_PAGE_SIZE + 1));
        assert_eq!(
            err,
            Err(Ok(soroban_sdk::Error::from_contract_error(
                Error::InvalidArgument as u32
            )))
        );
    }

    #[test]
    fn ttl_bumped_on_writes_and_reads_keeps_entries_alive() {
        let (env, client, admin) = setup();
        let owner = Address::generate(&env);
        let payer = Address::generate(&env);
        let token = Address::generate(&env);
        let meta = BytesN::from_array(&env, &[3u8; 32]);

        let provider_id = client.register_provider(
            &owner,
            &String::from_str(&env, "TTL Oracle"),
            &String::from_str(&env, "https://ttl.example.com"),
            &100u64,
            &token,
            &meta,
            &Symbol::new(&env, "fx"),
        );

        let tx_hash = BytesN::from_array(&env, &[42u8; 32]);
        let payment_id = client.log_payment(&provider_id, &payer, &100u64, &tx_hash);

        // Advance in 25-day steps (past INSTANCE_TTL_THRESHOLD each time) across 75 days
        // (past PERSISTENT_TTL_THRESHOLD and well past the original 30-day INSTANCE_TTL_BUMP).
        let step = 25 * DAY_IN_LEDGERS;
        for _ in 0..3 {
            env.ledger().with_mut(|li| {
                li.sequence_number += step;
            });
            assert_eq!(client.admin(), admin);
            assert_eq!(client.provider_count(), 1);
            assert_eq!(client.payment_count(), 1);
            assert_eq!(client.get_provider(&provider_id).id, provider_id);
            assert_eq!(client.get_payment(&payment_id).id, payment_id);
        }

        // At 75 days elapsed (past PERSISTENT_TTL_THRESHOLD), TxConsumed is still alive
        // and rejects replay of the same tx_hash.
        let dup = client.try_log_payment(&provider_id, &payer, &100u64, &tx_hash);
        assert_eq!(
            dup,
            Err(Ok(soroban_sdk::Error::from_contract_error(
                Error::PaymentAlreadyLogged as u32
            )))
        );

        // Advance another 25 days (100 days total > initial 90-day PERSISTENT_TTL_BUMP).
        // Because get_provider / get_payment bumped persistent TTL on read at day 75,
        // both entries remain readable.
        env.ledger().with_mut(|li| {
            li.sequence_number += step;
        });
        assert_eq!(client.get_provider(&provider_id).id, provider_id);
        assert_eq!(client.get_payment(&payment_id).id, payment_id);
        assert_eq!(client.admin(), admin);
    }
}
