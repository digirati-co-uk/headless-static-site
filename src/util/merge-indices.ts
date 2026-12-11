export function mergeIndices(
  newindices: Record<string, string[]>,
  indices: Record<string, string[]>,
) {
  const keys = Object.keys(indices);
  for (const key of keys) {
    if (!Object.hasOwn(newindices, key)) {
      Object.defineProperty(newindices, key, { value: [], writable: true, enumerable: true, configurable: true });
    }
    for (const item of indices[key]) {
      if (!newindices[key].includes(item)) {
        newindices[key].push(item);
      }
    }
  }

  return newindices;
}
