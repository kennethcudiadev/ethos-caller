export function createSseParser(onEvent) {
  let buffer = "";

  function emit(raw) {
    let event = "message";
    const data = [];
    for (const line of raw.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (data.length) onEvent({ event, data: data.join("\n") });
  }

  return {
    push(chunk) {
      buffer += String(chunk).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      let index = buffer.indexOf("\n\n");
      while (index >= 0) {
        emit(buffer.slice(0, index));
        buffer = buffer.slice(index + 2);
        index = buffer.indexOf("\n\n");
      }
    },
    flush() {
      if (buffer.trim()) emit(buffer);
      buffer = "";
    },
  };
}
