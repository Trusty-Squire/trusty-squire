import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const alt =
  "Trusty Squire — Never look at a browser again. The zero-touch browser runtime for agents. Auth runs silently; spend and secret edits pause for Face ID.";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

export default async function OpenGraphImage() {
  const image = await readFile(join(process.cwd(), "public", "opengraph-image.png"));
  return new Response(new Uint8Array(image), {
    headers: {
      "Content-Type": contentType,
    },
  });
}
