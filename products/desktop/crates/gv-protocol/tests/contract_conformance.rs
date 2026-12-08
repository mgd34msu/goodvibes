//! Verifies 100% of `gv_protocol::DESKTOP_CONTRACT_METHODS` exist in the
//! canonical `packages/engine/contracts/artifacts/operator-openapi.json`
//! contract so the Rust desktop client can never drift from `goodvibes-daemon`.

use std::collections::HashSet;
use std::path::PathBuf;

use gv_protocol::DESKTOP_CONTRACT_METHODS;
use serde_json::Value;

#[test]
fn desktop_contract_methods_match_operator_openapi_artifact() {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let openapi_path = manifest_dir
        .join("../../../../packages/engine/contracts/artifacts/operator-openapi.json");
    let raw = std::fs::read_to_string(&openapi_path).unwrap_or_else(|err| {
        panic!(
            "failed to read canonical OpenAPI artifact at {}: {err}",
            openapi_path.display()
        )
    });

    let doc: Value = serde_json::from_str(&raw).expect("operator-openapi.json must be valid JSON");
    let methods: HashSet<&str> = doc
        .get("x-operator-methods")
        .and_then(Value::as_array)
        .expect("operator-openapi.json missing x-operator-methods array")
        .iter()
        .filter_map(|entry| entry.get("id").and_then(Value::as_str))
        .collect();

    assert!(
        !methods.is_empty(),
        "x-operator-methods must contain operator methods"
    );

    let mut seen = HashSet::new();
    let mut missing = Vec::new();
    for method in DESKTOP_CONTRACT_METHODS {
        assert!(
            seen.insert(*method),
            "duplicate method in DESKTOP_CONTRACT_METHODS: {method}"
        );
        if !methods.contains(*method) {
            missing.push(*method);
        }
    }

    assert!(
        missing.is_empty(),
        "desktop contract methods missing from operator-openapi.json: {missing:?}"
    );
}
