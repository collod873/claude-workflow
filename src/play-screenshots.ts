import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Refused } from "./android-app.ts";
import { openPlayEdit } from "./play-api.ts";

const PNG_SIGNATURE = "89504e470d0a1a0a";
const HEADER_BYTES = 33;
const WIDTH_AT = 16;
const HEIGHT_AT = 20;
const COLOR_TYPE_AT = 25;
const COLOR_TYPES_WITHOUT_ALPHA = new Set([0, 2, 3]);

function checkedImage(file: string): Buffer {
  const bytes = readFileSync(file);
  if (bytes.length < HEADER_BYTES || bytes.subarray(0, 8).toString("hex") !== PNG_SIGNATURE) throw new Refused(`${file} is not a PNG`);
  const width = bytes.readUInt32BE(WIDTH_AT);
  const height = bytes.readUInt32BE(HEIGHT_AT);
  const short = Math.min(width, height);
  const long = Math.max(width, height);
  if (short < 320 || long > 3840 || long > 2 * short) throw new Refused(`${file} is ${width}x${height}: Play wants sides of 320 to 3840 px, the long one at most twice the short`);
  if (!COLOR_TYPES_WITHOUT_ALPHA.has(bytes.readUInt8(COLOR_TYPE_AT))) throw new Refused(`${file} has an alpha channel, which Play refuses`);
  return bytes;
}

function checkedImages(dir: string): { file: string; bytes: Buffer }[] {
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Refused(`${dir} is not a folder`);
  const files = readdirSync(dir)
    .filter((name) => /\.png$/i.test(name))
    .sort()
    .map((name) => join(dir, name));
  if (files.length < 2 || files.length > 8) throw new Refused(`${dir} holds ${files.length} PNGs; Play takes 2 to 8`);
  return files.map((file) => ({ file, bytes: checkedImage(file) }));
}

export async function playScreenshots({ packageId, language, dir }: { packageId: string; language: string; dir: string }): Promise<void> {
  const images = checkedImages(dir);
  const keyText = process.env.PLAY_SERVICE_ACCOUNT;
  if (!keyText) throw new Refused("PLAY_SERVICE_ACCOUNT is not set");
  const edit = await openPlayEdit({ keyText, packageId, permission: '"Manage store presence"' });
  const phoneScreenshots = `listings/${language}/phoneScreenshots`;
  await edit.clear(phoneScreenshots, "clearing the phone screenshots");
  for (const { file, bytes } of images) await edit.upload(phoneScreenshots, `uploading ${file}`, "image/png", bytes);
  await edit.commit();
  console.log(`✓ ${packageId}'s ${language} phone screenshots are now the ${images.length} in ${dir}`);
}
