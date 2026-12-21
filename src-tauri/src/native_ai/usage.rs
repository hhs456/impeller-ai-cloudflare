use crate::local_db::ChatUsage;
use serde_json::Value;

pub(super) fn provider_usage(value: &Value) -> ChatUsage {
    let count = |v: &Value| v.as_i64().filter(|n| *n >= 0);
    let details = if value["prompt_tokens_details"].is_null() {
        &value["input_tokens_details"]
    } else {
        &value["prompt_tokens_details"]
    };
    ChatUsage {
        input_tokens: count(&value["prompt_tokens"]).or_else(|| count(&value["input_tokens"])),
        output_tokens: count(&value["completion_tokens"])
            .or_else(|| count(&value["output_tokens"])),
        cached_tokens: count(&details["cached_tokens"]).or_else(|| count(&value["cached_tokens"])),
        cost_usd: ["cost", "total_cost"]
            .iter()
            .find_map(|&key| value[key].as_f64().filter(|v| *v >= 0.0)),
        ..Default::default()
    }
}

pub(super) fn estimate_usage(mut usage: ChatUsage, input: &str, output: &str, pricing: &Value) -> ChatUsage {
    let rate = |key: &str| {
        let text = pricing[key].as_str()?.trim();
        if text.is_empty() {
            return Some(0.0);
        }
        text.parse::<f64>()
            .ok()
            .filter(|v| v.is_finite() && *v >= 0.0)
    };
    let (prompt, completion) = (rate("input"), rate("output"));
    usage.input_price_per_million = prompt.map(|v| v * 1_000_000.0);
    usage.output_price_per_million = completion.map(|v| v * 1_000_000.0);
    use crate::local_db::UsageStatus;
    usage.usage_status = Some(
        if usage.input_tokens.is_some() && usage.output_tokens.is_some() {
            UsageStatus::Actual
        } else if input.is_empty()
            && output.is_empty()
            && usage.input_tokens.is_none()
            && usage.output_tokens.is_none()
            && usage.cached_tokens.is_none()
            && usage.cost_usd.is_none()
        {
            UsageStatus::Unavailable
        } else {
            UsageStatus::Estimated
        },
    );
    let i = *usage
        .input_tokens
        .get_or_insert(input.len().div_ceil(3) as i64);
    let o = *usage
        .output_tokens
        .get_or_insert(output.len().div_ceil(3) as i64);
    if usage.cost_usd.is_none() {
        usage.cost_usd = prompt
            .zip(completion)
            .map(|(a, b)| i as f64 * a + o as f64 * b);
        usage.estimated_cost = usage.cost_usd.is_some();
    }
    usage
}

pub(crate) fn proposal_usage(payload: &Value, prompt: &Value, pricing: &Value) -> ChatUsage {
    let mut usage = provider_usage(&payload["usage"]);
    usage.call_id = uuid::Uuid::new_v4().to_string();
    estimate_usage(
        usage,
        &prompt["messages"].to_string(),
        payload["choices"][0]["message"]["content"]
            .as_str()
            .unwrap_or_default(),
        pricing,
    )
}

pub(super) fn chat_call_id(request_id: &str, usages: &[ChatUsage]) -> String {
    if usages.iter().any(|usage| usage.call_id == request_id) {
        uuid::Uuid::new_v4().to_string()
    } else {
        request_id.to_owned()
    }
}
