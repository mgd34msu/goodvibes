export function fileSizeText(bytes: number): string {
  if (bytes < 1_024) return bytes === 1 ? '1 byte' : `${bytes} bytes`;
  if (bytes < 1_024 * 1_024) return `${Math.round(bytes / 1_024)} KB`;
  if (bytes < 1_024 ** 3) return `${(bytes / (1_024 * 1_024)).toFixed(1)} MB`;
  return `${(bytes / 1_024 ** 3).toFixed(1)} GB`;
}

/** Says why a file cannot be kept when only `freeBytes` are left. */
export const noRoomFor = (name: string, sizeBytes: number, freeBytes: number): Error => (
  new Error(`"${name}" has ${fileSizeText(sizeBytes)}, and only ${fileSizeText(freeBytes)} are free on the drive with GoodVibes' data.`)
);
