export class HelperError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = "HelperError";
    this.code = code;
    this.status = options.status ?? 400;
    this.details = options.details;
  }
}

export function failureMessage(code) {
  const messages = {
    subscription_sharing_user_not_eligible:
      "ChatGPT plan usage is not available for this account. Generation stays off.",
    subscription_sharing_usage_limit_exceeded:
      "The ChatGPT plan usage limit was reached. Review usage in ChatGPT settings. This app will not switch to separately billed API usage.",
    subscription_sharing_usage_unavailable:
      "ChatGPT could not check plan usage. Try again later.",
    subscription_sharing_unsupported_capability:
      "ChatGPT rejected part of the request as unsupported for plan usage.",
    subscription_sharing_route_not_supported:
      "This request route is not available for ChatGPT plan usage.",
    subscription_sharing_invalid_user:
      "ChatGPT did not accept the signed-in account. Sign in again.",
    subscription_sharing_user_unavailable:
      "ChatGPT account information is temporarily unavailable.",
    chatpass_v2_scope_not_authorized:
      "ChatGPT plan permission does not cover this request.",
    chatpass_v2_invalid_authorization_context:
      "ChatGPT plan permission does not cover this request.",
    access_denied: "ChatGPT authorization was declined.",
    invalid_grant:
      "The ChatGPT sign-in code was rejected. Start sign-in again. A saved registration will be reused.",
    invalid_client: "The saved ChatGPT registration was rejected.",
    reauth_required: "The ChatGPT session is no longer valid. Sign in again.",
    plan_usage_disabled:
      "ChatGPT plan usage is not enabled for this connection. Generation stays off.",
    not_signed_in: "Connect ChatGPT before generating a response.",
  };
  return messages[code] || "ChatGPT request failed.";
}
