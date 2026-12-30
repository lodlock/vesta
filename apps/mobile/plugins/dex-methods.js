// Which classes of a DEX file have which methods. Only what public-apk-gate.js needs: a native library that finds
// a Java method by its name ends the process when R8 has removed or renamed it (docs/BUGS.md #175).
// Format: https://source.android.com/docs/core/runtime/dex-format

/** @returns {Map<string, {interfaces: string[], methods: Set<string>}>} class -> its own methods, as "name(parameters)return" */
function readDexClasses(bytes) {
  const version = bytes.toString("latin1", 4, 7);
  // From 041 on, one file can hold several DEX parts with shared offsets.
  if (bytes.toString("latin1", 0, 4) !== "dex\n" || !(Number(version) < 41)) throw new Error(`not a DEX file this check can read (${version})`);
  const u32 = (at) => bytes.readUInt32LE(at);
  const u16 = (at) => bytes.readUInt16LE(at);
  const [stringIds, typeIds, protoIds, methodIds, classDefs] = [0x3c, 0x44, 0x4c, 0x5c, 0x64].map(u32);
  let at = 0;
  const uleb = () => {
    let value = 0;
    for (let shift = 0; ; shift += 7) {
      const b = bytes[at++];
      if (b === undefined || shift > 28) throw new Error("the DEX file is damaged");
      value += (b & 0x7f) * 2 ** shift;
      if (b < 0x80) return value;
    }
  };
  const string = (id) => {
    at = u32(stringIds + 4 * id);
    uleb();
    return bytes.toString("utf8", at, bytes.indexOf(0, at));
  };
  const type = (id) => string(u32(typeIds + 4 * id));
  const typeList = (offset) => (offset === 0 ? [] : Array.from({ length: u32(offset) }, (_, i) => type(u16(offset + 4 + 2 * i))));
  const method = (id) => {
    const proto = protoIds + 12 * u16(methodIds + 8 * id + 2);
    return `${string(u32(methodIds + 8 * id + 4))}(${typeList(u32(proto + 8)).join("")})${type(u32(proto + 4))}`;
  };

  const classes = new Map();
  for (let i = 0; i < u32(0x60); i++) {
    const def = classDefs + 32 * i;
    const ids = [];
    const data = u32(def + 24);
    if (data !== 0) {
      at = data;
      const [staticFields, instanceFields, direct, virtual] = [uleb(), uleb(), uleb(), uleb()];
      for (let n = 2 * (staticFields + instanceFields); n > 0; n--) uleb();
      for (const count of [direct, virtual]) {
        let id = 0;
        for (let n = 0; n < count; n++) {
          id += uleb();
          uleb(); // access flags
          uleb(); // code
          ids.push(id);
        }
      }
    }
    classes.set(type(u32(def)), { interfaces: typeList(u32(def + 12)), methods: new Set(ids.map(method)) });
  }
  return classes;
}

/** What is wrong with a callback that native code calls by name, or null. `classes` covers all DEX files of the app. */
function callbackProblem(classes, listener, method) {
  const declared = classes.get(listener);
  if (!declared) return `${listener} is not in the app`;
  if (!declared.methods.has(method)) return `${listener} has no ${method}`;
  const users = [...classes].filter(([, c]) => c.interfaces.includes(listener));
  if (users.length === 0) return `no class implements ${listener}`;
  const without = users.find(([, c]) => !c.methods.has(method));
  return without ? `${without[0]} has no ${method}` : null;
}

module.exports = { readDexClasses, callbackProblem };
