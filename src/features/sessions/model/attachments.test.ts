import { describe, expect, it } from "vitest";
import {
  filesFromClipboard,
  mergeAttachments,
  promptBlocks,
  sniffImageMime,
  sniffImageMimeFromBase64,
} from "./attachments";
import type { Attachment } from "./session";

function file(name: string, type: string, body = "x") {
  return new File([body], name, { type });
}

function item(next: File): {
  kind: string;
  type: string;
  getAsFile: () => File | null;
} {
  return {
    kind: "file",
    type: next.type,
    getAsFile: () => next,
  };
}

function attachment(
  partial: Partial<Attachment> & Pick<Attachment, "id" | "name">,
): Attachment {
  return {
    mimeType: "image/png",
    kind: "image",
    size: 4,
    ...partial,
  };
}

describe("mergeAttachments", () => {
  it("keeps previously attached images when adding more", () => {
    const first = attachment({ id: "a", name: "one.png" });
    const second = attachment({ id: "b", name: "two.png" });
    expect(mergeAttachments([first], [second]).map((file) => file.id)).toEqual([
      "a",
      "b",
    ]);
  });

  it("skips the same path twice", () => {
    const first = attachment({
      id: "a",
      name: "shot.png",
      path: "/tmp/shot.png",
    });
    const again = attachment({
      id: "b",
      name: "shot.png",
      path: "/tmp/shot.png",
    });
    expect(mergeAttachments([first], [again])).toEqual([first]);
  });
});

describe("filesFromClipboard", () => {
  it("returns every file item when the files list is truncated", () => {
    const a = file("a.png", "image/png", "a");
    const b = file("b.png", "image/png", "b");
    expect(
      filesFromClipboard({
        files: [a],
        items: [item(a), item(b)],
      }),
    ).toEqual([a, b]);
  });

  it("drops the unnamed tiff twin of a png screenshot", () => {
    const png = file("image.png", "image/png");
    const tiff = file("image.tiff", "image/tiff");
    expect(
      filesFromClipboard({
        files: [png],
        items: [item(png), item(tiff)],
      }),
    ).toEqual([png]);
  });

  it("keeps a real named tiff next to a png", () => {
    const png = file("diagram.png", "image/png");
    const tiff = file("scan.tiff", "image/tiff");
    expect(
      filesFromClipboard({
        files: [png, tiff],
        items: [item(png), item(tiff)],
      }),
    ).toEqual([png, tiff]);
  });
});

describe("image MIME sniffing", () => {
  const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const jpegHeader = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
  const gifHeader = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
  const webpHeader = new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x1a, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
  ]);
  const pngBase64 = Buffer.from(pngHeader).toString("base64");

  it("identifies vision image formats from magic bytes and base64 prefixes", () => {
    expect(sniffImageMime(pngHeader)).toBe("image/png");
    expect(sniffImageMime(jpegHeader)).toBe("image/jpeg");
    expect(sniffImageMime(gifHeader)).toBe("image/gif");
    expect(sniffImageMime(webpHeader)).toBe("image/webp");
    expect(sniffImageMime(new Uint8Array([1, 2, 3, 4]))).toBeNull();
    expect(sniffImageMimeFromBase64(pngBase64)).toBe("image/png");
    expect(sniffImageMimeFromBase64("aGV5")).toBeNull();
  });

  it("prefers sniffed magic bytes over a mismatched extension MIME type in promptBlocks", () => {
    const blocks = promptBlocks("look", [
      attachment({
        id: "img-1",
        name: "pasted.jpg",
        mimeType: "image/jpeg",
        data: pngBase64,
      }),
    ]);
    expect(blocks[1]).toEqual({
      type: "image",
      mimeType: "image/png",
      data: pngBase64,
    });
  });
});
