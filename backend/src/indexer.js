// The indexer reads EscrowMarketplace events from the chain and keeps the
// backend's database in step with it. It runs a catch-up pass on start, then
// polls for new blocks. After any event that touches a deal, it re-reads that
// deal from the contract with getDeal(), so the cache always matches the chain.

const STATES = ["Listed", "Funded", "Shipped", "Completed", "Disputed", "Refunded", "Cancelled"];

// Turn a contract Deal struct into plain JSON (bigints become strings).
function serializeDeal(d) {
  return {
    id: Number(d.id),
    seller: d.seller,
    buyer: d.buyer,
    token: d.token,
    price: d.price.toString(),
    shipDeadline: Number(d.shipDeadline),
    state: Number(d.state),
    stateName: STATES[Number(d.state)],
    title: d.title,
  };
}

// Event arguments as plain JSON, keyed by their names in the ABI.
function serializeArgs(fragment, args) {
  const out = {};
  fragment.inputs.forEach((input, i) => {
    const v = args[i];
    out[input.name] = typeof v === "bigint" ? v.toString() : v;
  });
  return out;
}

class Indexer {
  constructor({ provider, contract, store, startBlock = 0, chunk = 2000, pollMs = 3000, logger = console }) {
    this.provider = provider;
    this.contract = contract;
    this.store = store;
    this.startBlock = startBlock;
    this.chunk = chunk; // blocks per getLogs request (Alchemy free plan: 10)
    this.pollMs = pollMs;
    this.log = logger;
    this.timer = null;
    this.syncing = null;
    this.latestBlock = null;
    this.ready = false; // true once the first catch-up pass has finished
  }

  // Identify this chain + contract, so a restarted local node (a brand-new chain)
  // or a redeployed contract never mixes with old cached data.
  async chainIdentity() {
    const [net, genesis] = await Promise.all([this.provider.getNetwork(), this.provider.getBlock(0)]);
    return {
      chainId: Number(net.chainId),
      genesisHash: genesis.hash,
      contract: (await this.contract.getAddress()).toLowerCase(),
    };
  }

  async init() {
    const id = await this.chainIdentity();
    const code = await this.provider.getCode(id.contract);
    if (code === "0x") throw new Error(`No contract found at ${id.contract} on chain ${id.chainId}`);

    const db = this.store.load();
    const same =
      db && db.chain && db.chain.chainId === id.chainId &&
      db.chain.genesisHash === id.genesisHash && db.chain.contract === id.contract;
    if (!same) {
      this.log.info(`[indexer] new chain or contract - starting a fresh database`);
      this.store.reset(id);
      this.store.data.lastBlock = this.startBlock - 1;
    }
    this.chain = id;
  }

  // One pass: read every new log since lastBlock and apply it.
  async syncOnce() {
    if (this.syncing) return this.syncing; // never run two passes at once
    this.syncing = (async () => {
      const data = this.store.data;
      const latest = await this.provider.getBlockNumber();
      this.latestBlock = latest;
      if (latest < data.lastBlock) {
        // The chain went backwards: a local node was restarted. Rebuild.
        this.log.info(`[indexer] chain is behind the database - rebuilding`);
        await this.init();
        this.syncing = null;
        return this.syncOnce();
      }
      const address = await this.contract.getAddress();
      for (let from = data.lastBlock + 1; from <= latest; from += this.chunk) {
        const to = Math.min(from + this.chunk - 1, latest);
        const logs = await this.provider.getLogs({ address, fromBlock: from, toBlock: to });
        const touched = new Set();
        const blockTimes = new Map();
        for (const log of logs) {
          let parsed;
          try { parsed = this.contract.interface.parseLog(log); } catch (_) { continue; }
          if (!parsed) continue; // events from inherited code we do not track
          if (!blockTimes.has(log.blockNumber)) {
            blockTimes.set(log.blockNumber, (await this.provider.getBlock(log.blockNumber)).timestamp);
          }
          const args = serializeArgs(parsed.fragment, parsed.args);
          const dealId = args.dealId !== undefined ? Number(args.dealId) : null;
          data.events.push({
            name: parsed.name,
            dealId,
            args,
            blockNumber: log.blockNumber,
            txHash: log.transactionHash,
            logIndex: log.index,
            timestamp: blockTimes.get(log.blockNumber),
          });
          if (dealId !== null) touched.add(dealId);
        }
        // Refresh every deal an event touched, straight from the contract.
        for (const id of touched) {
          const fresh = serializeDeal(await this.contract.getDeal(id));
          const prev = data.deals[id];
          const dealEvents = data.events.filter((e) => e.dealId === id);
          const listedEvent = dealEvents.find((e) => e.name === "ItemListed");
          data.deals[id] = {
            ...fresh,
            listedAt: prev?.listedAt ?? listedEvent?.timestamp ?? null,
            updatedAt: dealEvents.length ? dealEvents.at(-1).timestamp : prev?.updatedAt ?? null,
          };
        }
        data.lastBlock = to;
        if (logs.length || to === latest) this.store.save();
        if (logs.length) this.log.info(`[indexer] blocks ${from}-${to}: ${logs.length} event(s)`);
      }
      this.ready = true;
    })();
    try { await this.syncing; } finally { this.syncing = null; }
  }

  start() {
    const tick = async () => {
      try { await this.syncOnce(); }
      catch (e) { this.log.error(`[indexer] sync failed: ${e.shortMessage || e.message}`); }
      this.timer = setTimeout(tick, this.pollMs);
    };
    return tick();
  }

  stop() {
    clearTimeout(this.timer);
  }
}

module.exports = { Indexer, STATES, serializeDeal };
