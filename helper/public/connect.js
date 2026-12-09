const note = document.querySelector("#note");
const headers = { "X-Ethos-Request": "1" };

async function readStatus() {
  const response = await fetch("/api/status", { headers });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body?.error?.message || "The helper could not read the ChatGPT account.");
  return body;
}

async function startSignIn(intent, fresh) {
  const response = await fetch("/api/auth/start", {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ intent, fresh }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body?.error?.message || "ChatGPT sign-in could not start.");
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function connectAccount() {
  const previous = (await readStatus()).profileId || "";
  note.textContent = "A ChatGPT window was opened. Sign in with the account that should answer.";
  await startSignIn("register", true);
  let planPrompted = false;
  let connected = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    await wait(2000);
    const status = await readStatus();
    const switched = status.profileId && status.profileId !== previous;
    if (switched && status.signedIn && !status.planUsageGranted && !planPrompted) {
      planPrompted = true;
      note.textContent = "Allow ChatGPT plan use in the window that opened.";
      await startSignIn("enable-plan", false);
    }
    if (switched && status.signedIn && status.planUsageGranted) {
      try {
        const saved = JSON.parse(localStorage.getItem("ethos.local") || "{}");
        saved.ethosChatProfileId = status.profileId;
        localStorage.setItem("ethos.local", JSON.stringify(saved));
      } catch { /* storage unavailable */ }
      if (window.opener) window.opener.postMessage({ type: "ETHOS_CHAT_PROFILE", profileId: status.profileId }, location.origin);
      note.textContent = "This ChatGPT account is connected. You can close this tab.";
      connected = true;
      break;
    }
  }
  if (!connected) note.textContent = "ChatGPT sign-in was not finished. Close this tab and press Connect again.";
}

connectAccount().catch((error) => {
  note.textContent = error.message || "ChatGPT sign-in could not start.";
});
