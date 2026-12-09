export function createTurnTracker() {
  const delivered = new Set();
  const turns = [];

  return {
    observe(message) {
      if (!message || message.type === "hypothesis") return { kind: "interim" };
      if (message.type !== "recognized") return { kind: "ignored", type: message?.type || "" };
      const text = String(message.text || "").trim();
      if (!text) return { kind: "ignored", reason: "empty" };
      const resultId = message.resultId == null ? null : Number(message.resultId);
      if (resultId) {
        const key = `${resultId}\n${text}`;
        if (delivered.has(key)) return { kind: "duplicate", text, resultId };
        delivered.add(key);
      }
      const item = {
        turn: turns.length + 1,
        text,
        resultId,
        endpointLatencyMs: Number.isFinite(Number(message.endpointLatencyMs)) && Number(message.endpointLatencyMs) >= 0
          ? Number(message.endpointLatencyMs)
          : null,
      };
      turns.push(item);
      return { kind: "turn", ...item };
    },
    snapshot() {
      return turns.map((item) => ({ ...item }));
    },
  };
}
