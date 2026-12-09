import { RESOURCE, UNSUPPORTED_RESPONSE_FIELDS } from "./constants.js";
import { HelperError } from "./errors.js";

const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function buildAuthorizeUrl({
  endpoint,
  clientId,
  redirectUri,
  hostId,
  challenge,
  state,
  nonce,
  agentName,
  loginHint,
  idTokenHint,
  prompt,
}) {
  if (!redirectUri.startsWith("http://127.0.0.1:") || !redirectUri.endsWith("/auth/callback")) {
    throw new HelperError("invalid_redirect", "The callback address is not a loopback auth callback.");
  }
  if (redirectUri.includes("localhost")) {
    throw new HelperError("invalid_redirect", "The callback address must use 127.0.0.1.");
  }
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    redirect_uri: redirectUri,
    scope: [
      "openid",
      "profile",
      "email",
      "offline_access",
      "resource.invoke",
      "chatgpt.tokens.use.direct",
    ].join(" "),
    resource: RESOURCE,
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: "S256",
    ext_agent_host_id: hostId,
  });
  if (agentName) params.set("agent_name_hint", agentName);
  if (loginHint) params.set("login_hint", loginHint);
  if (idTokenHint) params.set("id_token_hint", idTokenHint);
  if (prompt) params.set("prompt", prompt);
  return `${endpoint}?${params.toString()}`;
}

export function buildCodeExchangeBody({ clientId, code, verifier, redirectUri }) {
  return new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
    resource: RESOURCE,
  });
}

export function buildRefreshBody({ clientId, refreshToken }) {
  return new URLSearchParams({
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: refreshToken,
    resource: RESOURCE,
  });
}

export function buildRevokeBody({ clientId, refreshToken }) {
  return new URLSearchParams({
    token: refreshToken,
    token_type_hint: "refresh_token",
    client_id: clientId,
  });
}

export function normalizeInput(input) {
  if (typeof input === "string") {
    const text = input.trim();
    if (!text) throw new HelperError("empty_input", "Enter some text to send.");
    if (text.length > 16000) throw new HelperError("invalid_input", "That message is too long.");
    return [{ role: "user", content: text }];
  }
  if (!Array.isArray(input) || input.length === 0 || input.length > 40) {
    throw new HelperError(
      "invalid_input",
      "Input must be a short list of user and assistant messages.",
    );
  }
  return input.map((item) => {
    if (!item || (item.role !== "user" && item.role !== "assistant")) {
      throw new HelperError(
        "invalid_input",
        "Only user and assistant messages are accepted. Standing instructions belong in the instructions field.",
      );
    }
    if (typeof item.content !== "string" || !item.content.trim() || item.content.length > 16000) {
      throw new HelperError("invalid_input", "Each message needs text within the size limit.");
    }
    return { role: item.role, content: item.content.trim() };
  });
}

export function buildResponsesBody({ model, input, instructions, reasoningEffort }) {
  if (typeof model !== "string" || !MODEL_PATTERN.test(model)) {
    throw new HelperError("invalid_model", "Choose a model from the ChatGPT catalog.");
  }
  const body = {
    model,
    input: normalizeInput(input),
    store: false,
    stream: true,
  };
  if (instructions != null && instructions !== "") {
    if (typeof instructions !== "string" || instructions.length > 100000) {
      throw new HelperError("invalid_instructions", "Instructions must be text within the size limit.");
    }
    body.instructions = instructions.trim();
  }
  if (reasoningEffort != null && reasoningEffort !== "") {
    if (reasoningEffort !== "low") {
      throw new HelperError(
        "invalid_reasoning_effort",
        "This probe only sends the documented low reasoning effort.",
      );
    }
    body.reasoning = { effort: "low" };
  }
  for (const field of UNSUPPORTED_RESPONSE_FIELDS) {
    if (Object.hasOwn(body, field)) {
      throw new HelperError("unsupported_field", "The request included a field ChatGPT plan usage rejects.");
    }
  }
  return body;
}
