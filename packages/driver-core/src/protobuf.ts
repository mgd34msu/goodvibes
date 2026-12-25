const VARINT = 0;
const LENGTH_DELIMITED = 2;
/** Bytes a number of fixed size takes, by wire type. */
const FIXED_BYTES: Readonly<Record<number, number>> = { 1: 8, 5: 4 };

/** A whole number, or the bytes of a text or a message. Numbers of fixed size are left out. */
export type ProtobufValue = number | Uint8Array;

export type ProtobufField = readonly [field: number, value: ProtobufValue];

/** The fields of a protobuf message. Throws when it is no such message. */
export function protobufFields(bytes: Uint8Array): readonly ProtobufField[] {
  const found: ProtobufField[] = [];
  let at = 0;
  const varint = (): number => {
    let value = 0;
    for (let place = 1, read = 0; read < 10; read += 1, place *= 128) {
      const byte = bytes[at];
      if (byte === undefined) break;
      at += 1;
      value += (byte & 0x7f) * place;
      if (byte < 0x80) return value;
    }
    throw new Error('A number in the message does not end');
  };
  while (at < bytes.length) {
    const tag = varint();
    const field = Math.floor(tag / 8);
    const type = tag % 8;
    if (field < 1) throw new Error('A field of the message has no number');
    if (type === VARINT) {
      found.push([field, varint()]);
      continue;
    }
    const length = type === LENGTH_DELIMITED ? varint() : FIXED_BYTES[type];
    if (length === undefined) throw new Error(`The message has a field of the unknown type ${type}`);
    if (length > bytes.length - at) throw new Error('The message ends in the middle of a field');
    if (type === LENGTH_DELIMITED) found.push([field, bytes.subarray(at, at + length)]);
    at += length;
  }
  return found;
}

/** The fields of a protobuf message that hold bytes, a text or a message. Throws when it is no such message. */
export function byteFields(bytes: Uint8Array): ReadonlyArray<readonly [field: number, value: Uint8Array]> {
  return protobufFields(bytes).flatMap(([field, value]) => (typeof value === 'number' ? [] : [[field, value] as const]));
}
