// A small JSON-file database for the backend's off-chain data.
// It holds three things:
//   deals    - a cached copy of every deal, rebuilt from contract events
//   events   - the activity log (every contract event, newest last)
//   metadata - off-chain listing details (description, category, image) signed by the seller
// The blockchain stays the source of truth: deals and events can always be
// rebuilt by re-reading the chain. Only metadata exists solely here.
const fs = require("fs");
const path = require("path");

function emptyDb(chain) {
  return { chain, lastBlock: -1, deals: {}, events: [], metadata: {} };
}

class Store {
  constructor(file) {
    this.file = file;
    this.data = null;
  }

  load() {
    try {
      this.data = JSON.parse(fs.readFileSync(this.file, "utf8"));
    } catch (_) {
      this.data = null; // first run, or unreadable file
    }
    return this.data;
  }

  // Start fresh for a (new) chain + contract, keeping nothing from before.
  reset(chain) {
    this.data = emptyDb(chain);
    this.save();
  }

  // Write to a temporary file, then rename, so a crash never leaves half a file.
  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 1));
    fs.renameSync(tmp, this.file);
  }
}

module.exports = { Store };
