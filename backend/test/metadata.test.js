// Unit tests for signed listing details. No blockchain needed.
const test = require("node:test");
const assert = require("node:assert");
const { ethers } = require("ethers");
const { metadataMessage, validateMetadata, recoverSigner } = require("../src/metadata");

const details = { category: "Electronics", description: "ThinkPad T480, 16 GB RAM", imageUrl: "" };

test("recovers the wallet that signed the listing details", async () => {
  const seller = ethers.Wallet.createRandom();
  const signature = await seller.signMessage(metadataMessage(7, details));
  assert.strictEqual(recoverSigner(7, { ...details, signature }), seller.address);
});

test("a signature for one deal does not match another deal", async () => {
  const seller = ethers.Wallet.createRandom();
  const signature = await seller.signMessage(metadataMessage(7, details));
  assert.notStrictEqual(recoverSigner(8, { ...details, signature }), seller.address);
});

test("changing the description after signing changes the recovered signer", async () => {
  const seller = ethers.Wallet.createRandom();
  const signature = await seller.signMessage(metadataMessage(1, details));
  const tampered = { ...details, description: "Brand new MacBook", signature };
  assert.notStrictEqual(recoverSigner(1, tampered), seller.address);
});

test("rejects bad input", () => {
  const sig = "0x" + "11".repeat(65);
  assert.match(validateMetadata({ ...details, category: "Weapons", signature: sig }), /category/);
  assert.match(validateMetadata({ ...details, description: "", signature: sig }), /description/);
  assert.match(validateMetadata({ ...details, description: "x".repeat(501), signature: sig }), /description/);
  assert.match(validateMetadata({ ...details, imageUrl: "javascript:alert(1)", signature: sig }), /imageUrl/);
  assert.match(validateMetadata({ ...details, signature: "0x1234" }), /signature/);
  assert.strictEqual(validateMetadata({ ...details, signature: sig }), null);
});
