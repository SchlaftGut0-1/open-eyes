import { createConnection } from "node:net";

type Pending = {
  method: string;
  resolve: (result: any) => void;
  reject: (error: Error) => void;
};

/** A message channel to the browser: its DevTools WebSocket, or the open-eyes daemon. */
export type Transport = {
  send(message: string): void;
  close(): void;
};

type TransportEvents = { message: (message: string) => void; close: () => void };

/** Minimal Chrome DevTools Protocol client. */
export class CDP {
  #transport: Transport;
  #nextId = 1;
  /** Set once either side starts closing: nothing sent from then on gets an answer. */
  closed = false;
  #pending = new Map<number, Pending>();
  #listeners = new Map<string, Set<(params: any, sessionId?: string) => void>>();

  private constructor(open: (events: TransportEvents) => Transport) {
    this.#transport = open({
      message: (message) => this.#onMessage(message),
      close: () => {
        this.closed = true;
        for (const p of this.#pending.values()) p.reject(new Error(`connection closed during ${p.method}`));
        this.#pending.clear();
      },
    });
  }

  /** Connects to a `ws://` DevTools endpoint or a `unix:<path>` daemon socket. */
  static connect(url: string): Promise<CDP> {
    return url.startsWith("unix:") ? CDP.#connectSocket(url.slice("unix:".length)) : CDP.#connectWebSocket(url);
  }

  static #connectWebSocket(url: string): Promise<CDP> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.addEventListener("error", () => reject(new Error(`could not connect to ${url}`)), { once: true });
      ws.addEventListener(
        "open",
        () =>
          resolve(
            new CDP((events) => {
              ws.addEventListener("message", (event) => events.message(String(event.data)));
              ws.addEventListener("close", events.close);
              return { send: (message) => ws.send(message), close: () => ws.close() };
            }),
          ),
        { once: true },
      );
    });
  }

  /** The daemon speaks the same protocol over a local socket, one JSON message per line. */
  static #connectSocket(path: string): Promise<CDP> {
    return new Promise((resolve, reject) => {
      const socket = createConnection(path);
      socket.once("error", () => reject(new Error(`could not connect to the open-eyes daemon at ${path}`)));
      socket.once("connect", () =>
        resolve(
          new CDP((events) => {
            socket.setEncoding("utf8");
            let buffer = "";
            socket.on("data", (chunk: string) => {
              buffer += chunk;
              let newline;
              while ((newline = buffer.indexOf("\n")) !== -1) {
                events.message(buffer.slice(0, newline));
                buffer = buffer.slice(newline + 1);
              }
            });
            socket.on("close", events.close);
            return { send: (message) => socket.write(`${message}\n`), close: () => socket.end() };
          }),
        ),
      );
    });
  }

  /** How long a request may go unanswered: a page stuck in a script never answers. */
  static replyTimeoutMs = 60_000;

  send<T = any>(method: string, params: object = {}, sessionId?: string, limitMs = CDP.replyTimeoutMs): Promise<T> {
    if (this.closed) return Promise.reject(new Error(`connection closed during ${method}`));
    const id = this.#nextId++;
    this.#transport.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`the page stopped responding (no answer to ${method} in ${limitMs / 1000}s); it may be running a script that never ends. Run "open-eyes close" to close the window`));
      }, limitMs);
      const settle = <A>(done: (arg: A) => void) => (arg: A) => {
        clearTimeout(timer);
        done(arg);
      };
      this.#pending.set(id, { method, resolve: settle(resolve), reject: settle(reject) });
    });
  }

  /** Calls `listener` for every `method` event until the returned function is called. */
  on(method: string, listener: (params: any, sessionId?: string) => void): () => void {
    const listeners = this.#listeners.get(method) ?? new Set();
    listeners.add(listener);
    this.#listeners.set(method, listeners);
    return () => listeners.delete(listener);
  }

  close(): void {
    this.closed = true;
    this.#transport.close();
  }

  #onMessage(raw: string): void {
    const message = JSON.parse(raw);
    if (message.id === undefined) {
      for (const listener of this.#listeners.get(message.method) ?? []) listener(message.params, message.sessionId);
      return;
    }
    const pending = this.#pending.get(message.id);
    if (!pending) return;
    this.#pending.delete(message.id);
    if (message.error) pending.reject(new Error(`${pending.method}: ${message.error.message}`));
    else pending.resolve(message.result);
  }
}
