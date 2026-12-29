import assert from "node:assert/strict";
import { createServer } from "node:http";
import { connect } from "node:net";
import { acceptWebSockets } from "./websocket.mjs";

const server = createServer();
let peer = null;
acceptWebSockets(server, (request, url) => (url.searchParams.get("token") === "right" ? "client" : null), (role, next) => {
  peer = next;
  peer.on("text", (text) => peer.sendText(`echo ${text}`));
  peer.on("binary", (data) => peer.sendBinary(data));
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const { port } = server.address();
const open = (token) => new Promise((done) => {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/?token=${token}`);
  socket.binaryType = "arraybuffer";
  socket.onopen = () => done(socket);
  socket.onerror = () => done(null);
});
const reply = (socket) => new Promise((done) => { socket.onmessage = (event) => done(event.data); });

assert.equal(await open("wrong"), null, "a wrong token is refused");

const socket = await open("right");
let answer = reply(socket);
socket.send("héllo");
assert.equal(await answer, "echo héllo");

// Each length encoding: 7-bit, 16-bit, 64-bit.
for (const size of [0, 125, 126, 65535, 65536, 3_000_000]) {
  const data = new Uint8Array(size).map((_, index) => (index * 31) & 255);
  answer = reply(socket);
  socket.send(data);
  assert.deepEqual(new Uint8Array(await answer), data, `${size} bytes survive the round trip`);
}

let closed = new Promise((done) => { socket.onclose = done; });
peer.close(4001, "opened elsewhere");
const { code, reason } = await closed;
assert.deepEqual([code, reason], [4001, "opened elsewhere"]);

// Raw bytes: a message in two fragments, cut at an awkward place, then an
// unmasked frame, which a server must reject.
const raw = connect(port, "127.0.0.1");
raw.write("GET /?token=right HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n");
const received = [];
raw.on("data", (chunk) => received.push(chunk));
const until = async (test) => { for (let k = 0; k < 200 && !test(); k += 1) await new Promise((done) => setTimeout(done, 10)); };
await until(() => Buffer.concat(received).includes("\r\n\r\n"));
assert.ok(Buffer.concat(received).includes("s3pPLMBiTxaQ9kYGzzhZRbK+xOo="), "the handshake matches the RFC's example");
received.length = 0;
const masked = (first, text) => Buffer.concat([Buffer.from([first, 0x80 | text.length, 1, 2, 3, 4]), Buffer.from(text).map((byte, index) => byte ^ [1, 2, 3, 4][index & 3])]);
const bytes = Buffer.concat([masked(0x01, "frag"), masked(0x80, "ment")]);
raw.write(bytes.subarray(0, 3));
await new Promise((done) => setTimeout(done, 20));
raw.write(bytes.subarray(3));
await until(() => received.length);
assert.equal(Buffer.concat(received).subarray(2).toString(), "echo fragment");
closed = new Promise((done) => raw.once("close", done));
raw.write(Buffer.from([0x81, 0x01, 0x41]));
await closed;

// Strangers can reach the port too. Neither a nonsense address nor a caller
// that hangs up after being refused may bring the server down.
const upgrade = (path) => `GET ${path} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`;
for (const path of ["//", "/?token=wrong", "/%%%"]) {
  for (const hangUp of [false, true]) {
    const stranger = connect(port, "127.0.0.1");
    stranger.on("error", () => {});
    stranger.write(upgrade(path));
    const over = new Promise((done) => stranger.once("close", done));
    if (hangUp) setTimeout(() => stranger.resetAndDestroy(), 1);
    stranger.resume();
    await over;
  }
}
const survivor = await open("right");
assert.ok(survivor, "the server is still there");
closed = new Promise((done) => { survivor.onclose = done; });
peer.close();
await closed;

server.closeAllConnections();
server.close();
console.log("Remote relay tests passed.");
