import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { contentDigest, documentDigest, emptyResolutions } from "../src/index.ts";

describe("content digest", () => {
  it("is stable for the same text and changes when the text changes", () => {
    const doc = emptyResolutions();
    assert.equal(contentDigest(doc), contentDigest(doc));
    assert.notEqual(contentDigest(doc), contentDigest(doc + " "));
    assert.equal(contentDigest(doc).length, 16);
  });

  it("treats a missing document as none, and hashes an empty string", () => {
    assert.equal(documentDigest(null), "none");
    assert.equal(documentDigest(""), "811c9dc55ad1e806");
  });
});
