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

  it("ignores savings, cashback, credit and discount amounts", () => {
    expect(priceCents("Samsung 990 Pro 2TB SSD $149 + $20 Cashback @ Amazon AU")).toBe(14900);
    expect(priceCents("Dyson V15 $899 (Save $150) @ JB Hi-Fi")).toBe(89900);
    expect(priceCents("iPhone 16 $1,349 with $150 credit @ Telstra")).toBe(134900);
    expect(priceCents("Sony WH-1000XM5 $399 ($100 off) @ JB Hi-Fi")).toBe(39900);
    expect(priceCents("LG OLED TV $1,999 (RRP $2,499) @ JB Hi-Fi")).toBe(199900);
    expect(priceCents("Get $10 off $50 spend @ Woolworths")).toBeNull();
  });

  it("returns null when no positive price exists", () => {
    expect(priceCents("Free 6pk Cadbury Caramello Koala @ Woolworths")).toBeNull();
    expect(priceCents("Mystery deal $0 @ Store")).toBeNull();
  });
});
