declare const process: { getBuiltinModule: (name: string) => any };
declare const Buffer: any;
type Buffer = any;

const { createHash } = process.getBuiltinModule("node:crypto") as {
  createHash: (algorithm: string) => { update: (value: string) => any; digest: (encoding: string) => string };
};
const { createConnection, createServer } = process.getBuiltinModule("node:net") as {
  createConnection: (options: { host: string; port: number }) => any;
  createServer: (handler: (socket: any) => void) => any;
};
type Server = any;

type OpenHandler = (() => void) | null;
type MessageHandler = ((event: { data: string }) => void) | null;
type CloseHandler = ((event: { code: number }) => void) | null;

type LoopbackConnection = {
  socket: any;
  frames: unknown[];
  handshake: boolean;
  buffer: Buffer;
};

const encodeFrame = (payload: Buffer, opcode = 1) => {
  const header = [0x80 | opcode];
  if (payload.length < 126) header.push(payload.length);
  else if (payload.length <= 0xffff) {
    header.push(126, (payload.length >>> 8) & 0xff, payload.length & 0xff);
  } else {
    throw new Error("loopback frame is too large");
  }
  return Buffer.concat([Buffer.from(header), payload]);
};

const decodeClientFrames = (connection: LoopbackConnection) => {
  while (connection.buffer.length >= 2) {
    const first = connection.buffer[0];
    const second = connection.buffer[1];
    if ((first & 0x80) === 0 || (first & 0x0f) !== 1 || (second & 0x80) === 0) return;
    let length = second & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (connection.buffer.length < 4) return;
      length = connection.buffer.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      throw new Error("loopback frame length is unsupported");
    }
    if (connection.buffer.length < offset + 4 + length) return;
    const mask = connection.buffer.subarray(offset, offset + 4);
    offset += 4;
    const payload = Buffer.from(connection.buffer.subarray(offset, offset + length));
    for (let index = 0; index < payload.length; index++) payload[index] ^= mask[index % 4];
    connection.buffer = connection.buffer.subarray(offset + length);
    try {
      const frame = JSON.parse(payload.toString("utf8"));
      connection.frames.push(frame);
    } catch {
      // The production client ignores malformed application frames.
    }
  }
};

export class LoopbackWebSocketService {
  readonly connections: LoopbackConnection[] = [];
  readonly server: Server;
  private listening: Promise<void>;
  private endpoint: { host: string; port: number } | undefined;

  constructor() {
    this.server = createServer((socket) => {
      const connection: LoopbackConnection = {
        socket,
        frames: [],
        handshake: false,
        buffer: Buffer.alloc(0),
      };
      this.connections.push(connection);
      socket.on("error", () => undefined);
      socket.on("data", (chunk: any) => {
        connection.buffer = Buffer.concat([connection.buffer, chunk]);
        if (!connection.handshake) {
          const headerEnd = connection.buffer.indexOf("\r\n\r\n");
          if (headerEnd === -1) return;
          const request = connection.buffer.subarray(0, headerEnd).toString("utf8");
          const key = request.match(/Sec-WebSocket-Key:\s*([^\r\n]+)/i)?.[1]?.trim();
          if (!key) return socket.destroy();
          const accept = createHash("sha1")
            .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
            .digest("base64");
          socket.write(
            `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
          );
          connection.handshake = true;
          connection.buffer = connection.buffer.subarray(headerEnd + 4);
        }
        if (connection.handshake) decodeClientFrames(connection);
      });
    });
    this.listening = new Promise((resolve, reject) => {
      this.server.once("listening", () => resolve());
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1");
    });
  }

  async address() {
    await this.listening;
    if (this.endpoint) return this.endpoint;
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("loopback server has no port");
    this.endpoint = { host: "127.0.0.1", port: address.port };
    return this.endpoint;
  }

  async waitForConnection(index: number) {
    await this.address();
    while (!this.connections[index]?.handshake) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    return this.connections[index];
  }

  send(connection: LoopbackConnection, value: unknown) {
    connection.socket.write(encodeFrame(Buffer.from(JSON.stringify(value), "utf8")));
  }

  closeConnection(connection: LoopbackConnection, code = 1006) {
    if (code === 1006) connection.socket.destroy();
    else connection.socket.end(encodeFrame(Buffer.from([code >>> 8, code & 0xff]), 8));
  }

  async close() {
    for (const connection of this.connections) connection.socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

export class LoopbackWebSocket {
  static readonly OPEN = 1;
  static readonly CONNECTING = 0;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = LoopbackWebSocket.CONNECTING;
  onopen: OpenHandler = null;
  onmessage: MessageHandler = null;
  onclose: CloseHandler = null;
  private readonly socket: any;
  private buffer = Buffer.alloc(0);
  private handshake = false;

  constructor(address: { host: string; port: number }) {
    this.socket = awaitableConnect(address.host, address.port);
    this.socket.on("error", () => undefined);
    this.socket.on("data", (chunk: any) => this.read(chunk));
    this.socket.on("close", () => {
      if (this.readyState === LoopbackWebSocket.CLOSED) return;
      this.readyState = LoopbackWebSocket.CLOSED;
      this.onclose?.({ code: 1006 });
    });
  }

  send(value: string) {
    if (this.readyState !== LoopbackWebSocket.OPEN) throw new Error("loopback socket is not open");
    const payload = Buffer.from(value, "utf8");
    const mask = Buffer.from([0x11, 0x22, 0x33, 0x44]);
    const masked = Buffer.from(payload);
    for (let index = 0; index < masked.length; index++) masked[index] ^= mask[index % 4];
    const header = [0x81];
    if (masked.length < 126) header.push(0x80 | masked.length);
    else if (masked.length <= 0xffff) {
      header.push(0x80 | 126, (masked.length >>> 8) & 0xff, masked.length & 0xff);
    } else throw new Error("loopback frame is too large");
    this.socket.write(Buffer.concat([Buffer.from(header), mask, masked]));
  }

  close(code = 1000) {
    if (this.readyState === LoopbackWebSocket.CLOSED) return;
    this.readyState = LoopbackWebSocket.CLOSING;
    this.socket.end(encodeFrame(Buffer.from([code >>> 8, code & 0xff]), 8));
  }

  private read(chunk: any) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    if (!this.handshake) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;
      this.handshake = true;
      this.readyState = LoopbackWebSocket.OPEN;
      this.buffer = this.buffer.subarray(headerEnd + 4);
      this.onopen?.();
    }
    while (this.buffer.length >= 2) {
      const first = this.buffer[0];
      const second = this.buffer[1];
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      }
      if (this.buffer.length < offset + length) return;
      const payload = this.buffer.subarray(offset, offset + length);
      this.buffer = this.buffer.subarray(offset + length);
      if ((first & 0x0f) === 1) {
        this.onmessage?.({ data: payload.toString("utf8") });
      }
      else if ((first & 0x0f) === 8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        this.readyState = LoopbackWebSocket.CLOSED;
        this.socket.destroy();
        this.onclose?.({ code });
      }
    }
  }
}

const awaitableConnect = (host: string, port: number) => {
  const socket = createConnection({ host, port });
  socket.on("error", () => undefined);
  socket.once("connect", () => {
    socket.write(
      "GET /monitor-danma HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGVzdC1sb29wYmFjay1rZXk=\r\n\r\n",
    );
  });
  return socket;
};
