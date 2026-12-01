// Off-chain listing details (description, category, image link).
// Storing long text on-chain is expensive, so it lives in the backend instead.
// To stop anyone from writing details for someone else's listing, the seller
// signs a message with their wallet; the backend recovers the signer and only
// accepts the details if it matches the seller stored on-chain for that deal.
const { ethers } = require("ethers");

const CATEGORIES = ["Electronics", "Home", "Fashion", "Vehicles", "Books", "Other"];
const LIMITS = { description: 500, imageUrl: 300 };

// The exact text the seller signs. The front end builds the same string.
function metadataMessage(dealId, { category, description, imageUrl }) {
  return [
    "SafeTrade listing details",
    `Deal ID: ${dealId}`,
    `Category: ${category}`,
    `Description: ${description}`,
    `Image: ${imageUrl || "none"}`,
  ].join("\n");
}

// Returns an error message, or null when the input is valid.
function validateMetadata(body) {
  const { category, description, imageUrl = "", signature } = body || {};
  if (!CATEGORIES.includes(category)) return `category must be one of: ${CATEGORIES.join(", ")}`;
  if (typeof description !== "string" || description.length < 1 || description.length > LIMITS.description)
    return `description must be 1-${LIMITS.description} characters`;
  if (typeof imageUrl !== "string" || imageUrl.length > LIMITS.imageUrl)
    return `imageUrl must be at most ${LIMITS.imageUrl} characters`;
  if (imageUrl && !/^https?:\/\/\S+$/i.test(imageUrl)) return "imageUrl must start with http:// or https://";
  if (typeof signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(signature)) return "signature is missing or malformed";
  return null;
}

// Address that produced the signature over the listing details.
function recoverSigner(dealId, body) {
  return ethers.verifyMessage(metadataMessage(dealId, body), body.signature);
}

module.exports = { CATEGORIES, metadataMessage, validateMetadata, recoverSigner };
