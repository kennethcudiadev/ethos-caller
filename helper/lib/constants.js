export const APP_NAME = "Speaking Frog";
export const HELPER_HOST = "127.0.0.1";
export const HELPER_PORT = 8765;
export const CALLBACK_PATH = "/auth/callback";
export const RESOURCE = "https://api.openai.com/v1";
export const EXPECTED_ISSUER = "https://auth.openai.com";
export const DISCOVERY_URL = "https://auth.openai.com/.well-known/openid-configuration";
export const RESPONSES_URL = "https://api.openai.com/v1/responses";
export const MODELS_URL = "https://api.openai.com/v1/models";
export const MANAGE_USAGE_URL = "https://chatgpt.com/settings/usage";
export const DYNAMIC_CLIENT_ID = "dynamic_agent_client";
export const PLAN_SCOPE = "chatgpt.tokens.use.direct";
export const SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "resource.invoke",
  PLAN_SCOPE,
].join(" ");

export const UNSUPPORTED_RESPONSE_FIELDS = [
  "background",
  "conversation",
  "max_output_tokens",
  "max_tool_calls",
  "metadata",
  "moderation",
  "multi_agent",
  "previous_response_id",
  "prompt",
  "prompt_cache_retention",
  "safety_identifier",
  "temperature",
  "top_logprobs",
  "top_p",
  "truncation",
  "user",
];
