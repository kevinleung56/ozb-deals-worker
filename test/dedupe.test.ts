import { describe, expect, it } from "vitest";
import { findDuplicateAlert, titleSimilarity } from "../src/dedupe";

const SANDISK_PLE = {
  nodeId: 990410,
  title: "SanDisk Extreme Pro 512gb microSDXC U3 V30 A2 UHS-I + Delivery @ PLE",
  merchant: "PLE",
};
const SANDISK_PLE_REPOST = {
  nodeId: 990411,
  title: "SanDisk Extreme PRO microSDXC U3 512GB $99 + Delivery via PLE Computers",
  merchant: "",
};

describe("titleSimilarity", () => {
  it("matches the real near-duplicate microSD listings despite reordered specs and price", () => {
    expect(titleSimilarity(SANDISK_PLE.title, SANDISK_PLE_REPOST.title)).toBeGreaterThanOrEqual(
      0.85,
    );
  });

  it("ignores case, price, delivery wording, store suffix and hyphenation", () => {
    const a = "Dell 27-inch 4K Monitor $399 @ JB Hi-Fi";
    const b = "DELL 27 inch 4K monitor $349 delivered @ JB Hi-Fi";
    expect(titleSimilarity(a, b)).toBeGreaterThanOrEqual(0.85);
  });

  it("does not match when capacity or model numbers conflict", () => {
    expect(
      titleSimilarity(
        "Samsung 990 Pro 2TB SSD $149 @ Amazon AU",
        "Samsung 990 Pro 1TB SSD $129 @ Amazon AU",
      ),
    ).toBeLessThan(0.85);
    expect(
      titleSimilarity(
        "Samsung 990 Pro 2TB SSD $149 @ Amazon AU",
        "Samsung 980 Pro 2TB SSD $139 @ Amazon AU",
      ),
    ).toBeLessThan(0.85);
  });

  it("does not match different products", () => {
    expect(
      titleSimilarity(
        "Samsung 990 Pro 2TB SSD $149 @ Amazon AU",
        "Dyson V15 Detect Cordless Vacuum $999 @ JB Hi-Fi",
      ),
    ).toBeLessThan(0.85);
  });
});

describe("findDuplicateAlert", () => {
  it("returns the earlier alert that matches on title and compatible store", () => {
    const dup = findDuplicateAlert(SANDISK_PLE_REPOST, [SANDISK_PLE]);
    expect(dup).not.toBeNull();
    expect(dup?.nodeId).toBe(990410);
    expect(dup?.score).toBeGreaterThanOrEqual(0.85);
  });

  it("allows the same product title at a clearly different known store", () => {
    const elsewhere = {
      nodeId: 2,
      title: "Samsung 990 Pro 2TB SSD $149 @ JB Hi-Fi",
      merchant: "JB Hi-Fi",
    };
    const existing = {
      nodeId: 1,
      title: "Samsung 990 Pro 2TB SSD $149 @ Amazon AU",
      merchant: "Amazon AU",
    };
    expect(findDuplicateAlert(elsewhere, [existing])).toBeNull();
  });

  it("allows comparison when one store is unknown", () => {
    const existing = {
      nodeId: 1,
      title: "Samsung 990 Pro 2TB SSD $149 @ Amazon AU",
      merchant: "Amazon AU",
    };
    const candidate = { nodeId: 2, title: "Samsung 990 Pro 2TB SSD $149 @ Amazon", merchant: "" };
    expect(findDuplicateAlert(candidate, [existing])?.nodeId).toBe(1);
  });

  it("ignores the candidate's own node id and returns null when nothing matches", () => {
    const sameNode = { ...SANDISK_PLE, nodeId: 990410 };
    expect(findDuplicateAlert(sameNode, [SANDISK_PLE])).toBeNull();
    expect(
      findDuplicateAlert(
        { nodeId: 3, title: "Dell 27-inch 4K Monitor $399 @ JB Hi-Fi", merchant: "JB Hi-Fi" },
        [SANDISK_PLE],
      ),
    ).toBeNull();
  });

  it("lets a materially cheaper repost through as a fresh alert", () => {
    const existing = {
      nodeId: 1,
      title: "Samsung 990 Pro 2TB SSD $149 @ Amazon AU",
      merchant: "Amazon AU",
    };
    const cheaper = {
      nodeId: 2,
      title: "Samsung 990 Pro 2TB SSD $129 @ Amazon AU",
      merchant: "Amazon AU",
    };
    expect(findDuplicateAlert(cheaper, [existing])).toBeNull();
  });

  it("still suppresses when the price is higher, barely lower, or missing", () => {
    const existing = {
      nodeId: 1,
      title: "Samsung 990 Pro 2TB SSD $149 @ Amazon AU",
      merchant: "Amazon AU",
    };
    const higher = {
      nodeId: 2,
      title: "Samsung 990 Pro 2TB SSD $159 @ Amazon AU",
      merchant: "Amazon AU",
    };
    const barelyCheaper = {
      nodeId: 3,
      title: "Samsung 990 Pro 2TB SSD $145 @ Amazon AU",
      merchant: "Amazon AU",
    };
    const noPrice = {
      nodeId: 4,
      title: "Samsung 990 Pro 2TB SSD @ Amazon AU",
      merchant: "Amazon AU",
    };
    expect(findDuplicateAlert(higher, [existing])?.nodeId).toBe(1);
    expect(findDuplicateAlert(barelyCheaper, [existing])?.nodeId).toBe(1);
    expect(findDuplicateAlert(noPrice, [existing])?.nodeId).toBe(1);
  });

  it("compares the lowest price when a title mentions multiple amounts", () => {
    const existing = {
      nodeId: 1,
      title: "Samsung 990 Pro 2TB SSD $149 (Was $299) @ Amazon AU",
      merchant: "Amazon AU",
    };
    const cheaper = {
      nodeId: 2,
      title: "Samsung 990 Pro 2TB SSD $129 (Was $299) @ Amazon AU",
      merchant: "Amazon AU",
    };
    expect(findDuplicateAlert(cheaper, [existing])).toBeNull();
  });
});
