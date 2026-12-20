import { describe, expect, it } from "vitest";
import { detectAnchor } from "../../../lib/content-quality/extract/anchors.ts";

function anchorAt(source: string) {
  const start = source.indexOf('"');
  if (start < 0) throw new Error("no quote in fixture");
  return detectAnchor(source, start);
}

describe("string anchors", () => {
  it("maps throw / Error construction to a structural error anchor", () => {
    expect(anchorAt('throw new Error("bad thing happened")')).toMatchObject({
      kind: "error",
      confidence: "structural",
    });
    expect(anchorAt('raise ValueError("bad input value")')).toMatchObject({
      kind: "error",
      confidence: "structural",
    });
  });

  it("maps console.error and stderr writes to stderr, log calls to log", () => {
    expect(anchorAt('console.error("failed to save")')).toMatchObject({
      kind: "stderr",
      confidence: "structural",
    });
    expect(anchorAt('process.stderr.write("failed")')).toMatchObject({
      kind: "stderr",
      confidence: "structural",
    });
    expect(anchorAt('console.log("starting the server")')).toMatchObject({
      kind: "log",
      confidence: "structural",
    });
    expect(anchorAt('logger.info("starting the server")')).toMatchObject({
      kind: "log",
      confidence: "structural",
    });
    expect(anchorAt('print("hello from cli")')).toMatchObject({
      kind: "log",
      confidence: "name",
    });
  });

  it("maps help and usage identifiers and keys to help anchors", () => {
    expect(anchorAt('const usage = "Usage: app [options]"')).toMatchObject({
      kind: "help",
      confidence: "name",
    });
    expect(anchorAt('const cfg = { help: "Run the tool with flags" }')).toMatchObject({
      kind: "help",
      confidence: "structural",
    });
  });

  it("maps UI property keys to structural ui anchors with detail", () => {
    expect(anchorAt('const item = { label: "Save changes" }')).toMatchObject({
      kind: "ui",
      detail: "label",
      confidence: "structural",
    });
    expect(anchorAt('const item = { title: "Delete workspace" }')).toMatchObject({
      kind: "ui",
      detail: "title",
    });
    expect(anchorAt('<div aria-label="Close dialog" />')).toMatchObject({
      kind: "ui",
      detail: "aria-label",
    });
    expect(anchorAt('<input placeholder="Type your name" />')).toMatchObject({
      kind: "ui",
      detail: "placeholder",
    });
  });

  it("maps toast/notify and i18n calls to name-confidence ui anchors", () => {
    expect(anchorAt('toast("Saved successfully")')).toMatchObject({
      kind: "ui",
      detail: "toast",
      confidence: "name",
    });
    expect(anchorAt('t("common.save")')).toMatchObject({
      kind: "ui",
      detail: "i18n",
      confidence: "name",
    });
    expect(anchorAt('i18n.t("common.save")')).toMatchObject({ kind: "ui", detail: "i18n" });
  });

  it("maps description schema keys to structural tool-description anchors", () => {
    expect(anchorAt('const tool = { description: "Deletes a workspace" }')).toMatchObject({
      kind: "tool-description",
      confidence: "structural",
    });
  });

  it("returns unknown/none when no anchor is recognized", () => {
    expect(anchorAt('const greeting = "hello there friend"')).toEqual({
      kind: "unknown",
      confidence: "none",
    });
    expect(anchorAt('const key = "some-config-key"')).toEqual({
      kind: "unknown",
      confidence: "none",
    });
  });
});
