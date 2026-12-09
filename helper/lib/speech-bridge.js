import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const hostExe = fileURLToPath(new URL("../../native-host/FrogvoiceSpeechHost.exe", import.meta.url));

function writeNative(stream, json) {
  const body = Buffer.from(json);
  const header = Buffer.alloc(4);
  header.writeInt32LE(body.length, 0);
  stream.write(Buffer.concat([header, body]));
}

function readNative(stream, onMessage) {
  let buffer = Buffer.alloc(0);
  stream.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const length = buffer.readInt32LE(0);
      if (length <= 0 || length > 1024 * 1024) {
        buffer = Buffer.alloc(0);
        return;
      }
      if (buffer.length < 4 + length) return;
      const json = buffer.subarray(4, 4 + length).toString("utf8");
      buffer = buffer.subarray(4 + length);
      onMessage(json);
    }
  });
}

function sendText(socket, text) {
  const payload = Buffer.from(text);
  let header;
  if (payload.length < 126) header = Buffer.from([0x81, payload.length]);
  else if (payload.length < 65536) header = Buffer.from([0x81, 126, payload.length >> 8, payload.length & 255]);
  else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  socket.write(Buffer.concat([header, payload]));
}

function readSocket(socket, onText) {
  let buffer = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const lengthByte = buffer[1] & 127;
      let offset = 2;
      let length = lengthByte;
      if (lengthByte === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (lengthByte === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const masked = (buffer[1] & 128) === 128;
      const maskOffset = offset;
      if (masked) offset += 4;
      if (buffer.length < offset + length) return;
      const payload = Buffer.from(buffer.subarray(offset, offset + length));
      if (masked) {
        const mask = buffer.subarray(maskOffset, maskOffset + 4);
        for (let index = 0; index < payload.length; index += 1) payload[index] ^= mask[index % 4];
      }
      const opcode = buffer[0] & 15;
      buffer = buffer.subarray(offset + length);
      if (opcode === 8) {
        socket.end();
        return;
      }
      if (opcode === 1) onText(payload.toString("utf8"));
    }
  });
}

export function attachSpeechSocket(socket) {
  if (!fs.existsSync(hostExe)) {
    sendText(socket, JSON.stringify({ type: "error", message: "The Windows speech host is not installed." }));
    socket.end();
    return;
  }
  const child = spawn(hostExe, [], { cwd: path.dirname(hostExe), stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  let ended = false;
  const stop = () => {
    try { child.kill(); } catch { /* already closed */ }
  };
  const finish = (type, message) => {
    if (ended) return;
    ended = true;
    try { sendText(socket, JSON.stringify({ type, message })); } catch { /* socket already closed */ }
    try { socket.end(); } catch { /* already closed */ }
  };
  child.on("error", () => finish("error", "The Windows speech host could not start."));
  child.on("exit", () => finish("disconnected", "The Windows speech host disconnected."));
  socket.on("close", stop);
  socket.on("error", stop);
  readNative(child.stdout, (json) => {
    try { sendText(socket, json); } catch { stop(); }
  });
  readSocket(socket, (text) => {
    try { writeNative(child.stdin, text); } catch { stop(); }
  });
}
