// Integration test: deploys the contract to a running node (npx hardhat node),
// indexes it, and calls every API endpoint. Skipped if no node is running.
// The indexer reads 3 blocks per request here, to prove that small request
// sizes (such as Alchemy's free-plan limit of 10) give the same results.
const test = require("node:test");
const assert = require("node:assert");
const os = require("os");
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const { Store } = require("../src/store");
const { Indexer } = require("../src/indexer");
const { createApp } = require("../src/app");
const { metadataMessage } = require("../src/metadata");
const Escrow = require("./fixtures/EscrowMarketplace.json");
const Token = require("./fixtures/MockToken.json");

const RPC = process.env.RPC_URL || "http://127.0.0.1:8545";
const quiet = { info() {}, error() {} };

test("backend API against a live node", async (t) => {
  const provider = new ethers.JsonRpcProvider(RPC);
  try { await provider.getBlockNumber(); } catch (_) {
    t.skip(`no node at ${RPC} - start one with "npx hardhat node"`);
    return;
  }
  // Hardhat node accounts are unlocked, so the node signs for them.
  const [admin, arbiter, seller, buyer, stranger] = await Promise.all([0, 1, 2, 3, 4].map((i) => provider.getSigner(i)));

  // Deploy fresh contracts for this test run.
  const escrow = await new ethers.ContractFactory(Escrow.abi, Escrow.bytecode, admin).deploy(await arbiter.getAddress());
  await escrow.waitForDeployment();
  const deployBlock = (await escrow.deploymentTransaction().wait()).blockNumber;
  const token = await new ethers.ContractFactory(Token.abi, Token.bytecode, admin).deploy();
  await token.waitForDeployment();
  await (await token.mint(await buyer.getAddress(), ethers.parseEther("100"))).wait();

  // Backend wired to the new contract, with a throwaway database file.
  const dbFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "safetrade-")), "db.json");
  const contract = new ethers.Contract(await escrow.getAddress(), Escrow.abi, provider);
  const store = new Store(dbFile);
  const indexer = new Indexer({ provider, contract, store, startBlock: deployBlock, chunk: 3, logger: quiet });
  const server = createApp({ store, indexer, contract, provider, frontendDir: os.tmpdir() }).listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const get = async (p) => (await fetch(base + p)).json();
  const post = (p, body) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  t.after(() => server.close());

  await t.test("answers 503 until the first catch-up has finished", async () => {
    const r = await fetch(base + "/health");
    assert.strictEqual(r.status, 503);
  });
  await indexer.init();

  // On-chain activity: two listings, one full sale, one dispute refunded.
  const asSeller = escrow.connect(seller), asBuyer = escrow.connect(buyer);
  await (await asSeller.createListing("Used ThinkPad", ethers.parseEther("1"), ethers.ZeroAddress)).wait();
  await (await asSeller.createListing("Headphones", ethers.parseEther("50"), await token.getAddress())).wait();
  await (await asBuyer.purchaseWithETH(1, { value: ethers.parseEther("1") })).wait();
  await (await asSeller.markShipped(1)).wait();
  await (await asBuyer.confirmDelivery(1)).wait();
  await (await token.connect(buyer).approve(await escrow.getAddress(), ethers.parseEther("50"))).wait();
  await (await asBuyer.purchaseWithToken(2)).wait();
  await (await asBuyer.raiseDispute(2, "Arrived broken")).wait();
  await (await escrow.connect(arbiter).resolveDispute(2, true)).wait();
  await indexer.syncOnce();

  await t.test("health reports the contract and indexed block", async () => {
    const h = await get("/health");
    assert.strictEqual(h.ok, true);
    assert.strictEqual(h.contract, await escrow.getAddress());
    assert.strictEqual(h.deals, 2);
    assert.strictEqual(h.lastIndexedBlock, await provider.getBlockNumber());
  });

  await t.test("deal states match the chain", async () => {
    const { deals } = await get("/deals");
    assert.deepStrictEqual(deals.map((d) => [d.id, d.stateName]), [[2, "Refunded"], [1, "Completed"]]);
    const one = await get("/deals/1");
    assert.deepStrictEqual(one.history.map((e) => e.name), ["ItemListed", "ItemPurchased", "ItemShipped", "DeliveryConfirmed"]);
    assert.strictEqual(one.token.symbol, "ETH");
    assert.strictEqual((await fetch(base + "/deals/99")).status, 404);
  });

  await t.test("only the seller's signature can set listing details", async () => {
    const details = { category: "Electronics", description: "16 GB RAM, charger included", imageUrl: "" };
    const msg = metadataMessage(1, details);
    const forged = await post("/deals/1/metadata", { ...details, signature: await stranger.signMessage(msg) });
    assert.strictEqual(forged.status, 403);
    const ok = await post("/deals/1/metadata", { ...details, signature: await seller.signMessage(msg) });
    assert.strictEqual(ok.status, 201);
    const { deals } = await get("/deals?q=charger");
    assert.deepStrictEqual(deals.map((d) => d.id), [1]);
    assert.strictEqual((await get("/deals?category=Electronics")).count, 1);
  });

  await t.test("user view includes live withdrawable balances", async () => {
    const u = await get(`/users/${await seller.getAddress()}`);
    assert.strictEqual(u.selling.length, 2);
    const eth = u.pendingWithdrawals.find((p) => p.symbol === "ETH");
    assert.strictEqual(eth.amount, ethers.parseEther("0.99").toString());
    const b = await get(`/users/${await buyer.getAddress()}`);
    assert.strictEqual(b.pendingWithdrawals.find((p) => p.symbol === "mUSD").amount, ethers.parseEther("50").toString());
    assert.strictEqual((await fetch(base + "/users/not-an-address")).status, 400);
  });

  await t.test("stats and activity", async () => {
    const s = await get("/stats");
    assert.strictEqual(s.totalDeals, 2);
    assert.strictEqual(s.byState.Completed, 1);
    assert.strictEqual(s.byState.Refunded, 1);
    const eth = s.perToken.find((p) => p.symbol === "ETH");
    assert.strictEqual(eth.volume, ethers.parseEther("1").toString());
    assert.strictEqual(eth.feesCollected, ethers.parseEther("0.01").toString());
    const a = await get("/activity?limit=3");
    assert.deepStrictEqual(a.events.map((e) => e.name), ["DisputeResolved", "BuyerRefunded", "DisputeRaised"]);
  });
});
