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
    pub fn new(
        easylist: &str,
        easyprivacy: &str,
        ublock_filters: &str,
        ublock_quick_fixes: &str,
    ) -> Result<BrowserAdblockEngine, JsValue> {
        if [easylist, easyprivacy, ublock_filters, ublock_quick_fixes]
            .iter()
            .all(|list| list.trim().is_empty())
        {
            return Err(JsValue::from_str("Autumn Shield received empty filter lists."));
        }

        // Use both network and cosmetic rules. The uBlock Origin lists add
        // site-specific fixes that are updated separately from EasyList.
        let options = ParseOptions {
            rule_types: RuleTypes::All,
            ..ParseOptions::default()
        };

        let mut filters = FilterSet::new(false);
        for list in [easylist, easyprivacy, ublock_filters, ublock_quick_fixes] {
            if !list.trim().is_empty() {
                filters.add_filter_list(list.to_owned(), options);
            }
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

    // Return the cosmetic resources Brave's engine selected for this page.
    // JSON keeps the WASM boundary simple and avoids exposing Rust collections.
    pub fn cosmetics(&self, url: &str) -> String {
        let resources = self.engine.url_cosmetic_resources(url);
        let selectors: Vec<&String> = resources.hide_selectors.iter().collect();
        let actions: Vec<&String> = resources.procedural_actions.iter().collect();
        let exceptions: Vec<&String> = resources.exceptions.iter().collect();
        serde_json::json!({
            "hideSelectors": selectors,
            "proceduralActions": actions,
            "exceptions": exceptions,
            "injectedScript": resources.injected_script,
            "genericHide": resources.generichide
        }).to_string()
    }
}
