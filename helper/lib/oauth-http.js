import { HelperError, failureMessage } from "./errors.js";

export async function requestForm(fetchImpl, url, params) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: params instanceof URLSearchParams ? params : new URLSearchParams(params),
    });
  } catch {
    throw new HelperError("network_error", "Could not reach the ChatGPT sign-in service.", {
      status: 503,
    });
  }
  const text = await response.text();
  let body = {};
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      if (!response.ok) {
        throw new HelperError("oauth_http_error", failureMessage("oauth_http_error"), {
          status: response.status,
        });
      }
      throw new HelperError(
        "invalid_token_response",
        "ChatGPT returned an unreadable sign-in response.",
        { status: 502 },
      );
    }
  }
  if (!response.ok) {
    const code = typeof body.error === "string" ? body.error : "oauth_http_error";
    throw new HelperError(code, failureMessage(code), { status: response.status });
  }
  return body;
}

export function upstreamError(status, body) {
  const code =
    body?.error?.code ||
    (status === 401
      ? "unauthorized"
      : status === 403
        ? "forbidden"
        : status === 429
          ? "rate_limited"
          : status === 503
            ? "unavailable"
            : "upstream_error");
  let message = failureMessage(code);
  if (code === "unauthorized" || (status === 401 && !body?.error?.code)) {
    message = "ChatGPT did not accept this sign-in. Check the connected account and granted permission.";
  } else if (status === 403 && message === "ChatGPT request failed.") {
    message = "ChatGPT blocked the request because of a permission or policy check.";
  } else if (status === 503 && message === "ChatGPT request failed.") {
    message = "ChatGPT plan routing is temporarily unavailable.";
  } else if (status === 429 && message === "ChatGPT request failed.") {
    message = "ChatGPT asked the app to slow down. Wait before trying again.";
  }
  const param = body?.error?.param;
  return new HelperError(code, message, {
    status,
    details: typeof param === "string" ? { param: param.slice(0, 80) } : undefined,
  });
}

const UNUSABLE_REFRESH = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
]);

export function isUnusableRefresh(code) {
  return UNUSABLE_REFRESH.has(code);
}

export function refreshAllowed(profile, now) {
  if (profile.earliestRefreshAt == null || profile.earliestRefreshAt === "") return true;
  let timestamp = Number(profile.earliestRefreshAt);
  if (!Number.isFinite(timestamp)) return true;
  if (timestamp < 1e12) timestamp *= 1000;
  return now >= timestamp;
}
