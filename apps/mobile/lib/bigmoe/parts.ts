// A GGUF split into parts: `name-00001-of-00002.gguf`. The engine is given the first part and
// finds the others by name, so the names are the rule here and not a guess.

const PART = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i;

export interface PartName {
  prefix: string;
  index: number;
  count: number;
}

export function partName(path: string): PartName | null {
  const m = PART.exec(path);
  return m ? { prefix: m[1], index: Number(m[2]), count: Number(m[3]) } : null;
}

/** Every file of the model whose first (or only) file is `path`. */
export function modelParts(path: string): string[] {
  const part = partName(path);
  if (!part || part.count < 2 || part.count > 999) return [path];
  const five = (n: number) => String(n).padStart(5, "0");
  return Array.from({ length: part.count }, (_, i) => `${part.prefix}-${five(i + 1)}-of-${five(part.count)}.gguf`);
}
