// Server half of RFC 6455, just enough for the relay: text and binary
// messages, fragmentation, ping/pong and close. No extensions.

import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_MESSAGE = 32 * 1024 * 1024;

export class Peer extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.open = true;
    this.buffer = Buffer.alloc(0);
    this.parts = [];
    this.partsSize = 0;
    this.partsOpcode = 0;
    socket.setNoDelay(true); // frames and input must not wait for more data
    socket.on("data", (chunk) => {
      try {
        this.receive(chunk);
      } catch {
        this.close(1002);
      }
    });
    const ended = () => {
      if (!this.open) return;
      this.open = false;
      this.emit("close");
    };
    socket.on("close", ended);
    socket.on("error", ended);
  }

  // Bytes accepted by send() that the network has not taken yet.
  get backlog() {
    return this.socket.writableLength;
  }

  receive(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    for (;;) {
      const data = this.buffer;
      if (data.length < 2) return;
      const final = (data[0] & 0x80) !== 0;
      const opcode = data[0] & 0x0f;
      if (data[0] & 0x70 || !(data[1] & 0x80)) throw new Error("bad frame"); // clients must mask
      let length = data[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (data.length < 4) return;
        length = data.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (data.length < 10) return;
        length = Number(data.readBigUInt64BE(2));
        offset = 10;
      }
      if (length > MAX_MESSAGE) throw new Error("message too large");
      if (data.length < offset + 4 + length) return;
      const mask = data.subarray(offset, offset + 4);
      const payload = Buffer.from(data.subarray(offset + 4, offset + 4 + length));
      for (let index = 0; index < length; index += 1) payload[index] ^= mask[index & 3];
      this.buffer = data.subarray(offset + 4 + length);
      this.frame(final, opcode, payload);
    }
  }

  frame(final, opcode, payload) {
    if (opcode === 8) {
      this.close(1000);
    } else if (opcode === 9) {
      this.write(10, payload);
    } else if (opcode <= 2) {
      if (opcode) this.partsOpcode = opcode;
      this.parts.push(payload);
      this.partsSize += payload.length;
      if (this.partsSize > MAX_MESSAGE) throw new Error("message too large");
      if (!final) return;
      const message = this.parts.length === 1 ? payload : Buffer.concat(this.parts);
      this.parts = [];
      this.partsSize = 0;
      if (this.partsOpcode === 1) this.emit("text", message.toString("utf8"));
      else this.emit("binary", message);
    }
  }

  write(opcode, payload) {
    if (!this.open || this.socket.destroyed) return;
    const size = payload.length;
    let header;
    if (size < 126) {
      header = Buffer.from([0x80 | opcode, size]);
    } else if (size < 65536) {
      header = Buffer.alloc(4);
      header[1] = 126;
      header.writeUInt16BE(size, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(size), 2);
    }
    header[0] = 0x80 | opcode;
    this.socket.cork();
    this.socket.write(header);
    this.socket.write(payload);
    this.socket.uncork();
  }

  sendText(text) {
    this.write(1, Buffer.from(text, "utf8"));
  }

  sendJson(value) {
    this.sendText(JSON.stringify(value));
  }

  sendBinary(buffer) {
    this.write(2, buffer);
  }

  close(code = 1000, reason = "") {
    if (!this.open) return;
    const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
    payload.writeUInt16BE(code, 0);
    payload.write(reason, 2);
    this.write(8, payload);
    this.socket.end();
    this.open = false;
    this.emit("close");
  }
}

// `accept(request, url)` returns a role name, or null to refuse the socket.
export function acceptWebSockets(server, accept, connected) {
  server.on("upgrade", (request, socket) => {
    // Anyone who can reach the port gets this far, so nothing here may throw.
    socket.on("error", () => socket.destroy());
    const key = request.headers["sec-websocket-key"];
    let role = null;
    try {
      if (key) role = accept(request, new URL(request.url, "http://localhost"));
    } catch {
      // A malformed address is refused like a wrong token.
    }
    if (!role) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    const reply = createHash("sha1").update(key + GUID).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${reply}\r\n\r\n`);
    connected(role, new Peer(socket));
  });
}
