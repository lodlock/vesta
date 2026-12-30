// A small DEX file with the given classes, for the tests of the public gate. No code, no checksums.
//   dex({ "La;": { interfaces: ["Lb;"], methods: ["name([B)V"] } })
const { Buffer } = require("buffer");

function dex(classes) {
  const strings = [];
  const types = [];
  const protos = [];
  const methods = [];
  const id = (list, value) => (list.includes(value) ? list.indexOf(value) : list.push(value) - 1);
  const type = (name) => {
    id(strings, name);
    return id(types, name);
  };
  const parsed = Object.entries(classes).map(([name, { interfaces = [], methods: own = [] }]) => ({
    type: type(name),
    interfaces: interfaces.map(type),
    methods: own
      .map((m) => {
        const [, method, parameters, result] = /^(\w+)\((.*)\)(.+)$/.exec(m);
        id(strings, method);
        (parameters.match(/\[*(?:L[^;]+;|\w)/g) ?? []).forEach(type);
        type(result);
        id(protos, `${parameters})${result}`);
        return id(methods, `${name} ${m}`);
      })
      .sort((a, b) => a - b),
  }));

  const head = 0x70;
  const at = { strings: head };
  at.types = at.strings + 4 * strings.length;
  at.protos = at.types + 4 * types.length;
  at.methods = at.protos + 12 * protos.length;
  at.classes = at.methods + 8 * methods.length;
  let end = at.classes + 32 * parsed.length;
  const table = Buffer.alloc(end);
  const data = [];
  const put = (bytes) => {
    const offset = end;
    const padded = Buffer.concat([bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4)]);
    data.push(padded);
    end += padded.length;
    return offset;
  };
  const uleb = (n) => (n < 0x80 ? [n] : [(n & 0x7f) | 0x80, ...uleb(n >>> 7)]);
  const typeList = (ids) => {
    if (ids.length === 0) return 0;
    const b = Buffer.alloc(4 + 2 * ids.length);
    b.writeUInt32LE(ids.length, 0);
    ids.forEach((t, i) => b.writeUInt16LE(t, 4 + 2 * i));
    return put(b);
  };

  table.write("dex\n039\0", 0, "latin1");
  [[0x38, strings, at.strings], [0x40, types, at.types], [0x48, protos, at.protos], [0x58, methods, at.methods], [0x60, parsed, at.classes]]
    .forEach(([where, list, offset]) => {
      table.writeUInt32LE(list.length, where);
      table.writeUInt32LE(offset, where + 4);
    });
  strings.forEach((s, i) => table.writeUInt32LE(put(Buffer.from([...uleb(s.length), ...Buffer.from(s), 0])), at.strings + 4 * i));
  types.forEach((t, i) => table.writeUInt32LE(strings.indexOf(t), at.types + 4 * i));
  protos.forEach((p, i) => {
    const [parameters, result] = p.split(")");
    table.writeUInt32LE(types.indexOf(result), at.protos + 12 * i + 4);
    table.writeUInt32LE(typeList((parameters.match(/\[*(?:L[^;]+;|\w)/g) ?? []).map((t) => types.indexOf(t))), at.protos + 12 * i + 8);
  });
  methods.forEach((m, i) => {
    const [owner, signature] = m.split(" ");
    table.writeUInt16LE(types.indexOf(owner), at.methods + 8 * i);
    table.writeUInt16LE(protos.indexOf(signature.slice(signature.indexOf("(") + 1)), at.methods + 8 * i + 2);
    table.writeUInt32LE(strings.indexOf(signature.slice(0, signature.indexOf("("))), at.methods + 8 * i + 4);
  });
  parsed.forEach((c, i) => {
    table.writeUInt32LE(c.type, at.classes + 32 * i);
    table.writeUInt32LE(typeList(c.interfaces), at.classes + 32 * i + 12);
    const own = c.methods.flatMap((m, n) => [...uleb(m - (n ? c.methods[n - 1] : 0)), 1, 0]);
    if (own.length > 0) table.writeUInt32LE(put(Buffer.from([0, 0, 0, ...uleb(c.methods.length), ...own])), at.classes + 32 * i + 24);
  });
  return Buffer.concat([table, ...data]);
}

module.exports = { dex };
