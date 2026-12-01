# SafeTrade - Decentralized Escrow Marketplace

Author: Md Alamgir

A buyer's payment is held in a smart contract until the buyer confirms delivery.
A neutral arbiter settles disputes. The project has three parts:

| Part | Folder | What it does |
| --- | --- | --- |
| Decentralized (on-chain) | `contracts/` | `EscrowMarketplace.sol` holds the money and enforces every rule. `MockToken.sol` is an ERC-20 test token (mUSD). |
| Backend (off-chain) | `backend/` | Node.js + Express API. Indexes contract events into a database, stores listing descriptions signed by the seller, serves search, stats and activity history, and serves the web page. Holds no private keys and cannot move funds. |
| Front end | `frontend/index.html` | Web page used with MetaMask. Sends transactions to the contract and reads search results, descriptions and stats from the backend. Still works straight from the chain if the backend is down. |

There are two ways to run it:

1. **Browser only (Sepolia + Remix + GitHub + Render)** - nothing is installed on your computer. See the Bangla guide "SafeTrade ব্রাউজার-ভিত্তিক ডিপ্লয়মেন্ট নির্দেশিকা" and the short version below.
2. **Local (Hardhat node on your computer)** - see "Run everything locally".

## Browser-only deployment (short version)

1. **Contracts:** in Remix (remix.ethereum.org) compile `contracts/EscrowMarketplace.sol` and `contracts/MockToken.sol` with Solidity 0.8.24, choose **Injected Provider - MetaMask** on Sepolia, and deploy EscrowMarketplace with the arbiter's address. Note the contract address and its deployment block (from sepolia.etherscan.io).
2. **Code:** upload this folder to a GitHub repository with **Add file > Upload files**.
3. **Backend + web page:** on render.com create a **Web Service** from the repository:

| Setting | Value |
| --- | --- |
| Build Command | `cd backend && npm install` |
| Start Command | `cd backend && npm start` |
| Instance Type | Free |

| Environment variable | Value |
| --- | --- |
| `RPC_URL` | Your Alchemy Ethereum Sepolia HTTPS URL |
| `CONTRACT_ADDRESS` | The EscrowMarketplace address from Remix |
| `START_BLOCK` | The deployment block number |
| `LOGS_CHUNK` | `10` (Alchemy free plan limit for eth_getLogs) |
| `POLL_MS` | `6000` |

4. Open `https://<your-service>.onrender.com`, switch MetaMask to Sepolia and click **Connect Wallet**.

Render's free plan sleeps after 15 minutes without traffic (about a minute to wake up) and
does not keep files: after a restart the backend rebuilds every deal and event from the
blockchain, but item descriptions are lost, so add demo listings shortly before presenting.

## Run everything locally (Windows, macOS or Linux)

You need Node.js 18 or newer. Use three terminals, all opened in this folder.

**Terminal 1 - blockchain**
```
npm install
npx hardhat node
```

**Terminal 2 - deploy the contracts**
```
npx hardhat run scripts/deploy.js --network localhost
```
This deploys the escrow contract and the mUSD token, gives the buyer 1000 mUSD,
and writes `backend/.env` with the contract address.

**Terminal 3 - backend**
```
cd backend
npm install
npm start
```
Open **http://localhost:4000**. In MetaMask add the network `Hardhat Local`
(RPC `http://127.0.0.1:8545`, chain ID `31337`) and import accounts #0-#3 from Terminal 1:
#0 = admin, #1 = arbiter, #2 = seller, #3 = buyer.

## Backend API

| Method | Endpoint | Returns |
| --- | --- | --- |
| GET | `/api/health` | Status, chain ID, contract address, last indexed block (HTTP 503 while starting) |
| GET | `/api/deals?state=&seller=&buyer=&token=&category=&q=` | Deals with listing details; filters and text search |
| GET | `/api/deals/:id` | One deal, its details and its event history |
| POST | `/api/deals/:id/metadata` | Saves description, category and image link; only accepted with the seller's wallet signature |
| GET | `/api/users/:address` | Deals sold and bought, and funds owed (read live from the contract) |
| GET | `/api/stats` | Deals by state, sales volume and fees per currency |
| GET | `/api/activity?limit=20&dealId=` | Recent contract events, newest first |

## Backend settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `RPC_URL` | `http://127.0.0.1:8545` | Ethereum node URL |
| `CONTRACT_ADDRESS` | (required) | Deployed EscrowMarketplace address |
| `START_BLOCK` | `0` | First block to read (use the deployment block on Sepolia) |
| `LOGS_CHUNK` | `2000` | Blocks per eth_getLogs request (`10` for Alchemy's free plan) |
| `POLL_MS` | `3000` | How often to check for new blocks, in milliseconds |
| `PORT` | `4000` | Web server port (Render sets this itself) |

## Tests

```
npx hardhat test          # 24 smart contract tests
cd backend
npm test                  # 11 backend tests (start "npx hardhat node" first for the API tests)
```
