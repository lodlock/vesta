// llama.cpp's own lines while something runs. They say where the weights really are.

export async function withLlamaLog<T>(work: () => Promise<T>): Promise<{ result: T; log: string[] }> {
  const { addNativeLogListener, toggleNativeLog } = require("llama.rn") as typeof import("llama.rn");
  const log: string[] = [];
  const listener = addNativeLogListener((_level, text) => {
    if (text.includes("buffer size")) log.push(text);
  });
  try {
    await toggleNativeLog(true);
    return { result: await work(), log };
  } finally {
    listener.remove();
    await toggleNativeLog(false).catch(() => undefined);
  }
}
