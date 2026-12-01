// The REST API. Reads come from the indexed database (fast, searchable);
// values that must be exact right now (balances owed, fees, pause state) are
// read live from the contract. The only write is signed listing details.
const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const { STATES } = require("./indexer");
const { CATEGORIES, validateMetadata, recoverSigner } = require("./metadata");

const ERC20_ABI = ["function symbol() view returns (string)", "function decimals() view returns (uint8)"];
const ZERO = ethers.ZeroAddress;

function createApp({ store, indexer, contract, provider, frontendDir }) {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: "10kb" }));

  // --- helpers --------------------------------------------------------------
  const tokenCache = new Map();
  async function tokenInfo(address) {
    if (address === ZERO) return { address, symbol: "ETH", decimals: 18 };
    if (!tokenCache.has(address)) {
      const erc = new ethers.Contract(address, ERC20_ABI, provider);
      try {
        tokenCache.set(address, { address, symbol: await erc.symbol(), decimals: Number(await erc.decimals()) });
      } catch (_) {
        tokenCache.set(address, { address, symbol: "TOKEN", decimals: 18 });
      }
    }
    return tokenCache.get(address);
  }

  const withMeta = (deal) => ({ ...deal, metadata: store.data.metadata[deal.id] || null });
  const allDeals = () => Object.values(store.data.deals).sort((a, b) => b.id - a.id);
  const tokensSeen = () => [ZERO, ...new Set(allDeals().map((d) => d.token).filter((t) => t !== ZERO))];

  function parseId(req, res) {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) { res.status(400).json({ error: "deal id must be a positive integer" }); return null; }
    return id;
  }

  // Async route wrapper so errors become JSON 500s instead of crashing.
  const route = (fn) => (req, res) => fn(req, res).catch((e) => {
    console.error(e);
    res.status(500).json({ error: e.shortMessage || e.message });
  });

  // While the server is starting up it has no database yet: answer 503 so the
  // front end uses the chain directly until the backend is ready.
  app.use("/api", (req, res, next) => {
    if (!store.data || !indexer.ready)
      return res.status(503).json({ ok: false, status: "starting", error: "backend is still reading the blockchain, try again shortly" });
    next();
  });

  // --- routes ---------------------------------------------------------------

  // Is the backend up, and how far has it indexed? The front end also reads the
  // contract address from here, so users do not have to paste it.
  app.get("/api/health", route(async (req, res) => {
    res.json({
      ok: true,
      chainId: store.data.chain.chainId,
      contract: await contract.getAddress(),
      lastIndexedBlock: store.data.lastBlock,
      latestBlock: indexer.latestBlock,
      deals: Object.keys(store.data.deals).length,
      categories: CATEGORIES,
    });
  }));

  // List deals. Filters: state (name or number), seller, buyer, token, category, q (text search).
  app.get("/api/deals", route(async (req, res) => {
    const { state, seller, buyer, token, category, q } = req.query;
    let deals = allDeals().map(withMeta);
    if (state !== undefined && state !== "") {
      const s = /^\d+$/.test(state) ? Number(state) : STATES.indexOf(state);
      deals = deals.filter((d) => d.state === s);
    }
    const eq = (a, b) => a.toLowerCase() === String(b).toLowerCase();
    if (seller) deals = deals.filter((d) => eq(d.seller, seller));
    if (buyer) deals = deals.filter((d) => eq(d.buyer, buyer));
    if (token) deals = deals.filter((d) => eq(d.token, token));
    if (category) deals = deals.filter((d) => d.metadata?.category === category);
    if (q) {
      const needle = String(q).toLowerCase();
      deals = deals.filter((d) => d.title.toLowerCase().includes(needle) ||
        (d.metadata?.description || "").toLowerCase().includes(needle));
    }
    res.json({ count: deals.length, deals });
  }));

  // One deal with its listing details and its full event history.
  app.get("/api/deals/:id", route(async (req, res) => {
    const id = parseId(req, res); if (id === null) return;
    const deal = store.data.deals[id];
    if (!deal) return res.status(404).json({ error: `deal ${id} not found` });
    const history = store.data.events.filter((e) => e.dealId === id);
    res.json({ ...withMeta(deal), token: await tokenInfo(deal.token), history });
  }));

  // Save listing details. Only the deal's seller (proven by signature) may do this.
  app.post("/api/deals/:id/metadata", route(async (req, res) => {
    const id = parseId(req, res); if (id === null) return;
    const problem = validateMetadata(req.body);
    if (problem) return res.status(400).json({ error: problem });

    // Use the indexed deal, or read the chain if the indexer has not caught up yet.
    let seller = store.data.deals[id]?.seller;
    if (!seller) {
      if (id > Number(await contract.dealCount())) return res.status(404).json({ error: `deal ${id} not found` });
      seller = (await contract.getDeal(id)).seller;
    }
    let signer;
    try { signer = recoverSigner(id, req.body); }
    catch (_) { return res.status(400).json({ error: "signature could not be verified" }); }
    if (signer.toLowerCase() !== seller.toLowerCase())
      return res.status(403).json({ error: "only the seller of this deal can set its details" });

    const { category, description, imageUrl = "", signature } = req.body;
    store.data.metadata[id] = { category, description, imageUrl, signer, signature, updatedAt: Math.floor(Date.now() / 1000) };
    store.save();
    res.status(201).json({ ok: true, dealId: id, metadata: store.data.metadata[id] });
  }));

  // Everything about one wallet: what it sells, what it bought, what it can withdraw.
  app.get("/api/users/:address", route(async (req, res) => {
    const { address } = req.params;
    if (!ethers.isAddress(address)) return res.status(400).json({ error: "not a valid address" });
    const a = address.toLowerCase();
    const deals = allDeals().map(withMeta);
    const pending = [];
    for (const t of tokensSeen()) {
      const amount = await contract.pendingWithdrawals(address, t); // live from the chain
      pending.push({ ...(await tokenInfo(t)), amount: amount.toString() });
    }
    res.json({
      address: ethers.getAddress(address),
      selling: deals.filter((d) => d.seller.toLowerCase() === a),
      buying: deals.filter((d) => d.buyer.toLowerCase() === a),
      pendingWithdrawals: pending,
    });
  }));

  // Marketplace totals for the dashboard.
  app.get("/api/stats", route(async (req, res) => {
    const deals = allDeals();
    const byState = Object.fromEntries(STATES.map((s) => [s, 0]));
    deals.forEach((d) => byState[d.stateName]++);
    const perToken = [];
    for (const t of tokensSeen()) {
      const completed = deals.filter((d) => d.token === t && d.state === 3);
      const volume = completed.reduce((sum, d) => sum + BigInt(d.price), 0n);
      perToken.push({
        ...(await tokenInfo(t)),
        completedSales: completed.length,
        volume: volume.toString(),
        feesCollected: (await contract.collectedFees(t)).toString(), // live from the chain
      });
    }
    res.json({
      totalDeals: deals.length,
      byState,
      perToken,
      feeBps: Number(await contract.feeBps()),
      paused: await contract.paused(),
      lastIndexedBlock: store.data.lastBlock,
    });
  }));

  // Recent contract events, newest first. Optional: ?limit=20&dealId=3
  app.get("/api/activity", route(async (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 200);
    let events = store.data.events;
    if (req.query.dealId) events = events.filter((e) => e.dealId === Number(req.query.dealId));
    res.json({ events: events.slice(-limit).reverse() });
  }));

  // Serve the web front end from the same server (MetaMask does not work on file:// pages).
  const indexHtml = path.join(frontendDir, "index.html");
  if (fs.existsSync(indexHtml)) {
    app.use(express.static(frontendDir));
    app.get("/", (req, res) => res.sendFile(indexHtml));
  }

  app.use("/api", (req, res) => res.status(404).json({ error: "unknown endpoint" }));
  return app;
}

module.exports = { createApp };
