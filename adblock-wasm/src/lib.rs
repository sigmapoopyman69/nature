use adblock::{
    Engine,
    lists::{FilterSet, ParseOptions, RuleTypes},
    request::Request,
};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct BrowserAdblockEngine {
    engine: Engine,
}

#[wasm_bindgen]
impl BrowserAdblockEngine {
    #[wasm_bindgen(constructor)]
    pub fn new(easylist: &str, easyprivacy: &str) -> Result<BrowserAdblockEngine, JsValue> {
        if easylist.trim().is_empty() && easyprivacy.trim().is_empty() {
            return Err(JsValue::from_str("Autumn Shield received empty filter lists."));
        }

        // Autumn currently uses network filtering. Cosmetic rules are left out
        // to keep the WebAssembly engine smaller and avoid page-style changes.
        let options = ParseOptions {
            rule_types: RuleTypes::NetworkOnly,
            ..ParseOptions::default()
        };

        let mut filters = FilterSet::new(false);
        if !easylist.trim().is_empty() {
            filters.add_filter_list(easylist.to_owned(), options);
        }
        if !easyprivacy.trim().is_empty() {
            filters.add_filter_list(easyprivacy.to_owned(), options);
        }

        Ok(BrowserAdblockEngine {
            engine: Engine::new_with_filter_set(filters),
        })
    }

    pub fn check(
        &self,
        url: &str,
        source_url: &str,
        request_type: &str,
        method: &str,
    ) -> bool {
        let Ok(request) = Request::new(url, source_url, request_type, method) else {
            // Fail open for unsupported or malformed requests.
            return false;
        };
        self.engine.check_network_request(&request).should_block()
    }
}
