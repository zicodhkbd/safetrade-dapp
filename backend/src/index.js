// Starts the SafeTrade backend: open the web server straight away (hosts such as
// Render expect the port to open quickly), then connect to the node, catch up
// on contract events in the background, and keep polling for new blocks.
const { ethers } = require("ethers");
const config = require("./config");
const { Store } = require("./store");
const { Indexer } = require("./indexer");
const { createApp } = require("./app");
const ABI = require("../abi/EscrowMarketplace.json");

function main() {
  if (!ethers.isAddress(config.contractAddress)) {
    console.error("Set CONTRACT_ADDRESS (in backend/.env, or in your host's environment settings) to the deployed EscrowMarketplace address.");
    process.exit(1);
  }
  const provider = new ethers.JsonRpcProvider(config.rpcUrl);
  const contract = new ethers.Contract(config.contractAddress, ABI, provider); // read-only: no private key
  const store = new Store(config.dbFile);
  const indexer = new Indexer({
    provider, contract, store,
    startBlock: config.startBlock, chunk: config.logsChunk, pollMs: config.pollMs,
  });

  const app = createApp({ store, indexer, contract, provider, frontendDir: config.frontendDir });
  app.listen(config.port, () => {
    console.log(`SafeTrade backend on port ${config.port}`);
    console.log(`  contract: ${config.contractAddress}`);
    console.log(`  indexing from block ${config.startBlock}, ${config.logsChunk} block(s) per request`);
  });

  // Connect and index in the background; retry if the node is not reachable yet.
  const boot = async () => {
    try {
      await indexer.init();
      console.log(`  chain ${indexer.chain.chainId}: catching up on events...`);
      await indexer.syncOnce();
      console.log(`  ready: ${Object.keys(store.data.deals).length} deal(s) indexed up to block ${store.data.lastBlock}`);
      indexer.start();
    } catch (e) {
      console.error("Could not start indexing:", e.shortMessage || e.message, "- retrying in 10 s");
      setTimeout(boot, 10000);
    }
  };
  boot();
}

main();
