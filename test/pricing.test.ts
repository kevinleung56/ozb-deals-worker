import { describe, expect, it } from "vitest";
import { priceCents, productKey } from "../src/pricing";

describe("productKey", () => {
  it("matches near-identical listings regardless of price/store/spec noise", () => {
    const a = "SanDisk Extreme Pro 512gb microSDXC U3 V30 A2 UHS-I + Delivery @ PLE";
    const b = "SanDisk Extreme PRO microSDXC U3 512GB $99 + Delivery via PLE Computers";
    expect(productKey(a)).not.toBeNull();
    expect(productKey(a)).toBe(productKey(b));
  });

  it("keeps capacity/model differences distinct and returns null for tiny titles", () => {
    expect(productKey("Samsung 990 Pro 2TB SSD $149 @ Amazon AU")).not.toBe(
      productKey("Samsung 990 Pro 1TB SSD $129 @ Amazon AU"),
    );
    expect(productKey("Samsung 990 Pro 2TB SSD $149 @ Amazon AU")).not.toBe(
      productKey("Samsung 980 Pro 2TB SSD $139 @ Amazon AU"),
    );
    expect(productKey("SSD $10 @ Amazon AU")).toBeNull();
  });
});

describe("priceCents", () => {
  it("parses dollar amounts into cents using the lowest price", () => {
    expect(priceCents("Samsung 990 Pro 2TB SSD $149 @ Amazon AU")).toBe(14900);
    expect(priceCents("Dell 27-inch Monitor $1,299.95 @ JB Hi-Fi")).toBe(129995);
    expect(priceCents("Was $299 now $199.50 @ Amazon AU")).toBe(19950);
  });

  it("returns null when no positive price exists", () => {
    expect(priceCents("Free 6pk Cadbury Caramello Koala @ Woolworths")).toBeNull();
    expect(priceCents("Mystery deal $0 @ Store")).toBeNull();
  });
});
