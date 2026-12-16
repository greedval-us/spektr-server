// pymorphy 2.4 words.dawg is a dawgdic double array followed by a sibling
// guide. Each UTF-8 key ends with byte 1 and a base64-encoded pair of uint16s.
const utf8 = new TextEncoder();
const separator = 1;
const missing = -1;

export class WordGraph {
  readonly #units: Uint32Array;
  readonly #guide: Uint8Array;

  constructor(bytes: Uint8Array) {
    const size = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const count = size.getUint32(0, true);
    if (!count || count * 6 + 8 !== bytes.length || size.getUint32(4 + count * 4, true) !== count) {
      throw new Error('Invalid OpenCorpora word graph');
    }
    this.#units = new Uint32Array(bytes.buffer, bytes.byteOffset + 4, count);
    this.#guide = bytes.subarray(8 + count * 4);
  }

  #step(node: number, label: number) {
    const unit = this.#units[node]!;
    const offset = (unit >>> 10) << (unit & 512 ? 8 : 0);
    const next = node ^ offset ^ label;
    return (this.#units[next]! & 0x800000ff) === label ? next : missing;
  }

  // Only traverse prefixes present in the graph, including the optional ё
  // reading of е. Keep the dictionary spelling to reconstruct the stem.
  lookup(word: string, visit: (spelling: string, paradigm: number, form: number) => void) {
    const bytes = utf8.encode(word);
    const walk = (node: number, start: number, spelling: string) => {
      for (let i = start; i < bytes.length; i++) {
        if (!(i % 2) && word[i / 2] === 'е') {
          const first = this.#step(node, 0xd1);
          const second = first === missing ? missing : this.#step(first, 0x91);
          if (second !== missing) walk(second, i + 2, spelling.slice(0, i / 2) + 'ё' + spelling.slice(i / 2 + 1));
        }
        node = this.#step(node, bytes[i]!);
        if (node === missing) return;
      }
      const records = this.#step(node, separator);
      if (records !== missing) this.#records(records, (p, f) => visit(spelling, p, f));
    };
    walk(0, 0, word);
  }

  #records(root: number, visit: (paradigm: number, form: number) => void) {
    let budget = 4096;
    const read = (node: number, path: string) => {
      if (this.#units[node]! & 256) {
        if (!/^[A-Za-z0-9+/]{6}==\n?$/.test(path)) throw new Error('Invalid dictionary record');
        const data = atob(path);
        visit(data.charCodeAt(0) * 256 + data.charCodeAt(1), data.charCodeAt(2) * 256 + data.charCodeAt(3));
        return;
      }
      let label = this.#guide[node * 2];
      while (label) {
        const child = this.#step(node, label);
        if (child === missing || path.length >= 9 || --budget < 0) throw new Error('Invalid dictionary guide');
        read(child, path + String.fromCharCode(label));
        label = this.#guide[child * 2 + 1];
      }
    };
    read(root, '');
  }
}
