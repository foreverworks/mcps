import { drift, fail } from "../domain/errors.js";

/**
 * The protocol buffers wire format, read field by field: enough for
 * GTFS-Realtime, whose messages are small and whose schema is fixed by the
 * GTFS-RT reference. Varints past 2^53 lose precision, which no unsigned field
 * read here reaches (they are POSIX seconds and enum values); a negative
 * int32, such as a delay, is written as ten bytes and read from its low 32
 * bits instead (`int32`). Pure.
 */

export type Field = {
  readonly number: number;
  readonly varint: number | undefined;
  /** The varint as a signed 32-bit integer (protobuf int32): its low 32 bits. */
  readonly int32: number | undefined;
  readonly bytes: Uint8Array | undefined;
};

const broken = (why: string): never => fail(drift(`the realtime feed is not a readable protocol buffer: ${why}`));

/** Every field of one message, in wire order; unknown wire types other than the four standard ones are refused. */
export const fieldsOf = (data: Uint8Array): Field[] => {
  const fields: Field[] = [];
  let at = 0;
  let low = 0;
  const varint = (): number => {
    let value = 0;
    let scale = 1;
    low = 0;
    for (let i = 0; i < 10; i += 1) {
      if (at >= data.length) return broken("a varint runs past the end");
      const byte = data[at] ?? 0;
      at += 1;
      value += (byte & 0x7f) * scale;
      if (i < 5) low |= (byte & 0x7f) << (7 * i);
      if ((byte & 0x80) === 0) return value;
      scale *= 128;
    }
    return broken("a varint is longer than ten bytes");
  };
  while (at < data.length) {
    const key = varint();
    const number = Math.floor(key / 8);
    const wire = key % 8;
    if (wire === 0) {
      const value = varint();
      fields.push({ number, varint: value, int32: low | 0, bytes: undefined });
    } else if (wire === 2) {
      const length = varint();
      if (at + length > data.length) return broken(`field ${number} runs past the end`);
      fields.push({ number, varint: undefined, int32: undefined, bytes: data.subarray(at, at + length) });
      at += length;
    } else if (wire === 1) at += 8;
    else if (wire === 5) at += 4;
    else return broken(`wire type ${wire}`);
  }
  return fields;
};

export const text = (bytes: Uint8Array | undefined): string => (bytes === undefined ? "" : new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes));

export const all = (fields: readonly Field[], number: number): Field[] => fields.filter((f) => f.number === number);
export const one = (fields: readonly Field[], number: number): Field | undefined => fields.find((f) => f.number === number);
