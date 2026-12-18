import { connect, type Socket } from "node:net";

import { fail, hostError } from "../domain/errors.js";
import type { Reach } from "../domain/drive.js";
import { A_AUTH, A_CLSE, A_CNXN, A_OKAY, A_OPEN, A_WRTE, LOCAL_ID, MAX_PAYLOAD, message, readMessages, VERSION } from "./door.js";

/**
 * A service on a device as a two-way stream of bytes: what `exec:` needs (a command whose output is binary
 * or whose input is a file), which `shell:` cannot give. Either through a slot's door (adb's device
 * protocol, straight to its adbd) or through an adb server (its host protocol), the same ways the broker
 * already reads a device; the binary `adb` is never run.
 */
export type Stream = {
  /** Sends bytes; resolves once the device has taken them. Rejects when the stream has ended. */
  readonly write: (data: Uint8Array) => Promise<void>;
  /** The next bytes the device sent, or undefined once it has closed its side. Rejects when the stream failed. */
  readonly read: () => Promise<Buffer | undefined>;
  readonly close: () => void;
};

/** Bytes a WRTE carries: well under the 256 KiB payload this side announces, so any adbd takes them. */
const SLICE = 64 * 1024;

/** What arrives, held until it is read; an end or a failure is told once the bytes before it are read. */
const makeInbox = () => {
  const chunks: Buffer[] = [];
  let ended: { readonly error?: Error } | undefined;
  let waiting: (() => void) | undefined;
  const wake = () => {
    const w = waiting;
    waiting = undefined;
    w?.();
  };
  return {
    push: (chunk: Buffer) => {
      chunks.push(chunk);
      wake();
    },
    end: (error?: Error) => {
      ended ??= error === undefined ? {} : { error };
      wake();
    },
    isEnded: () => ended !== undefined,
    failure: () => ended?.error,
    read: async (): Promise<Buffer | undefined> => {
      for (;;) {
        const next = chunks.shift();
        if (next !== undefined) return next;
        if (ended !== undefined) {
          if (ended.error !== undefined) throw ended.error;
          return undefined;
        }
        await new Promise<void>((resolve) => (waiting = resolve));
      }
    },
  };
};

const where = (reach: Reach): string => (reach.kind === "door" ? `door ${reach.host}:${reach.port}` : `adb ${reach.port}/${reach.serial}`);

const frame = (payload: string): string => `${payload.length.toString(16).padStart(4, "0")}${payload}`;

/**
 * Opens `service` (`exec:cmd package install -S 123`, `exec:screencap -p`) on a slot's adbd through its door:
 * CNXN both ways, OPEN, then WRTE and OKAY in each direction, one message in flight per side. The whole
 * stream lives for at most `timeoutMs`.
 */
const openDoor = (host: string, port: number, service: string, timeoutMs: number): Promise<Stream> =>
  new Promise((resolve, reject) => {
    const socket: Socket = connect({ host, port });
    const inbox = makeInbox();
    let buffer: Buffer = Buffer.alloc(0);
    let remote: number | undefined;
    let slice = SLICE;
    let release: () => void = () => undefined;
    let acked: Promise<void> = Promise.resolve();
    const name = `door ${host}:${port}`;
    const finish = (error?: string) => {
      clearTimeout(timer);
      if (remote === undefined) reject(new Error(error ?? "closed before the service opened"));
      inbox.end(error === undefined ? undefined : new Error(error));
      release();
      socket.destroy();
    };
    const timer = setTimeout(() => finish(`no end of ${service.split(" ")[0] ?? service} in ${timeoutMs} ms`), timeoutMs);
    const stream: Stream = {
      write: async (data) => {
        for (let at = 0; at < data.length; at += slice) {
          await acked;
          if (inbox.isEnded() || remote === undefined) throw new Error(`${name} closed the stream`);
          acked = new Promise<void>((r) => (release = r));
          socket.write(message(A_WRTE, LOCAL_ID, remote, Buffer.from(data.subarray(at, at + slice))));
        }
      },
      read: inbox.read,
      close: () => finish(),
    };
    socket.on("connect", () => socket.write(message(A_CNXN, VERSION, MAX_PAYLOAD, Buffer.from("host::\0"))));
    socket.on("data", (chunk: Buffer) => {
      const read = readMessages(Buffer.concat([buffer, chunk]));
      buffer = read.rest;
      for (const m of read.messages) {
        if (m.command === A_AUTH) return finish("adbd asked for a key: this door's device enforces adb authentication");
        if (m.command === A_CNXN) {
          slice = Math.max(1024, Math.min(SLICE, m.arg1 - 64));
          socket.write(message(A_OPEN, LOCAL_ID, 0, Buffer.from(`${service}\0`)));
        } else if (m.command === A_OKAY && m.arg1 === LOCAL_ID) {
          if (remote === undefined) {
            remote = m.arg0;
            resolve(stream);
          } else release();
        } else if (m.command === A_WRTE && m.arg1 === LOCAL_ID) {
          inbox.push(Buffer.from(m.data));
          socket.write(message(A_OKAY, LOCAL_ID, m.arg0));
        } else if (m.command === A_CLSE && m.arg1 === LOCAL_ID) return finish(remote === undefined ? `adbd refused ${service.split(" ")[0] ?? service}` : undefined);
      }
    });
    socket.on("end", () => finish(remote === undefined ? "closed before the service opened (the slot is stopped, or its door is closed)" : undefined));
    socket.on("error", (e) => finish(e.message));
  });

/** The same service through an adb server: `host:transport:<serial>`, then the service, then raw bytes both ways. */
const openServer = (port: number, serial: string, service: string, timeoutMs: number): Promise<Stream> =>
  new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    const inbox = makeInbox();
    let buffer: Buffer = Buffer.alloc(0);
    let stage: "transport" | "service" | "open" = "transport";
    const finish = (error?: string) => {
      clearTimeout(timer);
      if (stage !== "open") reject(new Error(error ?? "closed before the service opened"));
      inbox.end(error === undefined ? undefined : new Error(error));
      socket.destroy();
    };
    const timer = setTimeout(() => finish(`no end of ${service.split(" ")[0] ?? service} in ${timeoutMs} ms`), timeoutMs);
    const stream: Stream = {
      write: (data) =>
        new Promise<void>((done, failed) => {
          if (inbox.isEnded() || socket.destroyed) return failed(new Error(`adb ${port} closed the stream`));
          socket.write(data, (e) => (e === undefined || e === null ? done() : failed(e)));
        }),
      read: inbox.read,
      close: () => finish(),
    };
    const parse = () => {
      while (stage !== "open") {
        if (buffer.length < 4) return;
        const word = buffer.subarray(0, 4).toString("ascii");
        if (word === "FAIL") {
          if (buffer.length < 8) return;
          const len = Number.parseInt(buffer.subarray(4, 8).toString("ascii"), 16);
          if (buffer.length < 8 + len) return;
          return finish(`adb: ${buffer.subarray(8, 8 + len).toString("utf8")}`);
        }
        if (word !== "OKAY") return finish(`adb: unexpected reply ${JSON.stringify(word)}`);
        buffer = buffer.subarray(4);
        if (stage === "transport") {
          stage = "service";
          socket.write(frame(service));
        } else {
          stage = "open";
          resolve(stream);
        }
      }
      if (buffer.length > 0) {
        inbox.push(buffer);
        buffer = Buffer.alloc(0);
      }
    };
    socket.on("connect", () => socket.write(frame(`host:transport:${serial}`)));
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      parse();
    });
    socket.on("end", () => finish(stage === "open" ? undefined : "closed before the service opened"));
    socket.on("error", (e) => finish(e.message));
  });

/** Opens a service on the device `reach` names; a refusal is a host failure that says where. */
export const openService = (reach: Reach, service: string, timeoutMs: number): Promise<Stream> =>
  (reach.kind === "door" ? openDoor(reach.host, reach.port, service, timeoutMs) : openServer(reach.port, reach.serial, service, timeoutMs)).catch((e: unknown) => fail(hostError(where(reach), String((e as Error).message ?? e))));

/** Everything the device sends until it closes, up to `cap` bytes (more is a failure, not a truncation). */
export const readAll = async (stream: Stream, cap: number): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const chunk = await stream.read();
    if (chunk === undefined) return Buffer.concat(chunks, total);
    total += chunk.length;
    if (total > cap) throw new Error(`the device sent more than ${cap} bytes`);
    chunks.push(chunk);
  }
};
