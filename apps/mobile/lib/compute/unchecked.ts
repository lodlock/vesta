// Which loaded model runs in a mode that failed its comparison with the CPU and was chosen all the same.

const unchecked = new Set<string>();

export function noteUnchecked(backend: "bigmoe" | "llama_cpp", modelId: string, on: boolean): void {
  if (on) unchecked.add(`${backend}:${modelId}`);
  else unchecked.delete(`${backend}:${modelId}`);
}

export const isUnchecked = (backend: string, modelId: string | undefined): boolean => unchecked.has(`${backend}:${modelId}`);
