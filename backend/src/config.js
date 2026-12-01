// Reads settings from environment variables (or a .env file in the backend folder).
// On a host such as Render, set them in the dashboard instead of a .env file.
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });

module.exports = {
  // Port the REST API and the web front end are served on (Render sets PORT itself).
  port: Number(process.env.PORT || 4000),
  // JSON-RPC URL of the Ethereum node (local Hardhat node, or Sepolia via Alchemy/Infura).
  rpcUrl: process.env.RPC_URL || "http://127.0.0.1:8545",
  // Address of the deployed EscrowMarketplace contract (required).
  contractAddress: process.env.CONTRACT_ADDRESS || "",
  // First block to index from. On Sepolia, set it to the contract's deployment block.
  startBlock: Number(process.env.START_BLOCK || 0),
  // Blocks per eth_getLogs request. Alchemy's free plan allows only 10.
  logsChunk: Math.max(1, Number(process.env.LOGS_CHUNK || 2000)),
  // How often to look for new blocks, in milliseconds.
  pollMs: Number(process.env.POLL_MS || 3000),
  // Where the off-chain database file is kept.
  dbFile: process.env.DB_FILE || path.join(__dirname, "..", "data", "db.json"),
  // Folder holding the web front end (index.html).
  frontendDir: process.env.FRONTEND_DIR || path.join(__dirname, "..", "..", "frontend"),
};
