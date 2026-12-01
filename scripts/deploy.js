// Local use only: deploys EscrowMarketplace and the mUSD test token to a
// running Hardhat node, gives the buyer test tokens, and writes backend/.env.
//   npx hardhat run scripts/deploy.js --network localhost
// For Sepolia, deploy with Remix instead (see the browser deployment guide).
const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

async function main() {
  const [admin, arbiter, seller, buyer] = await ethers.getSigners();

  const escrow = await ethers.deployContract("EscrowMarketplace", [arbiter.address]);
  await escrow.waitForDeployment();
  const token = await ethers.deployContract("MockToken");
  await token.waitForDeployment();
  await (await token.mint(buyer.address, ethers.parseUnits("1000", 18))).wait();

  const escrowAddress = await escrow.getAddress();
  const deployBlock = (await escrow.deploymentTransaction().wait()).blockNumber;

  const env = [
    "PORT=4000",
    `RPC_URL=${network.config.url || "http://127.0.0.1:8545"}`,
    `CONTRACT_ADDRESS=${escrowAddress}`,
    `START_BLOCK=${deployBlock}`,
    "LOGS_CHUNK=2000",
    "POLL_MS=2000",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(__dirname, "..", "backend", ".env"), env);

  console.log("EscrowMarketplace:", escrowAddress);
  console.log("MockToken (mUSD): ", await token.getAddress());
  console.log("Admin   (account #0):", admin.address);
  console.log("Arbiter (account #1):", arbiter.address);
  console.log("Seller  (account #2):", seller.address);
  console.log("Buyer   (account #3):", buyer.address, "- has 1000 mUSD");
  console.log("Wrote backend/.env. Next: cd backend && npm install && npm start");
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
