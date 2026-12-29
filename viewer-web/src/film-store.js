// Where a film's encoded frames wait until it is finished: in memory, and once
// they become many in files in the browser's private storage. Used by
// film-encoder.js.

const FOLDER = "films"; // one folder per film inside
const BLOCK = 8 << 20; // bytes gathered before they leave the JavaScript heap
const PART = 8; // blocks to a file
const MEMORY_LIMIT = 32; // blocks

const openFolder = async () => (await navigator.storage.getDirectory()).getDirectoryHandle(FOLDER, { create: true });

export class FilmStore {
  constructor() {
    this.files = []; // full and closed, so nothing that happens later can spoil them
    this.blocks = []; // what comes after them
    this.loose = [];
    this.looseBytes = 0;
    this.folder = null;
    this.memoryOnly = !navigator.storage?.getDirectory || !navigator.locks;
  }

  add(bytes) {
    this.loose.push(bytes);
    this.looseBytes += bytes.length;
  }

  // Resolves when everything but the last few frames is put away. Throws if the
  // disk is full; what has been added so far is safe even then.
  async settle() {
    if (this.looseBytes < BLOCK) return;
    this.blocks.push(new Blob(this.loose));
    this.loose = [];
    this.looseBytes = 0;
    if (this.memoryOnly || this.blocks.length < (this.folder ? PART : MEMORY_LIMIT)) return;
    try {
      if (!this.folder) await this.makeFolder();
      while (this.blocks.length >= PART) await this.writePart();
    } catch (error) {
      if (error.name === "QuotaExceededError") throw new Error("There is not enough disk space for the rest.");
      // Private windows may refuse; the film then stays in memory.
      console.warn("[film]", error);
      this.memoryOnly = true;
    }
  }

  // Every folder is guarded by a lock of the same name for as long as its page
  // is open, so one whose lock is free was left behind by a page that is gone.
  async makeFolder() {
    const name = crypto.randomUUID();
    await new Promise((locked) => {
      navigator.locks.request(name, () => new Promise((release) => {
        this.release = release;
        locked();
      }));
    });
    this.folder = await (await openFolder()).getDirectoryHandle(name, { create: true });
  }

  async writePart() {
    const file = await this.folder.getFileHandle(String(this.files.length), { create: true });
    // Closes the file, also if the disk is full.
    await new Blob(this.blocks.slice(0, PART)).stream().pipeTo(await file.createWritable());
    this.files.push(await file.getFile());
    this.blocks.splice(0, PART);
  }

  // All frames in one piece.
  collect() {
    return new Blob([...this.files, ...this.blocks, ...this.loose]);
  }

  async remove() {
    this.files = [];
    this.blocks = [];
    this.loose = [];
    if (!this.folder) return;
    // What cannot be removed now is by the next page, once the lock is free.
    await openFolder().then((folder) => folder.removeEntry(this.folder.name, { recursive: true })).catch((error) => console.warn("[film]", error));
    this.release();
  }
}

// Films of pages that were closed.
export async function clearLeftovers() {
  if (!navigator.storage?.getDirectory || !navigator.locks) return;
  const folder = await openFolder();
  for await (const name of folder.keys()) {
    await navigator.locks.request(name, { ifAvailable: true }, (lock) => lock && folder.removeEntry(name, { recursive: true }));
  }
}

// Bytes a film may take, going by what the browser says.
export async function roomForFilm() {
  const { quota, usage } = (await navigator.storage?.estimate?.().catch(() => null)) || {};
  return Math.max(MEMORY_LIMIT * BLOCK, quota - usage) || Infinity;
}
