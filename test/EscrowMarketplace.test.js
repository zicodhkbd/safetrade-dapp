const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

describe("EscrowMarketplace", function () {
  let escrow, token, admin, arbiter, seller, buyer, other;
  const PRICE = ethers.parseEther("1");
  const ETH = ethers.ZeroAddress;

  beforeEach(async () => {
    [admin, arbiter, seller, buyer, other] = await ethers.getSigners();
    escrow = await ethers.deployContract("EscrowMarketplace", [arbiter.address]);
    token = await ethers.deployContract("MockToken");
    await token.mint(buyer.address, ethers.parseUnits("1000", 18));
  });

  async function listAndBuyETH() {
    await escrow.connect(seller).createListing("Used laptop", PRICE, ETH);
    await escrow.connect(buyer).purchaseWithETH(1, { value: PRICE });
  }

  describe("Deployment", () => {
    it("gives the deployer admin and the arbiter the arbiter role", async () => {
      expect(await escrow.hasRole(await escrow.DEFAULT_ADMIN_ROLE(), admin.address)).to.equal(true);
      expect(await escrow.hasRole(await escrow.ARBITER_ROLE(), arbiter.address)).to.equal(true);
      expect(await escrow.feeBps()).to.equal(100);
    });
    it("rejects a zero arbiter address", async () => {
      await expect(ethers.deployContract("EscrowMarketplace", [ETH])).to.be.revertedWith(
        "Arbiter cannot be zero address"
      );
    });
  });

  describe("Listing", () => {
    it("creates a listing and emits ItemListed", async () => {
      await expect(escrow.connect(seller).createListing("Used laptop", PRICE, ETH))
        .to.emit(escrow, "ItemListed")
        .withArgs(1, seller.address, ETH, PRICE, "Used laptop");
      const d = await escrow.getDeal(1);
      expect(d.seller).to.equal(seller.address);
      expect(d.state).to.equal(0); // Listed
    });
    it("rejects zero price and empty title", async () => {
      await expect(escrow.connect(seller).createListing("X", 0, ETH)).to.be.revertedWith(
        "Price must be greater than zero"
      );
      await expect(escrow.connect(seller).createListing("", PRICE, ETH)).to.be.revertedWith(
        "Title must be 1-100 characters"
      );
    });
    it("lets only the seller cancel an unsold listing", async () => {
      await escrow.connect(seller).createListing("Bike", PRICE, ETH);
      await expect(escrow.connect(other).cancelListing(1)).to.be.revertedWithCustomError(escrow, "NotSeller");
      await expect(escrow.connect(seller).cancelListing(1)).to.emit(escrow, "ListingCancelled").withArgs(1);
    });
    it("reverts for a deal that does not exist", async () => {
      await expect(escrow.getDeal(99)).to.be.revertedWithCustomError(escrow, "DealNotFound").withArgs(99);
    });
  });

  describe("ETH purchase and happy path", () => {
    it("locks ETH in escrow on purchase", async () => {
      await escrow.connect(seller).createListing("Used laptop", PRICE, ETH);
      await expect(escrow.connect(buyer).purchaseWithETH(1, { value: PRICE }))
        .to.emit(escrow, "ItemPurchased")
        .withArgs(1, buyer.address, PRICE);
      expect(await escrow.contractEthBalance()).to.equal(PRICE);
    });
    it("rejects the wrong amount and the seller buying their own item", async () => {
      await escrow.connect(seller).createListing("Used laptop", PRICE, ETH);
      await expect(escrow.connect(buyer).purchaseWithETH(1, { value: PRICE - 1n }))
        .to.be.revertedWithCustomError(escrow, "WrongPaymentAmount")
        .withArgs(PRICE, PRICE - 1n);
      await expect(escrow.connect(seller).purchaseWithETH(1, { value: PRICE })).to.be.revertedWith(
        "Seller cannot buy own item"
      );
    });
    it("rejects buying an item twice", async () => {
      await listAndBuyETH();
      await expect(escrow.connect(other).purchaseWithETH(1, { value: PRICE })).to.be.revertedWithCustomError(
        escrow,
        "InvalidState"
      );
    });
    it("ship -> confirm -> seller withdraws price minus 1% fee", async () => {
      await listAndBuyETH();
      await expect(escrow.connect(seller).markShipped(1)).to.emit(escrow, "ItemShipped");
      const fee = PRICE / 100n;
      await expect(escrow.connect(buyer).confirmDelivery(1))
        .to.emit(escrow, "DeliveryConfirmed")
        .withArgs(1, PRICE - fee, fee);
      await expect(escrow.connect(seller).withdraw(ETH)).to.changeEtherBalances(
        [seller, escrow],
        [PRICE - fee, -(PRICE - fee)]
      );
      expect(await escrow.collectedFees(ETH)).to.equal(fee);
    });
    it("only the buyer can confirm and only the seller can ship", async () => {
      await listAndBuyETH();
      await expect(escrow.connect(buyer).markShipped(1)).to.be.revertedWithCustomError(escrow, "NotSeller");
      await escrow.connect(seller).markShipped(1);
      await expect(escrow.connect(seller).confirmDelivery(1)).to.be.revertedWithCustomError(escrow, "NotBuyer");
    });
    it("reverts withdraw when nothing is owed", async () => {
      await expect(escrow.connect(other).withdraw(ETH)).to.be.revertedWithCustomError(escrow, "NothingToWithdraw");
    });
  });

  describe("ERC-20 purchase", () => {
    it("escrows tokens and pays the seller in tokens", async () => {
      const tPrice = ethers.parseUnits("50", 18);
      const tAddr = await token.getAddress();
      await escrow.connect(seller).createListing("Headphones", tPrice, tAddr);
      await token.connect(buyer).approve(await escrow.getAddress(), tPrice);
      await escrow.connect(buyer).purchaseWithToken(1);
      expect(await token.balanceOf(await escrow.getAddress())).to.equal(tPrice);

      await escrow.connect(seller).markShipped(1);
      await escrow.connect(buyer).confirmDelivery(1);
      await escrow.connect(seller).withdraw(tAddr);
      expect(await token.balanceOf(seller.address)).to.equal(tPrice - tPrice / 100n);
    });
    it("fails without approval and rejects ETH for a token item", async () => {
      const tAddr = await token.getAddress();
      await escrow.connect(seller).createListing("Headphones", 100n, tAddr);
      await expect(escrow.connect(buyer).purchaseWithToken(1)).to.be.reverted;
      await expect(escrow.connect(buyer).purchaseWithETH(1, { value: 100n })).to.be.revertedWith(
        "Item is priced in a token"
      );
    });
  });

  describe("Refunds and disputes", () => {
    it("refunds the buyer if the seller misses the shipping deadline", async () => {
      await listAndBuyETH();
      await expect(escrow.connect(buyer).refundAfterTimeout(1)).to.be.revertedWith("Shipping deadline not reached");
      await time.increase(7 * 24 * 60 * 60 + 1);
      await expect(escrow.connect(buyer).refundAfterTimeout(1))
        .to.emit(escrow, "BuyerRefunded")
        .withArgs(1, buyer.address, PRICE);
      await expect(escrow.connect(buyer).withdraw(ETH)).to.changeEtherBalance(buyer, PRICE);
    });
    it("arbiter can refund the buyer in a dispute", async () => {
      await listAndBuyETH();
      await escrow.connect(seller).markShipped(1);
      await expect(escrow.connect(buyer).raiseDispute(1, "Item damaged"))
        .to.emit(escrow, "DisputeRaised")
        .withArgs(1, buyer.address, "Item damaged");
      await expect(escrow.connect(arbiter).resolveDispute(1, true))
        .to.emit(escrow, "DisputeResolved")
        .withArgs(1, arbiter.address, true);
      expect(await escrow.pendingWithdrawals(buyer.address, ETH)).to.equal(PRICE);
    });
    it("arbiter can pay the seller in a dispute", async () => {
      await listAndBuyETH();
      await escrow.connect(seller).raiseDispute(1, "Buyer unresponsive");
      await escrow.connect(arbiter).resolveDispute(1, false);
      expect(await escrow.pendingWithdrawals(seller.address, ETH)).to.equal(PRICE - PRICE / 100n);
    });
    it("blocks non-arbiters and outsiders", async () => {
      await listAndBuyETH();
      await expect(escrow.connect(other).raiseDispute(1, "x")).to.be.revertedWithCustomError(escrow, "NotParticipant");
      await escrow.connect(buyer).raiseDispute(1, "x");
      await expect(escrow.connect(buyer).resolveDispute(1, true)).to.be.revertedWithCustomError(
        escrow,
        "AccessControlUnauthorizedAccount"
      );
    });
    it("cannot dispute a completed deal", async () => {
      await listAndBuyETH();
      await escrow.connect(seller).markShipped(1);
      await escrow.connect(buyer).confirmDelivery(1);
      await expect(escrow.connect(buyer).raiseDispute(1, "late")).to.be.revertedWith("Deal cannot be disputed now");
    });
  });

  describe("Admin functions", () => {
    it("admin sets fee within the cap; others cannot", async () => {
      await expect(escrow.setFee(250)).to.emit(escrow, "FeeUpdated").withArgs(100, 250);
      await expect(escrow.setFee(600)).to.be.revertedWith("Fee above maximum");
      await expect(escrow.connect(other).setFee(50)).to.be.revertedWithCustomError(
        escrow,
        "AccessControlUnauthorizedAccount"
      );
    });
    it("admin withdraws collected fees to a treasury", async () => {
      await listAndBuyETH();
      await escrow.connect(seller).markShipped(1);
      await escrow.connect(buyer).confirmDelivery(1);
      const fee = PRICE / 100n;
      await expect(escrow.withdrawFees(ETH, other.address)).to.changeEtherBalance(other, fee);
    });
    it("pause blocks new listings and purchases", async () => {
      await escrow.pause();
      await expect(escrow.connect(seller).createListing("X", PRICE, ETH)).to.be.revertedWithCustomError(
        escrow,
        "EnforcedPause"
      );
      await escrow.unpause();
      await expect(escrow.connect(seller).createListing("X", PRICE, ETH)).to.emit(escrow, "ItemListed");
    });
    it("validates the shipping window", async () => {
      await expect(escrow.setShippingWindow(60)).to.be.revertedWith("Window must be 1-30 days");
      await escrow.setShippingWindow(3 * 24 * 60 * 60);
      expect(await escrow.shippingWindow()).to.equal(3 * 24 * 60 * 60);
    });
  });

  describe("Receiving ETH", () => {
    it("rejects plain ETH transfers with no deal", async () => {
      await expect(
        buyer.sendTransaction({ to: await escrow.getAddress(), value: PRICE })
      ).to.be.revertedWithCustomError(escrow, "DirectPaymentNotAllowed");
    });
  });
});
